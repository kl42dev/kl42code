// @effect-diagnostics-next-line nodeBuiltinImport:off - observes the children the launcher spawns with Node built-ins.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - the free-space probe is a plain Promise callback.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - models the service manager reading disk through the launcher's Promise callback.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Observe the launcher's abortable timer without waiting for it.
import * as NodeTimersPromises from "node:timers/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
  WS_METHODS,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { FetchHttpClient, HttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import packageJson from "../package.json" with { type: "json" };
import { checkStartupLayoutReadOnly } from "./auth/SecretStoreAdmission.ts";
import { acquireLayoutLock } from "./auth/SecretStoreLock.ts";
import { runFixtureTransition } from "./auth/secretStoreConversion.testkit.ts";
import { acquireIsolatedHomeFixture } from "./auth/secretStoreIsolation.testkit.ts";
import { hostShellWord } from "./cli/invocation.ts";
import { serviceMaintenanceLines } from "./cli/service.ts";
import { acquireServiceSelectionLock } from "./cloud/serviceSelectionLock.ts";
import { publishServiceUpdateFence, serviceUpdateFencePath } from "./cloud/serviceUpdateFence.ts";
import * as ProcessRunner from "./processRunner.ts";

import {
  make as makeBootService,
  renderBootServicePlist,
  renderBootServiceTask,
  renderBootServiceUnit,
} from "./cloud/bootService.ts";
import {
  databaseBackupBlocker,
  Launcher,
  main,
  readPendingServiceUpdateState,
  readServiceEnvironment,
  type BackupSpaceProbe,
  readServiceState,
  readServiceLauncherParkReason,
  registerServiceTask,
  serviceLauncherIsRunning,
  serviceLauncherIsServing,
  serviceLauncherLockPath,
  serviceServingLockPath,
  stateDirOwned,
  writeServiceState,
} from "./serviceLauncher.ts";
import {
  compareExactServiceVersions,
  decodeServiceState,
  isExactServiceVersion,
  decodeServiceUnit,
  disabledServiceTask,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./cloud/serviceProtocol.ts";
import * as ServiceProtocol from "./cloud/serviceProtocol.ts";

const spawnedChildren = vi.hoisted((): Array<NodeChildProcess.ChildProcess> => []);
const spawnHook = vi.hoisted(() => ({
  current: undefined as ((child: NodeChildProcess.ChildProcess) => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return { ...actual };
});
vi.mock("node:timers/promises", { spy: true });
vi.mock("./cloud/serviceProtocol.ts", { spy: true });

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args);
    spawnedChildren.push(child);
    spawnHook.current?.(child);
    return child;
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

const selectionContention = vi.hoisted(() => ({ current: (_destination: string) => {} }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFS>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      try {
        actual.renameSync(...args);
      } catch (cause) {
        selectionContention.current(String(args[1]));
        throw cause;
      }
    },
  };
});

const watchSelectionContention = (statePath: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const contended = Promise.withResolvers<void>();
      selectionContention.current = (destination) => {
        if (destination === `${statePath}.selection-lock`) contended.resolve();
      };
      return { contended: contended.promise };
    }),
    () =>
      Effect.sync(() => {
        selectionContention.current = () => {};
      }),
  );

const writeSparseFile = (filePath: string, size: number) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, "");
    yield* fileSystem.truncate(filePath, size);
  });

it("accepts only exact semantic versions", () => {
  for (const version of ["0.0.0", "1.2.3", "1.2.3-alpha.1", "1.2.3-0", "1.2.3+001"]) {
    assert.isTrue(isExactServiceVersion(version), version);
  }
  for (const version of ["latest", "01.2.3", "1.2.3-01", "1.2.3-alpha..1", "1.2.3+."]) {
    assert.isFalse(isExactServiceVersion(version), version);
  }
});

it("orders exact semantic versions without treating build metadata as precedence", () => {
  assert.equal(compareExactServiceVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareExactServiceVersions("1.2.4", "1.2.3"), 1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.1", "2.0.0-alpha.2"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.2", "2.0.0-alpha.beta"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha-beta", "2.0.0-alpha-alpha"), 1);
  assert.equal(compareExactServiceVersions("2.0.0", "2.0.0-rc.1"), 1);
  assert.equal(compareExactServiceVersions("2.0.0+one", "2.0.0+two"), 0);
});

it("rejects contradictory service state", () => {
  for (const previousVersion of ["../1.0.0", "latest", 123, null]) {
    assert.isUndefined(
      decodeServiceState({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        previousVersion,
      }),
    );
  }
  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "0.0.31",
      update: {
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.32",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-3",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        status: "pending",
      },
    }),
  );

  assert.isUndefined(
    decodeServiceState({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-2",
        fromVersion: "1.0.0",
        targetVersion: "0.9.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      },
    }),
  );
});

const unitPlan = (root: string, version: string) => ({
  program: [`${root}/runtime/versions/${version}/t3`, "__service-launcher"],
  baseDir: root,
  logPath: `${root}/logs/boot-service.log`,
  unitPath: `${root}/unit/t3code.service`,
});

const writeFakeRuntime = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  versionDir: string,
  childSource: string,
  preflightSource = "",
  readVersions?: ReadonlyArray<number>,
  secretStoreGuard = readVersions?.includes(2) ? 2 : 1,
) =>
  Effect.gen(function* () {
    const entryPath = path.join(versionDir, "t3");
    yield* fs.makeDirectory(versionDir, { recursive: true });
    yield* fs.writeFileString(
      entryPath,
      `#!${process.execPath}
const serviceProbeCommand = process.argv[2];
const readVersions = ${JSON.stringify(readVersions ?? null)};
if (serviceProbeCommand === "secrets-store") {
  if (readVersions === null) process.exit(1);
  console.log(JSON.stringify({ secretStoreReadVersions: readVersions }));
  process.exit(0);
}
if (serviceProbeCommand === "__service-launcher") {
  console.log(JSON.stringify({ secretStoreGuard: ${secretStoreGuard}, executablePath: __filename }));
  process.exit(0);
}
if (serviceProbeCommand === "__service-preflight") {
  if (readVersions === null && process.argv.includes("--state-dir")) process.exit(2);
  ${preflightSource}
  console.log(JSON.stringify({
    status: "ready",
    version: ${JSON.stringify(path.basename(versionDir))},
    launcherProtocol: Number(process.argv[process.argv.indexOf("--launcher-protocol") + 1]),
  }));
  process.exit(0);
}
${childSource}`,
    );
    yield* fs.chmod(entryPath, 0o755);
    yield* fs.writeFileString(
      path.join(versionDir, ".install-complete"),
      `${path.basename(versionDir)}\n`,
    );
    return entryPath;
  });

const runLauncher = async (root: string) => {
  vi.stubEnv("T3CODE_HOME", root);
  try {
    await main();
  } finally {
    vi.unstubAllEnvs();
  }
};

const parkLauncher = (baseDir: string, reason: string, onPark = Effect.void) =>
  Effect.scoped(
    Effect.gen(function* () {
      const parked = Promise.withResolvers<string>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Parking without changing the database"))
              parked.resolve(String(chunk));
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const launcher = new Launcher(baseDir, undefined);
      const running = launcher.run();
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      const log = yield* Effect.promise(() => Promise.race([parked.promise, running]));
      assert.equal(yield* Effect.promise(() => readServiceLauncherParkReason(baseDir)), reason);
      yield* onPark;
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      return log ?? "";
    }),
  );

