import { PiDurableModelCatalog, PiDurableModelConfig } from "@t3tools/contracts/piDurableHost";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  hasHostRecord,
  isHostError,
  makePiDurableDriver,
} from "@t3tools/provider-pi-durable/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ProcessRunner from "../../processRunner.ts";
import * as RuntimeAvailability from "../PiDurableRuntimeAvailability.ts";
import type { PiDurableHostLifecycle } from "../PiDurableHostLifecycle.ts";
import { resolvePiDurableInstanceModelConfig } from "../piDurableInstanceModelConfig.ts";
import { makePiDurableCodingSessionRuntime } from "../piDurableSessionRuntime.ts";

const decodeCatalog = Schema.decodeUnknownOption(Schema.fromJsonString(PiDurableModelCatalog));
const encodeModel = Schema.encodeOption(Schema.fromJsonString(PiDurableModelConfig));

export const PiDurableDriver = makePiDurableDriver(
  Effect.fn("PiDurableDriver.resolve")(function* ({ instanceId, enabled, config }) {
    if (!enabled) return "instance-disabled" as const;
    if (config.fullAccessOptIn !== true || config.model === undefined)
      return "invalid-configuration" as const;
    const staged = yield* (yield* RuntimeAvailability.PiDurableRuntimeAvailability).resolve;
    if (typeof staged === "string") return staged;
    const { settings, paths } = yield* ProviderHost.ProviderHost;
    const location = yield* Effect.try({
      try: () => hasHostRecord(paths, instanceId),
      catch: (cause) => {
        if (
          isHostError(cause) &&
          (cause.code === "unsafe-path" ||
            cause.code === "unsupported-filesystem" ||
            cause.code === "socket-path-too-long")
        )
          return cause.code;
        return "host-unreachable" as const;
      },
    }).pipe(Effect.result);
    if (location._tag === "Failure") return location.failure;
    const snapshot = yield* settings.get.pipe(Effect.option);
    if (Option.isNone(snapshot)) return "invalid-configuration" as const;
    const resolved = yield* resolvePiDurableInstanceModelConfig(
      snapshot.value.providerInstances[instanceId],
    );
    if (resolved === null) return "credential-unavailable" as const;
    const configJson = encodeModel(resolved.model);
    if (Option.isNone(configJson)) return "invalid-configuration" as const;
    const result = yield* (yield* ProcessRunner.ProcessRunner)
      .run({
        command: staged.executable,
        args: [staged.entry, "--describe-models"],
        cwd: paths.baseDir,
        env: { PATH: "/usr/bin:/bin" },
        extendEnv: false,
        stdin: configJson.value,
        maxOutputBytes: 256 * 1024,
        timeout: "5 seconds",
      })
      .pipe(Effect.option);
    if (Option.isNone(result) || result.value.code !== 0) return "model-unavailable" as const;
    const models = decodeCatalog(result.value.stdout);
    if (Option.isNone(models) || models.value.length === 0) return "model-unavailable" as const;
    const context = yield* Effect.context<
      | PiDurableHostLifecycle
      | ProviderHost.ProviderHost
      | SecretResolver
      | FileSystem.FileSystem
      | Path.Path
      | SecureRandom.SecureRandom
    >();
    return {
      models: models.value,
      version: staged.runtime.piDurableVersion,
      openSession: (open: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
        makePiDurableCodingSessionRuntime(open, { enabled }).pipe(Effect.provideContext(context)),
    };
  }),
);
