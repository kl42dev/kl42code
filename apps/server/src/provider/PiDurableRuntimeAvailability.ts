import type { PiDurableRuntime } from "@t3tools/contracts/piDurableHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { isTarget } from "../../../../packages/provider-pi-durable/runtime/format.ts";
import {
  isPiDurableRuntimeUnavailable,
  type RuntimeUnavailableReason,
} from "../../../../packages/provider-pi-durable/runtime/unavailable.ts";
import * as ServerConfig from "../config.ts";
import {
  resolveProductRuntimeResource,
  stagePiDurableRuntime,
  verifyRetainedPiDurableRuntime,
  type StagedPiDurableRuntime,
} from "./pinnedPiDurableRuntime.ts";

type LaunchUnavailableReason =
  | Exclude<typeof RuntimeUnavailableReason.Type, "unsupported-target">
  | "unsupported-platform"
  | "development-disabled";

export class PiDurableRuntimeAvailability extends Context.Service<
  PiDurableRuntimeAvailability,
  {
    readonly resolve: Effect.Effect<StagedPiDurableRuntime | LaunchUnavailableReason>;
    readonly verifyRetained: (runtime: PiDurableRuntime) => Promise<void>;
  }
>()("t3/provider/PiDurableRuntimeAvailability") {}

function developmentResource(environment: NodeJS.ProcessEnv) {
  const directory = environment.T3CODE_DEV_PI_DURABLE_RUNTIME_DIR?.trim();
  const expectedDigest = environment.T3CODE_DEV_PI_DURABLE_MANIFEST_SHA256?.trim();
  return directory && expectedDigest ? { directory, expectedDigest } : undefined;
}

const make = Effect.gen(function* () {
  const { baseDir, devEnablePiDurable, providerResourcesDir } = yield* ServerConfig.ServerConfig;
  const target = `${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`;
  const isExecutable = yield* HostProcess.IsExecutable;
  const resource =
    resolveProductRuntimeResource({
      isExecutable,
      executablePath: yield* HostProcess.ExecutablePath,
      bundleDir: import.meta.dirname,
      desktopResourcesDir: providerResourcesDir,
    }) ??
    (devEnablePiDurable === true && !isExecutable && import.meta.url.endsWith(".ts")
      ? developmentResource(yield* HostProcess.Environment)
      : undefined);

  const resolve = Effect.fn("PiDurableRuntimeAvailability.resolve")(function* () {
    if (devEnablePiDurable !== true) {
      return isTarget(target)
        ? ("development-disabled" as const)
        : ("unsupported-platform" as const);
    }
    return yield* Effect.tryPromise({
      try: () => stagePiDurableRuntime(baseDir, resource, target),
      catch: (cause): LaunchUnavailableReason => {
        if (!isPiDurableRuntimeUnavailable(cause)) return "stage-failed";
        return cause.reason === "unsupported-target" ? "unsupported-platform" : cause.reason;
      },
    }).pipe(Effect.catch(Effect.succeed));
  });

  return PiDurableRuntimeAvailability.of({
    resolve: resolve(),
    verifyRetained: async (runtime) => {
      await verifyRetainedPiDurableRuntime(baseDir, runtime, target);
    },
  });
});

export const layer = Layer.effect(PiDurableRuntimeAvailability, make);