it.effect.each(["selection-locked", "service-serving-unproved"] as const)(
  "parks active startup for %s without spawning",
  (reason) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* acquireIsolatedHomeFixture("t3-active-park-", {
        createStateDir: true,
      });
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      if (reason === "selection-locked") {
        yield* fs.writeFileString(statePath + ".selection-lock", "unreadable lock");
      }
      const serving =
        reason === "service-serving-unproved"
          ? new NodeSqlite.DatabaseSync(serviceServingLockPath(baseDir))
          : undefined;
      yield* Effect.addFinalizer(() => Effect.sync(() => serving?.close()));
      serving?.exec("BEGIN EXCLUSIVE;");
      const childrenBefore = spawnedChildren.length;
      const log = yield* parkLauncher(baseDir, reason);
      assert.include(log, baseDir);
      assert.include(log, reason);
      assert.notInclude(log, "secret-store admission");
      assert.equal(spawnedChildren.length, childrenBefore);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["active", "pending"] as const)(
  "reports an unreadable physical fence during %s startup and abandon-update",
  (selection) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, stateDir } = yield* acquireIsolatedHomeFixture("t3-corrupt-fence-", {
        createStateDir: true,
      });
      const database = path.join(stateDir, "statev2.sqlite");
      const fence = path.join(stateDir, ".service-update-pending");
      yield* fs.writeFileString(database, "live image");
      yield* fs.writeFileString(fence, "{bad-json");
      yield* Effect.promise(() =>
        writeServiceState(path.join(baseDir, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          ...(selection === "active"
            ? {}
            : {
                update: {
                  status: "pending" as const,
                  id: "pending",
                  dbPath: database,
                  fromVersion: "1.0.0",
                  targetVersion: "1.1.0",
                },
              }),
        }),
      );
      const checkAbandon = Effect.gen(function* () {
        const result = yield* Effect.tryPromise({
          try: () => Launcher.abandonStoppedUpdate(baseDir),
          catch: (cause) => String(cause),
        }).pipe(Effect.flip);
        assert.include(result, "Could not read the service update fence");
        assert.include(result, fence);
      });

      const log = yield* parkLauncher(
        baseDir,
        "update-fence-unreadable",
        checkAbandon.pipe(Effect.orDie),
      );
      yield* checkAbandon;
      assert.include(log, fence);
      assert.include(log, baseDir);
      assert.equal(yield* fs.readFileString(database), "live image");
      assert.equal(yield* fs.readFileString(fence), "{bad-json");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the deferred restart marker when the proved runtime fails to spawn", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* acquireIsolatedHomeFixture("t3-restart-spawn-", {
      createStateDir: true,
    });
    const runtime = path.join(baseDir, "runtime");
    const version = "1.0.0";
    yield* writeFakeRuntime(fs, path, path.join(runtime, "versions", version), "process.exit(79);");
    yield* Effect.promise(() =>
      writeServiceState(path.join(runtime, "service-state.json"), {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: version,
      }),
    );
    const marker = path.join(runtime, SERVICE_RESTART_PENDING_FILE);
    yield* fs.writeFileString(marker, `${version}\n`);
    const spawn = NodeChildProcess.spawn;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(NodeChildProcess, "spawn").mockImplementation((...args) => {
          return spawn(path.join(runtime, "missing-runtime"), args[1], args[2]);
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );

    yield* parkLauncher(baseDir, "active-start-failed");
    assert.equal(yield* fs.readFileString(marker), `${version}\n`);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps answering the active child after it sends unexpected prepared noise", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* acquireIsolatedHomeFixture("t3-active-prepared-", {
      createStateDir: true,
    });
    const { baseDir, stateDir } = fixture;
    const statePath = path.join(baseDir, "runtime", "service-state.json");
    yield* writeFakeRuntime(
      fs,
      path,
      path.join(baseDir, "runtime", "versions", "1.0.0"),
      `
process.on("message", (value) => {
  if (value.type === "update-rejected") process.send("still-answering");
});
process.send({ type: "prepared", updateId: "unrelated" });
process.send({ type: "request-update", targetVersion: "1.0.0", dbPath: ${JSON.stringify(path.join(stateDir, "statev2.sqlite"))} });
`,
    );
    const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" } as const;
    yield* Effect.promise(() => writeServiceState(statePath, state));
    const answered = Promise.withResolvers<void>();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        spawnHook.current = (child) =>
          child.on("message", (message) => {
            if (message === "still-answering") answered.resolve();
          });
      }),
      () =>
        Effect.sync(() => {
          spawnHook.current = undefined;
        }),
    );
    const launcher = new Launcher(baseDir, state, { environment: fixture.childEnv() });
    const running = launcher.run();
    yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
    yield* Effect.promise(() => Promise.race([answered.promise, running]));
    assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("aborts launcher lock contention on Stop", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* acquireIsolatedHomeFixture("t3-stop-launcher-lock-", {
      createStateDir: true,
    });
    yield* fs.makeDirectory(path.join(baseDir, "runtime"));
    const lock = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(serviceLauncherLockPath(baseDir))),
      (db) => Effect.sync(() => db.close()),
    );
    lock.exec("BEGIN EXCLUSIVE;");
    const activity = Promise.withResolvers<AbortSignal | undefined>();
    const releaseDelay = Promise.withResolvers<void>();
    const timer = globalThis.setTimeout;
    const { setTimeout: delay } = yield* Effect.promise(() =>
      vi.importActual<typeof NodeTimersPromises>("node:timers/promises"),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() => [
        vi.spyOn(globalThis, "setTimeout").mockImplementation((...args) => {
          // @effect-diagnostics-next-line globalTimers:off -- Leave other timers untouched while intercepting the launcher retry.
          if (args[1] !== 500) return timer(...args);
          activity.resolve(undefined);
          void releaseDelay.promise.then(() => args[0]());
          return {} as NodeJS.Timeout;
        }),
        vi.spyOn(NodeTimersPromises, "setTimeout").mockImplementation((ms, value, options) => {
          if (ms === 500) activity.resolve(options?.signal ?? undefined);
          return delay(ms, value, options);
        }),
      ]),
      (spies) =>
        Effect.sync(() => {
          for (const spy of spies) spy.mockRestore();
        }),
    );
    const launcher = new Launcher(baseDir, undefined);
    const running = launcher.run();
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        releaseDelay.resolve();
        await launcher.stop("SIGTERM");
        await running;
      }),
    );
    const signal = yield* Effect.promise(() => activity.promise);
    const stopping = launcher.stop("SIGTERM");
    releaseDelay.resolve();
    assert.isTrue(signal?.aborted === true);
    yield* Effect.promise(() => stopping);
    yield* Effect.promise(() => running);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("treats a corrupt park marker as parked only while the launcher is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* acquireIsolatedHomeFixture("t3-corrupt-park-", {
      createStateDir: true,
    });
    const runtime = path.join(baseDir, "runtime");
    yield* fs.makeDirectory(runtime);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(serviceLauncherLockPath(baseDir))),
          (db) => Effect.sync(() => db.close()),
        );
        owner.exec("BEGIN EXCLUSIVE;");
        assert.isUndefined(yield* Effect.promise(() => readServiceLauncherParkReason(baseDir)));
        yield* fs.makeDirectory(path.join(runtime, ".service-maintenance-parked"));
        assert.equal(
          yield* Effect.promise(() => readServiceLauncherParkReason(baseDir)),
          "maintenance-parked",
        );
      }),
    );
    assert.isUndefined(yield* Effect.promise(() => readServiceLauncherParkReason(baseDir)));
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect.each(["missing", "unreadable", "removed from a sealed home"] as const)(
  "abandon-update identifies a fence when the service selection is %s",
  (selection) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, stateDir } = yield* acquireIsolatedHomeFixture("t3-orphaned-fence-", {
        createStateDir: true,
      });
      const fence = path.join(stateDir, ".service-update-pending");
      const contents = JSON.stringify({ launcherBaseDir: baseDir, updateId: "pending" });
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      if (selection === "unreadable") {
        yield* fs.makeDirectory(path.dirname(statePath));
        yield* fs.writeFileString(statePath, "{bad-json");
      } else if (selection === "removed from a sealed home") {
        yield* fs.makeDirectory(path.join(stateDir, "secrets"), { mode: 0o700 });
        yield* Effect.promise(async () => {
          const lease = acquireLayoutLock(stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          try {
            await runFixtureTransition({ baseDir, stateDir, command: "upgrade", lease });
          } finally {
            lease.release();
          }
          await writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "pending",
              status: "pending",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: path.join(stateDir, "statev2.sqlite"),
            },
          });
        });
        yield* fs.rename(statePath, `${statePath}.saved`);
      }
      yield* fs.writeFileString(fence, contents);

      const failure = yield* Effect.tryPromise({
        try: () => Launcher.abandonStoppedUpdate(baseDir),
        catch: (cause) => String(cause),
      }).pipe(Effect.flip);
      expect.soft(failure).toContain(`Recover the service selection at ${statePath}`);
      expect.soft(failure).toContain(fence);
      expect.soft(failure).toContain("releases the database");
      expect.soft(failure).toContain("cannot safely roll back");
      expect.soft(failure).not.toContain("no update is recorded as pending for it");
      assert.equal(yield* fs.readFileString(fence), contents);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { snapshot: "unproved", live: "ready", flagRefusal: "live-database-compatible" },
  { snapshot: "unproved", live: "blocked", flagRefusal: undefined },
  { snapshot: "different-image", live: "ready", flagRefusal: "database-image-changed" },
  { snapshot: "different-image", live: "missing-runtime", flagRefusal: "database-image-changed" },
  { snapshot: "absent", live: "ready", flagRefusal: "snapshot-not-eligible" },
  { snapshot: "absent", live: "ready", flagRefusal: "snapshot-not-eligible", archive: true },
  { snapshot: "missing", live: "ready", flagRefusal: "live-database-compatible" },
  { snapshot: "irregular", live: "ready", flagRefusal: "live-database-compatible" },
] as const)(
  "abandon-update with a $snapshot snapshot and $live live preflight (archive: $archive)",
  ({ snapshot, live, flagRefusal, ...options }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, stateDir } = yield* acquireIsolatedHomeFixture("t3-abandon-update-", {
        createStateDir: true,
      });
      const dbPath = path.join(stateDir, "statev2.sqlite");
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const snapshotDir = path.join(baseDir, "runtime", "db-backup", "pending");
      const snapshotPath = path.join(snapshotDir, "database");
      const fence = path.join(stateDir, ".service-update-pending");
      if (snapshot !== "absent") yield* fs.makeDirectory(snapshotDir, { recursive: true });
      yield* fs.writeFileString(dbPath, "unrelated live image");
      const archivedJournal = path.join(baseDir, "archive", "environment-restore-journal.json");
      if ("archive" in options) {
        const archivedDb = path.join(baseDir, "archive", "state.sqlite");
        yield* fs.makeDirectory(path.dirname(archivedDb));
        yield* fs.writeFileString(archivedDb, "archived V1 database");
        yield* fs.symlink(archivedDb, path.join(stateDir, "state.sqlite"));
        yield* fs.writeFileString(archivedJournal, '{"version":1}\n', { mode: 0o600 });
      }
      if (snapshot === "irregular") yield* fs.makeDirectory(snapshotPath);
      else if (snapshot !== "missing" && snapshot !== "absent")
        yield* fs.writeFileString(snapshotPath, "previous image");
      if (snapshot === "different-image") {
        yield* fs.writeFileString(dbPath + ".image-id", "05261566-92f7-405b-ad66-4207a3541497\n");
      }
      if (live !== "missing-runtime") {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", "1.0.0"),
          "process.exit(79);",
          live === "blocked"
            ? `if (require("node:fs").readFileSync(process.argv[process.argv.indexOf("--database-path") + 1], "utf8") !== "previous image") process.exit(1);`
            : "",
        );
      }
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "pending",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const abandon = (acceptUnprovedSnapshot: boolean) =>
        Effect.promise(() =>
          Launcher.abandonStoppedUpdate(baseDir, { acceptUnprovedSnapshot }).then(
            (outcome) => ({ outcome }),
            (cause: unknown) => ({
              reason: cause instanceof Error ? cause.message : String(cause),
            }),
          ),
        );
      if (snapshot === "unproved") {
        yield* parkLauncher(baseDir, "snapshot-unproved");
        assert.equal(yield* fs.readFileString(dbPath), "unrelated live image");
        const state = yield* Effect.promise(() => readPendingServiceUpdateState(baseDir));
        assert.equal(
          state !== undefined && "acceptUnprovedSnapshot" in state && state.acceptUnprovedSnapshot,
          live === "blocked",
        );
      }

      const useAssertion = snapshot === "unproved" && live === "blocked";
      if (useAssertion) {
        const refused = yield* abandon(false);
        assert.include("reason" in refused ? refused.reason : "", "--accept-unproved-snapshot");
      } else {
        const refused = yield* abandon(true);
        if (!("reason" in refused)) assert.fail("The snapshot assertion should have been refused.");
        assert.include(refused.reason, `The update could not be abandoned (${flagRefusal}).`);
        assert.notInclude(refused.reason, "--accept-unproved-snapshot");
      }
      assert.equal(yield* fs.readFileString(dbPath), "unrelated live image");
      assert.equal(
        (yield* Effect.promise(() => readServiceState(statePath))).update?.status,
        "pending",
      );

      const result = yield* abandon(useAssertion);
      const abandoned = live !== "missing-runtime";
      if (abandoned) assert.deepEqual(result, { outcome: "abandoned" });
      else assert.include("reason" in result ? result.reason : "", "fallback-preflight-blocked");
      if (snapshot === "missing" || snapshot === "absent")
        assert.isFalse(yield* fs.exists(snapshotPath));
      else if (snapshot === "irregular")
        assert.equal((yield* fs.stat(snapshotPath)).type, "Directory");
      else assert.equal(yield* fs.readFileString(snapshotPath), "previous image");
      assert.equal(
        yield* fs.readFileString(dbPath),
        useAssertion ? "previous image" : "unrelated live image",
      );
      assert.equal(yield* fs.exists(fence), !abandoned);
      const selected = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(selected.update?.status, abandoned ? "failed" : "pending");
      if (abandoned) assert.propertyVal(selected.update, "reason", "update-abandoned");
      if ("archive" in options) {
        assert.equal(yield* fs.readFileString(archivedJournal), '{"version":1}\n');
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["missing", "replacement"] as const)(
  "does not write on abandon when the matching fence and restore journal follow the V2 link to V1 (%s V2)",
  (destination) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, stateDir, fixtureRoot } = yield* acquireIsolatedHomeFixture(
        "t3-abandon-moved-db-",
        { createStateDir: true },
      );
      const archive = path.join(fixtureRoot, "archive");
      const originalDb = path.join(archive, "original.sqlite");
      const v2 = path.join(stateDir, "statev2.sqlite");
      const journal = path.join(archive, "environment-restore-journal.json");
      const fence = serviceUpdateFencePath(archive);
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      yield* fs.makeDirectory(archive);
      yield* fs.writeFileString(journal, '{"version":1}\n', { mode: 0o600 });
      yield* Effect.sync(() => {
        using db = new NodeSqlite.DatabaseSync(originalDb);
        db.exec("CREATE TABLE fixture (value INTEGER); INSERT INTO fixture VALUES (17)");
      });
      yield* fs.symlink(originalDb, v2);
      yield* writeFakeRuntime(fs, path, path.join(baseDir, "runtime", "versions", "1.0.0"), "");
      yield* Effect.promise(async () => {
        await publishServiceUpdateFence(
          archive,
          { launcherBaseDir: baseDir, updateId: "pending" },
          () => {},
        );
        await writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "pending",
            status: "pending",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: v2,
          },
        });
      });
      yield* fs.rename(v2, path.join(stateDir, "state.sqlite"));
      if (destination === "replacement") {
        yield* Effect.sync(() => {
          using db = new NodeSqlite.DatabaseSync(v2);
          db.exec("CREATE TABLE fixture (value INTEGER); INSERT INTO fixture VALUES (71)");
        });
      }
      const files = [statePath, fence, journal, originalDb];
      if (destination === "replacement") files.push(v2);
      const before = yield* Effect.forEach(files, fs.readFile);
      const entriesBefore = (yield* fs.readDirectory(fixtureRoot, { recursive: true })).toSorted();

      const result = yield* Effect.tryPromise({
        try: () => Launcher.abandonStoppedUpdate(baseDir),
        catch: (cause) => String(cause),
      }).pipe(Effect.result);

      expect.soft(result).toMatchObject({
        _tag: "Failure",
        failure: expect.stringContaining("unfinished backup restore"),
      });
      expect.soft(yield* fs.exists(serviceUpdateFencePath(stateDir))).toBe(false);
      expect.soft(yield* Effect.forEach(files, fs.readFile)).toEqual(before);
      expect((yield* fs.readDirectory(fixtureRoot, { recursive: true })).toSorted()).toEqual(
        entriesBefore,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  "truncated",
  "main-before-wal",
  "missing-empty-marker",
  "missing-identity-marker",
] as const)("finishes the same unproved restore after a crash (%s)", (crash) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir, stateDir } = yield* acquireIsolatedHomeFixture("t3-interrupted-unproved-", {
      createStateDir: true,
    });
    const dbPath = path.join(stateDir, "statev2.sqlite");
    const statePath = path.join(baseDir, "runtime", "service-state.json");
    const snapshotDir = path.join(baseDir, "runtime", "db-backup", "recover");
    const snapshot = path.join(snapshotDir, "database");
    const marker = path.join(snapshotDir, ".restore-pending");
    const fence = path.join(stateDir, ".service-update-pending");
    const probeLog = path.join(baseDir, "probed-databases");
    const image = "11111111-1111-4111-8111-111111111111";
    const markerContents = crash === "missing-empty-marker" ? "" : `${image}\n`;
    const withWal = crash === "main-before-wal";
    yield* fs.makeDirectory(snapshotDir, { recursive: true });
    yield* Effect.sync(() => {
      const source = withWal ? path.join(baseDir, "source.sqlite") : snapshot;
      using writer = new NodeSqlite.DatabaseSync(source);
      if (withWal) writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      writer.exec("CREATE TABLE canary (value TEXT); INSERT INTO canary VALUES ('original');");
      if (!withWal) return;
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      writer.exec("INSERT INTO canary VALUES ('committed in WAL');");
      NodeFS.copyFileSync(source, snapshot);
      NodeFS.copyFileSync(source + "-wal", snapshot + "-wal");
      NodeFS.copyFileSync(snapshot, dbPath);
      NodeFS.writeFileSync(dbPath + "-wal", "stale trial WAL");
      NodeFS.writeFileSync(dbPath + "-shm", "stale trial SHM");
    });
    if (crash === "truncated") yield* fs.writeFileString(dbPath, "");
    yield* fs.writeFileString(marker, markerContents);
    if (markerContents !== "") yield* fs.writeFileString(dbPath + ".image-id", markerContents);
    yield* fs.writeFileString(
      fence,
      JSON.stringify({ launcherBaseDir: baseDir, updateId: "recover" }),
    );
    yield* writeFakeRuntime(
      fs,
      path,
      path.join(baseDir, "runtime", "versions", "1.0.0"),
      "process.exit(79);",
      `require("node:fs").appendFileSync(${JSON.stringify(probeLog)}, process.argv[process.argv.indexOf("--database-path") + 1] + "\\n");`,
    );
    const pending = {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        status: "pending",
        id: "recover",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath,
      },
    } as const;
    yield* Effect.promise(() => writeServiceState(statePath, pending));

    const abandon = (acceptUnprovedSnapshot: boolean) =>
      Effect.tryPromise({
        try: () => Launcher.abandonStoppedUpdate(baseDir, { acceptUnprovedSnapshot }),
        catch: (cause) => String(cause),
      });
    const log = yield* parkLauncher(baseDir, "snapshot-unproved");
    const plain = yield* abandon(false).pipe(Effect.result);
    assert.include(log, "--accept-unproved-snapshot");
    assert.deepInclude(yield* Effect.promise(() => readPendingServiceUpdateState(baseDir)), {
      kind: "rollback_pending",
      acceptUnprovedSnapshot: true,
    });
    if (plain._tag === "Success") assert.fail("Plain abandon selected a partial restore.");
    assert.include(plain.failure, "--accept-unproved-snapshot");
    assert.notInclude(plain.failure, "without the flag");
    assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
    assert.equal(yield* fs.readFileString(marker), markerContents);
    assert.isTrue(yield* fs.exists(fence));
    if (crash === "truncated") assert.equal(yield* fs.readFileString(dbPath), "");
    else if (withWal) assert.equal(yield* fs.readFileString(dbPath + "-wal"), "stale trial WAL");
    else assert.isFalse(yield* fs.exists(dbPath));

    assert.equal(yield* abandon(true), "abandoned");
    assert.isFalse(yield* fs.exists(fence));
    assert.isFalse(yield* fs.exists(dbPath + "-shm"));
    assert.deepEqual((yield* fs.readFileString(probeLog)).trim().split("\n"), [
      snapshot,
      snapshot,
      snapshot,
    ]);
    yield* Effect.sync(() => {
      using restored = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      assert.deepEqual(
        restored
          .prepare("SELECT value FROM canary ORDER BY rowid")
          .all()
          .map((row) => row.value),
        withWal ? ["original", "committed in WAL"] : ["original"],
      );
    });
    assert.deepInclude(
      (yield* Effect.promise(() => readServiceState(statePath))).update as object,
      {
        status: "failed",
        reason: "update-abandoned",
      },
    );
    assert.isTrue(yield* fs.exists(snapshot));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const fakeServiceUnit = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  version: string,
  render = renderBootServiceUnit,
) =>
  Effect.gen(function* () {
    const plan = unitPlan(root, version);
    yield* fs.makeDirectory(path.dirname(plan.unitPath), { recursive: true });
    const contents = render(plan);
    yield* fs.writeFileString(plan.unitPath, contents);
    const unit = {
      path: plan.unitPath,
      reloads: 0,
      loadedContents: contents,
      failReload: false,
      reload: async () => {
        assert.isFalse(NodeFS.existsSync(`${plan.unitPath}.selection-lock`));
        assert.isFalse(
          NodeFS.existsSync(path.join(root, "runtime", "service-state.json.selection-lock")),
        );
        unit.reloads += 1;
        if (unit.failReload) throw new Error("daemon-reload failed");
        unit.loadedContents = await NodeFSP.readFile(unit.path, "utf8");
      },
    };
    return unit;
  });

