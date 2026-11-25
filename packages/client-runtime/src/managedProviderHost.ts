import {
  StopProviderHostError,
  RetryProviderHostRecoveryError,
  isManagedDriverAllowed,
  type ExecutionEnvironmentCapabilities,
  type ManagedProviderHost,
  type ManagedProviderHostReason,
  type ManagedProviderRecoveryBlocker,
  type ManagedProviderRecoveryDetail,
  type ManagedPolicySummary,
  type OrchestrationV2TurnItem,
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
  const host = provider?.managedHost;
  return (
    canConfigure ||
    host?.epoch !== undefined ||
    host?.recovery !== undefined ||
    host?.removalBlocked === true ||
    host?.queueHeld === true
  );
}

export function canStopManagedHost(host: ManagedProviderHost) {
  return host.epoch !== undefined && host.phase !== "stopping" && host.phase !== "stopped";
}

type PendingManagedHostStop = {
  readonly epoch: string;
  readonly status: "pending";
};

type ManagedHostStopResult =
  | { readonly status: "acknowledged" }
  | { readonly status: "failed"; readonly text: string };

export type ManagedHostStopState =
  | PendingManagedHostStop
  | ({ readonly epoch: string } & ManagedHostStopResult);

export function settleManagedHostStop(
  current: ManagedHostStopState | undefined,
  request: PendingManagedHostStop,
  result: ManagedHostStopResult | undefined,
): ManagedHostStopState | undefined {
  if (current !== request) return current;
  return result === undefined ? undefined : { ...result, epoch: request.epoch };
}

export function isManagedHostStopPending(
  host: ManagedProviderHost | undefined,
  stop: ManagedHostStopState | undefined,
) {
  if (host?.epoch === undefined || stop?.epoch !== host.epoch) return false;
  return (
    stop.status === "pending" ||
    (stop.status === "acknowledged" && (host.phase === "idle" || host.phase === "running"))
  );
}

export function canRemoveManagedProvider(provider: ServerProvider | undefined) {
  return (
    provider?.driver !== PI_DURABLE_DRIVER ||
    (provider.managedHost !== undefined &&
      provider.managedHost.epoch === undefined &&
      (provider.managedHost.phase === "stopped" || provider.managedHost.phase === "unavailable") &&
      provider.managedHost.removalBlocked !== true &&
      provider.managedHost.recovery === undefined)
  );
}

