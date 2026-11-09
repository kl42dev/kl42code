import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeOmpConfiguration } from "./configuration.ts";

const decodeJsonLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const STORAGE_SETTING = {
  path: "modelRoleStorage",
  tab: "model",
  kind: "submenu",
  valueType: "enum",
  label: "Model Role Storage",
  description: "Where model selector role assignments are saved",
  value: "project",
  isSet: true,
  visible: true,
};
const ROLES = { storage: "global", roles: [] };

/** The process never answers this command. */
const HANG = Symbol("hang");
/** The process exits with code 1 instead of answering this command. */
const EXIT = Symbol("exit");

/**
 * Answers each command from `replies`, after its entry in `gates` opens; a command without a
 * reply is unknown to this runtime. Each spawn is recorded with the number of processes alive then.
 */
const makeFakeOmp = (
  replies: Record<string, unknown>,
  gates: Record<string, Deferred.Deferred<void>> = {},
) =>
  Effect.sync(() => {
    const received: Array<Record<string, unknown>> = [];
    const spawns: Array<{ cwd: string | undefined; alive: number; command?: string }> = [];
    let alive = 0;
    let maxAlive = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const cwd = command._tag === "StandardCommand" ? command.options.cwd : undefined;
        const spawn: (typeof spawns)[number] = { cwd, alive };
        spawns.push(spawn);
        alive += 1;
        maxAlive = Math.max(maxAlive, alive);
        yield* Effect.addFinalizer(() => Effect.sync(() => (alive -= 1)));
        const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const emit = (record: Record<string, unknown>) =>
          Queue.offer(stdout, new TextEncoder().encode(`${encodeJsonLine(record)}\n`));
        let buffered = "";
        yield* emit({ type: "ready", protocolVersion: 1 });
        return ChildProcessSpawner.makeHandle({
          // Outside the valid pid range, so OmpRpc's process-group kill never lands.
          pid: ChildProcessSpawner.ProcessId(999_999_999),
          exitCode: Deferred.await(exitCode),
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach((chunk: Uint8Array) =>
            Effect.gen(function* () {
              buffered += new TextDecoder().decode(chunk);
              const lines = buffered.split("\n");
              buffered = lines.pop() ?? "";
              for (const line of lines.filter((candidate) => candidate.length > 0)) {
                const record = decodeJsonLine(line) as Record<string, unknown>;
                received.push(record);
                const type = String(record["type"]);
                spawn.command = type;
                const reply = replies[type];
                if (reply === HANG) continue;
                if (reply === EXIT) {
                  yield* Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(1));
                  yield* Queue.end(stdout);
                  continue;
                }
                const gate = gates[type];
                if (gate !== undefined) yield* Deferred.await(gate);
                const response = { type: "response", id: record["id"], command: type };
                yield* emit(
                  type in replies
                    ? { ...response, success: true, data: reply }
                    : { ...response, success: false, error: `Unknown command: ${type}` },
                );
              }
            }),
          ),
          stdout: Stream.fromQueue(stdout),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    const configuration = makeOmpConfiguration(
      { enabled: true, binaryPath: "omp", launchArgs: "", customModels: [] },
      {},
    );
    const run = <A, E>(
      effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>,
    ) =>
      effect.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provide(NodeFileSystem.layer),
      );
    return {
      configuration,
      received,
      spawns,
      run,
      alive: () => alive,
      maxAlive: () => maxAlive,
    };
  });

it.effect("writes a setting in the project's directory and clears it when no value is given", () =>
  Effect.gen(function* () {
    const omp = yield* makeFakeOmp({
      set_setting: STORAGE_SETTING,
      unset_setting: { ...STORAGE_SETTING, value: "global" },
    });
    const written = yield* omp.run(
      omp.configuration.setSetting({
        cwd: "/work/app",
        path: "modelRoleStorage",
        value: "project",
      }),
    );
    assert.equal(written.value, "project");
    const cleared = yield* omp.run(
      omp.configuration.setSetting({ cwd: "/work/app", path: "modelRoleStorage" }),
    );
    assert.equal(cleared.value, "global");
    assert.deepEqual(
      omp.spawns.map((spawn) => spawn.cwd),
      ["/work/app", "/work/app"],
    );
    assert.deepEqual(
      omp.received.map((record) => record["type"]),
      ["set_setting", "unset_setting"],
    );
    assert.deepInclude(omp.received[0], { path: "modelRoleStorage", value: "project" });
  }),
);

it.effect("runs machine-scope requests in an empty directory and writes roles globally", () =>
  Effect.gen(function* () {
    const omp = yield* makeFakeOmp({ get_model_roles: ROLES, set_model_role: ROLES });
    yield* omp.run(omp.configuration.getModelRoles(undefined));
    const cwd = omp.spawns[0]?.cwd;
    assert.isString(cwd);
    assert.notEqual(cwd, process.cwd());
    const fileSystem = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer));
    assert.isFalse(yield* fileSystem.exists(cwd ?? ""));

    const rejected = yield* omp
      .run(
        omp.configuration.setModelRole({
          cwd: undefined,
          role: "smol",
          model: "a/b",
          scope: "project",
        }),
      )
      .pipe(Effect.flip);
    assert.equal(rejected.reason, "project_required");
    assert.equal(omp.spawns.length, 1);

    yield* omp.run(omp.configuration.setModelRole({ cwd: undefined, role: "smol", model: "a/b" }));
    assert.deepInclude(omp.received.at(-1), { type: "set_model_role", scope: "global" });
  }),
);

