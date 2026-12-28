// @effect-diagnostics nodeBuiltinImport:off - Builds real T3 homes, locks and databases in a temporary directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import { acquireHomeMigrationGuard } from "../homeMigrationGuard.ts";
import { migrationManifest } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerAlreadyRunningError, holdServerOwnershipLock } from "../serverOwnership.ts";
import {
  applyMigration,
  formatNextSteps,
  formatPlan,
  planMigration,
  publishMigration,
} from "./migrateFromT3.ts";

const LEGACY_UNIT = "t3code.service";
const UNIT = "kl42code.service";
const unitFile = (unit: string) => `.config/systemd/user/${unit}`;

const write = (root: string, relative: string, contents: string, mode = 0o644) => {
  const file = NodePath.join(root, relative);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, contents);
  NodeFS.chmodSync(file, mode);
};

/** Every path with its mode, mtime and content, so a test can prove a tree was only read. */
const snapshot = (root: string): ReadonlyArray<string> =>
  !NodeFS.existsSync(root)
    ? []
    : NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })
        .toSorted()
        .map((relative) => {
          const file = NodePath.join(root, relative);
          const stat = NodeFS.lstatSync(file);
          const content = stat.isFile()
            ? NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex")
            : "";
          return `${relative} ${stat.mode.toString(8)} ${stat.mtimeMs} ${content}`;
        });

const modeOf = (file: string) => (NodeFS.statSync(file).mode & 0o777).toString(8);

const readRows = (file: string) => {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT value FROM items ORDER BY value")
      .all()
      .map((row) => row.value);
  } finally {
    db.close();
  }
};

/** A stopped home whose server crashed: its last write is only in the WAL. */
const makeHome = Effect.fn("test.makeT3Home")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = NodeFS.realpathSync(yield* fs.makeTempDirectoryScoped({ prefix: "kl42-migrate-" }));
  const from = NodePath.join(root, ".t3");
  const to = NodePath.join(root, ".kl42code");
  const live = NodePath.join(root, "live.sqlite");
  const db = new NodeSqlite.DatabaseSync(live);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER, name TEXT)");
    const [id, name] = migrationManifest[0]!;
    db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)").run(id, name);
    db.exec("CREATE TABLE items (value TEXT); INSERT INTO items VALUES ('checkpointed');");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO items VALUES ('only in the WAL');");
    write(from, "userdata/settings.json", "{}");
    for (const suffix of ["", "-wal"]) {
      NodeFS.copyFileSync(
        `${live}${suffix}`,
        NodePath.join(from, `userdata/statev2.sqlite${suffix}`),
      );
    }
  } finally {
    db.close();
  }
  write(from, "userdata/secrets/token.bin", "fixture", 0o640);
  NodeFS.chmodSync(NodePath.join(from, "userdata/secrets"), 0o755);
  write(from, "userdata/attachments/note.txt", "attachment");
  write(from, "userdata/server-runtime.json", "stale and unreadable");
  const owner = new NodeSqlite.DatabaseSync(NodePath.join(from, "userdata/server-owner.sqlite"));
  owner.exec("CREATE TABLE owner (id TEXT)");
  owner.close();
  write(from, "service.env", "T3CODE_PORT=3773\n", 0o644);
  write(from, "runtime/versions/1.2.3/t3", "binary", 0o755);
  write(from, "worktrees/thread/file.txt", "work");
  return { root, from, to };
});

interface Services {
  /** Active state of each unit; others are inactive. */
  readonly active?: Readonly<Record<string, string>>;
  /** Runs at the nth state query, to change files in the middle of a migration. */
  readonly onQuery?: (query: number) => Effect.Effect<void>;
}

const layerFor = (root: string, services: Services = {}) => {
  let queries = 0;
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.HomeDirectory, root),
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(HostProcess.UserId, 501),
    Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) => {
        // Anything but this query could change the running service.
        const query = "--user show --property=ActiveState,FragmentPath ";
        const args = input.args.join(" ");
        if (input.command !== "systemctl" || !args.startsWith(query)) {
          return Effect.die(`unexpected command ${input.command} ${args}`);
        }
        queries += 1;
        const state = services.active?.[args.slice(query.length)] ?? "inactive";
        const during = services.onQuery?.(queries) ?? Effect.void;
        return Effect.as(during, {
          stdout: `ActiveState=${state}\nFragmentPath=\n`,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      },
    }),
  );
};