it.layer(NodeServices.layer)("service state persistence", (it) => {
  it.effect.each([
    "startup",
    "log write fails",
    "home probe error",
    "database probe error",
    "pending update",
    "update handoff",
    "trial exit",
    "failed trial start",
    "stop",
  ] as const)("waits for disk recovery during %s without losing the update lifecycle", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-disk-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      let backupPath = path.join(root, "runtime", "db-backup", "disk-update");
      const pending = {
        id: "disk-update",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: databasePath,
        status: "pending" as const,
      };
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
const fs = require("node:fs");
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  if (context.childVersion !== context.update.targetVersion) throw new Error("wrong trial version");
  if (fs.readFileSync(${JSON.stringify(path.dirname(backupPath))} + "/" + context.update.id + "/database", "utf8") !== "before trial") {
    throw new Error("missing original backup");
  }
  if (${JSON.stringify(scenario)} === "trial exit") {
    fs.writeFileSync(context.update.dbPath, "migrated");
    process.on("message", () => process.exit(1));
    process.send("migrated");
  } else {
    process.send({ type: "prepared", updateId: context.update.id });
    process.on("message", (message) => {
      if (message.type === "committed") process.send("ready");
    });
  }
} else if (${JSON.stringify(scenario)} === "update handoff" && context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-accepted") process.send("exiting");
    if (message === "exit") process.exit(0);
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
} else {
  process.send("ready");
}
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          ...([
            "startup",
            "log write fails",
            "home probe error",
            "database probe error",
            "update handoff",
            "stop",
          ].includes(scenario)
            ? {}
            : { update: pending }),
        }),
      );
      let low = [
        "startup",
        "log write fails",
        "home probe error",
        "database probe error",
        "pending update",
        "stop",
      ].includes(scenario);
      let recovered = false;
      const blocked = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      const probing = Promise.withResolvers<void>();
      const capacityResult = Promise.withResolvers<void>();
      const actualStatfs = NodeFSP.statfs;
      const stats = yield* Effect.promise(() => actualStatfs(root));
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
          const capacity = vi.spyOn(NodeFSP, "statfs").mockImplementation(async (directory) => {
            if (scenario === "stop" && directory === root) {
              probing.resolve();
              await capacityResult.promise;
            }
            if (
              (scenario === "home probe error" && directory === root) ||
              (scenario === "database probe error" && directory === path.dirname(databasePath))
            ) {
              throw new Error("statfs unavailable");
            }
            if (scenario === "failed trial start" && !recovered && NodeFS.existsSync(backupPath))
              low = true;
            return { ...stats, bavail: low ? 0 : 1024 ** 4, bsize: 1 };
          });
          const log = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Waiting for free space")) {
              blocked.resolve();
              if (scenario === "log write fails") {
                throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
              }
            }
            return true;
          });
          spawnHook.current = (child) =>
            child.on("message", (message) => {
              if (message === "ready") ready.resolve();
              if (message === "migrated" || message === "exiting") {
                low = true;
                child.send("exit");
              }
            });
          return { capacity, log };
        }),
        ({ capacity, log }) =>
          Effect.sync(() => {
            capacity.mockRestore();
            log.mockRestore();
            spawnHook.current = undefined;
            vi.useRealTimers();
          }),
      );
      const beforeSpawns = spawnedChildren.length;
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      if (scenario === "stop") {
        yield* Effect.promise(() => probing.promise);
        const stopping = launcher.stop("SIGTERM");
        capacityResult.resolve();
        yield* Effect.promise(() => stopping);
        yield* Effect.promise(() => running);
        assert.equal(spawnedChildren.length, beforeSpawns);
        assert.equal(vi.getTimerCount(), 0);
        return;
      }
      yield* Effect.promise(() => Promise.race([blocked.promise, ready.promise, running]));
      assert.equal(
        spawnedChildren.length - beforeSpawns,
        ["trial exit", "update handoff"].includes(scenario) ? 1 : 0,
      );
      if (scenario === "update handoff") {
        const state = yield* Effect.promise(() => readServiceState(statePath));
        backupPath = path.join(root, "runtime", "db-backup", state.update!.id);
      }
      assert.equal(
        yield* fs.exists(backupPath),
        scenario === "trial exit" || scenario === "failed trial start",
      );
      if (scenario === "trial exit")
        assert.equal(yield* fs.readFileString(databasePath), "migrated");
      if (scenario === "failed trial start") {
        yield* fs.remove(path.join(root, "runtime", "versions", "1.1.0"), { recursive: true });
      }
      low = false;
      recovered = true;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      yield* Effect.promise(() => Promise.race([ready.promise, running]));
      // Stopping drains the queue, including the backup drop that follows the "committed" reply.
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(
        state.activeVersion,
        ["pending update", "update handoff"].includes(scenario) ? "1.1.0" : "1.0.0",
      );
      assert.equal(
        state.update?.status,
        {
          startup: undefined,
          "log write fails": undefined,
          "home probe error": undefined,
          "database probe error": undefined,
          "pending update": "committed",
          "update handoff": "committed",
          "trial exit": "rolled-back",
          "failed trial start": "failed",
        }[scenario],
      );
      assert.equal(yield* fs.readFileString(databasePath), "before trial");
      assert.isFalse(yield* fs.exists(backupPath));
    }),
  );

  it.effect(
    "loads optional service.env literally without changing inherited or managed variables",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-env-" });
        const inherited = Object.freeze({
          PATH: "inherited-path",
          T3CODE_HOME: root,
          T3_BOOT_SERVICE_UNIT: "managed-unit",
          T3_SERVICE_LAUNCHER_CONTEXT: "managed-context",
          T3CODE_PORT: "ambient",
        });
        assert.deepEqual(
          yield* Effect.promise(() => readServiceEnvironment(root, inherited)),
          inherited,
        );
        yield* fs.writeFileString(
          path.join(root, SERVICE_ENV_FILE),
          [
            "# service configuration",
            "export T3CODE_PORT=1234 # inline comment",
            'T3CODE_TOKEN="literal $HOME ${USER} $(whoami) # token"',
            'MULTILINE="first\nsecond"',
            "EMPTY=",
            "PATH=/bad",
            "Path=/bad",
            "T3CODE_HOME=/bad",
            "t3code_home=/bad",
            "T3_BOOT_SERVICE_UNIT=bad",
            "t3_boot_service_unit=bad",
            "T3_SERVICE_LAUNCHER_CONTEXT=bad",
            "t3_service_launcher_context=bad",
            "KL42CODE_LAN=false",
            "KL42CODE_HOME=/bad",
          ].join("\n"),
        );
        assert.deepEqual(yield* Effect.promise(() => readServiceEnvironment(root, inherited)), {
          ...inherited,
          T3CODE_PORT: "1234",
          T3CODE_TOKEN: "literal $HOME ${USER} $(whoami) # token",
          MULTILINE: "first\nsecond",
          EMPTY: "",
          T3CODE_LAN: "false",
        });
      }),
  );

  it.effect("registers its task again without enabling one the CLI disabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-task-" });
      const unitPath = path.join(root, "t3code-task.xml");
      const unit = renderBootServiceTask(unitPlan(root, "1.1.0"), {
        userId: "PC\\theo",
        homeDir: "C:\\Users\\theo",
        conhostPath: "conhost.exe",
      });
      yield* fs.writeFileString(unitPath, unit);
      // Task Scheduler's copy: `t3 doctor` disabled it to keep the service stopped.
      let task = disabledServiceTask(unit.replace("1.1.0", "1.0.0"));
      const schtasks = async (...args: ReadonlyArray<string>) => {
        if (args[0] === "/Create") task = decodeServiceUnit(await NodeFSP.readFile(args[2] ?? ""));
        return { stdout: task };
      };

      yield* Effect.promise(() => registerServiceTask(unitPath, "t3code-PC-theo", schtasks));
      assert.equal(task, disabledServiceTask(unit));
      assert.deepEqual(yield* fs.readDirectory(root), ["t3code-task.xml"]);

      task = unit.replace("1.1.0", "1.0.0");
      yield* Effect.promise(() => registerServiceTask(unitPath, "t3code-PC-theo", schtasks));
      assert.equal(task, unit);
    }),
  );

  it.effect("finds its unit through the manager's environment, not service.env", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-unit-" });
      const home = path.join(root, "home");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const render = (version: string) =>
        renderBootServicePlist(unitPlan(root, version), { homeDir: home, environmentPath: "" });
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(unitPath, render("1.0.0"));
      // The server may run with another HOME; the launch agent still lives in the manager's.
      yield* fs.writeFileString(path.join(root, SERVICE_ENV_FILE), "HOME=/elsewhere\n");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(root, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            status: "committed",
          },
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.equal(yield* fs.readFileString(unitPath), render("1.1.0"));
    }),
  );

  it.effect(
    "repoints the systemd unit the manager loads when environment.d moves XDG_CONFIG_HOME",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-xdg-" });
        const home = path.join(root, "home");
        const managerUnitDir = path.join(home, ".config", "systemd", "user");
        const unitPath = path.join(managerUnitDir, "t3code.service");
        const render = (version: string) =>
          renderBootServiceUnit({ ...unitPlan(root, version), unitPath });
        yield* fs.makeDirectory(managerUnitDir, { recursive: true });
        yield* fs.writeFileString(unitPath, render("1.0.0"));
        // Fake manager: busctl reports the unit search path, systemctl reloads.
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        const unitPathJson = JSON.stringify({
          type: "as",
          data: [`${managerUnitDir}.control`, managerUnitDir, "/usr/lib/systemd/user"],
        });
        yield* fs.writeFileString(
          path.join(bin, "busctl"),
          `#!/bin/sh\nprintf '%s\\n' '${unitPathJson}'\n`,
        );
        yield* fs.writeFileString(
          path.join(bin, "systemctl"),
          `#!/bin/sh\necho reload >> '${path.join(root, "reloads")}'\n`,
        );
        yield* fs.chmod(path.join(bin, "busctl"), 0o755);
        yield* fs.chmod(path.join(bin, "systemctl"), 0o755);
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "process.exit(0);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(path.join(root, "runtime", "service-state.json"), {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        vi.stubEnv("PATH", bin);
        vi.stubEnv("HOME", home);
        // environment.d changes what services inherit, not where the manager reads units.
        vi.stubEnv("XDG_CONFIG_HOME", path.join(home, "service-config"));
        vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.service");

        yield* Effect.promise(() =>
          expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
        );

        assert.equal(yield* fs.readFileString(unitPath), render("1.1.0"));
        assert.equal(yield* fs.readFileString(path.join(root, "reloads")), "reload\n");
      }),
  );

  it.effect("keeps the service manager's append log bounded when it starts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-log-" });
      const home = path.join(root, "home");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const plan = unitPlan(root, "1.0.0");
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(
        unitPath,
        renderBootServicePlist(plan, { homeDir: home, environmentPath: "" }),
      );
      const oversized = 64 * 1024 * 1024;
      yield* fs.makeDirectory(path.dirname(plan.logPath), { recursive: true });
      yield* fs.writeFileString(plan.logPath, "");
      yield* fs.truncate(plan.logPath, oversized);
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(root, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      const { size } = yield* fs.stat(plan.logPath);
      expect(Number(size)).toBeLessThan(oversized);
    }),
  );

  it.effect("adopts a legacy install record without rewriting it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-migrate-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const activeVersion = "0.0.43-nightly.20260919.1962+build.1";
      const versionDir = path.join(root, "runtime", "versions", activeVersion);
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      const legacyContents = `{ "protocol": 2, "activeVersion": "${activeVersion}" }`;
      yield* fs.writeFileString(statePath, legacyContents);
      const restartPending = path.join(root, "runtime", ".restart-pending");
      yield* fs.writeFileString(restartPending, `${activeVersion}\n`);

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
      assert.isFalse(yield* fs.exists(restartPending));
      assert.equal(yield* fs.readFileString(statePath), legacyContents);
    }),
  );

  it.effect("starts the runtime in a T3 home whose name ends in a space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
      const root = path.join(parent, "T3 data ");
      const versionDir = path.join(root, "runtime", "versions", "1.0.0");
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      yield* fs.writeFileString(
        path.join(root, "runtime", "service-state.json"),
        JSON.stringify({ protocol: 4, activeVersion: "1.0.0" }),
      );

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
    }),
  );

  it.effect("refuses non-install legacy documents without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-reject-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);\n",
      );
      const legacy = { protocol: 2, activeVersion: "1.0.0" };
      const childCount = spawnedChildren.length;
      for (const contents of [
        JSON.stringify({
          ...legacy,
          update: {
            id: "u",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: "/tmp/state.sqlite",
            status: "pending",
          },
        }),
        JSON.stringify({ ...legacy, update: null }),
        JSON.stringify({ ...legacy, extra: true }),
        JSON.stringify({ ...legacy, protocol: 1 }),
        JSON.stringify({ ...legacy, protocol: 5 }),
        JSON.stringify({ ...legacy, activeVersion: "latest" }),
        "{ invalid JSON",
      ]) {
        yield* fs.writeFileString(statePath, contents);
        yield* parkLauncher(root, "selection-unreadable");
        assert.equal(yield* fs.readFileString(statePath), contents);
        assert.equal(spawnedChildren.length, childCount);
      }
    }),
  );

  it.effect("refuses a legacy state whose runtime is missing without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-layout-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const contents = '{ "protocol": 2, "activeVersion": "1.0.0" }';
      yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
      yield* fs.writeFileString(statePath, contents);
      const childCount = spawnedChildren.length;

      yield* parkLauncher(root, "active-preflight-missing");
      assert.equal(yield* fs.readFileString(statePath), contents);
      assert.equal(spawnedChildren.length, childCount);
    }),
  );

  it.effect("a fresh launcher clears a restart deferred by t3 update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-restart-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const restartPending = path.join(root, "runtime", SERVICE_RESTART_PENDING_FILE);
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const run = () =>
        Effect.gen(function* () {
          const launcher = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
          );
          yield* Effect.promise(() =>
            expect(launcher.run()).rejects.toThrow("Active child exited unexpectedly (0)"),
          );
        });

      yield* fs.writeFileString(restartPending, "1.0.1\n");
      yield* run();
      assert.isTrue(yield* fs.exists(restartPending));

      yield* fs.writeFileString(restartPending, "1.0.0\n");
      yield* run();
      assert.isFalse(yield* fs.exists(restartPending));
    }),
  );

  it.effect.each([
    { unitVersion: "1.0.0", replacement: "an intentional downgrade" },
    { unitVersion: "1.2.0", replacement: "another T3 home" },
  ])(
    "recovers a rolled-back update with unit $unitVersion and preserves $replacement",
    ({ unitVersion, replacement }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-repoint-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "process.exit(0);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-1",
              fromVersion: "1.1.0",
              targetVersion: "1.2.0",
              status: "rolled-back",
            },
          }),
        );
        const unit = yield* fakeServiceUnit(fs, path, root, unitVersion);
        const expected = renderBootServiceUnit(
          unitPlan(root, unitVersion === "1.0.0" ? "1.1.0" : unitVersion),
        );
        const createLauncher = Effect.gen(function* () {
          return new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)), {
            serviceUnit: unit,
          });
        });
        const run = (launcher: Launcher) =>
          Effect.promise(() =>
            expect(launcher.run()).rejects.toThrow("Active child exited unexpectedly (0)"),
          );

        yield* run(yield* createLauncher);
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);

        yield* run(yield* createLauncher);
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);

        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-2",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        const staleLauncher = yield* createLauncher;
        // A local install can replace the selection or service owner without stopping this launcher.
        const selectedRoot =
          replacement === "another T3 home" ? path.join(root, "other-home") : root;
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(selectedRoot, "runtime", "versions", "1.0.0"),
          "process.exit(0);\n",
        );
        const selectedStatePath = path.join(selectedRoot, "runtime", "service-state.json");
        yield* Effect.promise(() =>
          writeServiceState(selectedStatePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        const selectedUnit = renderBootServiceUnit({
          ...unitPlan(selectedRoot, "1.0.0"),
          unitPath: unit.path,
        });
        yield* fs.writeFileString(unit.path, selectedUnit);
        yield* Effect.promise(() => unit.reload());
        const oldHomeState = yield* fs.readFileString(statePath);
        const selectedState = yield* fs.readFileString(selectedStatePath);

        yield* run(staleLauncher);
        assert.equal(yield* fs.readFileString(statePath), oldHomeState);
        assert.equal(yield* fs.readFileString(selectedStatePath), selectedState);
        assert.equal(yield* fs.readFileString(unit.path), selectedUnit, replacement);
        assert.equal(unit.loadedContents, selectedUnit, replacement);
      }),
  );

  it.effect("waits without exiting and restarts once the other owner releases the T3 home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
      yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        [
          `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
          `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
          `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
          'process.send("owner");',
          "setInterval(() => {}, 1_000);",
        ].join("\n"),
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
      otherOwner.exec("BEGIN EXCLUSIVE;");
      const refused = Promise.withResolvers<void>();
      const owned = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("owns this T3 home")) refused.resolve();
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          spawnHook.current = (child) => child.once("message", () => owned.resolve());
        }),
        () =>
          Effect.sync(() => {
            spawnHook.current = undefined;
          }),
      );
      const spawnsBefore = spawnedChildren.length;
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { stateDirOwnerPollMs: 10 },
      );
      let completed = false;
      const running = launcher.run().finally(() => {
        completed = true;
      });
      yield* Effect.promise(() => refused.promise);
      assert.isFalse(completed);
      // An idle launcher must not make an SSH launch wait for a server it is not starting.
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsServing(root)));
      otherOwner.close();
      yield* Effect.promise(() => owned.promise);
      assert.isTrue(yield* Effect.promise(() => serviceLauncherIsServing(root)));
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.strictEqual(spawnedChildren.length - spawnsBefore, 2);
    }),
  );

  it.effect(
    "parks a cold pending update while owned and rolls a restarted trial back to the other owner's writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-update-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const startsPath = path.join(root, "starts.log");
        yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before update");
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            [
              `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
              `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
              `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
              "const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);",
              `require("node:fs").appendFileSync(${JSON.stringify(startsPath)}, context.childVersion + "\\n");`,
              'if (context.update?.status === "pending") {',
              `  require("node:fs").writeFileSync(${JSON.stringify(databasePath)}, "migrated by failed trial");`,
              "  process.exit(1);",
              "}",
              'process.send("active");',
              "setInterval(() => {}, 1_000);",
            ].join("\n"),
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );
        using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
        otherOwner.exec("BEGIN EXCLUSIVE;");
        const refused = Promise.withResolvers<void>();
        const active = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("home-owned")) refused.resolve();
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            spawnHook.current = (child) =>
              child.on("message", (message) => message === "active" && active.resolve());
          }),
          () =>
            Effect.sync(() => {
              spawnHook.current = undefined;
            }),
        );
        const state = yield* Effect.promise(() => readServiceState(statePath));
        const makeLauncher = () => new Launcher(root, state, { stateDirOwnerPollMs: 10 });
        const launcher = makeLauncher();
        const running = launcher.run();
        yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
        yield* Effect.promise(() => refused.promise);
        const idle = yield* Effect.promise(() => readServiceState(statePath));
        assert.strictEqual(idle.activeVersion, "1.0.0");
        assert.strictEqual(idle.update?.status, "pending");
        assert.isFalse(yield* fs.exists(path.join(root, "runtime", "db-backup", "update-1")));

        yield* fs.writeFileString(databasePath, "written by the other owner");
        assert.equal(
          yield* Effect.promise(() => readServiceLauncherParkReason(root)),
          "home-owned",
        );
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);
        otherOwner.close();
        const restarted = makeLauncher();
        const resuming = restarted.run();
        yield* Effect.addFinalizer(() => Effect.promise(() => restarted.stop("SIGTERM")));
        yield* Effect.promise(() => Promise.race([active.promise, resuming]));
        yield* Effect.promise(() => restarted.stop("SIGTERM"));
        yield* Effect.promise(() => resuming);

        const settled = yield* Effect.promise(() => readServiceState(statePath));
        assert.strictEqual(settled.activeVersion, "1.0.0");
        assert.strictEqual(settled.update?.status, "rolled-back");
        assert.strictEqual(yield* fs.readFileString(startsPath), "1.1.0\n1.0.0\n");
        assert.strictEqual(yield* fs.readFileString(databasePath), "written by the other owner");
      }),
  );

  it.effect("parks without dropping the pending update snapshot after exit 78", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-stale-backup-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before update");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);",
      );
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        `process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED});\n`,
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      const refused = Promise.withResolvers<string>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            const line = String(chunk);
            if (
              line.includes("Parking without changing the database") ||
              line.includes("starts again once it stops")
            ) {
              refused.resolve(line);
            }
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      const line = yield* Effect.promise(() => Promise.race([refused.promise, running]));
      assert.include(line ?? "", "(state-dir-owned)");
      assert.equal(
        yield* Effect.promise(() => readServiceLauncherParkReason(root)),
        "state-dir-owned",
      );
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.strictEqual(state.activeVersion, "1.0.0");
      assert.strictEqual(state.update?.status, "pending");
      assert.equal(
        yield* fs.readFileString(path.join(root, "runtime", "db-backup", "update-1", "database")),
        "before update",
      );
    }),
  );

  it.effect("treats the T3 home as owned while the lock or a pre-lock server holds it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-owned-" });
      const stateDir = path.join(root, "userdata");
      const recordPath = path.join(stateDir, "server-runtime.json");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));

      using owner = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
      owner.exec("BEGIN EXCLUSIVE;");
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      owner.close();

      const record = { version: 1, pid: process.pid, port: 1, origin: "", startedAt: "" };
      yield* fs.writeFileString(recordPath, JSON.stringify(record));
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, ownerId: "lock-aware" }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      // This process started after 1970, so its PID was reused since that record.
      yield* fs.writeFileString(
        recordPath,
        JSON.stringify({ ...record, startedAt: "1970-01-01T00:00:00Z" }),
      );
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, pid: 2 ** 22 + 1 }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
    }),
  );

  it.effect("confirms a committed update before dropping its backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, stateDir } = yield* acquireIsolatedHomeFixture("t3-service-slow-discard-", {
        createStateDir: true,
      });
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const databasePath = path.join(stateDir, "statev2.sqlite");
      const backupPath = path.join(baseDir, "runtime", "db-backup", "update-1");
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
let committedId = null;
process.on("message", (message) => {
  if (message.type === "committed") committedId = message.updateId;
  if (message === "inspect-discard") process.send({ committedId });
});
process.send({ type: "prepared", updateId: context.update.id });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      const dropping = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rm = NodeFSP.rm;
      using _remove = vi.spyOn(NodeFSP, "rm").mockImplementation(async (target, options) => {
        if (target === backupPath) {
          dropping.resolve();
          await release.promise;
        }
        return rm(target, options);
      });
      const beforeSpawns = spawnedChildren.length;
      const launcher = new Launcher(baseDir, undefined);
      const running = launcher.run();
      yield* Effect.promise(async () => {
        await Promise.race([dropping.promise, running]);
        assert.equal((await readServiceState(statePath)).update?.status, "committed");
        assert.equal(
          await NodeFSP.readFile(path.join(backupPath, "database"), "utf8"),
          "before trial",
        );
        const trial = spawnedChildren.slice(beforeSpawns).find((child) => child.connected);
        assert.isDefined(trial);
        const reply = Promise.withResolvers<unknown>();
        trial.once("message", reply.resolve);
        trial.send("inspect-discard");
        assert.deepEqual(await reply.promise, { committedId: "update-1" });
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            release.resolve();
            await launcher.stop("SIGTERM");
            await running;
          }),
        ),
      );
      assert.isFalse(yield* fs.exists(backupPath));
    }),
  );

  const commitUpdate = (
    render = renderBootServiceUnit,
    missingUnit = false,
    legacyInstall = false,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service 100% & <test>-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const activatedPath = path.join(root, "activated");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const unit = yield* fakeServiceUnit(fs, path, root, "1.0.0", render);
      if (missingUnit) yield* fs.remove(unit.path);
      const childSource = `
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
assert.equal(context.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
if (context.update?.status === "pending") {
  const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
  assert.equal(state.activeVersion, "1.0.0");
  assert.equal(state.update.status, "pending");
  ${
    missingUnit
      ? `assert.equal(existsSync(${JSON.stringify(unit.path)}), false);`
      : `assert.equal(readFileSync(${JSON.stringify(unit.path)}, "utf8"), ${JSON.stringify(unit.loadedContents)});`
  }
  process.on("message", (message) => {
    if (message.type === "committed") {
      const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
      assert.equal(state.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update.status, "committed");
      writeFileSync(${JSON.stringify(activatedPath)}, message.updateId);
      process.exit(0);
    }
  });
  process.send({ type: "prepared", updateId: context.update.id });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      // The old CLI installs the new runtime but writes state with its own protocol.
      yield* fs.writeFileString(
        statePath,
        `${JSON.stringify(
          {
            protocol: legacyInstall ? 3 : SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          },
          null,
          2,
        )}\n`,
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { serviceUnit: unit },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => "launcher unexpectedly completed",
          (cause: unknown) => String(cause),
        ),
      );
      assert.include(failure, "Active child exited unexpectedly (0)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.previousVersion, "1.0.0");
      assert.equal(state.update?.status, "committed");
      assert.equal(yield* fs.readFileString(activatedPath), state.update?.id);
      const recover = () =>
        Effect.gen(function* () {
          const fresh = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
            { serviceUnit: unit },
          );
          yield* Effect.promise(() =>
            expect(fresh.run()).rejects.toThrow("Active child exited unexpectedly (0)"),
          );
        });
      return { fs, root, unit, recover };
    });

  it.effect.each([
    {
      name: "systemd after a protocol-3 local upgrade",
      render: renderBootServiceUnit,
      legacyInstall: true,
    },
    {
      name: "launchd",
      legacyInstall: false,
      render: (plan: Parameters<typeof renderBootServicePlist>[0]) =>
        renderBootServicePlist(plan, {
          homeDir: "/Users/test & <user>",
          environmentPath: "/usr/bin:/custom/runtime/versions/1.0.0",
        }),
    },
    {
      name: "Task Scheduler",
      legacyInstall: false,
      render: (plan: Parameters<typeof renderBootServiceTask>[0]) =>
        renderBootServiceTask(
          { ...plan, program: [`${plan.program[0]}.exe`, "__service-launcher"] },
          { userId: "PC\\theo", homeDir: "C:\\Users\\theo", conhostPath: "conhost.exe" },
        ),
    },
  ])(
    "commits and repoints $name only after the trial reports prepared",
    ({ render, legacyInstall }) =>
      Effect.gen(function* () {
        const { fs, root, unit } = yield* commitUpdate(render, false, legacyInstall);
        const expected = render(unitPlan(root, "1.1.0"));
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(unit.reloads, 1);
      }),
  );

  it.effect(
    "keeps a durable commit through unit failure and retries a failed reload on restart",
    () =>
      Effect.gen(function* () {
        const { fs, root, unit, recover } = yield* commitUpdate(renderBootServiceUnit, true);
        assert.equal(unit.reloads, 0);
        const original = renderBootServiceUnit(unitPlan(root, "1.0.0"));
        const expected = renderBootServiceUnit(unitPlan(root, "1.1.0"));
        assert.equal(unit.loadedContents, original);
        yield* fs.writeFileString(unit.path, original);
        unit.failReload = true;
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.reloads, 1);
        assert.equal(unit.loadedContents, original);

        unit.failReload = false;
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(unit.reloads, 2);
      }),
  );

  it.effect("rolls back invalid trials with the startup environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-rollback-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const observationsPath = path.join(root, "environment-observations.jsonl");
      const envPath = path.join(root, SERVICE_ENV_FILE);
      yield* fs.writeFileString(envPath, "T3CODE_TEST_SERVICE_TOKEN=initial\n");
      vi.stubEnv("T3CODE_HOME", root);
      vi.stubEnv("T3CODE_TEST_SERVICE_TOKEN", "inherited");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
import { appendFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
appendFileSync(${JSON.stringify(observationsPath)}, JSON.stringify({
  token: process.env.T3CODE_TEST_SERVICE_TOKEN,
  update: context.update?.status ?? "active",
}) + "\\n");
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: "wrong-update" });
} else if (context.update === undefined) {
  writeFileSync(${JSON.stringify(envPath)}, "T3CODE_TEST_SERVICE_TOKEN=changed\\n");
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const unit = yield* fakeServiceUnit(fs, path, root, "0.9.0");

      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          serviceUnit: unit,
          environment: yield* Effect.promise(() => readServiceEnvironment(root)),
        },
      );
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        yield* fs.readFileString(unit.path),
        renderBootServiceUnit(unitPlan(root, "1.0.0")),
      );
      assert.equal(unit.reloads, 1);
      assert.equal(
        state.update?.status === "rolled-back" ? state.update.reason : undefined,
        "invalid-prepared",
      );
      const observations = (yield* fs.readFileString(observationsPath))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(observations, [
        { token: "initial", update: "active" },
        { token: "initial", update: "pending" },
        { token: "initial", update: "rolled-back" },
      ]);
      assert.equal((yield* HostProcess.Environment).T3CODE_TEST_SERVICE_TOKEN, "inherited");
      assert.equal(yield* fs.readFileString(envPath), "T3CODE_TEST_SERVICE_TOKEN=changed\n");
    }),
  );

  it.effect.each(["file", "symlink", "dangling symlink"] as const)(
    "checks the database target before restoring a failed trial (%s)",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-db-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const databaseFile =
          kind === "file" ? databasePath : path.join(root, "data", "original.sqlite");
        const linkTarget = kind === "dangling symlink" ? "../original.sqlite" : databaseFile;
        const original = "database before migration";
        yield* fs.makeDirectory(path.dirname(databaseFile), { recursive: true });
        if (kind === "dangling symlink") {
          yield* fs.makeDirectory(path.join(root, "data", "sub"));
          yield* fs.symlink(path.join(root, "data", "sub"), path.dirname(databasePath));
        } else {
          yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        }
        yield* fs.writeFileString(databaseFile, original);
        if (kind !== "file") yield* fs.symlink(linkTarget, databasePath);
        const encodedDatabasePath = JSON.stringify(databasePath);
        const childSource = `
import { realpathSync, unlinkSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "database after migration");
  writeFileSync(context.update.dbPath + "-wal", "trial wal");
  writeFileSync(context.update.dbPath + "-shm", "trial shm");
  ${kind === "dangling symlink" ? "unlinkSync(realpathSync(context.update.dbPath));" : ""}
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        const parked = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("Parking without changing the database")) parked.resolve();
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const running = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running.catch(() => undefined);
          }),
        );
        const completion = yield* Effect.promise(() =>
          Promise.race([parked.promise, running.catch(() => undefined)]),
        );
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(completion, undefined);
        assert.equal(state.activeVersion, "1.0.0");
        if (kind === "dangling symlink") {
          assert.equal(state.update?.status, "pending");
          assert.isFalse(yield* fs.exists(databaseFile));
          assert.isFalse(
            yield* fs.exists(
              path.join(root, "runtime", "db-backup", state.update!.id, ".restore-pending"),
            ),
          );
          assert.equal(yield* fs.readLink(databasePath), linkTarget);
          return;
        }
        assert.equal(state.update?.status, "rolled-back");
        assert.equal(yield* fs.readFileString(databaseFile), original);
        if (kind !== "file") assert.equal(yield* fs.readLink(databasePath), linkTarget);
        assert.isFalse(yield* fs.exists(path.join(root, "original.sqlite")));
        assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
        assert.isFalse(yield* fs.exists(`${databasePath}-shm`));
        const updateId = state.update?.id;
        assert.isDefined(updateId);
        assert.isFalse(yield* fs.exists(path.join(root, "runtime", "db-backup", updateId)));
      }),
  );

  it.effect.each([
    ["wal", false],
    ["delete", false],
    ["wal", true],
  ] as const)(
    "backs up a %s-mode database (stop during clone probe: %s)",
    ([journalMode, stopDuringClone]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-online-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const observationsPath = path.join(root, "observations.json");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        // SQLite keeps -wal beside the symlink's target, so the backup must restore it there.
        yield* fs.symlink("actual.sqlite", databasePath);
        const seed = new NodeSqlite.DatabaseSync(databasePath);
        seed.exec(`
        PRAGMA journal_mode = ${journalMode};
        CREATE TABLE events (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
        INSERT INTO events (payload) SELECT 'before the update ' || i FROM n;
      `);
        seed.close();

        const encoded = JSON.stringify({ root, databasePath, observationsPath, journalMode });
        const childSource = `
import { readdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.observationsPath + ".trial", JSON.stringify(
    readdirSync(paths.root + "/runtime/db-backup/" + context.update.id).sort(),
  ));
  const trial = new DatabaseSync(context.update.dbPath);
  trial.exec("PRAGMA journal_mode = " + paths.journalMode + "; INSERT INTO events (payload) VALUES ('trial');");
  trial.close();
  process.exit(1);
} else if (context.update === undefined) {
  const db = new DatabaseSync(paths.databasePath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = " + paths.journalMode + ";");
  const insert = db.prepare("INSERT INTO events (payload) VALUES (?)");
  const writer = setInterval(() => insert.run("written while serving"), 1);
  process.once("SIGTERM", () => {
    clearInterval(writer);
    insert.run("last write before stopping");
    const backupRoot = paths.root + "/runtime/db-backup";
    writeFileSync(paths.observationsPath, JSON.stringify({
      backupsAtStop: readdirSync(backupRoot).map((entry) => readdirSync(backupRoot + "/" + entry)),
      rows: db.prepare("SELECT count(*) AS n FROM events").get().n,
    }));
    db.close();
    process.exit(0);
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        const cloneStarted = Promise.withResolvers<AbortSignal | undefined>();
        const cloneAborted = Promise.withResolvers<boolean>();
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            backupSpaceProbe: {
              canClone: async (_database, _backup, signal) => {
                if (!stopDuringClone) return false;
                cloneStarted.resolve(signal);
                if (signal === undefined) return false;
                signal.addEventListener("abort", () => cloneAborted.resolve(false), { once: true });
                return cloneAborted.promise;
              },
            },
          },
        );
        if (stopDuringClone) {
          const running = launcher.run();
          yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
          assert.isDefined(
            yield* Effect.promise(() => Promise.race([cloneStarted.promise, running])),
          );
          yield* Effect.promise(() => launcher.stop("SIGTERM"));
          yield* Effect.promise(() => running);
          assert.isFalse(yield* Effect.promise(() => cloneAborted.promise));
          assert.equal(
            (yield* Effect.promise(() => readServiceState(statePath))).update?.status,
            "pending",
          );
          return;
        }
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.update?.status, "rolled-back");
        const observed = JSON.parse(yield* fs.readFileString(observationsPath));
        // A WAL database's main file is copied before the server is asked to stop; others fall back offline.
        assert.deepEqual(observed.backupsAtStop, journalMode === "wal" ? [["database"]] : []);
        assert.isAbove(observed.rows, 501);
        // Only the online copy holds no -shm: the offline fallback copies the one the server left.
        assert.deepEqual(
          JSON.parse(yield* fs.readFileString(`${observationsPath}.trial`)),
          journalMode === "wal"
            ? ["database", "database-image.json", "database-wal"].sort()
            : ["database", "database-image.json"],
        );
        const restored = new NodeSqlite.DatabaseSync(databasePath);
        try {
          assert.equal(restored.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
          assert.equal(
            restored.prepare("SELECT count(*) AS n FROM events").get()?.n,
            observed.rows,
          );
          assert.equal(
            restored
              .prepare(
                "SELECT count(*) AS n FROM events WHERE payload = 'last write before stopping'",
              )
              .get()?.n,
            1,
          );
        } finally {
          restored.close();
        }
      }),
  );

  const requestRejectedUpdate = (backupSpaceProbe: Partial<BackupSpaceProbe>, unproved = false) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const replyPath = path.join(root, "rejection.txt");
      const trialMarker = path.join(root, "trial-started");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      if (unproved) {
        yield* fs.writeFileString(
          path.join(path.dirname(databasePath), "secret-store-layout.json"),
          "unproved fixture",
        );
      }
      const encoded = JSON.stringify({ databasePath, replyPath, trialMarker });
      const childSource = `
const { writeFileSync } = require("node:fs");
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
  process.exit(1);
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-rejected") {
      writeFileSync(paths.replyPath, message.reason);
      process.exit(0);
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
          "",
          unproved ? [1, 2] : undefined,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { backupSpaceProbe },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      return {
        reason: yield* fs.readFileString(replyPath),
        trialStarted: yield* fs.exists(trialMarker),
        state: yield* Effect.promise(() => readServiceState(statePath)),
      };
    });

  it.effect("refuses a backup that cannot fit and leaves the server running", () =>
    Effect.gen(function* () {
      const { reason, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.resolve(0),
        canClone: () => Promise.resolve(true),
      });

      assert.include(reason, "Not enough free disk space");
      assert.include(reason, "The server was not stopped");
      assert.isFalse(trialStarted);
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("refuses the update when free space cannot be checked", () =>
    Effect.gen(function* () {
      const { reason, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.reject(new Error("statfs unavailable")),
      });

      assert.include(reason, "Could not check that the database backup fits before updating.");
      assert.isFalse(trialStarted);
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("explains a self-update refusal when the live secret store cannot be verified", () =>
    Effect.gen(function* () {
      const { reason, state, trialStarted } = yield* requestRejectedUpdate({}, true);
      expect(reason).toContain("kl42code secrets-store status");
      expect(reason).not.toContain("secret-store-maintenance");
      expect(state.update).toBeUndefined();
      expect(trialStarted).toBe(false);
    }),
  );

  it.effect("holds its lock while it serves and stops the server over IPC, marker set", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-control-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const reportPath = path.join(root, "stopped-with-marker");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({
        databasePath,
        reportPath,
        markerPath: path.join(root, "runtime", SERVICE_STOP_MARKER_FILE),
      });
      const childSource = `
const fs = require("node:fs");
const paths = ${encoded};
process.on("message", (message) => {
  if (message.type !== "stop") return;
  fs.writeFileSync(paths.reportPath, String(fs.existsSync(paths.markerPath)));
  process.exit(0);
});
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const lockPath = serviceLauncherLockPath(root);
      const serving = Promise.withResolvers<void>();
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          lockPath,
          stopChildOverIpc: true,
          // The update request proves the child is up; refusing it leaves the server running.
          backupSpaceProbe: {
            readFreeBytes: () => {
              serving.resolve();
              return Promise.resolve(0);
            },
            canClone: () => Promise.resolve(false),
          },
        },
      );
      const running = launcher.run();
      yield* Effect.promise(() => Promise.race([serving.promise, running]));

      assert.isTrue(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      // What losing the task's console does.
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.equal(yield* fs.readFileString(reportPath), "true");
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
    }),
  );

  it.effect("leaves a pending update alone when stopped while it starts up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-startup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      // Recovery would roll this back: the target runtime is missing.
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath: path.join(root, "userdata", "state.sqlite"),
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const lockPath = serviceLauncherLockPath(root);
      const launcher = new Launcher(root, pending, { lockPath });

      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      // The lock is released only once the launcher is done with the home.
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
    }),
  );

  it.effect("starts no trial when stopped during the pre-update backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const childSource = "setInterval(() => {}, 1000);\n";
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const dbPath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      yield* fs.writeFileString(dbPath, "database");
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const childCount = spawnedChildren.length;
      const launcher = new Launcher(root, pending);

      // Recovery is already queued, so this stop lands while the backup runs.
      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      // A trial started here arms its 30-minute prepared timer, which keeps the stopped launcher alive.
      assert.deepEqual(
        spawnedChildren.slice(childCount).map((child) => child.spawnargs.join(" ")),
        [],
      );
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
      const backupDir = path.join(root, "runtime", "db-backup", "update-1");
      assert.isFalse(yield* fs.exists(backupDir));
      assert.isFalse(yield* fs.exists(`${backupDir}.staging`));
    }),
  );

  it.effect("records no update when the server exits during the backup check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-exit-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ databasePath });
      const childSource = `
const paths = ${encoded};
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath }, () =>
  process.exit(3),
);
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: {
            readFreeBytes: () => {
              const child = spawnedChildren.at(-1)!;
              return new Promise((resolve) => {
                if (!child.connected) resolve(Number.MAX_SAFE_INTEGER);
                else child.once("disconnect", () => resolve(Number.MAX_SAFE_INTEGER));
              });
            },
          },
        },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => new Error("launcher unexpectedly completed"),
          (cause: unknown) => cause as Error,
        ),
      );

      assert.include(failure.message, "Active child exited unexpectedly (3)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("reclaims partial backups left by killed updates before checking space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-orphan-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const backupRoot = path.join(root, "runtime", "db-backup");
      const orphan = path.join(backupRoot, "earlier-update.staging");
      const completed = path.join(backupRoot, "completed-update");
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* fs.writeFileString(path.join(orphan, "database"), "partial copy");
      yield* fs.makeDirectory(completed);
      yield* fs.writeFileString(path.join(completed, "database"), "complete copy");

      // The orphan is what keeps this disk too full for a full copy.
      const blocker = yield* Effect.promise(() =>
        databaseBackupBlocker(root, databasePath, {
          readFreeBytes: () => Promise.resolve((NodeFS.existsSync(orphan) ? 8 : 11) * 1024 ** 3),
          canClone: () => Promise.resolve(false),
        }),
      );

      assert.isUndefined(blocker);
      assert.isFalse(yield* fs.exists(orphan));
      assert.isTrue(yield* fs.exists(path.join(completed, "database")));
    }),
  );

  it.effect("checks database backup space against clone or full-copy needs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-blocker-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const check = (free: number, cloneable: boolean) =>
        Effect.promise(() =>
          databaseBackupBlocker(root, databasePath, {
            readFreeBytes: () => Promise.resolve(free),
            canClone: () => Promise.resolve(cloneable),
          }),
        );

      assert.isUndefined(yield* check(11 * 1024 ** 3, false));
      assert.isUndefined(yield* check(1.5 * 1024 ** 3, true));
      assert.include((yield* check(0.5 * 1024 ** 3, true)) ?? "", "1.0 GB needed, 0.5 GB free");
      const blocker = yield* check(8 * 1024 ** 3, false);
      assert.include(blocker ?? "", "Not enough free disk space");
      assert.include(blocker ?? "", "10.8 GB needed, 8.0 GB free");
      assert.include(blocker ?? "", "The server was not stopped");
    }),
  );

  it.effect(
    "parks on exit 79 without applying or discarding a pending snapshot or starting the previous binary",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-exit79-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const stateDir = path.join(root, "userdata");
        const databasePath = path.join(stateDir, "statev2.sqlite");
        const backupDir = path.join(root, "runtime", "db-backup", "update-79");
        const backupFile = path.join(backupDir, "database");
        const previousStartedMarker = path.join(root, "previous-started");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(databasePath, "before trial");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          `require("node:fs").writeFileSync(${JSON.stringify(previousStartedMarker)}, "started");\nprocess.exit(0);\n`,
        );
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          `require("node:fs").writeFileSync(${JSON.stringify(databasePath)}, "current live db");\nprocess.exit(${SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE});\n`,
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-79",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );
        const parked = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("Parking without changing the database")) {
                parked.resolve();
              }
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const spawnsBefore = spawnedChildren.length;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        let completed = false;
        const running = launcher.run().finally(() => {
          completed = true;
        });
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running.catch(() => undefined);
          }),
        );

        yield* Effect.promise(() => Promise.race([parked.promise, running]));
        assert.isFalse(completed);
        assert.equal(
          yield* Effect.promise(() => readServiceLauncherParkReason(root)),
          "child-exit-79",
        );
        assert.isFalse(yield* Effect.promise(() => serviceLauncherIsServing(root)));
        assert.strictEqual(spawnedChildren.length - spawnsBefore, 1);
        assert.isFalse(yield* fs.exists(previousStartedMarker));
        assert.strictEqual(yield* fs.readFileString(databasePath), "current live db");
        assert.strictEqual(yield* fs.readFileString(backupFile), "before trial");
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.strictEqual(state.activeVersion, "1.0.0");
        assert.strictEqual(state.update?.status, "pending");

        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);
      }),
  );

  it.effect.each(["owned", "layout-busy", "restore-journal"] as const)(
    "refuses trial rollback DB replacement when the home is %s",
    (blocker) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: `t3-service-gate-${blocker}-` });
        const statePath = path.join(root, "runtime", "service-state.json");
        const stateDir = path.join(root, "userdata");
        const databasePath = path.join(stateDir, "statev2.sqlite");
        const backupDir = path.join(root, "runtime", "db-backup", "update-gate");
        const backupFile = path.join(backupDir, "database");
        const previousStartedMarker = path.join(root, "previous-started");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(databasePath, "before trial");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          `require("node:fs").writeFileSync(${JSON.stringify(previousStartedMarker)}, "started");\nprocess.exit(0);\n`,
        );
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          `require("node:fs").writeFileSync(${JSON.stringify(databasePath)}, "current live db");
process.on("message", () => process.exit(1));
process.send("trial-started");
`,
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-gate",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );

        let ownerHandle: NodeSqlite.DatabaseSync | undefined;
        let layoutLease: { readonly release: () => void } | undefined;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            layoutLease?.release();
            ownerHandle?.close();
          }),
        );
        const parked = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("Parking without changing the database")) {
                parked.resolve();
              }
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const trial = Promise.withResolvers<NodeChildProcess.ChildProcess>();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            spawnHook.current = (child) =>
              child.on("message", (value) => {
                if (value === "trial-started") trial.resolve(child);
              });
          }),
          () =>
            Effect.sync(() => {
              spawnHook.current = undefined;
            }),
        );
        const spawnsBefore = spawnedChildren.length;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        let completed = false;
        const running = launcher.run().finally(() => {
          completed = true;
        });
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running.catch(() => undefined);
          }),
        );

        const trialChild = yield* Effect.promise(() =>
          Promise.race([
            trial.promise,
            running.then(() => {
              throw new Error("trial did not start");
            }),
          ]),
        );
        if (blocker === "owned") {
          ownerHandle = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
          ownerHandle.exec("BEGIN EXCLUSIVE;");
        } else if (blocker === "layout-busy") {
          layoutLease = acquireLayoutLock(stateDir, {
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
        } else {
          yield* fs.writeFileString(
            path.join(stateDir, "environment-restore-journal.json"),
            '{"version":1}\n',
          );
        }

        trialChild.send("fail");
        yield* Effect.promise(() => Promise.race([parked.promise, running]));
        assert.isFalse(completed);
        assert.strictEqual(spawnedChildren.length - spawnsBefore, 1);
        assert.isFalse(yield* fs.exists(previousStartedMarker));
        assert.isFalse(yield* fs.exists(path.join(backupDir, ".restore-pending")));
        assert.strictEqual(yield* fs.readFileString(databasePath), "current live db");
        assert.strictEqual(yield* fs.readFileString(backupFile), "before trial");
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.strictEqual(state.activeVersion, "1.0.0");
        assert.strictEqual(state.update?.status, "pending");

        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);
      }),
  );

  it.effect.each(["queued replacement", "interrupted rollback", "unsafe sidecar"] as const)(
    "rechecks the selected snapshot at the copy boundary (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-service-copy-boundary-", {
          createStateDir: true,
        });
        const { baseDir, stateDir } = fixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const statePath = path.join(baseDir, "runtime", "service-state.json");
        const databasePath = path.join(stateDir, "statev2.sqlite");
        const databaseFile = path.join(stateDir, "actual.sqlite");
        const backupDir = path.join(baseDir, "runtime", "db-backup", "copy-boundary");
        const marker = path.join(backupDir, ".restore-pending");
        const previousStarted = path.join(baseDir, "fallback-started");
        yield* fs.symlink("actual.sqlite", databasePath);
        yield* fs.writeFileString(databaseFile, "pre-trial image");
        const environment = fixture.childEnv();
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", "1.0.0"),
          `
require("node:fs").writeFileSync(${JSON.stringify(previousStarted)}, "served");
process.exit(79);
`,
        );
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", "1.1.0"),
          `
require("node:fs").writeFileSync(${JSON.stringify(databaseFile)}, "trial image");
process.exit(79);
`,
        );
        const state = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "copy-boundary",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        } as const;
        yield* Effect.promise(() => writeServiceState(statePath, state));
        let parked = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("Parking without changing the database")) parked.resolve();
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const start = () => {
          parked = Promise.withResolvers<void>();
          const launcher = new Launcher(baseDir, state, { environment });
          const running = launcher.run();
          return { launcher, running };
        };
        const first = start();
        yield* Effect.addFinalizer(() => Effect.promise(() => first.launcher.stop("SIGTERM")));
        yield* Effect.promise(() => Promise.race([parked.promise, first.running]));
        yield* Effect.promise(() => first.launcher.stop("SIGTERM"));
        yield* Effect.promise(() => first.running);
        assert.equal(yield* fs.readFileString(path.join(backupDir, "database")), "pre-trial image");
        yield* fs.remove(path.join(baseDir, "runtime", "versions", "1.1.0"), { recursive: true });

        if (scenario === "interrupted rollback") {
          const rollbackImage = "4ac84b7d-d959-4449-9a75-f21d9d4db0b1";
          yield* fs.writeFileString(marker, rollbackImage + "\n");
          yield* fs.writeFileString(databaseFile + ".image-id", rollbackImage + "\n");
          yield* fs.remove(databaseFile);
        }
        if (scenario === "unsafe sidecar") {
          yield* fs.writeFileString(path.join(stateDir, "unrelated"), "sidecar canary");
          yield* fs.symlink("unrelated", databaseFile + "-wal");
        }
        let second: ReturnType<typeof start>;
        if (scenario === "queued replacement") {
          second = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.acquireRelease(
                Effect.promise(() => acquireServiceSelectionLock(statePath)),
                (release) => Effect.sync(release),
              );
              const { contended } = yield* watchSelectionContention(statePath);
              const run = start();
              yield* Effect.promise(() => Promise.race([contended, run.running]));
              yield* Effect.promise(() =>
                writeServiceState(statePath, {
                  protocol: SERVICE_LAUNCHER_PROTOCOL,
                  activeVersion: "1.2.0",
                }),
              );
              return run;
            }),
          );
        } else {
          second = start();
        }
        yield* Effect.addFinalizer(() => Effect.promise(() => second.launcher.stop("SIGTERM")));
        yield* Effect.promise(() => Promise.race([parked.promise, second.running]));
        const finalState = yield* Effect.promise(() => readServiceState(statePath));
        if (scenario === "interrupted rollback") {
          assert.equal(yield* fs.readFileString(databaseFile), "pre-trial image");
          assert.isTrue(yield* fs.exists(previousStarted));
          assert.equal(
            yield* Effect.promise(() => readServiceLauncherParkReason(baseDir)),
            "child-exit-79",
          );
          assert.deepInclude(finalState.update as object, {
            status: "failed",
            reason: "rollback-interrupted",
          });
          assert.isFalse(yield* fs.exists(backupDir));
        } else {
          assert.equal(yield* fs.readFileString(databaseFile), "trial image");
          assert.isFalse(yield* fs.exists(previousStarted));
          assert.isFalse(yield* fs.exists(marker));
          assert.equal(
            yield* fs.readFileString(path.join(backupDir, "database")),
            "pre-trial image",
          );
          if (scenario === "queued replacement") {
            assert.equal(finalState.activeVersion, "1.2.0");
            assert.equal(
              yield* Effect.promise(() => readServiceLauncherParkReason(baseDir)),
              "selection-changed",
            );
          } else {
            assert.deepEqual(finalState, state);
            assert.equal(
              yield* fs.readFileString(path.join(stateDir, "unrelated")),
              "sidecar canary",
            );
          }
        }
      }),
  );

  it.effect("revalidates the initiating child after it disconnects behind a selection writer", () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-service-disconnected-writer-", {
        createStateDir: true,
      });
      const { baseDir, stateDir } = fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const databasePath = path.join(stateDir, "statev2.sqlite");
      yield* fs.writeFileString(databasePath, "live database");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(baseDir, "runtime", "versions", "1.0.0"),
        `
process.on("message", (value) => {
  if (value === "disconnect") { process.disconnect(); process.exit(0); }
  else process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
});
process.send("ready");
`,
      );
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(baseDir, "runtime", "versions", "1.1.0"),
        "process.exit(79);",
      );
      const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" } as const;
      yield* Effect.promise(() => writeServiceState(statePath, state));
      const childReady = Promise.withResolvers<NodeChildProcess.ChildProcess>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          spawnHook.current = (child) =>
            child.on("message", (value) => {
              if (value === "ready") childReady.resolve(child);
            });
        }),
        () =>
          Effect.sync(() => {
            spawnHook.current = undefined;
          }),
      );
      const launcher = new Launcher(baseDir, state, { environment: fixture.childEnv() });
      const running = launcher.run();
      const completion = running.then(
        () => "completed",
        (cause: unknown) => String(cause),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      const child = yield* Effect.promise(() =>
        Promise.race([
          childReady.promise,
          running.then(() => {
            throw new Error("active child did not start");
          }),
        ]),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.promise(() => acquireServiceSelectionLock(statePath)),
            (release) => Effect.sync(release),
          );
          const { contended } = yield* watchSelectionContention(statePath);
          child.send("request");
          yield* Effect.promise(() => Promise.race([contended, running]));
          const disconnected = new Promise<void>((resolve) => child.once("disconnect", resolve));
          child.send("disconnect");
          yield* Effect.promise(() => disconnected);
        }),
      );
      assert.include(
        yield* Effect.promise(() => completion),
        "Active child exited unexpectedly (0)",
      );
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
      assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime", "db-backup")));
    }),
  );

  it.effect("refuses an expired IPC request from a still-connected child", () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-expired-update-", {
        createStateDir: true,
      });
      const { baseDir, stateDir } = fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const databasePath = path.join(stateDir, "statev2.sqlite");
      const replyPath = path.join(baseDir, "update-reply");
      yield* fs.writeFileString(databasePath, "live database");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(baseDir, "runtime", "versions", "1.0.0"),
        `
process.on("message", (value) => {
  require("node:fs").writeFileSync(${JSON.stringify(replyPath)}, value.type);
  process.send("reply");
});
process.send({
  type: "request-update",
  targetVersion: "1.1.0",
  dbPath: ${JSON.stringify(databasePath)},
  deadline: { requestId: "expired-update", expiresAt: 1 },
});
`,
      );
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(baseDir, "runtime", "versions", "1.1.0"),
        "process.exit(79);",
      );
      const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" } as const;
      yield* Effect.promise(() => writeServiceState(statePath, state));
      const replied = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          spawnHook.current = (child) =>
            child.on("message", (value) => {
              if (value === "reply") replied.resolve();
            });
        }),
        () =>
          Effect.sync(() => {
            spawnHook.current = undefined;
          }),
      );
      const launcher = new Launcher(baseDir, state, { environment: fixture.childEnv() });
      const running = launcher.run();
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      yield* Effect.promise(() => Promise.race([replied.promise, running]));
      assert.equal(yield* fs.readFileString(replyPath), "update-rejected");
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
      assert.isFalse(yield* fs.exists(path.join(stateDir, ".service-update-pending")));
    }),
  );

  it.effect.each(["deadline", "legacy expired", "legacy accepted"] as const)(
    "checks a request again after the space probe (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-request-space-deadline-", {
          createStateDir: true,
        });
        const { baseDir, stateDir } = fixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const statePath = path.join(baseDir, "runtime", "service-state.json");
        const databasePath = path.join(stateDir, "statev2.sqlite");
        const fencePath = path.join(stateDir, ".service-update-pending");
        yield* fs.writeFileString(databasePath, "live database");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", "1.0.0"),
          `
process.on("message", (value) => process.send({ reply: value }));
process.send(${JSON.stringify({
            type: "request-update",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            ...(scenario === "deadline"
              ? { deadline: { requestId: "probe-expiry", expiresAt: 20_000 } }
              : {}),
          })});
`,
        );
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", "1.1.0"),
          "process.exit(79);",
        );
        const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" } as const;
        yield* Effect.promise(() => writeServiceState(statePath, state));
        const replied = Promise.withResolvers<unknown>();
        const probeStarted = Promise.withResolvers<void>();
        const finishProbe = Promise.withResolvers<void>();
        let requestClock = 1_000;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            spawnHook.current = (child) =>
              child.on("message", (value) => {
                if (typeof value === "object" && value !== null && "reply" in value) {
                  replied.resolve(value.reply);
                }
              });
            return vi
              .spyOn(ServiceProtocol, "serviceUpdateRequestClock")
              .mockImplementation(() => requestClock);
          }),
          (spy) =>
            Effect.sync(() => {
              spy.mockRestore();
              spawnHook.current = undefined;
            }),
        );
        const launcher = new Launcher(baseDir, state, {
          environment: fixture.childEnv(),
          backupSpaceProbe: {
            readFreeBytes: async () => {
              probeStarted.resolve();
              await finishProbe.promise;
              return 1024 ** 4;
            },
          },
        });
        const running = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            finishProbe.resolve();
            await launcher.stop("SIGTERM");
            await running;
          }),
        );
        yield* Effect.promise(() => Promise.race([probeStarted.promise, running]));
        if (scenario !== "legacy accepted") requestClock = 100_000;
        finishProbe.resolve();
        const reply = yield* Effect.promise(() => Promise.race([replied.promise, running]));
        const selected = yield* Effect.promise(() => readServiceState(statePath));
        if (scenario === "legacy accepted") {
          assert.propertyVal(selected.update, "status", "pending");
          assert.deepEqual(reply, { type: "update-accepted", updateId: selected.update?.id });
          assert.isTrue(yield* fs.exists(fencePath));
        } else {
          assert.propertyVal(reply, "type", "update-rejected");
          assert.include((reply as { reason: string }).reason, "expired");
          if (scenario === "deadline") assert.propertyVal(reply, "requestId", "probe-expiry");
          assert.deepEqual(selected, state);
          assert.isFalse(yield* fs.exists(fencePath));
        }
      }),
  );

  it.effect("stops a running preflight before releasing admission and starts no child", () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-guard-stop-probe-", {
        createStateDir: true,
      });
      const { baseDir, stateDir } = fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const databasePath = path.join(stateDir, "statev2.sqlite");
      const evidence = path.join(baseDir, "probe-started");
      yield* fs.writeFileString(databasePath, "live canary");
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", version),
          "process.exit(79);",
        );
      }
      const candidate = path.join(baseDir, "runtime", "versions", "1.1.0", "t3");
      yield* fs.writeFileString(
        candidate,
        `#!${process.execPath}
const fs = require("node:fs");
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(evidence + ".next")}, String(process.pid));
fs.renameSync(${JSON.stringify(evidence + ".next")}, ${JSON.stringify(evidence)});
setInterval(() => {}, 1_000);
`,
      );
      const state = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "stop-probe",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath: databasePath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, state));
      const started = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.watch(baseDir, { persistent: false }, (_kind, name) => {
            if (name === "probe-started") started.resolve();
          }),
        ),
        (watcher) => Effect.sync(() => watcher.close()),
      );
      const beforeSpawns = spawnedChildren.length;
      const launcher = new Launcher(baseDir, state, { environment: fixture.childEnv() });
      const run = launcher.run();
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      yield* Effect.promise(() => Promise.race([started.promise, run]));
      const probePid = Number(yield* fs.readFileString(evidence));
      assert.isAbove(probePid, 0);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(probePid, "SIGKILL");
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause;
          }
        }),
      );
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => run);
      assert.throws(() => process.kill(probePid, 0), /ESRCH/);
      assert.equal(spawnedChildren.length, beforeSpawns);
      assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime", "db-backup", state.update.id)));
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
    }),
  );

  it.effect.each(["candidate present", "candidate missing"] as const)(
    "parks a pending update without a snapshot on a fenced home (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { baseDir, stateDir, childEnv } = yield* acquireIsolatedHomeFixture(
          "t3-service-cold-fenced-",
          { createStateDir: true },
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const statePath = path.join(baseDir, "runtime", "service-state.json");
        const databasePath = path.join(stateDir, "statev2.sqlite");
        const backupDir = path.join(baseDir, "runtime", "db-backup", "cold-fenced");
        yield* fs.writeFileString(databasePath, "live canary");
        yield* fs.makeDirectory(path.join(stateDir, "secrets-v2"));
        for (const version of scenario === "candidate present" ? ["1.0.0", "1.1.0"] : ["1.0.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(baseDir, "runtime", "versions", version),
            "process.exit(79);",
          );
        }
        const state = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "cold-fenced",
            status: "pending",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
          },
        } as const;
        yield* Effect.promise(() => writeServiceState(statePath, state));

        const parked = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("Parking without changing the database")) parked.resolve();
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const envPath = path.join(baseDir, SERVICE_ENV_FILE);
        yield* fs.writeFileString(envPath, "T3CODE_TEST_SETTING=fixture");
        const reads = yield* Effect.acquireRelease(
          Effect.sync(() => vi.spyOn(NodeFSP, "readFile")),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const childCount = spawnedChildren.length;
        const launcher = new Launcher(baseDir, state, { environment: childEnv() });
        const running = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running.catch(() => undefined);
          }),
        );
        yield* Effect.promise(() => Promise.race([parked.promise, running]));

        assert.equal(spawnedChildren.length, childCount);
        assert.isFalse(reads.mock.calls.some(([filePath]) => filePath === envPath));
        assert.isFalse(yield* fs.exists(backupDir));
        assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
        assert.equal(yield* fs.readFileString(databasePath), "live canary");
      }),
  );

  it.effect.each(["resumed-rollback", "target-runtime-missing"] as const)(
    "refuses pre-child recovery DB replacement during %s when the home is fenced or locked",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: `t3-service-recover-gate-${scenario}-`,
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const stateDir = path.join(root, "userdata");
        const databasePath = path.join(stateDir, "statev2.sqlite");
        const backupDir = path.join(root, "runtime", "db-backup", "update-recover");
        const backupFile = path.join(backupDir, "database");
        const restoreMarker = path.join(backupDir, ".restore-pending");
        const previousStartedMarker = path.join(root, "previous-started");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.makeDirectory(backupDir, { recursive: true });
        yield* fs.writeFileString(databasePath, "current live db");
        yield* fs.writeFileString(backupFile, "before trial");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          `require("node:fs").writeFileSync(${JSON.stringify(previousStartedMarker)}, "started");\nprocess.exit(0);\n`,
        );

        let layoutLease: { readonly release: () => void } | undefined;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            layoutLease?.release();
          }),
        );
        if (scenario === "resumed-rollback") {
          yield* fs.writeFileString(restoreMarker, "");
          yield* fs.writeFileString(
            path.join(stateDir, "environment-restore-journal.json"),
            '{"version":1}\n',
          );
        } else {
          layoutLease = acquireLayoutLock(stateDir, {
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
        }

        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-recover",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );
        const parked = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("Parking without changing the database")) {
                parked.resolve();
              }
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const spawnsBefore = spawnedChildren.length;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        let completed = false;
        const running = launcher.run().finally(() => {
          completed = true;
        });
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running.catch(() => undefined);
          }),
        );

        yield* Effect.promise(() => Promise.race([parked.promise, running]));
        assert.isFalse(completed);
        assert.strictEqual(spawnedChildren.length, spawnsBefore);
        assert.isFalse(yield* fs.exists(previousStartedMarker));
        assert.strictEqual(yield* fs.readFileString(databasePath), "current live db");
        assert.strictEqual(yield* fs.readFileString(backupFile), "before trial");
        assert.strictEqual(yield* fs.exists(restoreMarker), scenario === "resumed-rollback");
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.strictEqual(state.activeVersion, "1.0.0");
        assert.strictEqual(state.update?.status, "pending");

        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);
      }),
  );
});

