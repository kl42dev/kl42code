import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  nativeKind,
  NODE_FILE,
  type Manifest,
} from "../../packages/provider-pi-durable/runtime/format.ts";

export const WS_TEAM_ID = "5X68L55TNU";

class PiDurableCodeSignatureError extends Schema.TaggedError<
  PiDurableCodeSignatureError,
  { readonly brand: unique symbol }
>()("PiDurableCodeSignatureError", {
  asset: Schema.String,
  step: Schema.Literals(["sign", "verify", "inspect", "team-and-runtime"]),
}) {
  override get message() {
    return `Pi Durable signature check failed (${this.step}) for ${this.asset}.`;
  }
}

const codesign = Effect.fn("piDurableBuild.codesign")(function* (
  step: "sign" | "verify" | "inspect",
  asset: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("/usr/bin/codesign", args, { stdout: "ignore", stderr: "pipe" }),
  );
  const [output, code] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (Number(code) !== 0) return yield* new PiDurableCodeSignatureError({ asset, step });
  return output;
}, Effect.scoped);

export const verifyMacPiDurableRuntimeSignatures = Effect.fn("piDurableBuild.verifyMacSignatures")(
  function* (directory: string, manifest: Manifest) {
    const path = yield* Path.Path;
    for (const { path: asset } of manifest.files) {
      if (nativeKind(asset) === undefined) continue;
      const fullPath = path.join(directory, asset);
      yield* codesign("verify", asset, ["--verify", "--strict", fullPath]);
      const metadata = yield* codesign("inspect", asset, ["-dvv", fullPath]);
      if (
        !metadata.split("\n").includes(`TeamIdentifier=${WS_TEAM_ID}`) ||
        !/flags=0x[0-9a-f]+\([^)]*\bruntime\b/u.test(metadata)
      ) {
        return yield* new PiDurableCodeSignatureError({ asset, step: "team-and-runtime" });
      }
    }
  },
);

export const signMacPiDurableRuntime = Effect.fn("piDurableBuild.signMacRuntime")(
  function* (input: {
    readonly directory: string;
    readonly manifest: Manifest;
    readonly identity: string;
    readonly keychain: string | undefined;
    readonly nodeEntitlements: string;
  }) {
    const path = yield* Path.Path;
    for (const { path: asset } of input.manifest.files) {
      if (nativeKind(asset) === undefined) continue;
      yield* codesign("sign", asset, [
        "--force",
        "--sign",
        input.identity,
        "--options",
        "runtime",
        "--timestamp",
        ...(input.keychain === undefined ? [] : ["--keychain", input.keychain]),
        ...(asset === NODE_FILE
          ? ["--identifier", "t3-pi-durable-node", "--entitlements", input.nodeEntitlements]
          : []),
        path.join(input.directory, asset),
      ]);
    }
    yield* verifyMacPiDurableRuntimeSignatures(input.directory, input.manifest);
  },
);
