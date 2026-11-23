import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  type Target,
  verifyRuntimeTree,
} from "../../packages/provider-pi-durable/runtime/format.ts";
import { isPiDurableRuntimeUnavailable } from "../../packages/provider-pi-durable/runtime/unavailable.ts";

export const PI_DURABLE_RUNTIME_DIR_ENV = "T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR";
export const PI_DURABLE_RUNTIME_TARGET_ENV = "T3CODE_BUILD_PI_DURABLE_TARGET";
export const PI_DURABLE_MANIFEST_DIGEST_ENV = "T3CODE_BUILD_PI_DURABLE_MANIFEST_SHA256";
export const requirePiDurableRuntime = Config.Boolean("T3CODE_BUILD_REQUIRE_PI_DURABLE").pipe(
  Config.withDefault(false),
);

class PiDurableBuildInputError extends Schema.TaggedError<
  PiDurableBuildInputError,
  { readonly brand: unique symbol }
>()("PiDurableBuildInputError", { detail: Schema.String }) {
  override get message() {
    return `Pi Durable build input: ${this.detail}`;
  }
}

export const checkPiDurableBuildResource = Effect.fn("piDurableBuild.checkResource")(function* (
  directory: string,
  target: Target,
  expectedDigest?: string,
) {
  return yield* Effect.tryPromise({
    try: () =>
      verifyRuntimeTree(directory, {
        target,
        ...(expectedDigest === undefined ? {} : { expectedDigest }),
      }),
    catch: (cause) =>
      new PiDurableBuildInputError({
        detail: isPiDurableRuntimeUnavailable(cause)
          ? cause.reason
          : "resource could not be verified",
      }),
  });
});

export const readPiDurableBuildInput = Effect.fn("piDurableBuild.readInput")(function* (
  target: Target | undefined,
) {
  if (target === undefined) return undefined;
  const configured = yield* Config.String(PI_DURABLE_RUNTIME_DIR_ENV).pipe(Config.option);
  const directory = Option.getOrUndefined(configured)?.trim();
  if (!directory) {
    if (!(yield* requirePiDurableRuntime)) return undefined;
    return yield* new PiDurableBuildInputError({
      detail: `Set ${PI_DURABLE_RUNTIME_DIR_ENV} to the prepared ${target} runtime.`,
    });
  }
  const path = yield* Path.Path;
  const source = path.resolve(directory);
  const verified = yield* checkPiDurableBuildResource(source, target);
  return { directory: source, digest: verified.digest, manifest: verified.manifest, target };
});

export type PiDurableBuildInput = Exclude<
  Effect.Success<ReturnType<typeof readPiDurableBuildInput>>,
  undefined
>;

export const copyPiDurableBuildInput = Effect.fn("piDurableBuild.copyInput")(function* (
  input: PiDurableBuildInput,
  destination: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.copy(input.directory, destination, { overwrite: false, preserveTimestamps: true });
  yield* checkPiDurableBuildResource(destination, input.target, input.digest);
});

export const assertCompiledPiDurablePin = Effect.fn("piDurableBuild.assertCompiledPin")(function* (
  artifacts: ReadonlyArray<string>,
  digest: string,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const artifact of artifacts) {
    const bytes = Buffer.from(yield* fs.readFile(artifact));
    if (bytes.includes(digest)) return;
  }
  return yield* new PiDurableBuildInputError({
    detail: `The server bundle does not anchor this runtime. Rebuild with ${PI_DURABLE_RUNTIME_DIR_ENV} pointing to the same prepared runtime.`,
  });
});

export const smokePackagedPiDurableRuntime = Effect.fn("piDurableBuild.smokeInstalled")(
  function* (input: {
    readonly directory: string;
    readonly target: Target;
    readonly digest: string;
  }) {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const executable = yield* HostProcess.ExecutablePath;
    const fixture = yield* path.fromFileUrl(
      new URL(
        "../../apps/server/src/provider/testFixtures/piDurableRuntime.smoke.ts",
        import.meta.url,
      ),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(
        executable,
        [
          fixture,
          "--runtime-dir",
          input.directory,
          "--sha256",
          input.digest,
          ...(input.target === "darwin-arm64" ? ["--verify-mac-signature"] : []),
        ],
        { stdout: "inherit", stderr: "inherit", env: { PATH: "" }, extendEnv: false },
      ),
    );
    if (Number(yield* child.exitCode) !== 0) {
      return yield* new PiDurableBuildInputError({ detail: "staged runtime smoke failed" });
    }
  },
  Effect.scoped,
);