it.layer(NodeServices.layer)("migrate-from-t3", (it) => {
  it.effect("reports what it found and would do without changing anything", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const unit = unitFile(LEGACY_UNIT);
      write(root, unit, `Environment=T3CODE_HOME=${from}\n`);
      const before = snapshot(root);
      const plan = yield* planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.provide(layerFor(root)),
      );

      assert.deepEqual(plan.blockers, []);
      const report = formatPlan({ platform: "linux", plan });
      assert.include(report, NodePath.join(from, "userdata/statev2.sqlite"));
      assert.include(report, "userdata/secrets: 1 files");
      assert.include(report, "userdata/attachments: 1 files");
      assert.include(report, "runtime: 1 files · 6 B · not copied");
      assert.include(report, `${NodePath.join(root, unit)}, not running`);
      const next = formatNextSteps({ platform: "linux", plan });
      assert.include(next, `kl42code service uninstall --base-dir ${from}`);
      assert.include(next, `kl42code service install --base-dir ${to}`);
      assert.include(next, "kl42code.service");
      assert.deepEqual(snapshot(root), before);
    }),
  );

  it.effect("names both units of one home, and a unit whose home is unknown", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const alias = NodePath.join(root, "alias");
      NodeFS.symlinkSync(from, alias);
      const nextSteps = planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.map((plan) => formatNextSteps({ platform: "linux", plan }).split("\n")),
        Effect.provide(layerFor(root)),
      );
      const [legacy, current] = [LEGACY_UNIT, UNIT].map((unit) =>
        NodePath.join(root, unitFile(unit)),
      );
      write(root, unitFile(LEGACY_UNIT), `Environment=T3CODE_HOME=${from}\n`);
      write(root, unitFile(UNIT), `Environment=T3CODE_HOME=${alias}\n`);
      const [, duplicate, uninstall] = yield* nextSteps;
      assert.include(duplicate, `${legacy} and ${current}`);
      assert.include(duplicate, "delete its service file");
      // The command refuses while both units exist, so it must follow the manual step.
      assert.notInclude(duplicate, "service uninstall");
      assert.include(uninstall, "Then");

      NodeFS.rmSync(current!);
      write(root, unitFile(LEGACY_UNIT), "[Service]\n");
      const unknown = (yield* nextSteps).join("\n");
      assert.include(unknown, legacy!);
      assert.notInclude(unknown, "No service uses");
    }),
  );

  it.effect("copies the data with private secrets and leaves the source untouched", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const before = snapshot(from);
      const plan = yield* planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.provide(layerFor(root)),
      );
      const result = yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)));

      assert.deepEqual(result, { skipped: [], aside: undefined });
      assert.deepEqual(readRows(NodePath.join(to, "userdata/statev2.sqlite")), [
        "checkpointed",
        "only in the WAL",
      ]);
      assert.equal(modeOf(to), "700");
      assert.equal(modeOf(NodePath.join(to, "userdata/secrets")), "700");
      assert.equal(modeOf(NodePath.join(to, "userdata/secrets/token.bin")), "600");
      assert.equal(modeOf(NodePath.join(to, "service.env")), "600");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(to, "userdata/attachments/note.txt"), "utf8"),
        "attachment",
      );
      // The old process's state, runtimes, worktrees and the staging folder stay out.
      assert.deepEqual(NodeFS.readdirSync(to).toSorted(), ["service.env", "userdata"]);
      const userdata = NodeFS.readdirSync(NodePath.join(to, "userdata"));
      assert.notInclude(userdata, "server-runtime.json");
      assert.notInclude(userdata, "server-owner.sqlite");
      assert.deepEqual(snapshot(from), before);
    }),
  );

  it.effect("refuses to copy a home whose server is running", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const input = { from, to, replaceTarget: false };
      const plan = yield* planMigration(input).pipe(Effect.provide(layerFor(root)));
      const lockPath = NodePath.join(from, "userdata/server-owner.sqlite");
      const server = new NodeSqlite.DatabaseSync(lockPath);
      try {
        server.exec("BEGIN EXCLUSIVE");
        const locked = yield* planMigration(input).pipe(Effect.provide(layerFor(root)));
        assert.include(locked.blockers.join("\n"), "The source is in use");
        // The server started after the plan was made.
        const late = yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)), Effect.flip);
        assert.include(late.message, "Nothing was changed");
      } finally {
        server.close();
      }

      // An older server takes no lock; only its record names it.
      NodeFS.rmSync(lockPath);
      write(
        from,
        "userdata/server-runtime.json",
        JSON.stringify({
          version: 1,
          pid: process.pid,
          port: 3773,
          origin: "http://127.0.0.1:3773",
          startedAt: "2026-12-26T00:00:00.000Z",
        }),
      );
      const recorded = yield* planMigration(input).pipe(Effect.provide(layerFor(root)));
      assert.include(recorded.blockers.join("\n"), `PID ${process.pid}`);
      const refused = yield* applyMigration(recorded).pipe(
        Effect.provide(layerFor(root)),
        Effect.flip,
      );
      assert.include(refused.message, "never stops a process");
      assert.isFalse(NodeFS.existsSync(to));
    }),
  );

  it.effect("moves existing target data aside only when asked", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      write(to, "userdata/statev2.sqlite", "other data");
      const before = snapshot(to);
      const occupied = yield* planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.provide(layerFor(root)),
      );
      assert.include(occupied.blockers.join("\n"), "--replace-target");
      yield* applyMigration(occupied).pipe(Effect.provide(layerFor(root)), Effect.flip);
      assert.deepEqual(snapshot(to), before);

      const plan = yield* planMigration({ from, to, replaceTarget: true }).pipe(
        Effect.provide(layerFor(root)),
      );
      const { aside } = yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)));
      assert.equal(
        NodeFS.readFileSync(NodePath.join(aside!, "userdata/statev2.sqlite"), "utf8"),
        "other data",
      );
      assert.lengthOf(readRows(NodePath.join(to, "userdata/statev2.sqlite")), 2);
    }),
  );

  it.effect("leaves the target as it was when the copy is damaged or the target changed", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      write(to, "service.env", "T3CODE_PORT=1\n");
      const plan = yield* planMigration({ from, to, replaceTarget: true }).pipe(
        Effect.provide(layerFor(root)),
      );
      write(to, "userdata/statev2.sqlite", "newer data");
      const before = snapshot(to);
      const collided = yield* applyMigration(plan).pipe(
        Effect.provide(layerFor(root)),
        Effect.flip,
      );
      assert.include(collided.message, "changed");
      assert.deepEqual(snapshot(to), before);

      const fresh = yield* planMigration({ from, to, replaceTarget: true }).pipe(
        Effect.provide(layerFor(root)),
      );
      NodeFS.rmSync(NodePath.join(from, "userdata/statev2.sqlite-wal"));
      NodeFS.writeFileSync(NodePath.join(from, "userdata/statev2.sqlite"), "not a database");
      const damaged = yield* applyMigration(fresh).pipe(
        Effect.provide(layerFor(root)),
        Effect.flip,
      );
      assert.include(damaged.message, "The source and target are unchanged");
      assert.deepEqual(snapshot(to), before);
    }),
  );

  it.effect.each([
    { unit: LEGACY_UNIT, state: "active", home: ".t3", blocked: "The source is in use" },
    { unit: LEGACY_UNIT, state: "activating", home: ".t3", blocked: "The source is in use" },
    { unit: UNIT, state: "active", home: ".t3", blocked: "The source is in use" },
    { unit: UNIT, state: "active", home: ".kl42code", blocked: "The target is in use" },
    { unit: UNIT, state: "active", home: undefined, blocked: "The source is in use" },
    { unit: LEGACY_UNIT, state: "active", home: "elsewhere", blocked: undefined },
  ])("checks an $state $unit that serves $home", ({ unit, state, home, blocked }) =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      // A service of a release without locks leaves nothing else to find.
      NodeFS.rmSync(NodePath.join(from, "userdata/server-owner.sqlite"));
      NodeFS.rmSync(NodePath.join(from, "userdata/server-runtime.json"));
      const stopped = yield* planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.provide(layerFor(root)),
      );
      if (home !== undefined) {
        write(root, unitFile(unit), `Environment=T3CODE_HOME=${NodePath.join(root, home)}\n`);
      }
      const layer = layerFor(root, { active: { [unit]: state } });
      const plan = yield* planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.provide(layer),
      );
      const report = formatPlan({ platform: "linux", plan });
      if (blocked === undefined) {
        assert.deepEqual(plan.blockers, []);
        assert.notInclude(
          formatNextSteps({ platform: "linux", plan }),
          "service uninstall --base-dir " + from,
        );
        yield* applyMigration(plan).pipe(Effect.provide(layer));
        return;
      }
      assert.include(plan.blockers.join("\n"), blocked);
      assert.include(report, `systemctl --user stop ${unit}`);
      const windows = formatPlan({
        platform: "win32",
        plan,
        env: { USERDOMAIN: "PC", USERNAME: "me" },
      });
      assert.match(windows, /schtasks \/Change \/TN "[^"]+" \/DISABLE\n\s+schtasks \/End \/TN "/);
      // The service started between the plan and the copy.
      const late = yield* applyMigration(stopped).pipe(Effect.provide(layer), Effect.flip);
      assert.include(late.message, "Nothing was changed");
      assert.isFalse(NodeFS.existsSync(to));
      assert.isFalse(NodeFS.existsSync(NodePath.join(from, "userdata/server-owner.sqlite")));
    }),
  );

  it.effect.each([
    {
      change: "the source settings are written",
      apply: (from: string) => {
        write(from, "userdata/settings.json", '{"late":true}');
        return undefined;
      },
    },
    {
      change: "a source secret is written",
      apply: (from: string) => {
        write(from, "userdata/secrets/token.bin", "rotated");
        return undefined;
      },
    },
    {
      change: "the source ownership file is replaced",
      apply: (from: string) => {
        const lock = NodePath.join(from, "userdata/server-owner.sqlite");
        NodeFS.copyFileSync(lock, `${lock}.new`);
        NodeFS.renameSync(`${lock}.new`, lock);
        return undefined;
      },
    },
    {
      change: "a server takes the target",
      apply: (_from: string, to: string) => {
        const server = new NodeSqlite.DatabaseSync(
          NodePath.join(to, "userdata/server-owner.sqlite"),
        );
        server.exec("BEGIN EXCLUSIVE");
        return server;
      },
    },
    {
      change: "the target data is written",
      apply: (_from: string, to: string) => {
        write(to, "userdata/settings.json", '{"late":true}');
        return undefined;
      },
    },
  ])("changes nothing when $change during the copy", ({ apply }) =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      write(to, "userdata/statev2.sqlite", "other data");
      new NodeSqlite.DatabaseSync(NodePath.join(to, "userdata/server-owner.sqlite")).close();
      const plan = yield* planMigration({ from, to, replaceTarget: true }).pipe(
        Effect.provide(layerFor(root)),
      );
      const held: Array<{ close: () => void }> = [];
      const failure = yield* applyMigration(plan).pipe(
        Effect.provide(
          layerFor(root, {
            // Two units are queried before the copy; the third query follows it.
            onQuery: (query) =>
              Effect.sync(() => {
                if (query !== 3) return;
                const server = apply(from, to);
                if (server) held.push(server);
              }),
          }),
        ),
        Effect.flip,
        Effect.ensuring(Effect.sync(() => held.forEach((server) => server.close()))),
      );
      assert.include(failure.message, "Nothing was changed");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(to, "userdata/statev2.sqlite"), "utf8"),
        "other data",
      );
      assert.deepEqual(NodeFS.readdirSync(to), ["userdata"]);
    }),
  );

  it.effect("refuses a target whose service launcher runs without any other data", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const input = { from, to, replaceTarget: false };
      NodeFS.mkdirSync(NodePath.join(to, "runtime"), { recursive: true });
      const plan = yield* planMigration(input).pipe(Effect.provide(layerFor(root)));
      assert.deepEqual(plan.blockers, []);
      const launcher = new NodeSqlite.DatabaseSync(
        NodePath.join(to, "runtime/service-launcher.lock"),
      );
      try {
        launcher.exec("BEGIN EXCLUSIVE");
        const locked = yield* planMigration(input).pipe(Effect.provide(layerFor(root)));
        assert.include(locked.blockers.join("\n"), "The target is in use");
        const late = yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)), Effect.flip);
        assert.include(late.message, "Nothing was changed");
        assert.deepEqual(NodeFS.readdirSync(to), ["runtime"]);
      } finally {
        launcher.close();
      }
    }),
  );

  it.effect("keeps servers and other migrations out of the target until it is published", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const input = { from, to, replaceTarget: false };
      const plan = yield* planMigration(input).pipe(Effect.provide(layerFor(root)));
      const statePath = NodePath.join(to, "userdata/server-runtime.json");
      const refused: Array<unknown> = [];
      yield* applyMigration(plan).pipe(
        Effect.provide(
          layerFor(root, {
            onQuery: (query) =>
              query === 1
                ? Effect.scoped(holdServerOwnershipLock(statePath)).pipe(
                    Effect.catch((error) => Effect.sync(() => void refused.push(error))),
                  )
                : Effect.void,
          }),
        ),
      );
      assert.instanceOf(refused[0], ServerAlreadyRunningError);
      assert.include(String((refused[0] as Error).message), "migration");
      assert.lengthOf(readRows(NodePath.join(to, "userdata/statev2.sqlite")), 2);
      yield* Effect.scoped(holdServerOwnershipLock(statePath));
    }),
  );

  it.effect.each([
    {
      database: "an empty file",
      prepare: (file: string) => NodeFS.writeFileSync(file, ""),
      at: "plan",
    },
    { database: "a directory", prepare: (file: string) => NodeFS.mkdirSync(file), at: "plan" },
    {
      database: "a dangling link",
      prepare: (file: string) => NodeFS.symlinkSync(`${file}.missing`, file),
      at: "plan",
    },
    {
      database: "a database of another app",
      prepare: (file: string) => {
        const db = new NodeSqlite.DatabaseSync(file);
        db.exec("CREATE TABLE notes (text TEXT)");
        db.close();
      },
      at: "apply",
    },
  ])("does not migrate $database", ({ prepare, at }) =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const file = NodePath.join(from, "userdata/statev2.sqlite");
      NodeFS.rmSync(file);
      NodeFS.rmSync(`${file}-wal`);
      prepare(file);
      const plan = yield* planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.provide(layerFor(root)),
      );
      assert.equal(plan.blockers.length > 0, at === "plan");
      const failure = yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)), Effect.flip);
      assert.include(failure.message, "statev2.sqlite");
      assert.isFalse(NodeFS.existsSync(to));
    }),
  );

  it.effect.each([
    {
      change: "is removed",
      apply: (file: string) => {
        NodeFS.rmSync(file);
        NodeFS.rmSync(`${file}-wal`);
      },
    },
    {
      change: "becomes a V1 database",
      apply: (file: string) => {
        for (const suffix of ["", "-wal"]) {
          NodeFS.renameSync(`${file}${suffix}`, `${file.replace("statev2", "state")}${suffix}`);
        }
      },
    },
    {
      change: "becomes a directory",
      apply: (file: string) => {
        NodeFS.rmSync(file);
        NodeFS.mkdirSync(file);
      },
    },
  ])("keeps the target when the planned database $change", ({ apply }) =>
    Effect.gen(function* () {
      for (const late of [false, true]) {
        const { root, from, to } = yield* makeHome();
        write(to, "userdata/statev2.sqlite", "other data");
        const before = snapshot(to);
        const plan = yield* planMigration({ from, to, replaceTarget: true }).pipe(
          Effect.provide(layerFor(root)),
        );
        const change = Effect.sync(() => apply(NodePath.join(from, "userdata/statev2.sqlite")));
        if (!late) yield* change;
        // The first state query of an apply runs under the target's guard, before the copy.
        const onQuery = (query: number) => (late && query === 1 ? change : Effect.void);
        const failure = yield* applyMigration(plan).pipe(
          Effect.provide(layerFor(root, { onQuery })),
          Effect.flip,
        );
        assert.include(failure.message, "statev2.sqlite");
        assert.include(failure.message, "Nothing was changed");
        assert.deepEqual(snapshot(to), before);
      }
    }),
  );

  it.effect.each([
    {
      entry: "a dangling link into the source",
      place: (guard: string, from: string) =>
        NodeFS.symlinkSync(NodePath.join(from, "created"), guard),
    },
    {
      entry: "a link to a source file",
      place: (guard: string, from: string) =>
        NodeFS.symlinkSync(NodePath.join(from, "service.env"), guard),
    },
    { entry: "a directory", place: (guard: string) => NodeFS.mkdirSync(guard) },
    {
      entry: "a file with someone else's data",
      place: (guard: string) => NodeFS.writeFileSync(guard, "notes"),
    },
  ])("refuses $entry in place of the target's guard", ({ place }) =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      NodeFS.mkdirSync(to);
      const input = { from, to, replaceTarget: false };
      const plan = yield* planMigration(input).pipe(Effect.provide(layerFor(root)));
      const guard = NodePath.join(to, ".migrate-from-t3.lock");
      place(guard, from);
      const before = [snapshot(from), snapshot(to)];

      const late = yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)), Effect.flip);
      assert.include(late.message, guard);
      assert.include(late.message, "Nothing was changed");
      assert.deepEqual([snapshot(from), snapshot(to)], before);

      const blocked = yield* planMigration(input).pipe(Effect.provide(layerFor(root)));
      assert.include(blocked.blockers.join("\n"), guard);
      assert.deepEqual([snapshot(from), snapshot(to)], before);
    }),
  );

  it.effect("takes over a stale guard and leaves one that replaced it", () =>
    Effect.gen(function* () {
      const { to } = yield* makeHome();
      const guard = NodePath.join(to, ".migrate-from-t3.lock");
      write(to, ".migrate-from-t3.lock", "");
      acquireHomeMigrationGuard(to)!();
      assert.isFalse(NodeFS.existsSync(guard));

      const release = acquireHomeMigrationGuard(to)!;
      NodeFS.renameSync(guard, `${guard}.moved`);
      write(to, ".migrate-from-t3.lock", "someone else's");
      release();
      assert.equal(NodeFS.readFileSync(guard, "utf8"), "someone else's");
    }),
  );

  it.effect("copies a home that only has a V1 database", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      for (const suffix of ["", "-wal"]) {
        NodeFS.renameSync(
          NodePath.join(from, `userdata/statev2.sqlite${suffix}`),
          NodePath.join(from, `userdata/state.sqlite${suffix}`),
        );
      }
      const plan = yield* planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.provide(layerFor(root)),
      );
      yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)));
      assert.lengthOf(readRows(NodePath.join(to, "userdata/state.sqlite")), 2);
    }),
  );

  it.effect("restores every entry it can and never replaces a new file", () =>
    Effect.gen(function* () {
      const { root, to } = yield* makeHome();
      const staging = NodePath.join(to, ".migrate-from-t3-1-test");
      const aside = NodePath.join(to, "replaced-by-migration-1");
      const names = ["service.env", "usage-host-id", "userdata"];
      for (const name of names) {
        write(to, name === "userdata" ? "userdata/statev2.sqlite" : name, `old ${name}`);
        write(staging, name === "userdata" ? "userdata/statev2.sqlite" : name, `new ${name}`);
      }
      const changed = ["same-size", "link", "private-keys", "replaced-dir"];
      names.push(...changed, "nested-dir");
      for (const name of changed) write(to, name, "original");
      write(to, "nested-dir/sub/key", "original");
      write(staging, "nested-dir/sub/key", "copy");
      write(staging, "replaced-dir/file", "copy");
      write(staging, "same-size", "copy");
      NodeFS.symlinkSync("first", NodePath.join(staging, "link"));
      write(staging, "private-keys/key", "copy");
      const canLock = HostProcess.Platform.defaultValue() !== "win32" && process.getuid?.() !== 0;
      const toLocked = NodePath.join(to, "locked");
      const asideLocked = NodePath.join(aside, "locked");
      if (canLock) {
        names.push("locked");
        write(to, "locked", "secret");
        write(staging, "locked", "new secret");
        NodeFS.chmodSync(toLocked, 0o000);
      }
      const link = NodePath.join(to, "link");
      try {
        const failure = yield* Effect.try({
          try: () =>
            publishMigration({
              staging,
              target: to,
              aside,
              entries: names,
              occupied: names,
              verify: () => {
                write(to, "same-size", "edit");
                NodeFS.unlinkSync(link);
                NodeFS.symlinkSync("other", link);
                write(to, "private-keys/key", "foreign");
                write(to, "nested-dir/sub/key", "nested edit");
                NodeFS.rmSync(NodePath.join(to, "replaced-dir"), { recursive: true });
                write(to, "replaced-dir/file", "new owner");
                NodeFS.rmSync(NodePath.join(to, "usage-host-id"));
                write(to, "usage-host-id", "someone else's");
                throw new Error("the source changed");
              },
            }),
          catch: (cause) => (cause as Error).message,
        }).pipe(Effect.flip);
        const read = (file: string) => NodeFS.readFileSync(file, "utf8");
        assert.equal(read(NodePath.join(to, "service.env")), "old service.env");
        assert.equal(read(NodePath.join(to, "userdata/statev2.sqlite")), "old userdata");
        assert.equal(read(NodePath.join(to, "usage-host-id")), "someone else's");
        assert.equal(read(NodePath.join(aside, "usage-host-id")), "old usage-host-id");
        assert.equal(read(NodePath.join(to, "same-size")), "edit");
        assert.equal(NodeFS.readlinkSync(link), "other");
        assert.equal(read(NodePath.join(to, "private-keys/key")), "foreign");
        assert.equal(read(NodePath.join(to, "nested-dir/sub/key")), "nested edit");
        assert.equal(read(NodePath.join(aside, "nested-dir/sub/key")), "original");
        assert.equal(read(NodePath.join(to, "replaced-dir/file")), "new owner");
        for (const name of changed) assert.equal(read(NodePath.join(aside, name)), "original");
        if (canLock) {
          NodeFS.chmodSync(toLocked, 0o600);
          assert.equal(read(toLocked), "secret");
          assert.isFalse(NodeFS.existsSync(asideLocked));
          assert.notInclude(failure, asideLocked);
        }
        assert.include(failure, NodePath.join(aside, "usage-host-id"));
        assert.notInclude(failure, NodePath.join(aside, "userdata"));
        assert.notInclude(failure, "was restored");
        assert.isTrue(NodeFS.existsSync(root));
      } finally {
        if (canLock) {
          for (const locked of [toLocked, asideLocked]) {
            if (NodeFS.existsSync(locked)) NodeFS.chmodSync(locked, 0o600);
          }
        }
      }
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "replaces a target containing an unreadable top-level file",
    () =>
      Effect.gen(function* () {
        const { root, from, to } = yield* makeHome();
        write(from, "service.env", "new env");
        write(to, "service.env", "old env");
        const targetEnv = NodePath.join(to, "service.env");
        NodeFS.chmodSync(targetEnv, 0o000);
        try {
          const plan = yield* planMigration({ from, to, replaceTarget: true }).pipe(
            Effect.provide(layerFor(root)),
          );
          assert.deepEqual(plan.blockers, []);
          yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)));
          assert.equal(NodeFS.readFileSync(targetEnv, "utf8"), "new env");
          const asideName = NodeFS.readdirSync(to).find((name) =>
            name.startsWith("replaced-by-migration-"),
          );
          assert.isDefined(asideName);
          const oldEnv = NodePath.join(to, asideName!, "service.env");
          NodeFS.chmodSync(oldEnv, 0o600);
          assert.equal(NodeFS.readFileSync(oldEnv, "utf8"), "old env");
        } finally {
          if (NodeFS.existsSync(targetEnv)) NodeFS.chmodSync(targetEnv, 0o600);
          if (NodeFS.existsSync(to)) {
            for (const name of NodeFS.readdirSync(to)) {
              if (!name.startsWith("replaced-by-migration-")) continue;
              const asideEnv = NodePath.join(to, name, "service.env");
              if (NodeFS.existsSync(asideEnv)) NodeFS.chmodSync(asideEnv, 0o600);
            }
          }
        }
      }),
  );

  it.effect("names the leftovers of an interrupted migration", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const earlier = yield* planMigration({ from, to, replaceTarget: true }).pipe(
        Effect.provide(layerFor(root)),
      );
      write(to, ".migrate-from-t3-1-abc/userdata/settings.json", "{}");
      write(to, "replaced-by-migration-1/service.env", "old");
      const before = snapshot(to);
      const late = yield* applyMigration(earlier).pipe(Effect.provide(layerFor(root)), Effect.flip);
      assert.include(late.message, NodePath.join(to, ".migrate-from-t3-1-abc"));
      assert.include(late.message, "Nothing was changed");
      assert.deepEqual(snapshot(to), before);
      const plan = yield* planMigration({ from, to, replaceTarget: true }).pipe(
        Effect.provide(layerFor(root)),
      );
      assert.include(plan.blockers.join("\n"), NodePath.join(to, ".migrate-from-t3-1-abc"));
      assert.include(plan.blockers.join("\n"), NodePath.join(to, "replaced-by-migration-1"));
    }),
  );

  it.effect("refuses overlapping homes and a source without a database", () =>
    Effect.gen(function* () {
      const { root, from, to } = yield* makeHome();
      const alias = NodePath.join(root, "alias");
      NodeFS.symlinkSync(from, alias);
      const blockersOf = (source: string, target: string) =>
        planMigration({ from: source, to: target, replaceTarget: true }).pipe(
          Effect.map((plan) => plan.blockers.join("\n")),
          Effect.provide(layerFor(root)),
        );
      assert.include(yield* blockersOf(from, alias), "overlap");
      assert.include(yield* blockersOf(from, NodePath.join(from, "nested")), "overlap");
      assert.include(yield* blockersOf(NodePath.join(root, "missing"), to), "no T3 Code database");
      // A name that starts with two dots is still inside its parent.
      assert.include(yield* blockersOf(from, NodePath.join(from, "..copy")), "overlap");

      // Real data outside the home, reached through its links, belongs to the home too.
      const data = NodePath.join(root, "data");
      NodeFS.renameSync(NodePath.join(from, "userdata"), data);
      NodeFS.symlinkSync(data, NodePath.join(from, "userdata"));
      assert.equal(yield* blockersOf(from, to), "");
      assert.include(yield* blockersOf(from, NodePath.join(data, "copy")), "overlap");
      assert.include(yield* blockersOf(from, data), "overlap");
      NodeFS.mkdirSync(to);
      NodeFS.symlinkSync(NodePath.join(data, "attachments"), NodePath.join(to, "userdata"));
      assert.include(yield* blockersOf(from, to), "overlap");

      // The link appeared after the plan.
      NodeFS.rmSync(NodePath.join(to, "userdata"));
      const plan = yield* planMigration({ from, to, replaceTarget: false }).pipe(
        Effect.provide(layerFor(root)),
      );
      NodeFS.rmdirSync(to);
      NodeFS.symlinkSync(NodePath.join(data, "attachments"), to);
      const before = snapshot(data);
      const late = yield* applyMigration(plan).pipe(Effect.provide(layerFor(root)), Effect.flip);
      assert.include(late.message, "overlap");
      assert.deepEqual(snapshot(data), before);
    }),
  );
});
