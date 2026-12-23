import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Terminal from "effect/Terminal";
import * as TestClock from "effect/testing/TestClock";
import { Command, GlobalFlag } from "effect/cli";

import { acquireLayoutLock, secretStoreLockPath } from "../auth/SecretStoreLock.ts";
import { runFixtureTransition } from "../auth/secretStoreConversion.testkit.ts";
import { SECRET_STORE_TRANSITION_DIR } from "../auth/secretStoreLayout.ts";
import { acquireIsolatedHomeFixture } from "../auth/secretStoreIsolation.testkit.ts";
import * as BootService from "../cloud/bootService.ts";
import { doctorCommand, runDoctor } from "./doctor.ts";
import { DatabaseMaintenance } from "../persistence/DatabaseMaintenance.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";

// An empty home, so no boot service unit installed on this machine is read.
const layerHost = Layer.mergeAll(
  ProcessRunner.layer,
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ),
  Layer.succeed(HostProcess.Environment, {}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)));

it.effect(
  "--fix locks the home while the service is paused, names a server that holds it, keeps the V1 database, and --dry-run changes nothing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-" });
      const serverRuntimeStatePath = path.join(stateDir, "server-runtime.json");
      const calls: string[] = [];
      const services =
        yield* Effect.context<Effect.Services<ReturnType<typeof acquireServerOwnership>>>();
      // Stands in for a server launched for the same home, for example over SSH.
      const startServer = Effect.scoped(acquireServerOwnership(serverRuntimeStatePath)).pipe(
        Effect.result,
        Effect.map((result) =>
          calls.push(result._tag === "Success" ? "server started" : result.failure._tag),
        ),
        Effect.provide(services),
      );
      const doctor = (dryRun: boolean) =>
        runDoctor(
          { dbPath: path.join(stateDir, "statev2.sqlite"), serverRuntimeStatePath },
          { fix: true, dryRun, interactive: false },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(BootService.BootService)({
                withStopped: (operation) =>
                  Effect.sync(() => calls.push("pause")).pipe(
                    Effect.andThen(operation),
                    Effect.ensuring(Effect.sync(() => calls.push("resume"))),
                  ),
              }),
              Layer.succeed(DatabaseMaintenance, {
                inspect: () =>
                  Effect.succeed({
                    databaseBytes: 2000,
                    reclaimableBytes: 1000,
                    incrementalVacuumEnabled: false,
                    legacyDatabaseBytes: 4000,
                    legacyOnlyRecords: { projects: 0, threads: 0 },
                  }),
                compact: () =>
                  startServer.pipe(
                    Effect.map(() => {
                      calls.push("compact");
                      return {
                        beforeBytes: 2000,
                        afterBytes: 1000,
                        deletedEventCount: 1,
                        deletedReceiptCount: 0,
                      };
                    }),
                  ),
                removeLegacyDatabase: () => Effect.sync(() => calls.push("remove legacy")),
              }),
            ),
          ),
        );
      yield* doctor(true);
      assert.deepEqual(calls, []);
      yield* doctor(false);
      yield* startServer;
      assert.deepEqual(calls, [
        "pause",
        "ServerAlreadyRunningError",
        "compact",
        "resume",
        "server started",
      ]);

      calls.length = 0;
      const state = yield* makePersistedServerRuntimeState({
        config: { host: undefined, devUrl: undefined },
        port: 3773,
      });
      const refused = yield* Effect.scoped(
        acquireServerOwnership(serverRuntimeStatePath).pipe(
          Effect.tap((owner) => owner.publish(state)),
          Effect.andThen(doctor(false)),
        ),
      ).pipe(Effect.flip);
      assert.equal(
        refused.message,
        `Stop T3 Code server process ${state.pid}, which the background service did not start, before repairing the database.`,
      );
      assert.deepEqual(calls, ["pause", "resume"]);
    }).pipe(Effect.provide(layerHost)),
);