it.layer(NodeServices.layer)("managed secret-store admission", (it) => {
  it.effect.each([
    ["explicit log", "sealed", undefined],
    ["manager log", "sealed", undefined],
    ["explicit log", "child refusal", "record_corrupt"],
    ["manager log", "child refusal", "record_corrupt"],
    ["explicit log", "linked state", "restore_journal"],
    ["explicit log", "legacy preflight refusal", "active-preflight-blocked"],
  ] as const)("handles the %s on a %s home", ([logging, image, refusal]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-launcher-logs-", {
        createStateDir: true,
      });
      const { baseDir, stateDir, fixtureRoot, homeDir } = fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const version = "1.0.0";
      if (image === "sealed" || image === "child refusal") {
        yield* fs.makeDirectory(path.join(stateDir, "secrets"), { mode: 0o700 });
        yield* Effect.promise(async () => {
          const lease = acquireLayoutLock(stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          try {
            await runFixtureTransition({ ...fixture, command: "upgrade", lease });
          } finally {
            lease.release();
          }
        });
      }
      const physicalStateDir =
        image === "linked state" ? path.join(fixtureRoot, "state") : stateDir;
      if (image === "linked state") {
        yield* fs.rename(stateDir, physicalStateDir);
        yield* fs.symlink(physicalStateDir, stateDir);
        yield* fs.writeFileString(path.join(stateDir, "environment-restore-journal.json"), "{}");
      }
      const logPath = path.join(stateDir, "logs", "boot-service.log");
      yield* fs.makeDirectory(path.dirname(logPath));
      const size = 11 * 1024 * 1024;
      const unitName = "fixture.plist";
      if (logging === "manager log") {
        yield* writeSparseFile(logPath, size);
        const unit = path.join(homeDir, "Library", "LaunchAgents", unitName);
        yield* fs.makeDirectory(path.dirname(unit), { recursive: true });
        yield* fs.writeFileString(
          unit,
          renderBootServicePlist(
            { ...unitPlan(baseDir, version), logPath },
            {
              homeDir,
              environmentPath: "",
            },
          ),
        );
      }

      const readyPath = path.join(stateDir, "server-runtime.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(baseDir, "runtime", "versions", version),
        refusal === undefined
          ? `const fs = require("node:fs");
const ready = ${JSON.stringify(readyPath)};
fs.writeFileSync(ready + ".next", JSON.stringify({ version: 1, pid: process.pid, serviceManaged: true }));
fs.renameSync(ready + ".next", ready);
process.stdout.write("serving fixture\\n", () => process.disconnect());`
          : `process.stdout.write("refused fixture\\n");
process.send({ type: "secret-store-maintenance", reason: ${JSON.stringify(refusal)} }, () => process.exit(79));`,
        image === "legacy preflight refusal" ? "process.exit(1);" : "",
        [1, 2],
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(baseDir, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: version,
        }),
      );
      const { outcome } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const { promise: outcome, resolve } = Promise.withResolvers<string>();
          const runtimeDir = path.join(baseDir, "runtime");
          const watcher = NodeFS.watch(runtimeDir, (_event, file) => {
            if (file === ".service-maintenance-parked") {
              resolve(NodeFS.readFileSync(path.join(runtimeDir, file), "utf8"));
            }
          });
          const child = NodeChildProcess.spawn(
            process.execPath,
            [
              path.join(import.meta.dirname, "bin.ts"),
              "__service-launcher",
              "--base-dir",
              baseDir,
              ...(logging === "explicit log"
                ? ["--log-file", logPath]
                : ["--service-unit", unitName]),
            ],
            { env: fixture.childEnv(), stdio: ["ignore", "ignore", "pipe"] },
          );
          let diagnostics = "";
          child.stderr.on("data", (chunk) => {
            diagnostics += String(chunk);
            if (diagnostics.includes("Parking without changing the database")) resolve(diagnostics);
          });
          child.on("error", (error) => resolve(error.message));
          const closed = new Promise<void>((done) => {
            child.once("close", () => {
              resolve(diagnostics);
              done();
            });
          });
          return { child, closed, outcome, watcher };
        }),
        ({ child, closed, watcher }) =>
          Effect.promise(async () => {
            watcher.close();
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
            await closed;
          }),
      );
      const diagnostics = yield* Effect.promise(() => outcome);
      const files = yield* fs.readDirectory(path.join(physicalStateDir, "logs"));
      if (refusal !== undefined) {
        expect.soft(files).toEqual(logging === "manager log" ? ["boot-service.log"] : []);
        if (logging === "manager log") expect(Number((yield* fs.stat(logPath)).size)).toBe(size);
        expect(diagnostics).toContain(refusal);
      } else {
        expect(diagnostics).toContain("Active child exited unexpectedly (0)");
        if (logging === "manager log") {
          expect(files.toSorted()).toEqual(["boot-service.log", "boot-service.log.1"]);
          expect(Number((yield* fs.stat(`${logPath}.1`)).size)).toBe(size);
          expect(Number((yield* fs.stat(logPath)).size)).toBeLessThan(size);
        } else {
          expect(files).toEqual(["boot-service.log"]);
          expect(yield* fs.readFileString(logPath)).toContain("serving fixture");
        }
      }
    }),
  );

  it.effect("starts an untouched legacy home through linked userdata", () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-launcher-legacy-alias-", {
        createBaseDir: true,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const physical = path.join(fixture.fixtureRoot, "physical-state");
      yield* fs.makeDirectory(physical);
      yield* fs.symlink(physical, fixture.stateDir);
      yield* fs.writeFileString(path.join(physical, "statev2.sqlite"), "");
      const lockPath = path.join(physical, "secret-store.lock");
      expect(yield* fs.exists(lockPath)).toBe(false);
      const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" };
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(fixture.baseDir, "runtime", "versions", state.activeVersion),
        'process.on("disconnect", () => process.exit(0)); process.send("started");',
        "",
        [1],
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(fixture.baseDir, "runtime", "service-state.json"), state),
      );

      const result = Promise.withResolvers<string>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          spawnHook.current = (child) =>
            child.once("message", (value) => {
              if (value === "started") result.resolve(value);
            });
          return vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            const line = String(chunk);
            if (line.includes("Parking without changing the database")) result.resolve(line);
            return true;
          });
        }),
        (spy) =>
          Effect.sync(() => {
            spawnHook.current = undefined;
            spy.mockRestore();
          }),
      );
      const launcher = new Launcher(fixture.baseDir, state, { environment: fixture.childEnv() });
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running.catch(() => undefined);
        }),
      );
      expect(yield* Effect.promise(() => Promise.race([result.promise, running]))).toBe("started");
      expect((yield* fs.lstat(lockPath)).type).toBe("File");
      expect(yield* fs.realPath(path.join(fixture.stateDir, "secret-store.lock"))).toBe(lockPath);
    }),
  );

  it.effect.each([
    ["restore journal", "environment-restore-journal.json", "restore_journal"],
    ["invalid marker", "secret-store-layout.json", "invalid_journal"],
    ["linked state", "environment-restore-journal.json", "restore_journal"],
    ["linked base", "secret-store-layout.json", "unsafe_home"],
  ] as const)("refuses %s without writing to the state directory", ([blocker, marker, reason]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-launcher-no-layout-lock-", {
        createStateDir: true,
      });
      const { baseDir, stateDir, fixtureRoot } = fixture;
      const environment = fixture.childEnv();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" };
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(baseDir, "runtime", "versions", state.activeVersion),
        `process.send({ type: "secret-store-maintenance", reason: ${JSON.stringify(reason)} }, () => process.exit(79));`,
        "",
        [1, 2],
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(baseDir, "runtime", "service-state.json"), state),
      );
      const target = path.join(fixtureRoot, "link-target");
      if (blocker === "linked state" || blocker === "linked base") {
        const linked = blocker === "linked state" ? stateDir : baseDir;
        yield* fs.rename(linked, target);
        yield* fs.symlink(target, linked);
      }
      yield* fs.writeFileString(path.join(stateDir, marker), "invalid image", { mode: 0o600 });
      const directory = blocker === "linked base" ? target : stateDir;
      const before = yield* fs.readDirectory(directory, { recursive: true });
      const parked = Promise.withResolvers<string>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            const line = String(chunk);
            if (line.includes("Parking without changing the database")) parked.resolve(line);
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const childCount = spawnedChildren.length;
      const launcher = new Launcher(baseDir, state, { environment });
      let completed = false;
      const running = launcher
        .run()
        .catch((cause: unknown) => String(cause))
        .finally(() => {
          completed = true;
        });
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          if (!completed) await launcher.stop("SIGTERM");
          await running;
        }),
      );
      const response = yield* Effect.promise(() => Promise.race([parked.promise, running]));
      expect
        .soft(response)
        .toContain(
          blocker === "linked base"
            ? `kl42code secrets-store status --base-dir ${baseDir}`
            : reason,
        );
      expect.soft(yield* fs.readDirectory(directory, { recursive: true })).toEqual(before);
      expect(spawnedChildren.length - childCount).toBe(blocker === "invalid marker" ? 1 : 0);
    }),
  );

  it.effect("refuses a sealed home's update request without starting a probe or writing", () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-sealed-request-", {
        createStateDir: true,
      });
      const { baseDir, stateDir } = fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dbPath = path.join(stateDir, "statev2.sqlite");
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      yield* fs.writeFileString(dbPath, "");
      yield* fs.makeDirectory(path.join(stateDir, "secrets"), { mode: 0o700 });
      const { keyId } = yield* Effect.promise(async () => {
        const lease = acquireLayoutLock(stateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: true,
        });
        try {
          return await runFixtureTransition({ ...fixture, command: "upgrade", lease });
        } finally {
          lease.release();
        }
      });
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", version),
          `
process.on("message", (value) => {
  if (value === "request") process.send({
    type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(dbPath)},
  });
  else process.send({ reply: value });
});
process.send("ready");
`,
          `
if (process.argv.includes("--live-database-path")) {
  console.log(JSON.stringify(${JSON.stringify({
    status: "ready",
    version,
    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
    store: { layout: "stable-sealed", keyId },
  })}));
  process.exit(0);
}
`,
          [1, 2],
        );
      }
      const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" };
      yield* Effect.promise(() => writeServiceState(statePath, state));
      const ready = Promise.withResolvers<NodeChildProcess.ChildProcess>();
      const reply = Promise.withResolvers<unknown>();
      const probe = yield* Effect.acquireRelease(
        Effect.sync(() => {
          spawnHook.current = (child) =>
            child.on("message", (value) => {
              if (value === "ready") ready.resolve(child);
              if (typeof value === "object" && value !== null && "reply" in value) {
                reply.resolve(value.reply);
              }
            });
          return vi.spyOn(NodeChildProcess, "execFile");
        }),
        (spy) =>
          Effect.sync(() => {
            spy.mockRestore();
            spawnHook.current = undefined;
          }),
      );
      const launcher = new Launcher(baseDir, state, { environment: fixture.childEnv() });
      const running = launcher.run();
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      const child = yield* Effect.promise(() => Promise.race([ready.promise, running]));
      assert.isDefined(child);
      const before = (yield* fs.readDirectory(baseDir, { recursive: true })).toSorted();
      const selection = yield* fs.readFileString(statePath);
      const children = spawnedChildren.length;
      probe.mockClear();
      child!.send("request");
      const response = yield* Effect.promise(() => Promise.race([reply.promise, running]));
      expect.soft(response).toMatchObject({
        type: "update-rejected",
        reason: expect.stringContaining(`kl42code update --base-dir ${baseDir}`),
      });
      expect.soft(probe).not.toHaveBeenCalled();
      expect.soft(spawnedChildren).toHaveLength(children);
      expect
        .soft((yield* fs.readDirectory(baseDir, { recursive: true })).toSorted())
        .toEqual(before);
      expect(yield* fs.readFileString(statePath)).toBe(selection);
    }),
  );

  const startupLayoutImages = [
    ["no archive", true],
    ["legacy", true],
    ["sealed", true],
    ["upgrade_prepare", false],
    ["upgrade_prepare", false, WS_METHODS.serverUpdateServerWithProgress],
    ["upgrade_commit", false],
    ["v2_cleanup", false],
    ["downgrade_prepare", false],
    ["downgrade_commit", false],
    ["legacy_cleanup", false],
    ["restore journal", false],
    ["restore journal", false, WS_METHODS.serverUpdateServerWithProgress],
    ["unreadable directory", false],
  ] as const;

  it.effect.each([
    ...startupLayoutImages,
    ["sealed", true, WS_METHODS.serverUpdateServerWithProgress, true],
  ] as const)(
    "checks native startup and update acceptance for %s (startup ready: %s, streaming method: %s)",
    ([image, expectedReady, method = WS_METHODS.serverUpdateServer, failLayoutProbe = false]) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-live-archive-update-", {
          createStateDir: true,
        });
        const { baseDir, stateDir, fixtureRoot } = fixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // Provider discovery can leave a marketplace checkout writing after the server exits.
        yield* fs.writeFileString(
          path.join(stateDir, "settings.json"),
          JSON.stringify({
            providerInstances: {
              codex: { driver: "codex", enabled: false },
              claudeAgent: { driver: "claudeAgent", enabled: false },
            },
          }),
        );
        const port = yield* (yield* NetService.NetService).reserveLoopbackPort();
        const origin = `http://127.0.0.1:${port}`;
        const environment = fixture.childEnv({
          T3CODE_HOST: "127.0.0.1",
          T3CODE_PORT: String(port),
          T3CODE_MODE: "web",
          T3CODE_NO_BROWSER: "1",
          T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
          T3CODE_TAILSCALE_SERVE: "false",
          T3CODE_TELEMETRY_ENABLED: "false",
          T3CODE_RELEASE_BASE_URL: origin,
        });
        const runtimeDir = path.join(baseDir, "runtime");
        const statePath = path.join(runtimeDir, "service-state.json");
        const runtimeRecord = path.join(stateDir, "server-runtime.json");
        const version = packageJson.version;
        const target = "99.0.0";
        const runCli = `void import(${JSON.stringify(new URL("./binMain.ts", import.meta.url).href)}).then(({ runCliCommand }) => runCliCommand());`;
        const layoutProbe = failLayoutProbe ? "process.exit(1);" : `${runCli} return;`;
        const entry = yield* writeFakeRuntime(
          fs,
          path,
          path.join(runtimeDir, "versions", version),
          runCli,
          `if (process.argv.includes("--startup-layout-only")) { ${layoutProbe} }`,
          [1, 2],
        );
        const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: version };
        yield* Effect.promise(() => writeServiceState(statePath, state));
        const ready = Promise.withResolvers<string>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.watch(stateDir, (_event, file) => {
              if (file === "server-runtime.json" && NodeFS.existsSync(runtimeRecord)) {
                ready.resolve(NodeFS.readFileSync(runtimeRecord, "utf8"));
              }
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        );
        const launcher = new Launcher(baseDir, state, {
          environment,
          logs: {
            redirect: true,
            start: async () => {},
            write: () => false,
            close: async () => {},
          },
        });
        const running = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running;
          }),
        );
        const serving = yield* Effect.promise(() => Promise.race([ready.promise, running]));
        if (typeof serving !== "string")
          throw new Error("The fixture launcher exited before serving.");
        expect(JSON.parse(serving)).toMatchObject({ origin, serviceManaged: true });
        const health = HttpClient.get(`${origin}/.well-known/t3/environment`).pipe(
          Effect.map((response) => response.status),
        );
        expect(yield* health).toBe(200);

        const runner = yield* ProcessRunner.ProcessRunner;
        const issued = yield* runner.run({
          command: entry,
          args: [
            "auth",
            "session",
            "issue",
            "--base-dir",
            baseDir,
            "--scope",
            "environment:maintain",
            "--token-only",
          ],
          cwd: fixtureRoot,
          env: environment,
          extendEnv: false,
        });
        expect(issued.code).toBe(0);
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(runtimeDir, "versions", target),
          "process.exit(79);",
          "",
          [1, 2],
        );

        const archiveBase = path.join(fixtureRoot, "retired");
        const archive =
          image === "restore journal"
            ? path.join(baseDir, "archive")
            : path.join(archiveBase, "userdata");
        const archivedDb = path.join(archive, "state.sqlite");
        if (image !== "no archive") {
          if (image !== "unreadable directory") {
            yield* fs.makeDirectory(archive, { recursive: true, mode: 0o700 });
            yield* Effect.sync(() => {
              using db = new NodeSqlite.DatabaseSync(archivedDb);
              db.exec("CREATE TABLE fixture (id INTEGER)");
            });
            if (image === "restore journal") {
              yield* fs.writeFileString(
                path.join(archive, "environment-restore-journal.json"),
                '{"version":1}\n',
                { mode: 0o600 },
              );
            } else if (image !== "legacy") {
              yield* fs.makeDirectory(path.join(archive, "secrets"), { mode: 0o700 });
              yield* Effect.promise(async () => {
                const lease = acquireLayoutLock(archive, {
                  mode: "exclusive",
                  busyTimeoutMs: 0,
                  createIfMissing: true,
                });
                const cut = new Error("fixture conversion cut");
                const paths = { baseDir: archiveBase, stateDir: archive, lease } as const;
                try {
                  const downgrade = image.startsWith("downgrade") || image === "legacy_cleanup";
                  if (downgrade) await runFixtureTransition({ ...paths, command: "upgrade" });
                  await runFixtureTransition({
                    ...paths,
                    command: downgrade ? "downgrade" : "upgrade",
                    fault: (boundary) => {
                      if (boundary === `${image}:after-rename`) throw cut;
                    },
                  });
                  expect(image).toBe("sealed");
                } catch (cause) {
                  if (cause !== cut) throw cause;
                } finally {
                  lease.release();
                }
              });
            }
          }
          yield* fs.symlink(archivedDb, path.join(stateDir, "state.sqlite"));
        }
        const startup = yield* checkStartupLayoutReadOnly(baseDir, stateDir).pipe(Effect.result);
        const startupReady = startup._tag === "Success";
        expect.soft(startupReady).toBe(expectedReady);
        const ticketReply = yield* HttpClient.post(`${origin}/api/auth/websocket-ticket/rpc`, {
          headers: { authorization: `Bearer ${issued.stdout.trim()}` },
        });
        expect(ticketReply.status).toBe(200);
        const { ticket } = (yield* ticketReply.json) as { readonly ticket: string };
        const url = new URL("/ws", origin);
        url.protocol = "ws:";
        url.searchParams.set(
          ORCHESTRATION_PROTOCOL_QUERY_PARAM,
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        );
        url.searchParams.set("wsTicket", ticket);
        const before = (yield* fs.readDirectory(runtimeDir, { recursive: true })).toSorted();
        const selection = yield* fs.readFileString(statePath);
        const selectionStat = NodeFS.statSync(statePath, { bigint: true });
        const socket = yield* Effect.acquireRelease(
          Effect.sync(() => new WebSocket(url)),
          (socket) => Effect.sync(() => socket.close()),
        );
        const { exit, progress } = yield* Effect.promise(
          () =>
            new Promise<{ exit: unknown; progress: string[] }>((resolve, reject) => {
              const progress: string[] = [];
              socket.addEventListener(
                "close",
                () => reject(new Error("Update RPC closed before replying.")),
                { once: true },
              );
              socket.addEventListener(
                "open",
                () =>
                  socket.send(
                    JSON.stringify({
                      _tag: "Request",
                      id: "archive-update",
                      tag: method,
                      payload: { targetVersion: target },
                      headers: [],
                    }),
                  ),
                { once: true },
              );
              socket.addEventListener("message", (event) => {
                const frame = JSON.parse(String(event.data));
                if (frame._tag === "Chunk") {
                  for (const value of frame.values) progress.push(value.type);
                  socket.send(JSON.stringify({ _tag: "Ack", requestId: "archive-update" }));
                }
                if (frame._tag === "Exit") resolve({ exit: frame.exit, progress });
              });
            }),
        );

        if (failLayoutProbe) {
          const home = hostShellWord(yield* HostProcess.Platform, baseDir);
          expect.soft(exit).toMatchObject({
            _tag: "Failure",
            cause: [
              {
                _tag: "Fail",
                error: {
                  _tag: "ServerSelfUpdateError",
                  reason: `The running version could not verify this archive layout for an update started from a client. Run \`kl42code update <version> --base-dir ${home}\` on the server machine. If that also fails, check the database path and permissions.`,
                },
              },
            ],
          });
        } else {
          expect.soft(exit).toMatchObject({ _tag: startupReady ? "Success" : "Failure" });
          expect.soft(exit).toMatchObject({ _tag: expectedReady ? "Success" : "Failure" });
          if (expectedReady) return;
        }
        if (image === "restore journal")
          expect.soft(JSON.stringify(exit)).toContain("unfinished backup restore");
        expect.soft(progress).not.toContain("complete");
        expect.soft(yield* health.pipe(Effect.orElseSucceed(() => undefined))).toBe(200);
        expect
          .soft(yield* fs.readFileString(runtimeRecord).pipe(Effect.orElseSucceed(() => "")))
          .toBe(serving);
        expect.soft(yield* fs.readFileString(statePath)).toBe(selection);
        expect.soft(NodeFS.statSync(statePath, { bigint: true })).toMatchObject({
          ino: selectionStat.ino,
          mtimeNs: selectionStat.mtimeNs,
          ctimeNs: selectionStat.ctimeNs,
        });
        expect.soft(yield* fs.exists(serviceUpdateFencePath(stateDir))).toBe(false);
        expect.soft(yield* fs.exists(serviceUpdateFencePath(archive))).toBe(false);
        expect((yield* fs.readDirectory(runtimeDir, { recursive: true })).toSorted()).toEqual(
          before,
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(NetService.layer, ProcessRunner.layer, FetchHttpClient.layer),
        ),
      ),
  );

  it.effect.each([
    ["sealed with an interrupted rollback", "upgrade", undefined, "rollback"],
    ["accepted before publishing a fence", "upgrade", undefined, "accepted"],
    ["sealed with the update fence", "upgrade", undefined, "fenced"],
    ["upgrade prepare", "upgrade", "upgrade_prepare:after-rename", "accepted"],
    ["upgrade prepare with its own fence", "upgrade", "upgrade_prepare:after-rename", "fenced"],
    ["upgrade commit", "upgrade", "upgrade_commit:after-rename", "accepted"],
    ["sealed cleanup", "upgrade", "v2_cleanup:after-rename", "accepted"],
    ["downgrade prepare", "downgrade", "downgrade_prepare:after-rename", "accepted"],
    ["downgrade commit", "downgrade", "downgrade_commit:after-rename", "accepted"],
    ["legacy cleanup", "downgrade", "legacy_cleanup:after-rename", "accepted"],
    ["legacy with a noncanonical marker", "downgrade", undefined, "accepted"],
    ["sealed with a foreign fence", "upgrade", undefined, "foreign"],
    ["sealed with an unreadable fence", "upgrade", undefined, "unreadable"],
    ["sealed with an orphaned fence", "upgrade", undefined, "orphan"],
    ["sealed with a mismatched fence", "upgrade", undefined, "mismatch"],
    ["sealed with a restore journal", "upgrade", undefined, "restore"],
  ] as const)(
    "parks a pending update on %s before probing a runtime",
    ([label, direction, boundary, updateStage]) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture(
          updateStage === "restore" ? "t3-launcher pending &-" : "t3-launcher-pending-store-",
          {
            createStateDir: true,
          },
        );
        const { baseDir, stateDir } = fixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const databasePath = path.join(stateDir, "statev2.sqlite");
        yield* Effect.sync(() => {
          using db = new NodeSqlite.DatabaseSync(databasePath);
          db.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY);");
        });
        const before = Buffer.from(yield* fs.readFile(databasePath));
        yield* fs.makeDirectory(path.join(stateDir, "secrets"), { mode: 0o700 });
        yield* Effect.promise(async () => {
          const lease = acquireLayoutLock(stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          const interrupt = new Error("fixture conversion cut");
          try {
            if (direction === "downgrade") {
              await runFixtureTransition({ ...fixture, command: "upgrade", lease });
            }
            await runFixtureTransition({
              ...fixture,
              command: direction,
              lease,
              fault: (step) => {
                if (step === boundary) throw interrupt;
              },
            });
            if (boundary !== undefined) throw new Error("Fixture missed the conversion cut.");
          } catch (cause) {
            if (cause !== interrupt) throw cause;
          } finally {
            lease.release();
          }
        });
        if (label === "legacy with a noncanonical marker") {
          yield* fs.writeFileString(
            path.join(stateDir, "secret-store-layout.json"),
            '{"phase":"legacy","version":1}\n',
          );
        }

        const update = {
          id: "update-fixture",
          status: "pending",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath: databasePath,
        } as const;
        const state = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: update.fromVersion,
          ...(updateStage === "orphan" ? {} : { update }),
        } as const;
        const runtimeDir = path.join(baseDir, "runtime");
        const statePath = path.join(runtimeDir, "service-state.json");
        const backupDir = path.join(runtimeDir, "db-backup", update.id);
        const rollbackDir = path.join(runtimeDir, "updates", update.id);
        const writeDatabase = `
const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(databasePath)});
db.exec("CREATE TABLE unexpected_runtime (id INTEGER PRIMARY KEY);");
db.close();
process.exit(79);`;
        for (const version of [update.fromVersion, update.targetVersion]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(runtimeDir, "versions", version),
            writeDatabase,
            "",
            [1, 2],
          );
        }
        yield* Effect.promise(() => writeServiceState(statePath, state));
        if (updateStage === "rollback") {
          yield* fs.makeDirectory(rollbackDir, { recursive: true });
          yield* fs.writeFileString(path.join(rollbackDir, "rollback-pending"), "interrupted");
        }
        const fencePath = serviceUpdateFencePath(stateDir);
        const orphanFence = updateStage === "orphan" || updateStage === "mismatch";
        const hasFence = updateStage === "fenced" || updateStage === "foreign" || orphanFence;
        if (hasFence) {
          const owner =
            updateStage === "foreign" ? path.join(fixture.fixtureRoot, "owner") : baseDir;
          if (updateStage === "foreign") yield* fs.makeDirectory(owner);
          yield* Effect.promise(() =>
            publishServiceUpdateFence(
              stateDir,
              {
                updateId: updateStage === "mismatch" ? "another-update" : update.id,
                launcherBaseDir: owner,
              },
              () => {},
            ),
          );
        }
        if (updateStage === "unreadable") {
          yield* fs.writeFileString(fencePath, "{bad-json", { mode: 0o600 });
        }
        const restoreJournal = path.join(stateDir, "environment-restore-journal.json");
        if (updateStage === "restore") {
          yield* fs.writeFileString(restoreJournal, "unfinished", { mode: 0o600 });
        }
        const fenceBefore = yield* fs.readFileString(fencePath).pipe(Effect.option);
        const service = yield* makeBootService({
          baseDir,
          logsDir: path.join(stateDir, "logs"),
          cliVersion: state.activeVersion,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () => Effect.die("unexpected service manager process"),
          }),
          Effect.provide(FetchHttpClient.layer),
        );
        const statusText = Effect.gen(function* () {
          const status = yield* service.status;
          return (yield* serviceMaintenanceLines(status, baseDir).pipe(
            Effect.provide(fixture.hostLayer),
          )).join("\n");
        });
        const checkBlockedUpdate = (text: string) => {
          expect.soft(text).toContain(fencePath);
          expect.soft(text).not.toContain("abandon-update");
          expect.soft(text).not.toContain("kl42code secrets-store recover");
          expect
            .soft(text)
            .not.toMatch(/\((layout_recovery|secret-store-maintenance|service_update_pending)\)/);
          if (orphanFence) {
            expect.soft(text).toContain("no update is recorded as pending for it");
            expect.soft(text).toContain("gives up");
          } else {
            expect.soft(text).toContain(statePath);
            expect.soft(text).toContain("compatible maintenance build");
            expect.soft(text).not.toContain("Removing it by hand");
            if (!hasFence) expect.soft(text).toContain("No update fence is present at");
            if (boundary !== undefined)
              expect.soft(text).toContain("unfinished secret-store conversion");
          }
        };
        const checkSpecificStatus = (text: string) => {
          if (updateStage === "restore") {
            expect.soft(text).toContain("compatible maintenance build");
            expect.soft(text).toContain(baseDir);
            expect.soft(text).toContain(`kl42code backup recover --base-dir '${baseDir}'`);
          }
          if (updateStage === "foreign")
            expect.soft(text).toContain(path.join(fixture.fixtureRoot, "owner"));
          if (updateStage === "unreadable") expect.soft(text).toContain(fencePath);
          expect
            .soft(text)
            .not.toMatch(/\((restore_journal|update-fence-unreadable|service_update_pending)\)/);
        };
        if (
          updateStage === "restore" ||
          updateStage === "unreadable" ||
          updateStage === "foreign"
        ) {
          checkSpecificStatus(yield* statusText);
        } else {
          checkBlockedUpdate(yield* statusText);
        }

        const parked = Promise.withResolvers<string>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              const line = String(chunk);
              if (line.includes("Parking without changing the database")) parked.resolve(line);
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const childCount = spawnedChildren.length;
        const probe = vi.spyOn(NodeChildProcess, "execFile");
        yield* Effect.addFinalizer(() => Effect.sync(() => probe.mockRestore()));
        const launcher = new Launcher(baseDir, state, { environment: fixture.childEnv() });
        const running = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running.catch(() => undefined);
          }),
        );
        const line = yield* Effect.promise(() => Promise.race([parked.promise, running]));
        const parkReason =
          updateStage === "foreign" || orphanFence
            ? "service_update_pending"
            : updateStage === "unreadable"
              ? "update-fence-unreadable"
              : updateStage === "restore"
                ? "restore_journal"
                : "secret-store-maintenance";
        expect.soft(line).toContain(parkReason);
        if (updateStage === "unreadable") expect.soft(line).toContain(fencePath);
        expect.soft(probe).not.toHaveBeenCalled();
        expect.soft(spawnedChildren.length - childCount).toBe(0);
        expect.soft(before.equals(yield* fs.readFile(databasePath))).toBe(true);
        expect.soft(yield* fs.exists(backupDir)).toBe(false);
        expect.soft(yield* fs.readFileString(fencePath).pipe(Effect.option)).toEqual(fenceBefore);
        if (updateStage === "restore") {
          expect.soft(yield* fs.readFileString(restoreJournal)).toBe("unfinished");
        }
        expect.soft(yield* Effect.promise(() => readServiceState(statePath))).toEqual(state);

        const checkAbandon = Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running;
          });
          return yield* Effect.tryPromise({
            try: () => Launcher.abandonStoppedUpdate(baseDir),
            catch: (cause) => String(cause),
          }).pipe(Effect.flip);
        });
        if (parkReason === "secret-store-maintenance") {
          if (updateStage === "fenced" && boundary !== undefined) {
            yield* fs.writeFileString(
              path.join(runtimeDir, ".service-maintenance-parked"),
              "layout_recovery\n",
              { mode: 0o600 },
            );
          }
          const status = yield* service.status;
          const lines = yield* serviceMaintenanceLines(status, baseDir).pipe(
            Effect.provide(fixture.hostLayer),
          );
          expect.soft(status.maintenanceReason).toBe("secret-store-maintenance");
          checkBlockedUpdate(lines.join("\n"));
          checkBlockedUpdate(yield* checkAbandon);
        } else if (orphanFence) {
          checkBlockedUpdate(yield* statusText);
          checkBlockedUpdate(yield* checkAbandon);
        } else {
          checkSpecificStatus(yield* statusText);
          const refused = yield* checkAbandon;
          expect.soft(refused).not.toContain(`(${parkReason})`);
          expect.soft(refused).not.toContain("Removing it by hand");
          if (updateStage === "unreadable") expect.soft(refused).toContain(fencePath);
          if (updateStage === "restore") checkSpecificStatus(refused);
          if (updateStage === "foreign") expect.soft(refused).toContain("kl42code service status");
        }
        expect.soft(probe).not.toHaveBeenCalled();
        expect(yield* fs.readFileString(fencePath).pipe(Effect.option)).toEqual(fenceBefore);
      }),
  );

  it.effect.each([
    { direction: "upgrade", versions: [1, 2], guard: 2, starts: true },
    { direction: "downgrade", versions: [1, 2], guard: 2, starts: true },
    { direction: "upgrade", versions: [1], guard: 1, starts: false },
    { direction: "downgrade", versions: [1], guard: 1, starts: false },
    { direction: "upgrade", versions: [1, 2], guard: 1, starts: false },
  ] as const)(
    "activates $versions with guard $guard after $direction ($starts)",
    ({ direction, versions, guard, starts }) =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-launcher-store-cleanup-", {
          createStateDir: true,
        });
        const { baseDir, stateDir } = fixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const marker = path.join(baseDir, "started");
        const cut = new Error("fixture cut after stable marker publication");
        yield* fs.makeDirectory(path.join(stateDir, "secrets"), { mode: 0o700 });
        yield* Effect.promise(async () => {
          const lease = acquireLayoutLock(stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          try {
            if (direction === "downgrade") {
              await runFixtureTransition({ ...fixture, command: "upgrade", lease });
            }
            await runFixtureTransition({
              ...fixture,
              command: direction,
              lease,
              fault: (boundary) => {
                if (
                  boundary ===
                  (direction === "upgrade"
                    ? "v2_cleanup:after-rename"
                    : "legacy_cleanup:after-rename")
                )
                  throw cut;
              },
            });
            throw new Error("Fixture missed the stable marker boundary.");
          } catch (error) {
            if (error !== cut) throw error;
          } finally {
            lease.release();
          }
        });
        const state = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" } as const;
        const lockModule = new URL("./auth/SecretStoreLock.ts", import.meta.url).href;
        const migrationModule = new URL("./auth/SecretStoreMigration.ts", import.meta.url).href;
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(baseDir, "runtime", "versions", state.activeVersion),
          `(async () => {
          const { acquireLayoutLock } = await import(${JSON.stringify(lockModule)});
          const { runSecretStoreTransition } = await import(${JSON.stringify(migrationModule)});
          const lease = acquireLayoutLock(${JSON.stringify(stateDir)}, { mode: "exclusive", busyTimeoutMs: 0 });
          try {
            await runSecretStoreTransition({
              baseDir: ${JSON.stringify(baseDir)}, stateDir: ${JSON.stringify(stateDir)}, lease, command: "startup-cleanup",
            });
            require("node:fs").writeFileSync(${JSON.stringify(marker)}, "cleanup done");
          } finally {
            lease.release();
          }
          process.exit(79);
        })().catch(() => process.exit(79));`,
          "if (!process.argv.includes('--allow-owned-cleanup')) process.exit(2);",
          versions,
          guard,
        );
        yield* Effect.promise(() =>
          writeServiceState(path.join(baseDir, "runtime", "service-state.json"), state),
        );
        const parked = Promise.withResolvers<string>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              const line = String(chunk);
              if (line.includes("Parking without changing the database")) parked.resolve(line);
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const launcher = new Launcher(baseDir, state, { environment: fixture.childEnv() });
        const running = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running.catch(() => undefined);
          }),
        );
        const reason = yield* Effect.promise(() =>
          Promise.race([parked.promise, running.then(() => "launcher exited")]),
        );
        assert.include(reason, starts ? "child-exit-79" : "active-v2-preflight-blocked");
        assert.equal(yield* fs.exists(marker), starts);
        assert.equal(yield* fs.exists(path.join(stateDir, ".secret-store-transition")), !starts);
      }),
  );
});
