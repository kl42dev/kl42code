import {
  StopProviderHostError,
  isManagedDriverAllowed,
  type ExecutionEnvironmentCapabilities,
  type ManagedProviderHost,
  type ManagedProviderHostReason,
  type ManagedPolicySummary,
  type SecretReference,
  ProviderDriverKind,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import { PiDurableModelConfig } from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export const PI_DURABLE_DRIVER = ProviderDriverKind.make("piDurable");

export function canConfigurePiDurable(
  capabilities: ExecutionEnvironmentCapabilities | undefined,
  policy: ManagedPolicySummary | undefined,
) {
  return (
    capabilities?.piDurableDevelopment === true && isManagedDriverAllowed(policy, PI_DURABLE_DRIVER)
  );
}

export function showsPiDurableInstance(
  canConfigure: boolean,
  provider: ServerProvider | undefined,
) {
  return canConfigure || provider?.managedHost?.epoch !== undefined;
}

export function canStopManagedHost(host: ManagedProviderHost) {
  return host.epoch !== undefined && host.phase !== "stopping" && host.phase !== "stopped";
}

export function canRemoveManagedProvider(provider: ServerProvider | undefined) {
  return (
    provider?.driver !== PI_DURABLE_DRIVER ||
    (provider.managedHost !== undefined && provider.managedHost.epoch === undefined)
  );
}

const phases = {
  running: msg("Running"),
  idle: msg("Idle"),
  stopping: msg("Stopping"),
  stopped: msg("Stopped"),
  unavailable: msg("Unavailable"),
  "recovery-required": msg("Recovery required"),
} satisfies Record<ManagedProviderHost["phase"], string>;

const reasons = {
  "development-disabled": msg("Pi Durable is disabled on this server."),
  "instance-disabled": msg("This provider instance is turned off."),
  "instance-host-must-stop": msg("Stop the host before removing this provider."),
  "policy-denied": msg("This environment's policy blocks Pi Durable."),
  "invalid-configuration": msg("Check the model, secret reference and Full access setting."),
  "unsupported-platform": msg("Pi Durable requires a Mac with Apple silicon or 64-bit x86 Linux."),
  "unsupported-filesystem": msg("Pi Durable needs a supported local file system."),
  "socket-path-too-long": msg("Use a shorter path for this environment's T3 home."),
  "missing-resource": msg("The Pi Durable runtime is missing."),
  "wrong-target": msg("The runtime is for a different operating system or processor."),
  "invalid-manifest": msg("The runtime's file list could not be read."),
  "digest-mismatch": msg("A runtime file failed its integrity check."),
  "unsafe-path": msg("The runtime or host files could not be opened safely."),
  "file-closure-mismatch": msg("The runtime has missing or unexpected files."),
  "unsupported-executable": msg("The runtime executable is incompatible."),
  "incompatible-pin": msg("This server cannot use the installed runtime version."),
  "corrupt-stage": msg("The saved runtime failed verification."),
  "staging-busy": msg("The runtime is already being prepared."),
  "stage-failed": msg("The runtime could not be prepared."),
  "credential-unavailable": msg("The saved secret reference did not return a usable API key."),
  "model-unavailable": msg("This provider's model list is unavailable."),
  "host-unreachable": msg("This server could not reach the host."),
  "incompatible-host": msg("This server cannot use the running host's version."),
  "resume-required": msg("This server cannot resume work on the running host."),
  "stop-stalled": msg("The host has not finished stopping."),
} satisfies Record<ManagedProviderHostReason, string>;

export function managedHostPresentation(
  host: ManagedProviderHost,
  enabled: boolean,
  resolve: MFunctionType = mFallback,
) {
  return {
    status: resolve(!enabled && host.phase === "running" ? msg("Draining") : phases[host.phase]),
    reason: host.reason === undefined ? null : resolve(reasons[host.reason]),
    counts:
      host.epoch === undefined
        ? null
        : resolve(
            msg("{active, number} active · {parked, number} parked", {
              active: host.activeCount,
              parked: host.parkedCount,
            }),
          ),
    versions:
      host.hostVersion === undefined || host.runtimeVersion === undefined
        ? null
        : resolve(
            msg("Host protocol {host} · runtime {runtime}", {
              host: host.hostVersion,
              runtime: host.runtimeVersion,
            }),
          ),
  };
}

const isStopError = Schema.is(StopProviderHostError);
const stopErrors = {
  "provider-mismatch": msg("This host is no longer assigned to this provider on this environment."),
  "policy-denied": msg("This environment's policy does not allow stopping this host."),
  "stale-epoch": msg("The host changed. Refresh its status before trying again."),
  "queue-hold-failed": msg("The queue could not be held. Try stopping the host again."),
  "host-unreachable": msg("This server could not reach the host. Try again."),
} satisfies Record<StopProviderHostError["reason"], string>;

export function managedHostStopError(cause: unknown, resolve: MFunctionType = mFallback) {
  return resolve(
    isStopError(cause) ? stopErrors[cause.reason] : msg("Could not stop the host. Try again."),
  );
}

export const managedHostStopDescription = msg(
  "Stopping interrupts work on this instance and holds its queue until you resume it.",
);

export const getPiDurableConfig = (value: unknown): Record<string, unknown> => ({
  model: { vendor: "openai" },
  ...(value !== null && typeof value === "object" && !Array.isArray(value) ? value : {}),
});

export const parsePiDurableModelConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(PiDurableModelConfig),
);

export function providerThreadRuntimeModes(
  provider: ServerProvider | undefined,
): ReadonlyArray<RuntimeMode> | undefined {
  if (provider?.driver === PI_DURABLE_DRIVER && provider.managedHost !== undefined) {
    return ["approval-required", "full-access"];
  }
  return provider?.supportedRuntimeModes;
}

export function piDurableInstanceConfig(
  value: unknown,
  next: Partial<{
    model: PiDurableModelConfig;
    fullAccessOptIn: boolean;
    credential: SecretReference | undefined;
  }>,
) {
  const config = { ...getPiDurableConfig(value), ...next };
  if (config.credential === undefined) delete config.credential;
  return config;
}