it.effect("warns how long reclaiming can take and reports each step with its elapsed time", () =>
  Effect.gen(function* () {
    const output: string[] = [];
    const steps = [
      ["prune-events", "65 seconds"],
      ["vacuum", "701 seconds"],
      ["rebuild-search", "1 second"],
      ["checkpoint", "1 second"],
    ] as const;
    const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const path = yield* Path.Path;
    yield* runDoctor(
      {
        dbPath: path.join(stateDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      },
      { fix: true, dryRun: false, interactive: false },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BootService.BootService)({
            withStopped: (operation) =>
              Effect.sync(() => output.push("<pause>")).pipe(
                Effect.andThen(operation),
                Effect.ensuring(Effect.sync(() => output.push("<resume>"))),
              ),
          }),
          Layer.succeed(DatabaseMaintenance, {
            inspect: () =>
              Effect.succeed({
                databaseBytes: 12.8 * 1024 ** 3,
                reclaimableBytes: 0,
                incrementalVacuumEnabled: false,
                legacyDatabaseBytes: null,
                legacyOnlyRecords: null,
              }),
            compact: (_databasePath, onStep) =>
              Effect.gen(function* () {
                for (const [step, duration] of steps) {
                  if (onStep) yield* onStep(step);
                  yield* TestClock.adjust(duration);
                }
                return {
                  beforeBytes: 12.8 * 1024 ** 3,
                  afterBytes: 12.8 * 1024 ** 3,
                  deletedEventCount: 0,
                  deletedReceiptCount: 0,
                };
              }),
            removeLegacyDatabase: () => Effect.void,
          }),
        ),
      ),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => {
          output.push(...args.join(" ").split("\n"));
        },
      }),
    );

    const paused = output.indexOf("<pause>");
    const resumed = output.indexOf("<resume>");
    assert.isAbove(paused, -1, "the repair must run with the service paused");
    const beforePause = output.slice(0, paused).join("\n");
    const description = beforePause.slice(beforePause.indexOf("Reclaim database space"));
    assert.include(description, "12.80 GiB", "the repair must state the database size up front");
    assert.match(description, /hour/, "the repair must warn it can take over an hour");
    const progress = output
      .slice(paused + 1, resumed)
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("Done"))
      .map((line) => /\[(\d+:\d{2})\]/.exec(line)?.[1] ?? `unprefixed: ${line}`);
    assert.deepEqual(
      progress,
      ["0:00", "1:05", "12:46", "12:47"],
      "each compaction step must print one line with the elapsed time as it starts",
    );
  }).pipe(Effect.provide(layerHost)),
);

const makeMultiSelectTerminal = (keys: ReadonlyArray<Terminal.UserInput>, onPrompt?: () => void) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      onPrompt?.();
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      for (const key of keys) {
        yield* Queue.offer(input, key);
      }
      yield* Queue.end(input);
      return input;
    }),
    readLine: Effect.succeed(""),
    display: () => Effect.void,
  });

