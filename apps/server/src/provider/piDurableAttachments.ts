import {
  getProviderAttachmentLimitError,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts";
import { PiDurableImageAttachment, type PiDurableBinding } from "@t3tools/contracts/piDurableHost";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import { HostError, type HostController } from "@t3tools/provider-pi-durable/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { createDeterministicAttachmentId } from "../attachmentStore.ts";
import { requestPiDurableHost } from "./piDurableInstanceModelConfig.ts";

const isNativeImageReference = Schema.is(PiDurableImageAttachment);

/** @public */
export const preparePiDurableAttachments = Effect.fn("PiDurableAttachments.prepare")(
  function* (input: { text: string; attachments: ReadonlyArray<ChatAttachment> }) {
    if (getProviderAttachmentLimitError(input.attachments) !== undefined) {
      return yield* new HostError({ code: "attachment-too-large" });
    }
    if (input.attachments.length === 0) return { text: input.text, attachments: [] };
    const host = yield* ProviderHost;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const images: PiDurableImageAttachment[] = [];
    for (const attachment of input.attachments) {
      const path = host.resolveAttachmentPath(attachment);
      if (path === null) return yield* new HostError({ code: "attachment-missing" });
      const stat = yield* fs
        .stat(path)
        .pipe(Effect.mapError(() => new HostError({ code: "attachment-missing" })));
      if (stat.type !== "File") return yield* new HostError({ code: "attachment-missing" });
      if (attachment.type !== "image") continue;
      const mimeType = attachment.mimeType.toLowerCase();
      if (!isProviderSendTurnSupportedImageMimeType(mimeType)) {
        return yield* new HostError({ code: "attachment-unsupported" });
      }
      if (stat.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        return yield* new HostError({ code: "attachment-too-large" });
      }
      const fileName = paths.relative(host.paths.attachmentsDir, path);
      const reference = { id: attachment.id, fileName, mimeType, sizeBytes: attachment.sizeBytes };
      if (stat.size !== BigInt(attachment.sizeBytes) || !isNativeImageReference(reference)) {
        return yield* new HostError({ code: "attachment-unsupported" });
      }
      images.push(reference);
    }
    const text = yield* providerMessageTextWithAttachmentPaths({
      ...input,
      resolveAttachmentPath: host.resolveAttachmentPath,
      resolveExtractedTextPath: host.resolveExtractedTextPath,
    });
    return { text, attachments: images };
  },
);

/** @public */
export const stagePiDurableToolImage = Effect.fn("PiDurableAttachments.stageToolImage")(function* (
  controller: HostController,
  input: { threadId: string; binding: PiDurableBinding; entryId: number; imageIndex: number },
) {
  const { threadId, binding, entryId, imageIndex } = input;
  const attachmentId = createDeterministicAttachmentId(
    threadId,
    [controller.instanceId, binding.storageId, binding.conversationId, entryId, imageIndex].join(
      ":",
    ),
  );
  if (attachmentId === null) return yield* new HostError({ code: "unsafe-path" });
  const result = yield* requestPiDurableHost(controller, {
    method: "stage-tool-image",
    body: { binding, entryId, imageIndex, attachmentId },
  });
  if (result.method !== "stage-tool-image" || result.attachment.id !== attachmentId) {
    return yield* new HostError({ code: "invalid-frame" });
  }
  const host = yield* ProviderHost;
  if (host.resolveAttachmentPath(result.attachment) === null) {
    return yield* new HostError({ code: "attachment-missing" });
  }
  return result.attachment;
});
