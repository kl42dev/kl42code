import * as Schema from "effect/Schema";
import {
  ForwardCompatibleOptional,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const ManagedProviderHostReason = Schema.Literals([
  "development-disabled",
  "instance-disabled",
  "instance-host-must-stop",
  "instance-recovery-required",
  "policy-denied",
  "invalid-configuration",
  "unsupported-platform",
  "unsupported-filesystem",
  "socket-path-too-long",
  "missing-resource",
  "wrong-target",
  "invalid-manifest",
  "digest-mismatch",
  "unsafe-path",
  "file-closure-mismatch",
  "unsupported-executable",
  "incompatible-pin",
  "corrupt-stage",
  "staging-busy",
  "stage-failed",
  "credential-unavailable",
  "model-unavailable",
  "host-unreachable",
  "incompatible-host",
  "resume-required",
  "stop-stalled",
]);
export type ManagedProviderHostReason = typeof ManagedProviderHostReason.Type;

const ManagedProviderRecoveryBlocker = Schema.Union([
  ManagedProviderHostReason,
  Schema.Literals([
    "ownership-unverified",
    "receipt-unverified",
    "linux-teardown-unverified",
    "incompatible-server",
    "systemd-user-manager-unavailable",
    "launchd-gui-domain-unavailable",
    "workspace-unavailable",
    "credential-refused",
    "model-error",
    "quota-or-rate-limit",
    "context-overflow",
    "restart-limit",
    "no-model",
    "permission-error",
    "usage-limit",
    "nothing-to-answer",
    "worktree-missing",
    "worktree-recreate-failure",
    "runtime-mode-above-ceiling",
    "provider-session-open-failure",
    "predecessor-failed",
    "repeated-failure",
  ]),
]);
export type ManagedProviderRecoveryBlocker = typeof ManagedProviderRecoveryBlocker.Type;

const recoveryFields = {
  state: Schema.Literals(["reconnecting", "recovering", "draining", "blocked"]),
  blocker: ForwardCompatibleOptional(ManagedProviderRecoveryBlocker),
};
const ManagedProviderRecoveryDetail = Schema.Struct(recoveryFields);
export type ManagedProviderRecoveryDetail = typeof ManagedProviderRecoveryDetail.Type;

export const ManagedProviderRunRecovery = Schema.Struct({
  ...recoveryFields,
  retryable: ForwardCompatibleOptional(Schema.Literal(true)),
});
export type ManagedProviderRunRecovery = typeof ManagedProviderRunRecovery.Type;

/** True when managed-host recovery suspends live execution rather than draining active work. */
export function recoverySuspendsLiveWork(
  recovery: ManagedProviderRecoveryDetail | null | undefined,
): boolean {
  return recovery != null && recovery.state !== "draining";
}

const ProviderHostRecoveryTarget = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  attemptId: RunAttemptId,
});
export type ProviderHostRecoveryTarget = typeof ProviderHostRecoveryTarget.Type;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Epoch = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
);
export const ManagedProviderHost = Schema.Struct({
  phase: Schema.Literals([
    "running",
    "idle",
    "stopping",
    "stopped",
    "unavailable",
    "recovery-required",
  ]),
  activeCount: Count,
  parkedCount: Count,
  hostVersion: Schema.optionalKey(TrimmedNonEmptyString),
  runtimeVersion: Schema.optionalKey(TrimmedNonEmptyString),
  epoch: Schema.optionalKey(Epoch),
  reason: ForwardCompatibleOptional(ManagedProviderHostReason),
  recovery: ForwardCompatibleOptional(ManagedProviderRecoveryDetail),
  countsKnown: ForwardCompatibleOptional(Schema.Boolean),
  // The required activeCount includes background work for legacy clients.
  backgroundCount: ForwardCompatibleOptional(Count),
  queueHeld: ForwardCompatibleOptional(Schema.Boolean),
  removalBlocked: ForwardCompatibleOptional(Schema.Boolean),
  /** Advertise only when this destination serves retry for the identified original attempt. */
  retryTarget: ForwardCompatibleOptional(ProviderHostRecoveryTarget),
});
export type ManagedProviderHost = typeof ManagedProviderHost.Type;

export const StopProviderHostInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  expectedEpoch: Epoch,
});
export type StopProviderHostInput = typeof StopProviderHostInput.Type;

export const StopProviderHostResult = Schema.Struct({ host: ManagedProviderHost });
export type StopProviderHostResult = typeof StopProviderHostResult.Type;

export class StopProviderHostError extends Schema.TaggedError<StopProviderHostError>()(
  "StopProviderHostError",
  {
    reason: Schema.Literals([
      "provider-mismatch",
      "policy-denied",
      "stale-epoch",
      "queue-hold-failed",
      "host-unreachable",
    ]),
  },
) {
  override get message(): string {
    return "The provider host could not be stopped.";
  }
}

export const RetryProviderHostRecoveryInput = Schema.Struct({
  ...ProviderHostRecoveryTarget.fields,
  instanceId: ProviderInstanceId,
});
export type RetryProviderHostRecoveryInput = typeof RetryProviderHostRecoveryInput.Type;

export class RetryProviderHostRecoveryError extends Schema.TaggedError<RetryProviderHostRecoveryError>()(
  "RetryProviderHostRecoveryError",
  { reason: Schema.Literals(["unavailable", "stale-target", "queue-held", "policy-denied"]) },
) {
  override get message(): string {
    return "Recovery could not be retried for this run.";
  }
}
