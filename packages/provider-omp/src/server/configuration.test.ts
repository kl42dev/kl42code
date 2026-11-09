import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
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

/** Answers each command from `replies`; a command without one is unknown to this runtime. */
const makeFakeOmp = (replies: Record<string, unknown>) =>
  Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const received: Array<Record<string, unknown>> = [];
    const emit = (record: Record<string, unknown>) =>
      Queue.offer(stdout, new TextEncoder().encode(`${encodeJsonLine(record)}\n`));
    let buffered = "";
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        received.push({
          cwd: command._tag === "StandardCommand" ? command.options.cwd : undefined,
        });
        yield* emit({ type: "ready", protocolVersion: 1 });
        return ChildProcessSpawner.makeHandle({
          // Outside the valid pid range, so OmpRpc's process-group kill never lands.
          pid: ChildProcessSpawner.ProcessId(999_999_999),
          exitCode: Effect.never,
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
                const response = { type: "response", id: record["id"], command: type };
                yield* emit(
                  type in replies
                    ? { ...response, success: true, data: replies[type] }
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
    const run = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
      effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    return { configuration, received, run };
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
      omp.received.map((record) => ("cwd" in record ? record["cwd"] : record["type"])),
      ["/work/app", "set_setting", "/work/app", "unset_setting"],
    );
    assert.deepInclude(omp.received[1], { path: "modelRoleStorage", value: "project" });
  }),
);

it.effect("reports a runtime without settings RPC as unsupported, and rejects malformed data", () =>
  Effect.gen(function* () {
    const old = yield* makeFakeOmp({});
    const unsupported = yield* old
      .run(old.configuration.getModelRoles(undefined))
      .pipe(Effect.flip);
    assert.equal(unsupported.reason, "unsupported");
    assert.include(unsupported.message, "get_model_roles");

    const broken = yield* makeFakeOmp({ get_model_roles: { storage: "elsewhere", roles: [] } });
    const failed = yield* broken
      .run(broken.configuration.getModelRoles(undefined))
      .pipe(Effect.flip);
    assert.equal(failed.reason, "failed");
  }),
);