it.effect("reports a runtime without settings RPC as unsupported, and rejects malformed data", () =>
  Effect.gen(function* () {
    const old = yield* makeFakeOmp({});
    const unsupported = yield* old
      .run(old.configuration.getModelRoles("/work/app"))
      .pipe(Effect.flip);
    assert.equal(unsupported.reason, "unsupported");
    assert.include(unsupported.message, "get_model_roles");

    const broken = yield* makeFakeOmp({ get_model_roles: { storage: "elsewhere", roles: [] } });
    const failed = yield* broken
      .run(broken.configuration.getModelRoles("/work/app"))
      .pipe(Effect.flip);
    assert.equal(failed.reason, "failed");
  }),
);

it.effect("fails and stops OMP when it hangs or exits before answering", () =>
  Effect.gen(function* () {
    const omp = yield* makeFakeOmp({ get_settings: HANG, get_model_roles: EXIT });
    const pending = yield* omp
      .run(omp.configuration.getSettings("/work/app"))
      .pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("30 seconds");
    const hung = yield* Fiber.join(pending);
    assert.equal(hung.reason, "failed");
    assert.include(hung.message, "timed out");
    assert.equal(omp.alive(), 0);

    const exited = yield* omp.run(omp.configuration.getModelRoles("/work/app")).pipe(Effect.flip);
    assert.equal(exited.reason, "failed");
    assert.include(exited.message, "exited with code 1");
    assert.equal(omp.alive(), 0);
  }),
);

it.effect("runs at most two OMP processes per instance and gives a write its own", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const omp = yield* makeFakeOmp(
      {
        get_settings: { tabs: [], settings: [] },
        get_model_roles: ROLES,
        set_setting: STORAGE_SETTING,
      },
      { get_settings: gate, get_model_roles: gate, set_setting: gate },
    );
    const requests = yield* Effect.all(
      [
        omp.run(omp.configuration.getSettings("/work/app")),
        omp.run(omp.configuration.getModelRoles("/work/app")),
        omp.run(omp.configuration.getModelRoles("/work/app")),
        omp.run(
          omp.configuration.setSetting({
            cwd: "/work/app",
            path: "modelRoleStorage",
            value: "project",
          }),
        ),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    assert.equal(omp.alive(), 2);
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(requests);
    assert.equal(omp.spawns.length, 4);
    assert.equal(omp.maxAlive(), 2);
    assert.equal(omp.spawns.find((spawn) => spawn.command === "set_setting")?.alive, 0);
  }),
);

it.effect("does not let reads that arrive after a waiting write overtake it", () =>
  Effect.gen(function* () {
    const settingsGate = yield* Deferred.make<void>();
    const rolesGate = yield* Deferred.make<void>();
    const omp = yield* makeFakeOmp(
      {
        get_settings: { tabs: [], settings: [] },
        get_model_roles: ROLES,
        set_setting: STORAGE_SETTING,
      },
      { get_settings: settingsGate, get_model_roles: rolesGate },
    );
    const settle = TestClock.adjust("1 second");
    const firstRead = yield* Effect.forkChild(omp.run(omp.configuration.getSettings("/work/app")));
    yield* settle;
    const secondRead = yield* Effect.forkChild(
      omp.run(omp.configuration.getModelRoles("/work/app")),
    );
    yield* settle;
    const write = yield* Effect.forkChild(
      omp.run(
        omp.configuration.setSetting({
          cwd: "/work/app",
          path: "modelRoleStorage",
          value: "project",
        }),
      ),
    );
    yield* settle;
    const laterRead = yield* Effect.forkChild(omp.run(omp.configuration.getSettings("/work/app")));
    yield* settle;

    // One read finishes while the other still holds its permit: the write still cannot run,
    // and the read that came after it must keep waiting behind it.
    yield* Deferred.succeed(settingsGate, undefined);
    yield* Fiber.join(firstRead);
    yield* settle;
    assert.deepEqual(
      omp.spawns.map((spawn) => spawn.command),
      ["get_settings", "get_model_roles"],
    );

    yield* Deferred.succeed(rolesGate, undefined);
    yield* Fiber.join(secondRead);
    yield* Fiber.join(write);
    yield* Fiber.join(laterRead);
    assert.deepEqual(
      omp.spawns.map((spawn) => spawn.command),
      ["get_settings", "get_model_roles", "set_setting", "get_settings"],
    );
    assert.equal(omp.spawns[2]?.alive, 0);
  }),
);

it.effect("frees the queue when requests waiting behind a hung OMP time out", () =>
  Effect.gen(function* () {
    const omp = yield* makeFakeOmp({
      get_model_roles: HANG,
      set_setting: HANG,
      get_settings: { tabs: [], settings: [] },
    });
    const queued = yield* Effect.all(
      [
        Effect.flip(omp.run(omp.configuration.getModelRoles("/work/app"))),
        Effect.flip(omp.run(omp.configuration.getModelRoles("/work/app"))),
        Effect.flip(
          omp.run(
            omp.configuration.setSetting({
              cwd: "/work/app",
              path: "modelRoleStorage",
              value: "project",
            }),
          ),
        ),
        Effect.flip(omp.run(omp.configuration.getModelRoles("/work/app"))),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("30 seconds");
    const failures = yield* Fiber.join(queued);
    assert.deepEqual(
      failures.map((failure) => failure.reason),
      ["failed", "failed", "failed", "failed"],
    );
    assert.equal(omp.alive(), 0);

    const settings = yield* omp.run(omp.configuration.getSettings("/work/app"));
    assert.deepEqual(settings.settings, []);
  }),
);
