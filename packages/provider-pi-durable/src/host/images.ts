// @effect-diagnostics nodeBuiltinImport:off -- the host owns the pinned image worker and local attachment descriptors.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

import { type UserInput } from "@earendil-works/pi-durable";
import { imageLimits, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import {
  getProviderAttachmentLimitError,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES,
  type ChatImageAttachment,
} from "@t3tools/contracts";
import type { PiDurableImageAttachment, PiDurableInput } from "@t3tools/contracts/piDurableHost";

import { writePrivateFile } from "../paths.ts";
import { HostError, isHostError } from "../protocol/management.ts";
import { importFromPin, pinnedPackageFile } from "./pinnedPackage.ts";

type Prepared = Awaited<ReturnType<ImageProcessor["prepare"]>>;
type Model = Parameters<typeof imageLimits>[0];
type WorkerReply = { id: number; result?: Prepared; error?: unknown };
type Pending = ReturnType<typeof Promise.withResolvers<Prepared>>;
type ToolImage = { data: string; mimeType: string };
const extensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);
const imageTools = () =>
  importFromPin("@earendil-works/pi-durable", "dist/tools/image.js") as Promise<{
    detectSupportedImageMimeType(bytes: Uint8Array): string | undefined;
    imageDimensions(
      bytes: Uint8Array,
      mimeType: string,
    ): { width: number; height: number } | undefined;
  }>;

function decodeToolImage(data: string) {
  if (data.length > Math.ceil(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / 3) * 4) return;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return bytes;
}

function createWorker() {
  const wasm = pinnedPackageFile("@silvia-odwyer/photon", "photon_rs_bg.wasm");
  if (!NodeFS.statSync(wasm).isFile()) throw new HostError({ code: "image-runtime-unavailable" });
  return new NodeWorkerThreads.Worker(
    pinnedPackageFile("@earendil-works/pi-durable", "dist/images/node-worker.js"),
    { env: {}, execArgv: [] },
  );
}