it.effect(
  "doctorCommand refuses --fix with omitted or blank --base-dir before config/DB/manager I/O, inspects default home without prompting or creating missing lock, and refuses fenced default home",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* acquireIsolatedHomeFixture("t3-doctor-ruling5-", {
        createStateDir: true,
      });
      yield* SqlClient.SqlClient.use((sql) => sql`CREATE TABLE fixture (id INTEGER)`).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: path.join(fixture.stateDir, "statev2.sqlite") }),
        ),
      );
      const output: string[] = [];
      const captureConsole = Layer.succeed(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => {
          output.push(...args.join(" ").split("\n"));
        },
      });
      const envLayer = Layer.mergeAll(
        fixture.hostLayer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_HOME: fixture.baseDir } })),
        Layer.succeed(GlobalFlag.LogLevel, Option.none()),
        captureConsole,
      );
      const run = Command.runWith(doctorCommand, { version: "0.0.0-test" });

      // 1. `--fix` with omitted or blank `--base-dir` fails BEFORE config/DB/lock creation even when T3CODE_HOME is set.
      for (const args of [
        ["--fix"],
        ["--fix", "--base-dir", ""],
        ["--fix", "--base-dir", "   "],
      ] as const) {
        const err = yield* run(args).pipe(Effect.provide(envLayer), Effect.flip);
        assert.include(err.message, "--base-dir");
        assert.isFalse(
          yield* fs.exists(secretStoreLockPath(fixture.stateDir)),
          "refused --fix must not initialize secret-store.lock",
        );
      }

      // 2. Default-home inspection without secret-store.lock prints explicit-base guidance without creating the lock.
      output.length = 0;
      yield* run([]).pipe(Effect.provide(envLayer));
      assert.isFalse(
        yield* fs.exists(secretStoreLockPath(fixture.stateDir)),
        "default-home inspection must not create missing secret-store.lock",
      );
      assert.include(output.join("\n"), "--base-dir");

      // `--fix --dry-run` without `--base-dir` stays inspection-only.
      output.length = 0;
      yield* run(["--fix", "--dry-run"]).pipe(Effect.provide(envLayer));
      assert.isFalse(yield* fs.exists(secretStoreLockPath(fixture.stateDir)));
      assert.include(output.join("\n"), "--base-dir");

      // 3. Fenced default home (even without lock) refuses instead of printing guidance.
      yield* fs.writeFileString(
        path.join(fixture.stateDir, "environment-restore-journal.json"),
        '{"version":1}\n',
      );
      const fencedErr = yield* run([]).pipe(Effect.provide(envLayer), Effect.flip);
      assert.equal(fencedErr._tag, "SecretStoreAdmissionError");
      yield* fs.remove(path.join(fixture.stateDir, "environment-restore-journal.json"));

      // 4. Default home WITH existing secret-store.lock inspects under shared, prints explicit-base guidance, and never prompts.
      const initLock = acquireLayoutLock(fixture.stateDir, {
        mode: "shared",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      initLock.release();
      output.length = 0;
      let promptCalled = false;
      yield* run([]).pipe(
        Effect.provide(envLayer),
        Effect.provideService(
          Terminal.Terminal,
          makeMultiSelectTerminal([], () => {
            promptCalled = true;
          }),
        ),
      );
      assert.isFalse(
        promptCalled,
        "default-home inspection must not open an interactive repair prompt",
      );
      assert.include(output.join("\n"), "--base-dir");
      // Shared inspection lease is closed on return.
      const afterInspect = acquireLayoutLock(fixture.stateDir, {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: false,
      });
      afterInspect.release();
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "explicit-base doctor closes inspection before prompt/stop, applies database then legacy inside one stopped scope under owner -> exclusive layout, refuses active old owner, and releases locks before restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* acquireIsolatedHomeFixture("t3-doctor-stopped-scope-", {
        createStateDir: true,
      });
      const dbPath = path.join(fixture.stateDir, "statev2.sqlite");
      const serverRuntimeStatePath = path.join(fixture.stateDir, "server-runtime.json");
      const events: string[] = [];
      let inspectCount = 0;
      let exclusiveAtPrompt = false;
      let exclusiveBeforePause = false;
      let exclusiveAtRestart = false;
      let ownerAtRestart = false;
      let withStoppedCount = 0;
      const services =
        yield* Effect.context<Effect.Services<ReturnType<typeof acquireServerOwnership>>>();

      const probeExclusive = () => {
        try {
          const lease = acquireLayoutLock(fixture.stateDir, {
            mode: "exclusive",
            busyTimeoutMs: 0,
            createIfMissing: false,
          });
          lease.release();
          return "ok" as const;
        } catch {
          return "busy" as const;
        }
      };
      const probeOwner = () =>
        Effect.scoped(acquireServerOwnership(serverRuntimeStatePath)).pipe(
          Effect.result,
          Effect.map((res) => (res._tag === "Success" ? ("ok" as const) : res.failure._tag)),
          Effect.provide(services),
        );

      const maintenanceLayer = Layer.succeed(DatabaseMaintenance, {
        inspect: () =>
          Effect.sync(() => {
            inspectCount += 1;
            events.push(`inspect:${inspectCount}:${probeExclusive()}`);
            return {
              databaseBytes: 4000,
              reclaimableBytes: 2000,
              incrementalVacuumEnabled: false,
              legacyDatabaseBytes: 8000,
              legacyOnlyRecords: { projects: 0, threads: 0 },
            };
          }),
        compact: () =>
          Effect.gen(function* () {
            events.push(`compact:${yield* probeOwner()}:${probeExclusive()}`);
            return {
              beforeBytes: 4000,
              afterBytes: 2000,
              deletedEventCount: 2,
              deletedReceiptCount: 0,
            };
          }),
        removeLegacyDatabase: () =>
          Effect.gen(function* () {
            events.push(`legacy:${yield* probeOwner()}:${probeExclusive()}`);
          }),
      });
      const bootLayer = Layer.mock(BootService.BootService)({
        withStopped: (operation) =>
          Effect.gen(function* () {
            withStoppedCount += 1;
            exclusiveBeforePause = probeExclusive() === "ok";
            events.push("pause");
            return yield* operation;
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                exclusiveAtRestart = probeExclusive() === "ok";
                ownerAtRestart = (yield* probeOwner()) === "ok";
                events.push("resume");
              }),
            ),
          ),
      });

      const updateRecord = path.join(fixture.stateDir, ".service-update-pending");
      yield* fs.writeFileString(
        updateRecord,
        JSON.stringify({
          updateId: "pending-update",
          launcherBaseDir: fixture.baseDir,
        }),
      );
      const fix = runDoctor(
        { baseDir: fixture.baseDir, stateDir: fixture.stateDir, dbPath, serverRuntimeStatePath },
        { fix: true, dryRun: false, explicitBaseDir: true },
      ).pipe(Effect.provide(Layer.mergeAll(maintenanceLayer, bootLayer)));
      assert.propertyVal(yield* fix.pipe(Effect.flip), "reason", "service_update_pending");
      assert.deepEqual(events, []);
      yield* fs.remove(updateRecord);

      // 1. Prompt cancellation closes shared inspection before prompting and never stops service.
      yield* runDoctor(
        { baseDir: fixture.baseDir, stateDir: fixture.stateDir, dbPath, serverRuntimeStatePath },
        { fix: false, dryRun: false, interactive: true, explicitBaseDir: true },
      ).pipe(
        Effect.provide(Layer.mergeAll(maintenanceLayer, bootLayer)),
        Effect.provideService(
          Terminal.Terminal,
          makeMultiSelectTerminal([], () => {
            exclusiveAtPrompt = probeExclusive() === "ok";
          }),
        ),
      );
      assert.isTrue(exclusiveAtPrompt, "inspection shared lease must close before prompting");
      assert.equal(withStoppedCount, 0, "prompt cancellation must never stop service");

      // 2. Selecting both database and legacy runs BOTH inside ONE withStopped, database before legacy,
      //    with owner -> exclusive held across both and released BEFORE restart.
      events.length = 0;
      inspectCount = 0;
      yield* runDoctor(
        { baseDir: fixture.baseDir, stateDir: fixture.stateDir, dbPath, serverRuntimeStatePath },
        { fix: false, dryRun: false, interactive: true, explicitBaseDir: true },
      ).pipe(
        Effect.provide(Layer.mergeAll(maintenanceLayer, bootLayer)),
        Effect.provideService(
          Terminal.Terminal,
          makeMultiSelectTerminal([
            {
              input: Option.some(" "),
              key: { name: "space", ctrl: false, meta: false, shift: false },
            },
            {
              input: Option.none(),
              key: { name: "return", ctrl: false, meta: false, shift: false },
            },
          ]),
        ),
      );
      assert.equal(withStoppedCount, 1, "both repairs must share one withStopped operation");
      assert.isTrue(exclusiveBeforePause, "shared inspection must close before withStopped");
      assert.isTrue(
        exclusiveAtRestart,
        "exclusive layout must release before withStopped restarts",
      );
      assert.isTrue(ownerAtRestart, "owner lock must release before withStopped restarts");
      assert.deepEqual(events, [
        "inspect:1:busy",
        "pause",
        "inspect:2:busy",
        "compact:ServerAlreadyRunningError:busy",
        "legacy:ServerAlreadyRunningError:busy",
        "resume",
      ]);

      // 3. Active pre-lock old owner (live PID without ownerId) refuses with DatabaseInUseError
      //    even when no server-owner.sqlite is held.
      const legacyState = yield* makePersistedServerRuntimeState({
        config: { host: undefined, devUrl: undefined },
        port: 3773,
      });
      const { ownerId: _ignoredOwnerId, ...legacyWithoutOwnerId } = legacyState;
      yield* persistServerRuntimeState({
        path: serverRuntimeStatePath,
        state: { ...legacyWithoutOwnerId, startedAt: "2099-01-01T00:00:00.000Z" },
      });
      events.length = 0;
      const oldOwnerErr = yield* runDoctor(
        { baseDir: fixture.baseDir, stateDir: fixture.stateDir, dbPath, serverRuntimeStatePath },
        { fix: true, dryRun: false, interactive: false, explicitBaseDir: true },
      ).pipe(Effect.provide(Layer.mergeAll(maintenanceLayer, bootLayer)), Effect.flip);
      assert.equal(oldOwnerErr._tag, "DatabaseInUseError");
      assert.include(oldOwnerErr.message, String(legacyState.pid));
      assert.isFalse(events.some((entry) => entry.startsWith("compact:")));

      // 4. Fenced home refuses doctor before inspect or withStopped.
      yield* fs.remove(serverRuntimeStatePath);
      yield* fs.writeFileString(path.join(fixture.stateDir, SECRET_STORE_TRANSITION_DIR), "");
      events.length = 0;
      const fencedErr = yield* runDoctor(
        { baseDir: fixture.baseDir, stateDir: fixture.stateDir, dbPath, serverRuntimeStatePath },
        { fix: true, dryRun: false, interactive: false, explicitBaseDir: true },
      ).pipe(Effect.provide(Layer.mergeAll(maintenanceLayer, bootLayer)), Effect.flip);
      assert.equal(fencedErr._tag, "SecretStoreAdmissionError");
      assert.deepEqual(events, []);
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "doctorCommand reports a plain missing database read-only when the T3 home does not exist",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* acquireIsolatedHomeFixture("t3-doctor-absent-", {
        createStateDir: false,
      });
      const envLayer = Layer.mergeAll(
        fixture.hostLayer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_HOME: fixture.baseDir } })),
        Layer.succeed(GlobalFlag.LogLevel, Option.none()),
      );
      const run = Command.runWith(doctorCommand, { version: "0.0.0-test" });

      for (const args of [
        [],
        ["--dry-run"],
        ["--base-dir", fixture.baseDir],
        ["--base-dir", fixture.baseDir, "--fix"],
        ["--base-dir", fixture.baseDir, "--dry-run"],
        ["--base-dir", fixture.baseDir, "--fix", "--dry-run"],
      ] as const) {
        const err = yield* run(args).pipe(Effect.provide(envLayer), Effect.flip);
        assert.equal(
          err._tag,
          "DatabaseMissingError",
          `expected DatabaseMissingError for ${args.join(" ") || "(default)"}, got ${err._tag}: ${err.message}`,
        );
        assert.equal(err.message, "No existing T3 Code database was found in this data directory.");
        assert.isFalse(
          yield* fs.exists(fixture.baseDir),
          "absent home baseDir must not be created",
        );
        assert.isFalse(
          yield* fs.exists(fixture.stateDir),
          "absent home stateDir must not be created",
        );
        assert.isFalse(
          yield* fs.exists(secretStoreLockPath(fixture.stateDir)),
          "absent home must not create secret-store.lock",
        );
      }
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "doctorCommand --dry-run with explicit --base-dir never creates a missing coordination lock and still refuses a fenced home",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* acquireIsolatedHomeFixture("t3-doctor-dryrun-", {
        createStateDir: true,
      });
      yield* SqlClient.SqlClient.use((sql) => sql`CREATE TABLE fixture (id INTEGER)`).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: path.join(fixture.stateDir, "statev2.sqlite") }),
        ),
      );
      const output: string[] = [];
      const captureConsole = Layer.succeed(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => {
          output.push(...args.join(" ").split("\n"));
        },
      });
      const envLayer = Layer.mergeAll(
        fixture.hostLayer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_HOME: fixture.baseDir } })),
        Layer.succeed(GlobalFlag.LogLevel, Option.none()),
        captureConsole,
      );
      const run = Command.runWith(doctorCommand, { version: "0.0.0-test" });

      for (const args of [
        ["--base-dir", fixture.baseDir, "--dry-run"],
        ["--base-dir", fixture.baseDir, "--fix", "--dry-run"],
      ] as const) {
        output.length = 0;
        yield* run(args).pipe(Effect.provide(envLayer));
        assert.isFalse(
          yield* fs.exists(secretStoreLockPath(fixture.stateDir)),
          `--dry-run (${args.join(" ")}) must not create secret-store.lock`,
        );
        const combined = output.join("\n");
        assert.include(
          combined,
          "Cannot inspect this T3 home without initializing its coordination lock.",
        );
        assert.include(combined, "Dry run: nothing changed.");
      }

      yield* fs.makeDirectory(path.join(fixture.stateDir, "secrets"), { mode: 0o700 });
      yield* Effect.promise(async () => {
        const lease = acquireLayoutLock(fixture.stateDir, {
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
      yield* fs.remove(secretStoreLockPath(fixture.stateDir));
      output.length = 0;
      yield* run(["--base-dir", fixture.baseDir, "--dry-run"]).pipe(Effect.provide(envLayer));
      assert.include(output.join("\n"), "Secret store: sealed (V2)");
      assert.include(output.join("\n"), "Dry run: nothing changed.");
      assert.isFalse(yield* fs.exists(secretStoreLockPath(fixture.stateDir)));

      // Fenced home must still fail under --dry-run without creating secret-store.lock.
      yield* fs.writeFileString(
        path.join(fixture.stateDir, "environment-restore-journal.json"),
        '{"version":1}\n',
      );
      const fencedErr = yield* run(["--base-dir", fixture.baseDir, "--dry-run"]).pipe(
        Effect.provide(envLayer),
        Effect.flip,
      );
      assert.equal(fencedErr._tag, "SecretStoreAdmissionError");
      assert.isFalse(yield* fs.exists(secretStoreLockPath(fixture.stateDir)));
    }).pipe(Effect.provide(layerHost)),
);
