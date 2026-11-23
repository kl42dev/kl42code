import type { ManagedProviderHostReason } from "@t3tools/contracts";
import type { PiDurableRuntime } from "@t3tools/contracts/piDurableHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";

interface RuntimeLaunch {
  readonly executable: string;
  readonly entry: string;
  readonly runtime: PiDurableRuntime;
}

export class PiDurableRuntimeAvailability extends Context.Service<
  PiDurableRuntimeAvailability,
  { readonly resolve: Effect.Effect<RuntimeLaunch | ManagedProviderHostReason> }
>()("t3/provider/PiDurableRuntimeAvailability") {}

export const layer = Layer.effect(
  PiDurableRuntimeAvailability,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const executable = yield* HostProcess.ExecutablePath;
    const digestService = yield* Digest.Digest;
    const version = "1.6.0";
    const resolve = Effect.gen(function* () {
      if (!import.meta.url.endsWith(".ts")) return "missing-resource" as const;
      const entry = yield* path.fromFileUrl(
        new URL("../../../../packages/provider-pi-durable/src/host/main.ts", import.meta.url),
      );
      const source = yield* fs.readFile(entry);
      const digest = yield* digestService.digest(
        Digest.sha256,
        new TextEncoder().encode(`${entry}\0${version}\0${new TextDecoder().decode(source)}`),
      );
      return {
        executable,
        entry,
        runtime: {
          pin: { id: "source", digest: Buffer.from(digest).toString("hex") },
          piDurableVersion: version,
          storage: { format: 2, writer: version },
        },
      };
    }).pipe(Effect.orElseSucceed(() => "missing-resource" as const));
    return PiDurableRuntimeAvailability.of({ resolve });
  }),
);
