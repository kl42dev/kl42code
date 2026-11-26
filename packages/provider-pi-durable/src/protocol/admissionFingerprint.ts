// @effect-diagnostics nodeBuiltinImport:off -- delivery fingerprints are shared by the local server and host.
import * as NodeCrypto from "node:crypto";
import type {
  PiDurableBinding,
  PiDurableInput,
  PiDurableMaintenanceInput,
  PiDurableProtectedSteer,
  PiDurableWaitV1,
  PiDurableDecisionV1,
} from "@t3tools/contracts/piDurableHost";

export function admissionFingerprint(
  instanceId: string,
  binding: PiDurableBinding,
  input: PiDurableInput,
  attachedMessageDigest?: string,
) {
  const { identity, mode, text, model, attachments } = input;
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        instanceId,
        binding.storageId,
        binding.conversationId,
        mode,
        identity.deliveryId,
        identity.runId,
        identity.attemptId,
        identity.providerTurnId,
        identity.messageId,
        attachedMessageDigest === undefined ? text : ["attached-message", attachedMessageDigest],
        ...(model === undefined ? [] : [[model.provider, model.modelId]]),
        ...(attachedMessageDigest === undefined && attachments?.length
          ? [
              attachments.map(({ id, fileName, mimeType, sizeBytes }) => ({
                id,
                fileName,
                mimeType,
                sizeBytes,
              })),
            ]
          : []),
      ]),
    )
    .digest("hex");
}

export function maintenanceFingerprint({
  identity,
  model,
  instructions,
}: PiDurableMaintenanceInput) {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        identity.runId,
        identity.attemptId,
        identity.providerTurnId,
        identity.messageId,
        model.provider,
        model.modelId,
        instructions ?? null,
      ]),
    )
    .digest("hex");
}

function digestIdentity(parts: ReadonlyArray<string | number>) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function protectedSteerFingerprint(
  instanceId: string,
  binding: PiDurableBinding,
  { identity, text, target }: PiDurableProtectedSteer,
) {
  return digestIdentity([
    "pi-durable-protected-steer-v1",
    admissionFingerprint(instanceId, binding, { mode: "steer", identity, text }),
    target.deliveryId,
    target.fingerprint,
  ]);
}

export function piDurableWaitId(
  wait: Omit<
    PiDurableWaitV1,
    "version" | "waitId" | "requestId" | "permissionRevision" | "subject" | "actionFingerprint"
  >,
) {
  return digestIdentity([
    "pi-durable-wait-v1",
    wait.environmentId,
    wait.instanceId,
    wait.runId,
    wait.attemptId,
    wait.binding.storageId,
    wait.binding.conversationId,
    wait.taskId,
    wait.signal,
  ]);
}

export function piDurableDecision(
  waitId: string,
  responseEffectId: string,
  decision: PiDurableDecisionV1["decision"],
): PiDurableDecisionV1 {
  const decisionId = digestIdentity(["pi-durable-decision-v1", waitId, responseEffectId]);
  return {
    version: 1,
    waitId,
    decisionId,
    responseEffectId,
    decision,
    digest: digestIdentity([waitId, decisionId, decision]),
  };
}

export function piDurableActionFingerprint(callId: string, tool: string) {
  return digestIdentity(["pi-durable-fixture-action-v1", callId, tool]);
}

export function piDurableLinkedStartKey(steerEffectId: string) {
  return `pi-durable-linked-start-v1:${digestIdentity([steerEffectId])}`;
}
