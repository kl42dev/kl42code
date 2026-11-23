import * as Schema from "effect/Schema";
import { ForwardCompatibleOptional, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const ManagedProviderHostReason = Schema.Literals([
  "development-disabled",
  "instance-disabled",
  "instance-host-must-stop",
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
