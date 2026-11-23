import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ChatFileAttachment, ChatImageAttachment } from "@t3tools/contracts";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { preparePiDurableAttachments } from "./piDurableAttachments.ts";

it.layer(TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer)))(
  "Pi Durable attachments",
  (it) => {
    it.effect(
      "uses the ordinary stored paths and keeps extracted text available beside native image references",
      () =>
        Effect.gen(function* () {
          const host = yield* ProviderHost;
          const fs = yield* FileSystem.FileSystem;
          const image = ChatImageAttachment.make({
            type: "image",
            id: "one-image",
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 4,
          });
          const file = ChatFileAttachment.make({
            type: "file",
            id: "one-file",
            name: "doc.pdf",
            mimeType: "application/pdf",
            sizeBytes: 4,
          });
          const resolve: typeof host.resolveAttachmentPath = (attachment) =>
            resolveAttachmentPath({ attachmentsDir: host.paths.attachmentsDir, attachment });
          const imagePath = resolve(image)!;
          const filePath = resolve(file)!;
          yield* fs.writeFileString(imagePath, "data");
          yield* fs.writeFileString(filePath, "data");
          const result = yield* preparePiDurableAttachments({
            text: "/fixture",
            attachments: [image, file],
          }).pipe(
            Effect.provideService(ProviderHost, {
              ...host,
              resolveAttachmentPath: resolve,
              resolveExtractedTextPath: (path) =>
                Effect.succeed(path === filePath ? `${path}.txt` : undefined),
            }),
          );
          assert.deepEqual(result.attachments, [
            { id: image.id, fileName: "one-image.png", mimeType: "image/png", sizeBytes: 4 },
          ]);
          assert.isTrue(result.text.startsWith("/fixture"));
          assert.include(result.text, `${filePath}.txt`);
        }),
    );
  },
);