export function managedHostRecoveryTarget(
  host: ManagedProviderHost,
  options?: {
    readonly retryAllowed?: boolean;
    readonly readOnly?: boolean;
  },
) {
  if (options?.readOnly === true || options?.retryAllowed === false) return undefined;
  return host.recovery?.state === "blocked" && host.queueHeld !== true
    ? host.retryTarget
    : undefined;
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
  "instance-recovery-required": msg("Resolve the agent's recovery before removing this provider."),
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

const recoveryStates = {
  reconnecting: msg("Reconnecting to the agent"),
  recovering: msg("Recovering the agent's work"),
  draining: msg("Finishing work on the previous version"),
  blocked: phases["recovery-required"],
} satisfies Record<ManagedProviderRecoveryDetail["state"], string>;

const recoveryBlockers = {
  ...reasons,
  "ownership-unverified": msg("T3 is still unable to verify which host owns this work."),
  "receipt-unverified": msg("T3 could not confirm what the host received or finished."),
  "linux-teardown-unverified": msg(
    "Work is held until the previous Linux host's processes are confirmed stopped.",
  ),
  "incompatible-server": msg("This agent needs a compatible server to reconnect."),
  "systemd-user-manager-unavailable": msg("Pi Durable requires a running systemd user manager."),
  "launchd-gui-domain-unavailable": msg(
    "Pi Durable requires an active macOS graphical login session.",
  ),
  "workspace-unavailable": msg("Restore the workspace to recover this work."),
  "credential-refused": msg("The model service refused the credential."),
  "model-error": msg("The model failed and needs attention."),
  "quota-or-rate-limit": msg("The model service reported a quota or rate limit."),
  "context-overflow": msg("The context was too large for the model."),
  "restart-limit": msg("The agent reached its restart limit."),
  "no-model": msg("No model available."),
  "permission-error": msg("Permission required or denied."),
  "usage-limit": msg("The provider reached its usage limit."),
  "nothing-to-answer": msg("The preceding turn had no input the agent could answer."),
  "worktree-missing": msg("Worktree setup required."),
  "worktree-recreate-failure": msg("The worktree could not be restored."),
  "runtime-mode-above-ceiling": msg(
    "The requested runtime mode exceeds this environment's policy.",
  ),
  "provider-session-open-failure": msg("The provider session could not be opened."),
  "predecessor-failed": msg("The preceding turn failed for an unclassified reason."),
  "repeated-failure": msg("Queue held after repeated failure"),
} satisfies Record<ManagedProviderRecoveryBlocker, string>;

export function managedRecoveryStateMessage(state: ManagedProviderRecoveryDetail["state"]): string {
  return recoveryStates[state];
}

export function managedRecoveryPresentation(
  recovery: ManagedProviderRecoveryDetail,
  resolve: MFunctionType = mFallback,
) {
  return {
    status: resolve(recoveryStates[recovery.state]),
    reason: recovery.blocker === undefined ? null : resolve(recoveryBlockers[recovery.blocker]),
  };
}

function managedHostCounts(host: ManagedProviderHost, resolve: MFunctionType) {
  if (
    host.epoch === undefined &&
    host.recovery === undefined &&
    (host.phase === "stopped" || host.phase === "unavailable")
  )
    return null;
  if (
    host.countsKnown === false ||
    (host.countsKnown === undefined &&
      (host.recovery !== undefined || host.phase === "recovery-required"))
  )
    return resolve(msg("Work count unknown"));
  if (host.countsKnown === undefined && host.epoch === undefined) return null;
  const background = host.backgroundCount;
  if (host.countsKnown === true && background !== undefined) {
    return resolve(
      msg("{active, number} active · {background, number} background · {parked, number} parked", {
        active: Math.max(0, host.activeCount - background),
        background,
        parked: host.parkedCount,
      }),
    );
  }
  return resolve(
    msg("{active, number} active · {parked, number} parked", {
      active: host.activeCount,
      parked: host.parkedCount,
    }),
  );
}

export function managedHostPresentation(
  host: ManagedProviderHost,
  enabled: boolean,
  resolve: MFunctionType = mFallback,
) {
  const recovery =
    host.phase !== "stopping" && host.recovery !== undefined
      ? managedRecoveryPresentation(host.recovery, resolve)
      : null;
  return {
    status:
      recovery?.status ??
      resolve(!enabled && host.phase === "running" ? msg("Draining") : phases[host.phase]),
    reason: recovery?.reason ?? (host.reason === undefined ? null : resolve(reasons[host.reason])),
    counts: managedHostCounts(host, resolve),
    queue: host.queueHeld === true ? resolve(msg("Queue held after Stop")) : null,
    removal:
      host.removalBlocked === true
        ? resolve(msg("Resolve recovery or cancel queued work before removing this provider."))
        : host.epoch !== undefined && host.reason !== "instance-host-must-stop"
          ? resolve(reasons["instance-host-must-stop"])
          : null,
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

export const retryProviderHostRecoveryLabel = msg("Retry recovery");

const isRecoveryError = Schema.is(RetryProviderHostRecoveryError);
const recoveryErrors = {
  unavailable: msg("This server cannot retry recovery for this run."),
  "stale-target": msg("This run's recovery has changed. Check its latest status."),
  "queue-held": msg("Stop is holding this work. Check the queue before retrying."),
  "policy-denied": msg("This environment's policy does not allow retrying recovery."),
} satisfies Record<RetryProviderHostRecoveryError["reason"], string>;

export function managedHostRecoveryError(cause: unknown, resolve: MFunctionType = mFallback) {
  return resolve(
    isRecoveryError(cause) ? recoveryErrors[cause.reason] : msg("Could not retry recovery."),
  );
}

type SystemNotice = Extract<OrchestrationV2TurnItem, { readonly type: "system_notice" }>;
const recoveryNotices = {
  "pi-durable-work-continued": msg("Work continued while T3 was away"),
  "pi-durable-output-recovered": msg("Recovered agent output"),
  "pi-durable-work-resumed": msg("Agent work resumed after a crash"),
  "pi-durable-shell-teardown-unconfirmed": msg(
    "A shell process from the crashed Pi Durable host may still be running. Work can continue in this workspace. Two processes may write to the same files.",
  ),
  "pi-durable-answer-saved": msg("Answer saved. Waiting for the agent"),
  "pi-durable-answer-applied": msg("The agent received the saved answer."),
  "pi-durable-answer-not-applied-stop": msg(
    "The agent was stopped before it received the saved answer.",
  ),
  "pi-durable-answer-not-applied-authority": msg(
    "The agent's permissions changed before it received the saved answer.",
  ),
} satisfies Record<NonNullable<SystemNotice["noticeCode"]>, string>;

export function systemNoticeMessage(item: SystemNotice, resolve: MFunctionType = mFallback) {
  return item.noticeCode === undefined ? item.message : resolve(recoveryNotices[item.noticeCode]);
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

const managedHostStopDescription = msg(
  "Stopping interrupts work on this instance and holds its queue until you resume it.",
);

export const managedHostQueueReleaseDescription = msg(
  "Use Resume, Send now, or send a new message to release the queue.",
);

export const managedHostQueueHeldUntilRecoveryResolvedDescription = msg(
  "Queued messages stay held until recovery is resolved.",
);

export const managedHostQueueHeldUntilRecoveryFinishesDescription = msg(
  "Queued messages stay held until recovery finishes.",
);

/** True when a managed host reports an unresolved recovery or stop state holding its queue. */
export function isManagedHostHoldUnresolved(
  host: ManagedProviderHost | null | undefined,
): host is ManagedProviderHost {
  return (
    host?.queueHeld === true &&
    (host.recovery !== undefined || host.phase === "recovery-required" || host.phase === "stopping")
  );
}

/**
 * Reason and recovery-wait guidance for an unresolved managed-host hold, shared across Settings
 * and thread queues so release controls and copy never contradict each other.
 */
export function managedHostUnresolvedHoldDetail(
  host: ManagedProviderHost | null | undefined,
  resolve: MFunctionType = mFallback,
): { readonly reason: string; readonly release: string } | null {
  if (!isManagedHostHoldUnresolved(host)) return null;
  if (host.recovery !== undefined) {
    const detail = managedRecoveryPresentation(host.recovery, resolve);
    return {
      reason: detail.reason ?? detail.status,
      release: resolve(
        host.recovery.state === "blocked"
          ? managedHostQueueHeldUntilRecoveryResolvedDescription
          : managedHostQueueHeldUntilRecoveryFinishesDescription,
      ),
    };
  }
  const detail = managedHostPresentation(host, true, resolve);
  return {
    reason: detail.reason ?? detail.status,
    release: resolve(
      host.phase === "recovery-required"
        ? managedHostQueueHeldUntilRecoveryResolvedDescription
        : managedHostQueueHeldUntilRecoveryFinishesDescription,
    ),
  };
}

export function managedHostSettingsDescription(
  host: ManagedProviderHost,
  stopping = false,
  resolve: MFunctionType = mFallback,
): string | null {
  const unresolvedHold = managedHostUnresolvedHoldDetail(host, resolve);
  if (unresolvedHold !== null) return unresolvedHold.release;
  if (host.epoch !== undefined || stopping) return resolve(managedHostStopDescription);
  if (host.queueHeld === true) return resolve(managedHostQueueReleaseDescription);
  return null;
}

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
