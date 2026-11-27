import { resolveProviderInstanceEnabled, type ProviderInstanceConfig } from "@t3tools/contracts";
import type {
  PiDurableExecution,
  PiDurableExecutionPolicy,
} from "@t3tools/contracts/piDurableHost";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  allowsPiDurableExecution,
  HostError,
  isPiDurableDriver,
} from "@t3tools/provider-pi-durable/server";
import { PiDurableSettings } from "@t3tools/provider-pi-durable/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeSettings = Schema.decodeUnknownOption(PiDurableSettings);

/** @public */
export function piDurableExecutionPolicy(
  instance: ProviderInstanceConfig | undefined,
  policy: ProviderAdapterV2RuntimePolicy,
): PiDurableExecutionPolicy {
  const config = Option.getOrUndefined(decodeSettings(instance?.config ?? {}));
  return {
    runtimeMode: policy.runtimeMode,
    interactionMode: policy.interactionMode,
    ...(policy.maxRuntimeMode === undefined ? {} : { maxRuntimeMode: policy.maxRuntimeMode }),
    fullAccessOptIn:
      instance !== undefined &&
      isPiDurableDriver(instance.driver) &&
      resolveProviderInstanceEnabled(instance) &&
      config?.fullAccessOptIn === true,
  };
}

export const makePiDurableExecution = Effect.fn("PiDurableExecution.prepare")(function* (input: {
  policy: PiDurableExecutionPolicy;
  cwd: string;
  threadId: string;
}) {
  if (!allowsPiDurableExecution(input.policy))
    return yield* new HostError({ code: "unsupported-runtime-mode" });
  if (!input.cwd.startsWith("/") || input.cwd.includes("\0"))
    return yield* new HostError({ code: "unsafe-path" });
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const user = yield* HostProcess.Username;
  const searchPath = environment.PATH?.split(":")
    .filter((part) => part.startsWith("/"))
    .join(":");
  return {
    cwd: input.cwd,
    policy: input.policy,
    environment: {
      PATH: searchPath || "/usr/bin:/bin",
      HOME: home,
      ...(user === null ? {} : { USER: user, LOGNAME: user }),
      ...(environment.TMPDIR?.startsWith("/") ? { TMPDIR: environment.TMPDIR } : {}),
      ...(environment.LANG === undefined ? {} : { LANG: environment.LANG }),
      ...(environment.LC_ALL === undefined ? {} : { LC_ALL: environment.LC_ALL }),
      ...(environment.LC_CTYPE === undefined ? {} : { LC_CTYPE: environment.LC_CTYPE }),
      T3CODE_THREAD_ID: input.threadId,
    },
  } satisfies PiDurableExecution;
});