export function makeImageRuntime(stateDir: string) {
  const root = NodePath.join(stateDir, "attachments");
  let worker: NodeWorkerThreads.Worker | undefined;
  const pending = new Map<number, Pending>();
  let sequence = 0;
  let closed = false;

  function failWorker(current: NodeWorkerThreads.Worker) {
    if (worker !== current) return;
    worker = undefined;
    for (const { reject } of pending.values())
      reject(new HostError({ code: "image-runtime-unavailable" }));
    pending.clear();
  }

  function acquireWorker() {
    if (worker !== undefined) return worker;
    let current;
    try {
      current = createWorker();
    } catch {
      throw new HostError({ code: "image-runtime-unavailable" });
    }
    current.unref();
    current.on("message", (reply: WorkerReply) => {
      if (worker !== current) return;
      const operation = pending.get(reply.id);
      if (operation === undefined) return;
      pending.delete(reply.id);
      if (reply.error === undefined) operation.resolve(reply.result);
      else operation.resolve(undefined);
      if (pending.size === 0) current.unref();
    });
    current.once("error", () => failWorker(current));
    current.once("exit", () => failWorker(current));
    worker = current;
    return current;
  }

  const processor: ImageProcessor = {
    async prepare(bytes, mimeType, limits) {
      if (bytes.length > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return undefined;
      const dimensions = (await imageTools()).imageDimensions(bytes, mimeType);
      if (dimensions === undefined || dimensions.width * dimensions.height > 40_000_000)
        return undefined;
      if (closed || pending.size >= 16) throw new HostError({ code: "image-runtime-unavailable" });
      const current = acquireWorker();
      const id = ++sequence;
      const copy = new Uint8Array(bytes);
      const operation = Promise.withResolvers<Prepared>();
      pending.set(id, operation);
      current.ref();
      try {
        current.postMessage({ id, bytes: copy, mimeType, limits }, [copy.buffer]);
      } catch {
        failWorker(current);
        void current.terminate();
      }
      return operation.promise;
    },
  };

  async function readAttachment(attachment: PiDurableImageAttachment) {
    const { id, fileName, sizeBytes, mimeType } = attachment;
    if (sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      throw new HostError({ code: "attachment-too-large" });
    }
    if (
      !isProviderSendTurnSupportedImageMimeType(mimeType) ||
      !fileName.startsWith(`${id}.`) ||
      NodePath.basename(fileName) !== fileName
    ) {
      throw new HostError({ code: "attachment-unsupported" });
    }
    try {
      if (!(await NodeFSP.lstat(root)).isDirectory())
        throw new HostError({ code: "attachment-missing" });
      await using file = await NodeFSP.open(
        NodePath.join(root, fileName),
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
      );
      const info = await file.stat();
      if (!info.isFile()) throw new HostError({ code: "attachment-missing" });
      if (info.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
        throw new HostError({ code: "attachment-too-large" });
      if (info.size !== sizeBytes || sizeBytes === 0)
        throw new HostError({ code: "attachment-unsupported" });
      const bytes = new Uint8Array(sizeBytes);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) throw new HostError({ code: "attachment-missing" });
        offset += bytesRead;
      }
      return bytes;
    } catch (cause) {
      throw isHostError(cause) ? cause : new HostError({ code: "attachment-missing" });
    }
  }

  return {
    processor,
    async prepareContent(input: PiDurableInput, model: Model): Promise<UserInput> {
      const attachments = input.attachments ?? [];
      if (attachments.length === 0) return input.text;
      if (
        getProviderAttachmentLimitError(attachments.map((item) => ({ ...item, type: "image" })))
      ) {
        throw new HostError({ code: "attachment-too-large" });
      }
      if (!model?.input.includes("image")) throw new HostError({ code: "attachment-unsupported" });
      const { detectSupportedImageMimeType } = await imageTools();
      const content: Exclude<UserInput, string> = [{ type: "text", text: input.text }];
      for (const item of attachments) {
        const bytes = await readAttachment(item);
        if (detectSupportedImageMimeType(bytes) !== item.mimeType) {
          throw new HostError({ code: "attachment-unsupported" });
        }
        const result = await processor.prepare(bytes, item.mimeType, imageLimits(model));
        if (result === undefined || !extensions.has(result.mimeType)) {
          throw new HostError({ code: "attachment-unsupported" });
        }
        content.push({ type: "image", data: result.data, mimeType: result.mimeType });
      }
      return content;
    },
    async stageToolImage(
      attachmentId: string,
      block: ToolImage,
      guard: () => void,
      preceding: ReadonlyArray<ToolImage> = [],
    ): Promise<ChatImageAttachment> {
      const extension = extensions.get(block.mimeType);
      if (extension === undefined || !/^[a-z0-9_-]+$/i.test(attachmentId)) {
        throw new HostError({ code: "attachment-unsupported" });
      }
      const bytes = decodeToolImage(block.data);
      if (bytes === undefined) throw new HostError({ code: "attachment-too-large" });
      const { detectSupportedImageMimeType } = await imageTools();
      if (detectSupportedImageMimeType(bytes) !== block.mimeType) {
        throw new HostError({ code: "attachment-unsupported" });
      }
      let total = bytes.length;
      const upperBound = preceding.reduce(
        (sum, { data }) =>
          sum + Math.min(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, Buffer.byteLength(data, "base64")),
        total,
      );
      if (upperBound > PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES) {
        for (const image of preceding) {
          if (!extensions.has(image.mimeType)) continue;
          const decoded = decodeToolImage(image.data);
          if (decoded === undefined || detectSupportedImageMimeType(decoded) !== image.mimeType)
            continue;
          total += decoded.length;
          if (total > PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES) {
            throw new HostError({ code: "attachment-too-large" });
          }
        }
      }
      await NodeFSP.mkdir(root, { mode: 0o700, recursive: true });
      if (!(await NodeFSP.lstat(root)).isDirectory()) throw new HostError({ code: "unsafe-path" });
      const name = `${attachmentId}.${extension}`;
      guard();
      writePrivateFile(NodePath.join(root, name), bytes);
      return {
        type: "image",
        id: attachmentId,
        name,
        mimeType: block.mimeType,
        sizeBytes: bytes.length,
      };
    },
    async close() {
      closed = true;
      const current = worker;
      if (current === undefined) return;
      failWorker(current);
      await current.terminate();
    },
  };
}

export type ImageRuntime = ReturnType<typeof makeImageRuntime>;
