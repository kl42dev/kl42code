// @effect-diagnostics nodeBuiltinImport:off -- delivery fingerprints are shared by the local server and host.
import * as NodeCrypto from "node:crypto";
import type { PiDurableBinding, PiDurableInput } from "@t3tools/contracts/piDurableHost";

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
