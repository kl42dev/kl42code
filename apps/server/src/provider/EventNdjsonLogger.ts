// @effect-diagnostics nodeBuiltinImport:off
/** Native and canonical views share write state to avoid races on the same thread file. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import { errorTag } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import {
  ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import type * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";

const MEBIBYTE = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_BYTES = 10 * MEBIBYTE;
const DEFAULT_MAX_FILES = 10;
const DEFAULT_BATCH_WINDOW_MS = 1_000;
const DEFAULT_MAX_TOTAL_BYTES = 512 * MEBIBYTE;
const DEFAULT_MAX_AGE_MS = 14 * DAY_MS;
const DEFAULT_RETENTION_CHECK_INTERVAL_MS = 5 * 60 * 1_000;
const DEFAULT_MAX_BUFFERED_BYTES = MEBIBYTE;
const DEFAULT_MAX_BUFFERED_RECORDS = 512;
const MAX_RECORD_CHARACTERS = 64 * 1024;
const MAX_RECORD_FIELDS = 1_024;
const MAX_RECORD_DEPTH = 16;
const MAX_EMBEDDED_JSON_DEPTH = 3;
const MAX_TO_JSON_DEPTH = 4;
const MAX_IMAGE_SOURCE_DEPTH = 4;
const GLOBAL_THREAD_SEGMENT = "_global";
const LOG_SCOPE = "provider-observability";
const encodeUnknownJsonString = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const SAFE_IMAGE_MIME_PATTERN = /^image\/[a-z0-9.+-]{1,64}$/i;
const IMAGE_MIME_KEYS = new Set([
  "mimeType",
  "mime_type",
  "media_type",
  "mediaType",
  "mime",
  "contentType",
  "content_type",
]);
const IMAGE_PAYLOAD_KEYS = new Set([
  "data",
  "blob",
  "base64",
  "base64Data",
  "base64_data",
  "bytes",
  "image_bytes",
  "imageBytes",
  "imageData",
  "image_data",
  "content_base64",
  "contentBase64",
  "b64_json",
  "b64Json",
]);
const IMAGE_TYPE_VALUES = new Set([
  "image",
  "inputimage",
  "input_image",
  "image_url",
  "contentimage",
  "content_image",
  "localimage",
  "local_image",
]);
const IMAGE_GENERATION_TYPE_VALUES = new Set(["imagegeneration", "image_generation_call"]);
const IMAGE_PARENT_KEYS = new Set(["image", "inlinedata", "inline_data", "image_url", "imageurl"]);
const MIGHT_CONTAIN_MEDIA_JSON_HINT =
  /image|base64|data:|inlinedata|inline_data|b64_json|b64json|buffer|\\u/i;
const MALFORMED_IMAGE_JSON_HINT =
  /\\?"(?:type|mimeType|mime_type|media_type|mediaType|mime|contentType|content_type)\\?"\s*:\s*\\?"image|\\?"(?:inlineData|inline_data|b64_json|b64Json|base64Data|base64_data|imageData|image_data)\\?"\s*:/i;
const INLINE_SVG_DATA_URL_PATTERN =
  /data:image\/svg\+xml[^,\s"'`<>]*,\s*(?:<\?xml[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*|<!doctype[^>]*>\s*){0,4}<svg\b[\s\S]*?<\/svg>/gi;
const UNCLOSED_INLINE_SVG_DATA_URL_PATTERN = /data:image\/svg\+xml[^,\s"'`<>]*,\s*</i;
const EMBEDDED_IMAGE_DATA_URL_PATTERN =
  /data:(image\/[a-z0-9.+-]{1,64})((?:;[^,\s"'`<>()[\]{}]{0,64}){0,4}),([^\s"'`<>()[\]{}]*)/gi;
const OPAQUE_IMAGE_DATA_URL_PATTERN = /data:image\/[^\s"'`<>()[\]{}]*/gi;

interface OmittedMediaMetadata {
  readonly omittedMedia: true;
  readonly mimeType?: string;
  readonly approxBytes?: number;
}

const OPAQUE_OMITTED_MEDIA: OmittedMediaMetadata = { omittedMedia: true };

const transientCanonicalEventTypes = new Set([
  "content.delta",
  "hook.progress",
  "item.updated",
  "task.progress",
  "thread.realtime.audio.delta",
  "tool.progress",
  "turn.proposed.delta",
]);
const transientNativeMethods = new Set([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/plan/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "thread/realtime/outputAudio/delta",
  "thread/realtime/transcript/delta",
  "turn/diff/updated",
]);
const transientAcpUpdates = new Set(["agent_message_chunk", "agent_thought_chunk"]);
const transientCursorUpdates = new Set([
  "text-delta",
  "thinking-delta",
  "token-delta",
  "shell-output-delta",
  "partial-tool-call",
]);

export type EventNdjsonStream = "native" | "canonical" | "orchestration";

export interface EventNdjsonLogStore {
  readonly filePath: string;
  readonly logger: (stream: EventNdjsonStream) => ProviderEventLoggers.EventNdjsonLogger;
  readonly close: () => Effect.Effect<void>;
}

export interface EventNdjsonLogStoreOptions {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly batchWindowMs?: number;
  readonly attribution?: ResourceAttribution.ResourceAttribution["Service"];
}

export class EventNdjsonLogDirectoryError extends Schema.TaggedError<EventNdjsonLogDirectoryError>()(
  "EventNdjsonLogDirectoryError",
  {
    directory: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to create provider event log directory '${this.directory}'`;
  }
}

export type EventNdjsonLogStoreError = EventNdjsonLogDirectoryError;

interface ResolvedOptions {
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly batchWindowMs: number;
  readonly maxTotalBytes: number;
  readonly maxAgeMs: number;
  readonly retentionCheckIntervalMs: number;
  readonly maxBufferedBytes: number;
  readonly maxBufferedRecords: number;
  readonly attribution: ResourceAttribution.ResourceAttribution["Service"] | undefined;
}

export interface PendingRecord {
  readonly stream: EventNdjsonStream;
  readonly threadSegment: string;
  readonly line: string;
  readonly bytes: number;
}

type AsyncFileSink = Effect.Success<ReturnType<typeof makeAsyncRotatingFileSink>>;

interface StoreState {
  readonly pending: Array<PendingRecord>;
  readonly pendingBytes: number;
  readonly sinks: ReadonlyMap<string, AsyncFileSink>;
  readonly writtenSinceRetention: ReadonlySet<string>;
  readonly flushScheduled: boolean;
  readonly closed: boolean;
  readonly lastRetentionAt: number;
}

interface AttributionSummary {
  readonly stream: EventNdjsonStream;
  readonly count: number;
  readonly logicalWriteBytes: number;
}

interface FileOperationFailure {
  readonly filePath: string;
  readonly cause: unknown;
}

interface RetentionResult {
  readonly failures: ReadonlyArray<FileOperationFailure>;
}

interface DrainResult {
  readonly attributions: ReadonlyArray<AttributionSummary>;
  readonly failures: ReadonlyArray<FileOperationFailure>;
}

function logWarning(message: string, context: Record<string, unknown>): Effect.Effect<void> {
  return Effect.logWarning(message, context).pipe(Effect.annotateLogs({ scope: LOG_SCOPE }));
}

function resolveThreadSegment(raw: string | null | undefined): string {
  if (typeof raw !== "string") return GLOBAL_THREAD_SEGMENT;
  const normalized = toSafeThreadAttachmentSegment(raw);
  if (normalized === null) return GLOBAL_THREAD_SEGMENT;
  // Delegated thread ids share a prefix longer than the segment, so ids that may be cut get a hash.
  if (raw.length <= ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS) return normalized;
  const hash = NodeCrypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${normalized}-${hash}`;
}

function resolveStreamLabel(stream: EventNdjsonStream): string {
  return stream === "native" ? "NTIVE" : stream === "orchestration" ? "ORCH" : "CANON";
}

function providerLogPrefix(filePath: string): string {
  const basename = NodePath.basename(filePath);
  const extension = NodePath.extname(basename);
  return `${extension.length > 0 ? basename.slice(0, -extension.length) : basename}.`;
}

function providerLogPath(directory: string, prefix: string, threadSegment: string): string {
  return NodePath.join(directory, `${prefix}${threadSegment}.log`);
}

export function shouldPersistProviderEvent(stream: EventNdjsonStream, event: unknown): boolean {
  if (stream === "orchestration" || typeof event !== "object" || event === null) {
    return true;
  }
  try {
    const type = Reflect.get(event, "type");
    if (typeof type === "string" && transientCanonicalEventTypes.has(type)) {
      return false;
    }
    if (stream !== "native") return true;

    const nested = Reflect.get(event, "event");
    const envelope = typeof nested === "object" && nested !== null ? nested : event;
    // Decoded frames preserve raw-frame information without duplicating every token delta.
    if (Reflect.get(envelope, "stage") === "raw") return false;
    const decodedPayload = Reflect.get(envelope, "payload");
    const nativeEvent =
      Reflect.get(envelope, "stage") === "decoded" &&
      typeof decodedPayload === "object" &&
      decodedPayload !== null
        ? decodedPayload
        : envelope;
    const method = Reflect.get(nativeEvent, "method");
    if (
      typeof method === "string" &&
      (transientNativeMethods.has(method) ||
        method.startsWith("claude/stream_event/content_block_delta/"))
    ) {
      return false;
    }

    const nativeType = Reflect.get(nativeEvent, "type");
    if (nativeType === "system" && Reflect.get(nativeEvent, "subtype") === "thinking_tokens") {
      return false;
    }
    if (nativeType === "message.part.delta") return false;
    if (nativeType === "stream_event") {
      const streamEvent = Reflect.get(nativeEvent, "event");
      if (
        typeof streamEvent === "object" &&
        streamEvent !== null &&
        Reflect.get(streamEvent, "type") === "content_block_delta"
      ) {
        return false;
      }
    }

    if (nativeType === "interaction.update") {
      let update = Reflect.get(nativeEvent, "update");
      if (typeof update !== "object" || update === null) return true;
      // Subagent updates arrive wrapped; keep the wrapper when it carries a lifecycle record.
      if (Reflect.get(update, "type") === "tool-call-delta") {
        update = Reflect.get(update, "taskUpdate");
        if (typeof update !== "object" || update === null) return true;
      }
      const updateType = Reflect.get(update, "type");
      return typeof updateType !== "string" || !transientCursorUpdates.has(updateType);
    }

    const payload = Reflect.get(nativeEvent, "payload");
    if (typeof payload !== "object" || payload === null) return true;

    if (method === "session/update") {
      const update = Reflect.get(payload, "update");
      if (typeof update !== "object" || update === null) return true;
      const updateType = Reflect.get(update, "sessionUpdate");
      return typeof updateType !== "string" || !transientAcpUpdates.has(updateType);
    }

    if (nativeType === "message.part.updated") {
      const properties = Reflect.get(payload, "properties");
      if (typeof properties !== "object" || properties === null) return true;
      const part = Reflect.get(properties, "part");
      if (typeof part !== "object" || part === null) return true;
      const partType = Reflect.get(part, "type");
      if (partType === "text" || partType === "reasoning") return false;
      if (partType === "tool") {
        // Running snapshots repeat growing output.
        const state = Reflect.get(part, "state");
        if (typeof state === "object" && state !== null) {
          return Reflect.get(state, "status") !== "running";
        }
      }
      return true;
    }

    return true;
  } catch {
    return true;
  }
}

const summaryFields = [
  "provider",
  "protocol",
  "kind",
  "providerSessionId",
  "direction",
  "stage",
  "type",
  "subtype",
  "method",
  "id",
  "threadId",
  "turnId",
  "requestId",
  "session_id",
  "status",
  "savedPath",
  "is_error",
  "api_error_status",
  "terminal_reason",
  "stop_reason",
  "operation",
  "code",
  "willRetry",
  "message",
  "event",
  "payload",
  "params",
  "result",
  "thread",
  "turn",
  "error",
  "turns",
  "items",
  "content",
  "omittedMedia",
  "mimeType",
  "approxBytes",
] as const;

interface SanitizeBudget {
  remainingCharacters: number;
  remainingFields: number;
  exceeded: boolean;
  mutated: number;
  readonly ancestors: WeakSet<object>;
}

function formatOmittedMediaPlaceholder(meta: OmittedMediaMetadata): string {
  const parts = ["omittedMedia"];
  if (meta.mimeType !== undefined) parts.push(`mimeType=${meta.mimeType}`);
  if (meta.approxBytes !== undefined) parts.push(`approxBytes=${meta.approxBytes}`);
  return `[${parts.join(" ")}]`;
}

function normalizeSafeImageMimeType(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_IMAGE_MIME_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

function makeOmittedMedia(mimeType?: string, approxBytes?: number): OmittedMediaMetadata {
  const normalizedMime = normalizeSafeImageMimeType(mimeType);
  return {
    omittedMedia: true,
    ...(normalizedMime !== undefined ? { mimeType: normalizedMime } : {}),
    ...(approxBytes !== undefined && Number.isFinite(approxBytes) && approxBytes >= 0
      ? { approxBytes: Math.floor(approxBytes) }
      : {}),
  };
}

function isOmittedMediaMetadata(value: unknown): value is OmittedMediaMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.omittedMedia !== true) return false;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (key === "omittedMedia") continue;
    if (key === "mimeType") {
      if (typeof record.mimeType !== "string" || !SAFE_IMAGE_MIME_PATTERN.test(record.mimeType)) {
        return false;
      }
      continue;
    }
    if (key === "approxBytes") {
      if (
        typeof record.approxBytes !== "number" ||
        !Number.isFinite(record.approxBytes) ||
        record.approxBytes < 0
      ) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

function approxBase64Bytes(value: string, startIndex: number, endIndex: number): number {
  let effectiveEnd = endIndex;
  let padding = 0;
  while (effectiveEnd > startIndex && padding < 2 && value.charCodeAt(effectiveEnd - 1) === 0x3d) {
    effectiveEnd -= 1;
    padding += 1;
  }
  return Math.max(0, Math.floor(((effectiveEnd - startIndex) * 3) / 4));
}

function looksLikeBase64(value: string): boolean {
  const sample = value.length <= 256 ? value : `${value.slice(0, 128)}${value.slice(-128)}`;
  return /^[A-Za-z0-9+/_=\r\n-]+$/.test(sample);
}

function parseStandaloneImageDataUrl(trimmed: string): OmittedMediaMetadata | null {
  if (trimmed.length < 11 || trimmed.slice(0, 11).toLowerCase() !== "data:image/") {
    return null;
  }
  const commaIndex = trimmed.indexOf(",");
  if (commaIndex === -1 || commaIndex > 256) {
    return OPAQUE_OMITTED_MEDIA;
  }
  const header = trimmed.slice(5, commaIndex);
  const semiIndex = header.indexOf(";");
  const rawMime = semiIndex === -1 ? header : header.slice(0, semiIndex);
  const params = semiIndex === -1 ? "" : header.slice(semiIndex);
  const mimeType = normalizeSafeImageMimeType(rawMime);
  if (mimeType === undefined) {
    return OPAQUE_OMITTED_MEDIA;
  }
  const isBase64 = /(?:^|;)base64(?:;|$)/i.test(params);
  if (isBase64) {
    if (trimmed.length <= MAX_RECORD_CHARACTERS && /[ \t]/.test(trimmed.slice(commaIndex + 1))) {
      return null;
    }
    return makeOmittedMedia(mimeType, approxBase64Bytes(trimmed, commaIndex + 1, trimmed.length));
  }
  return makeOmittedMedia(mimeType, Math.max(0, trimmed.length - (commaIndex + 1)));
}

function replaceEmbeddedImageDataUrls(value: string): string | OmittedMediaMetadata {
  if (!/data:image\//i.test(value)) return value;
  let replaced = value.replace(INLINE_SVG_DATA_URL_PATTERN, (match) => {
    const commaIndex = match.indexOf(",");
    const approxBytes =
      commaIndex === -1 ? match.length : Math.max(0, match.length - commaIndex - 1);
    return `[omittedMedia mimeType=image/svg+xml approxBytes=${approxBytes}]`;
  });
  if (UNCLOSED_INLINE_SVG_DATA_URL_PATTERN.test(replaced)) {
    return OPAQUE_OMITTED_MEDIA;
  }
  replaced = replaced.replace(
    EMBEDDED_IMAGE_DATA_URL_PATTERN,
    (_full, rawMime: string, params: string, body: string) => {
      const mimeType = rawMime.toLowerCase();
      const isBase64 = /(?:^|;)base64(?:;|$)/i.test(params);
      const approxBytes = isBase64
        ? approxBase64Bytes(body, 0, body.length)
        : Buffer.byteLength(body, "utf8");
      return `[omittedMedia mimeType=${mimeType} approxBytes=${approxBytes}]`;
    },
  );
  if (/data:image\//i.test(replaced)) {
    replaced = replaced.replace(OPAQUE_IMAGE_DATA_URL_PATTERN, "[omittedMedia]");
  }
  return /data:image\//i.test(replaced) ? OPAQUE_OMITTED_MEDIA : replaced;
}

function extractImageMimeType(record: Record<string, unknown>): string | undefined {
  for (const key of IMAGE_MIME_KEYS) {
    const normalized = normalizeSafeImageMimeType(Reflect.get(record, key));
    if (normalized !== undefined) return normalized;
  }
  const typeValue = Reflect.get(record, "type");
  const normalizedType = normalizeSafeImageMimeType(typeValue);
  if (normalizedType !== undefined) return normalizedType;
  const source = Reflect.get(record, "source");
  if (typeof source === "object" && source !== null && !Array.isArray(source)) {
    for (const key of IMAGE_MIME_KEYS) {
      const normalized = normalizeSafeImageMimeType(Reflect.get(source, key));
      if (normalized !== undefined) return normalized;
    }
  }
  return undefined;
}

function hasMalformedImageMime(record: Record<string, unknown>): boolean {
  for (const key of IMAGE_MIME_KEYS) {
    const value = Reflect.get(record, key);
    if (
      typeof value === "string" &&
      value.trim().toLowerCase().startsWith("image/") &&
      !SAFE_IMAGE_MIME_PATTERN.test(value.trim())
    ) {
      return true;
    }
  }
  return false;
}

function isImageGenerationRecord(record: Record<string, unknown>): boolean {
  const typeValue = Reflect.get(record, "type");
  return (
    typeof typeValue === "string" &&
    IMAGE_GENERATION_TYPE_VALUES.has(typeValue.trim().toLowerCase())
  );
}

function isTypedImageRecord(
  record: Record<string, unknown>,
  parentKey: string | undefined,
  inImageContext: boolean,
): boolean {
  if (inImageContext) return true;
  if (parentKey !== undefined && IMAGE_PARENT_KEYS.has(parentKey.toLowerCase())) return true;
  const typeValue = Reflect.get(record, "type");
  if (typeof typeValue === "string") {
    const lowered = typeValue.trim().toLowerCase();
    if (IMAGE_TYPE_VALUES.has(lowered) || lowered.startsWith("image/")) return true;
  }
  if (
    Reflect.get(record, "b64_json") !== undefined ||
    Reflect.get(record, "b64Json") !== undefined ||
    Reflect.get(record, "imageData") !== undefined ||
    Reflect.get(record, "image_data") !== undefined
  ) {
    return true;
  }
  return extractImageMimeType(record) !== undefined || hasMalformedImageMime(record);
}

function extractPayloadApproxBytes(entry: unknown): number | undefined {
  if (typeof entry === "string" && entry.length > 0) {
    const parsedUrl = parseStandaloneImageDataUrl(entry.trim());
    if (parsedUrl !== null) return parsedUrl.approxBytes;
    return looksLikeBase64(entry) ? approxBase64Bytes(entry, 0, entry.length) : undefined;
  }
  if (ArrayBuffer.isView(entry) || entry instanceof ArrayBuffer) {
    return entry.byteLength;
  }
  if (Array.isArray(entry)) {
    return entry.length;
  }
  return undefined;
}

function extractTypedImageApproxBytes(
  record: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet<object>(),
  sourceDepth = 0,
): { readonly approxBytes?: number; readonly opaque: boolean } {
  if (seen.has(record) || sourceDepth > MAX_IMAGE_SOURCE_DEPTH) {
    return { opaque: true };
  }
  seen.add(record);
  try {
    for (const key of IMAGE_PAYLOAD_KEYS) {
      const approx = extractPayloadApproxBytes(Reflect.get(record, key));
      if (approx !== undefined) return { approxBytes: approx, opaque: false };
    }
    if (isImageGenerationRecord(record)) {
      const approx = extractPayloadApproxBytes(Reflect.get(record, "result"));
      if (approx !== undefined) return { approxBytes: approx, opaque: false };
    }
    for (const key of ["url", "uri", "imageUrl", "image_url"] as const) {
      const entry = Reflect.get(record, key);
      if (typeof entry === "string") {
        const parsedUrl = parseStandaloneImageDataUrl(entry.trim());
        if (parsedUrl !== null) {
          return {
            ...(parsedUrl.approxBytes !== undefined ? { approxBytes: parsedUrl.approxBytes } : {}),
            opaque: parsedUrl.mimeType === undefined && parsedUrl.approxBytes === undefined,
          };
        }
      }
    }
    const source = Reflect.get(record, "source");
    if (typeof source === "object" && source !== null && !Array.isArray(source)) {
      return extractTypedImageApproxBytes(source as Record<string, unknown>, seen, sourceDepth + 1);
    }
    return { opaque: false };
  } catch {
    return { opaque: true };
  } finally {
    seen.delete(record);
  }
}

function sanitizeStringValue(
  value: string,
  budget: SanitizeBudget,
  depth: number,
  jsonDepth: number,
): string | OmittedMediaMetadata {
  const leadingEnd = Math.min(value.length, 32);
  let start = 0;
  while (start < leadingEnd && value.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  if (
    value.length - start >= 11 &&
    value.slice(start, start + 11).toLowerCase() === "data:image/"
  ) {
    const parsed = parseStandaloneImageDataUrl(value.trim());
    if (parsed !== null) {
      budget.mutated += 1;
      return parsed;
    }
  }

  if (value.length > MAX_RECORD_CHARACTERS) {
    return value;
  }

  const trimmed = value.trim();
  if (trimmed.length > 0) {
    const first = trimmed.charCodeAt(0);
    const last = trimmed.charCodeAt(trimmed.length - 1);
    const isJsonContainer = (first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d);
    const isJsonString = trimmed.length >= 2 && first === 0x22 && last === 0x22;
    const looksLikeJson = isJsonContainer || isJsonString;
    const looksLikeTruncatedJson =
      !looksLikeJson && (first === 0x7b || first === 0x5b || first === 0x22);

    if (looksLikeJson) {
      if (jsonDepth >= MAX_EMBEDDED_JSON_DEPTH) {
        if (MALFORMED_IMAGE_JSON_HINT.test(trimmed)) {
          budget.mutated += 1;
          return OPAQUE_OMITTED_MEDIA;
        }
      } else if (MIGHT_CONTAIN_MEDIA_JSON_HINT.test(trimmed)) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          const beforeMutated = budget.mutated;
          const sanitized = sanitizeUnknownValue(
            parsed,
            undefined,
            false,
            budget,
            depth + 1,
            jsonDepth + 1,
            0,
          );
          if (budget.exceeded) {
            budget.mutated += 1;
            return OPAQUE_OMITTED_MEDIA;
          }
          if (budget.mutated !== beforeMutated) {
            try {
              return JSON.stringify(sanitized);
            } catch {
              return OPAQUE_OMITTED_MEDIA;
            }
          }
          return value;
        } catch {
          if (MALFORMED_IMAGE_JSON_HINT.test(trimmed)) {
            budget.mutated += 1;
            return OPAQUE_OMITTED_MEDIA;
          }
        }
      }
    } else if (looksLikeTruncatedJson && MALFORMED_IMAGE_JSON_HINT.test(trimmed)) {
      budget.mutated += 1;
      return OPAQUE_OMITTED_MEDIA;
    }
  }

  const replaced = replaceEmbeddedImageDataUrls(value);
  if (replaced !== value) {
    budget.mutated += 1;
  }
  return replaced;
}

function sanitizeObjectKey(
  key: string,
  budget: SanitizeBudget,
  depth: number,
  jsonDepth: number,
): string {
  if (key.length === 0) return key;
  const trimmed = key.trim();
  const first = trimmed.length > 0 ? trimmed.charCodeAt(0) : 0;
  const mayContainMedia =
    first === 0x7b || first === 0x5b || first === 0x22 || /data:image\//i.test(key);
  if (!mayContainMedia) return key;
  const sanitized = sanitizeStringValue(key, budget, depth, jsonDepth);
  if (typeof sanitized !== "string") {
    budget.mutated += 1;
    return formatOmittedMediaPlaceholder(sanitized);
  }
  return sanitized;
}

function sanitizeUnknownValue(
  value: unknown,
  parentKey: string | undefined,
  inImageContext: boolean,
  budget: SanitizeBudget,
  depth: number,
  jsonDepth: number,
  toJsonDepth: number,
): unknown {
  if (typeof value === "string") {
    const sanitized = sanitizeStringValue(value, budget, depth, jsonDepth);
    if (typeof sanitized === "string") {
      budget.remainingCharacters -= sanitized.length;
    } else {
      budget.remainingCharacters -= 64;
    }
    if (budget.remainingCharacters < 0) {
      budget.exceeded = true;
    }
    return sanitized;
  }
  if (typeof value !== "object" || value === null) return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    budget.mutated += 1;
    budget.remainingCharacters -= 64;
    if (budget.remainingCharacters < 0) {
      budget.exceeded = true;
    }
    return makeOmittedMedia(undefined, value.byteLength);
  }
  if (budget.ancestors.has(value)) {
    budget.exceeded = true;
    return value;
  }
  if (depth > MAX_RECORD_DEPTH) {
    budget.mutated += 1;
    budget.remainingCharacters -= 64;
    if (budget.remainingCharacters < 0) {
      budget.exceeded = true;
    }
    return OPAQUE_OMITTED_MEDIA;
  }

  let toJson: unknown;
  try {
    toJson = Reflect.get(value, "toJSON");
  } catch {
    budget.mutated += 1;
    budget.remainingCharacters -= 64;
    if (budget.remainingCharacters < 0) {
      budget.exceeded = true;
    }
    return OPAQUE_OMITTED_MEDIA;
  }
  if (typeof toJson === "function") {
    if (toJsonDepth >= MAX_TO_JSON_DEPTH) {
      budget.mutated += 1;
      budget.remainingCharacters -= 64;
      if (budget.remainingCharacters < 0) {
        budget.exceeded = true;
      }
      return OPAQUE_OMITTED_MEDIA;
    }
    let serialized: unknown;
    try {
      serialized = Reflect.apply(toJson, value, [parentKey ?? ""]);
    } catch {
      budget.mutated += 1;
      budget.remainingCharacters -= 64;
      if (budget.remainingCharacters < 0) {
        budget.exceeded = true;
      }
      return OPAQUE_OMITTED_MEDIA;
    }
    budget.mutated += 1;
    if (serialized !== value) {
      budget.ancestors.add(value);
      const result = sanitizeUnknownValue(
        serialized,
        parentKey,
        inImageContext,
        budget,
        depth,
        jsonDepth,
        toJsonDepth + 1,
      );
      budget.ancestors.delete(value);
      return result;
    }
  }

  if (isOmittedMediaMetadata(value)) {
    budget.remainingCharacters -= 64;
    if (budget.remainingCharacters < 0) {
      budget.exceeded = true;
    }
    return makeOmittedMedia(value.mimeType, value.approxBytes);
  }
  if (Array.isArray(value)) {
    if (value.length > budget.remainingFields) {
      budget.exceeded = true;
      return value;
    }
    budget.ancestors.add(value);
    const out: Array<unknown> = [];
    for (let index = 0; index < value.length; index += 1) {
      budget.remainingFields -= 1;
      if (budget.remainingFields < 0) {
        budget.exceeded = true;
        break;
      }
      let entry: unknown;
      try {
        entry = Reflect.get(value, index);
      } catch {
        budget.mutated += 1;
        out.push(OPAQUE_OMITTED_MEDIA);
        continue;
      }
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
        out.push(null);
        continue;
      }
      const sanitized = sanitizeUnknownValue(
        entry,
        undefined,
        false,
        budget,
        depth + 1,
        jsonDepth,
        0,
      );
      if (budget.exceeded) break;
      out.push(
        sanitized === undefined || typeof sanitized === "function" || typeof sanitized === "symbol"
          ? null
          : sanitized,
      );
    }
    budget.ancestors.delete(value);
    return budget.exceeded ? value : out;
  }

  const record = value as Record<string, unknown>;
  let keys: ReadonlyArray<string>;
  try {
    if (Reflect.get(record, "type") === "Buffer" && Array.isArray(Reflect.get(record, "data"))) {
      budget.mutated += 1;
      budget.remainingCharacters -= 64;
      if (budget.remainingCharacters < 0) {
        budget.exceeded = true;
      }
      return makeOmittedMedia(undefined, (Reflect.get(record, "data") as Array<unknown>).length);
    }
    keys = Object.keys(record);
  } catch {
    budget.mutated += 1;
    return OPAQUE_OMITTED_MEDIA;
  }
  if (keys.length > budget.remainingFields) {
    budget.exceeded = true;
    return value;
  }

  let imageRecord = false;
  let imageGenerationRecord = false;
  let detectedMime: string | undefined;
  let malformedMime = false;
  try {
    malformedMime = hasMalformedImageMime(record);
    detectedMime = extractImageMimeType(record);
    imageGenerationRecord = isImageGenerationRecord(record);
    imageRecord = isTypedImageRecord(record, parentKey, inImageContext);
  } catch {
    budget.mutated += 1;
    return OPAQUE_OMITTED_MEDIA;
  }
  if (malformedMime) {
    budget.mutated += 1;
    budget.remainingCharacters -= 64;
    if (budget.remainingCharacters < 0) {
      budget.exceeded = true;
    }
    return OPAQUE_OMITTED_MEDIA;
  }

  budget.ancestors.add(value);
  const out: Record<string, unknown> = {};
  let omittedField = false;
  let opaquePayload = false;
  let approxBytes: number | undefined;
  let urlMime: string | undefined;

  for (const key of keys) {
    const safeKeyBase = sanitizeObjectKey(key, budget, depth + 1, jsonDepth);
    if (budget.exceeded) break;
    let safeKey = safeKeyBase;
    if (safeKey !== key && Object.hasOwn(out, safeKey)) {
      let suffix = 2;
      while (Object.hasOwn(out, `${safeKeyBase}#${suffix}`)) {
        suffix += 1;
      }
      safeKey = `${safeKeyBase}#${suffix}`;
    }
    budget.remainingFields -= 1;
    budget.remainingCharacters -= Math.max(key.length, safeKey.length);
    if (budget.remainingFields < 0 || budget.remainingCharacters < 0) {
      budget.exceeded = true;
      break;
    }
    let entry: unknown;
    try {
      entry = Reflect.get(record, key);
    } catch {
      budget.mutated += 1;
      out[safeKey] = OPAQUE_OMITTED_MEDIA;
      continue;
    }
    if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
      continue;
    }

    if (
      (imageRecord && IMAGE_PAYLOAD_KEYS.has(key)) ||
      (imageGenerationRecord && key === "result")
    ) {
      if (typeof entry === "string") {
        if (entry.length > 0) {
          budget.mutated += 1;
          omittedField = true;
          const parsedUrl = parseStandaloneImageDataUrl(entry.trim());
          if (parsedUrl !== null) {
            urlMime ??= parsedUrl.mimeType;
            approxBytes ??= parsedUrl.approxBytes;
            if (parsedUrl.mimeType === undefined && parsedUrl.approxBytes === undefined) {
              opaquePayload = true;
            }
          } else if (looksLikeBase64(entry)) {
            approxBytes ??= approxBase64Bytes(entry, 0, entry.length);
          } else {
            opaquePayload = true;
          }
          continue;
        }
      } else if (ArrayBuffer.isView(entry) || entry instanceof ArrayBuffer) {
        budget.mutated += 1;
        omittedField = true;
        approxBytes ??= entry.byteLength;
        continue;
      } else if (Array.isArray(entry)) {
        budget.mutated += 1;
        omittedField = true;
        approxBytes ??= entry.length;
        continue;
      }
    }

    const childInImageContext =
      imageRecord &&
      (key === "source" || key === "file" || IMAGE_PARENT_KEYS.has(key.toLowerCase()));
    const sanitized = sanitizeUnknownValue(
      entry,
      key,
      childInImageContext,
      budget,
      depth + 1,
      jsonDepth,
      0,
    );
    if (budget.exceeded) break;
    if (
      sanitized !== undefined &&
      typeof sanitized !== "function" &&
      typeof sanitized !== "symbol"
    ) {
      out[safeKey] = sanitized;
    }
  }

  budget.ancestors.delete(value);
  if (budget.exceeded) return value;

  if (omittedField) {
    const resolvedMime = detectedMime ?? urlMime;
    if (opaquePayload && resolvedMime === undefined && !imageGenerationRecord) {
      budget.remainingCharacters -= 64;
      if (budget.remainingCharacters < 0) {
        budget.exceeded = true;
      }
      return OPAQUE_OMITTED_MEDIA;
    }
    const hadOmittedMedia = Object.hasOwn(out, "omittedMedia");
    out.omittedMedia = true;
    if (!hadOmittedMedia) {
      budget.remainingCharacters -= "omittedMedia".length;
    }
    if (resolvedMime !== undefined) {
      const hadMimeType = Object.hasOwn(out, "mimeType");
      out.mimeType = resolvedMime;
      if (!hadMimeType) {
        budget.remainingCharacters -= "mimeType".length + resolvedMime.length;
      }
    }
    if (!opaquePayload && approxBytes !== undefined) {
      const hadApproxBytes = Object.hasOwn(out, "approxBytes");
      out.approxBytes = approxBytes;
      if (!hadApproxBytes) {
        budget.remainingCharacters -= "approxBytes".length;
      }
    }
    const addedFields = Object.keys(out).length - keys.length;
    if (addedFields > 0) {
      budget.remainingFields -= addedFields;
    }
    if (budget.remainingFields < 0 || budget.remainingCharacters < 0) {
      budget.exceeded = true;
    }
  }
  return out;
}

function hasRawImagePayload(record: Record<string, unknown>): boolean {
  for (const key of IMAGE_PAYLOAD_KEYS) {
    const entry = Reflect.get(record, key);
    if (
      (typeof entry === "string" && entry.length > 0) ||
      ArrayBuffer.isView(entry) ||
      entry instanceof ArrayBuffer ||
      Array.isArray(entry)
    ) {
      return true;
    }
  }
  if (isImageGenerationRecord(record)) {
    const rawResult = Reflect.get(record, "result");
    if (
      (typeof rawResult === "string" && rawResult.length > 0) ||
      ArrayBuffer.isView(rawResult) ||
      rawResult instanceof ArrayBuffer ||
      Array.isArray(rawResult)
    ) {
      return true;
    }
  }
  return false;
}

function extractValidatedOmittedMedia(
  record: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet<object>(),
  sourceDepth = 0,
): OmittedMediaMetadata | null {
  if (seen.has(record) || sourceDepth > MAX_IMAGE_SOURCE_DEPTH) {
    return null;
  }
  seen.add(record);
  try {
    if (hasRawImagePayload(record)) return null;
    if (Reflect.get(record, "omittedMedia") === true) {
      const mimeType = extractImageMimeType(record);
      const rawApprox = Reflect.get(record, "approxBytes");
      const approxBytes =
        typeof rawApprox === "number" && Number.isFinite(rawApprox) && rawApprox >= 0
          ? Math.floor(rawApprox)
          : undefined;
      return makeOmittedMedia(mimeType, approxBytes);
    }
    const source = Reflect.get(record, "source");
    if (typeof source === "object" && source !== null && !Array.isArray(source)) {
      const fromSource = extractValidatedOmittedMedia(
        source as Record<string, unknown>,
        seen,
        sourceDepth + 1,
      );
      if (fromSource !== null) {
        return makeOmittedMedia(
          fromSource.mimeType ?? extractImageMimeType(record),
          fromSource.approxBytes,
        );
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    seen.delete(record);
  }
}

function sanitizeStringForSummary(value: string): string | OmittedMediaMetadata {
  const budget: SanitizeBudget = {
    remainingCharacters: MAX_RECORD_CHARACTERS,
    remainingFields: MAX_RECORD_FIELDS,
    exceeded: false,
    mutated: 0,
    ancestors: new WeakSet<object>(),
  };
  return sanitizeStringValue(value, budget, 0, 0);
}

function summarizeProviderEvent(
  event: unknown,
  options: { readonly allowRawMediaExtraction?: boolean } = {},
): unknown {
  const allowRawMediaExtraction = options.allowRawMediaExtraction ?? true;
  let remainingFields = 128;
  let remainingCharacters = 8 * 1024;
  const ancestors = new WeakSet<object>();
  const summarize = (
    value: unknown,
    parentKey: string | undefined,
    inImageContext: boolean,
    depth: number,
    toJsonDepth: number,
  ): unknown => {
    if (typeof value === "string") {
      const sanitized = sanitizeStringForSummary(value);
      if (typeof sanitized !== "string") {
        return sanitized;
      }
      if (sanitized.length > Math.min(1_024, remainingCharacters)) {
        return { omittedCharacters: sanitized.length };
      }
      remainingCharacters -= sanitized.length;
      return sanitized;
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    if (typeof value !== "object") return undefined;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      return allowRawMediaExtraction
        ? makeOmittedMedia(undefined, value.byteLength)
        : OPAQUE_OMITTED_MEDIA;
    }
    if (ancestors.has(value)) return { truncated: true };

    let toJson: unknown;
    try {
      toJson = Reflect.get(value, "toJSON");
    } catch {
      return OPAQUE_OMITTED_MEDIA;
    }
    if (typeof toJson === "function") {
      if (toJsonDepth >= MAX_TO_JSON_DEPTH) {
        return OPAQUE_OMITTED_MEDIA;
      }
      let serialized: unknown;
      try {
        serialized = Reflect.apply(toJson, value, [parentKey ?? ""]);
      } catch {
        return OPAQUE_OMITTED_MEDIA;
      }
      if (serialized !== value) {
        ancestors.add(value);
        try {
          return summarize(serialized, parentKey, inImageContext, depth, toJsonDepth + 1);
        } finally {
          ancestors.delete(value);
        }
      }
    }

    if (isOmittedMediaMetadata(value)) {
      return makeOmittedMedia(value.mimeType, value.approxBytes);
    }
    if (Array.isArray(value)) return { itemCount: value.length };
    const record = value as Record<string, unknown>;
    try {
      if (Reflect.get(record, "type") === "Buffer" && Array.isArray(Reflect.get(record, "data"))) {
        return allowRawMediaExtraction
          ? makeOmittedMedia(undefined, (Reflect.get(record, "data") as Array<unknown>).length)
          : OPAQUE_OMITTED_MEDIA;
      }
      if (hasMalformedImageMime(record)) {
        return OPAQUE_OMITTED_MEDIA;
      }
      if (isImageGenerationRecord(record)) {
        const summary: Record<string, unknown> = { truncated: true };
        const rawResult = Reflect.get(record, "result");
        const hasRawResult =
          (typeof rawResult === "string" && rawResult.length > 0) ||
          ArrayBuffer.isView(rawResult) ||
          rawResult instanceof ArrayBuffer ||
          Array.isArray(rawResult);
        const approxBytes =
          hasRawResult && allowRawMediaExtraction
            ? extractPayloadApproxBytes(rawResult)
            : undefined;
        ancestors.add(value);
        try {
          for (const key of ["type", "id", "status", "savedPath"] as const) {
            if (remainingFields <= 0) break;
            let nested: unknown;
            try {
              nested = Reflect.get(record, key);
            } catch {
              summary[key] = OPAQUE_OMITTED_MEDIA;
              continue;
            }
            if (nested === undefined) continue;
            remainingFields -= 1;
            summary[key] = summarize(nested, key, false, depth + 1, 0);
          }
        } finally {
          ancestors.delete(value);
        }
        if (hasRawResult || Reflect.get(record, "omittedMedia") === true) {
          summary.omittedMedia = true;
          if (approxBytes !== undefined) {
            summary.approxBytes = approxBytes;
          } else if (!hasRawResult) {
            const existingApprox = Reflect.get(record, "approxBytes");
            if (
              typeof existingApprox === "number" &&
              Number.isFinite(existingApprox) &&
              existingApprox >= 0
            ) {
              summary.approxBytes = Math.floor(existingApprox);
            }
          }
        }
        return summary;
      }
      if (isTypedImageRecord(record, parentKey, inImageContext)) {
        const validated = extractValidatedOmittedMedia(record);
        if (validated !== null) {
          return validated;
        }
        if (!allowRawMediaExtraction) {
          return OPAQUE_OMITTED_MEDIA;
        }
        const mimeType = extractImageMimeType(record);
        const extracted = extractTypedImageApproxBytes(record);
        if (extracted.opaque) {
          return OPAQUE_OMITTED_MEDIA;
        }
        return makeOmittedMedia(mimeType, extracted.approxBytes);
      }
    } catch {
      return OPAQUE_OMITTED_MEDIA;
    }

    const summary: Record<string, unknown> = { truncated: true };
    if (depth >= 6) return summary;
    ancestors.add(value);
    try {
      for (const key of summaryFields) {
        if (remainingFields <= 0) break;
        let nested: unknown;
        try {
          nested = Reflect.get(value, key);
        } catch {
          summary[key] = OPAQUE_OMITTED_MEDIA;
          continue;
        }
        if (nested === undefined) continue;
        remainingFields -= 1;
        const summarized = summarize(nested, key, false, depth + 1, 0);
        if (summarized !== undefined) {
          summary[key] = summarized;
        }
      }
    } finally {
      ancestors.delete(value);
    }
    return summary;
  };
  try {
    return summarize(event, undefined, false, 0, 0);
  } catch {
    return { truncated: true };
  }
}

export function boundProviderEventForLogging(event: unknown): unknown {
  const budget: SanitizeBudget = {
    remainingCharacters: MAX_RECORD_CHARACTERS,
    remainingFields: MAX_RECORD_FIELDS,
    exceeded: false,
    mutated: 0,
    ancestors: new WeakSet<object>(),
  };
  try {
    const sanitized = sanitizeUnknownValue(event, undefined, false, budget, 0, 0, 0);
    if (!budget.exceeded) return sanitized;
  } catch {}
  return summarizeProviderEvent(event);
}

export const writeBatchedMessages = Effect.fnUntraced(function* (
  sink: AsyncFileSink,
  records: ReadonlyArray<PendingRecord>,
  maxBytes: number,
  onWritten: (records: ReadonlyArray<PendingRecord>) => void,
) {
  let pendingRecords: Array<PendingRecord> = [];
  let pendingBytes = 0;

  const flush = Effect.gen(function* () {
    if (pendingRecords.length === 0) return;
    const writtenRecords = pendingRecords;
    yield* sink.write(writtenRecords.map((record) => record.line).join(""));
    onWritten(writtenRecords);
    pendingRecords = [];
    pendingBytes = 0;
  });

  for (const record of records) {
    if (pendingBytes > 0 && pendingBytes + record.bytes > maxBytes) {
      yield* flush;
    }
    pendingRecords.push(record);
    pendingBytes += record.bytes;
    if (pendingBytes >= maxBytes) {
      yield* flush;
    }
  }
  yield* flush;
});

async function isProviderLogFile(
  filePath: string,
  fileName: string,
  filePrefix: string,
): Promise<boolean> {
  if (!/\.log(?:\.\d+)?$/u.test(fileName)) return false;
  if (fileName.startsWith(filePrefix)) return true;

  const descriptor = await NodeFS.promises.open(filePath, "r");
  try {
    const header = Buffer.alloc(256);
    const { bytesRead } = await descriptor.read(header, 0, header.byteLength, 0);
    return /^\[[^\]\r\n]+\] (?:NTIVE|CANON|ORCH): /u.test(header.toString("utf8", 0, bytesRead));
  } finally {
    await descriptor.close();
  }
}

async function enforceRetention(input: {
  readonly directory: string;
  readonly maxTotalBytes: number;
  readonly maxAgeMs: number;
  readonly activeFilePaths: ReadonlySet<string>;
  readonly filePrefix: string;
  readonly now: number;
}): Promise<RetentionResult> {
  const failures: Array<FileOperationFailure> = [];
  const files: Array<{ filePath: string; mtimeMs: number; size: number }> = [];

  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = await NodeFS.promises.readdir(input.directory, { withFileTypes: true });
  } catch (cause) {
    return { failures: [{ filePath: input.directory, cause }] };
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = NodePath.join(input.directory, entry.name);
    try {
      if (!(await isProviderLogFile(filePath, entry.name, input.filePrefix))) continue;
      const stat = await NodeFS.promises.stat(filePath);
      files.push({ filePath, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch (cause) {
      failures.push({ filePath, cause });
    }
  }

  let totalBytes = files.reduce((total, file) => total + file.size, 0);
  const remove = async (file: (typeof files)[number]) => {
    if (input.activeFilePaths.has(file.filePath)) return false;
    try {
      await NodeFS.promises.rm(file.filePath, { force: true });
      totalBytes -= file.size;
      return true;
    } catch (cause) {
      failures.push({ filePath: file.filePath, cause });
      return false;
    }
  };

  const retained: typeof files = [];
  for (const file of files) {
    if (input.now - file.mtimeMs <= input.maxAgeMs || !(await remove(file))) retained.push(file);
  }

  for (const file of retained.toSorted(
    (left, right) => left.mtimeMs - right.mtimeMs || left.filePath.localeCompare(right.filePath),
  )) {
    if (totalBytes <= input.maxTotalBytes) break;
    await remove(file);
  }

  return { failures };
}

function resolveOptions(options: EventNdjsonLogStoreOptions): Effect.Effect<ResolvedOptions> {
  const resolved = {
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
    maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
    batchWindowMs: options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS,
    maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
    maxAgeMs: DEFAULT_MAX_AGE_MS,
    retentionCheckIntervalMs: DEFAULT_RETENTION_CHECK_INTERVAL_MS,
    maxBufferedBytes: DEFAULT_MAX_BUFFERED_BYTES,
    maxBufferedRecords: DEFAULT_MAX_BUFFERED_RECORDS,
    attribution: options.attribution,
  } satisfies ResolvedOptions;

  return Effect.succeed(resolved);
}

const drainPending = Effect.fnUntraced(function* (input: {
  readonly directory: string;
  readonly options: ResolvedOptions;
  readonly state: StoreState;
  readonly filePrefix: string;
  readonly now: number;
  readonly timerFired: boolean;
  readonly close: boolean;
  readonly makeSink: (
    filePath: string,
  ) => Effect.Effect<AsyncFileSink, Effect.Error<ReturnType<typeof makeAsyncRotatingFileSink>>>;
}): Effect.fn.Return<readonly [DrainResult, StoreState]> {
  if (input.state.closed) {
    return [{ attributions: [], failures: [] }, input.state];
  }

  const sinks = new Map(input.state.sinks);
  const writtenSegments = new Set(input.state.writtenSinceRetention);
  const failures: Array<FileOperationFailure> = [];
  const attributionByStream = new Map<
    EventNdjsonStream,
    { count: number; logicalWriteBytes: number }
  >();
  const recordsBySegment = new Map<string, Array<PendingRecord>>();

  for (const record of input.state.pending) {
    const records = recordsBySegment.get(record.threadSegment) ?? [];
    records.push(record);
    recordsBySegment.set(record.threadSegment, records);
  }

  for (const [threadSegment, records] of recordsBySegment) {
    const filePath = providerLogPath(input.directory, input.filePrefix, threadSegment);
    let sink = sinks.get(threadSegment);
    if (!sink) {
      const created = yield* input.makeSink(filePath).pipe(Effect.result);
      if (Result.isFailure(created)) {
        failures.push({ filePath, cause: created.failure });
        continue;
      }
      sink = created.success;
      sinks.set(threadSegment, sink);
    }
    writtenSegments.add(threadSegment);

    const written = yield* writeBatchedMessages(
      sink,
      records,
      input.options.maxBytes,
      (writtenRecords) => {
        for (const record of writtenRecords) {
          const current = attributionByStream.get(record.stream) ?? {
            count: 0,
            logicalWriteBytes: 0,
          };
          attributionByStream.set(record.stream, {
            count: current.count + 1,
            logicalWriteBytes: current.logicalWriteBytes + record.bytes,
          });
        }
      },
    ).pipe(Effect.result);
    if (Result.isFailure(written)) {
      sinks.delete(threadSegment);
      failures.push({ filePath, cause: written.failure });
    }
  }

  const retentionDue =
    input.now - input.state.lastRetentionAt >= input.options.retentionCheckIntervalMs;
  if (retentionDue) {
    // A sink idle for a whole retention interval reopens from disk on its next
    // write, so retention may remove its files without leaving a stale size.
    for (const threadSegment of sinks.keys()) {
      if (!writtenSegments.has(threadSegment)) sinks.delete(threadSegment);
    }
  }
  const retention = retentionDue
    ? yield* Effect.promise(() =>
        enforceRetention({
          directory: input.directory,
          maxTotalBytes: input.options.maxTotalBytes,
          maxAgeMs: input.options.maxAgeMs,
          activeFilePaths: new Set(
            Array.from(sinks.keys(), (threadSegment) =>
              providerLogPath(input.directory, input.filePrefix, threadSegment),
            ),
          ),
          filePrefix: input.filePrefix,
          now: input.now,
        }),
      )
    : { failures: [] };

  return [
    {
      attributions: Array.from(attributionByStream, ([stream, value]) => ({
        stream,
        ...value,
      })),
      failures: [...failures, ...retention.failures],
    },
    {
      pending: [],
      pendingBytes: 0,
      sinks,
      writtenSinceRetention: retentionDue ? new Set() : writtenSegments,
      flushScheduled: input.timerFired ? false : input.state.flushScheduled,
      closed: input.close,
      lastRetentionAt: retentionDue ? input.now : input.state.lastRetentionAt,
    },
  ];
});

const serializeEvent = Effect.fnUntraced(function* (event: unknown) {
  return yield* encodeUnknownJsonString(event).pipe(
    Effect.catch((error) =>
      logWarning("failed to serialize provider event log record", {
        errorTag: errorTag(error),
      }).pipe(Effect.as(undefined)),
    ),
  );
});

export const makeEventNdjsonLogStore = Effect.fnUntraced(function* (
  filePath: string,
  options: EventNdjsonLogStoreOptions = {},
): Effect.fn.Return<
  EventNdjsonLogStore,
  EventNdjsonLogStoreError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* resolveOptions(options);
  const directory = NodePath.dirname(filePath);
  const filePrefix = providerLogPrefix(filePath);

  yield* fs
    .makeDirectory(directory, { recursive: true })
    .pipe(Effect.mapError((cause) => new EventNdjsonLogDirectoryError({ directory, cause })));
  const makeSink = (filePath: string) =>
    makeAsyncRotatingFileSink({
      filePath,
      maxBytes: resolved.maxBytes,
      maxFiles: resolved.maxFiles,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const initializedAt = yield* Clock.currentTimeMillis;
  const initialRetention = yield* Effect.promise(() =>
    enforceRetention({
      directory,
      maxTotalBytes: resolved.maxTotalBytes,
      maxAgeMs: resolved.maxAgeMs,
      activeFilePaths: new Set(),
      filePrefix,
      now: initializedAt,
    }),
  );
  for (const failure of initialRetention.failures) {
    yield* logWarning("provider event log retention failed", {
      filePath: failure.filePath,
      errorTag: errorTag(failure.cause),
    });
  }

  const stateRef = yield* SynchronizedRef.make<StoreState>({
    pending: [],
    pendingBytes: 0,
    sinks: new Map(),
    writtenSinceRetention: new Set(),
    flushScheduled: false,
    closed: false,
    lastRetentionAt: initializedAt,
  });
  const timerScope = yield* Scope.make();

  const flush = Effect.fnUntraced(function* (timerFired: boolean, close: boolean) {
    const startedAt = yield* Clock.currentTimeMillis;
    const result = yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
      drainPending({
        directory,
        options: resolved,
        state,
        filePrefix,
        now: startedAt,
        timerFired,
        close,
        makeSink,
      }),
    );

    for (const failure of result.failures) {
      yield* logWarning("provider event log write or retention failed", {
        filePath: failure.filePath,
        errorTag: errorTag(failure.cause),
      });
    }

    if (resolved.attribution && result.attributions.length > 0) {
      const completedAt = yield* Clock.currentTimeMillis;
      const durationMs = Math.max(0, completedAt - startedAt);
      const totalBytes = result.attributions.reduce(
        (total, entry) => total + entry.logicalWriteBytes,
        0,
      );
      yield* Effect.forEach(
        result.attributions,
        (entry) =>
          resolved.attribution?.record({
            component: "provider-event-log",
            operation: `${entry.stream}.append`,
            logicalWriteBytes: entry.logicalWriteBytes,
            count: entry.count,
            durationMs:
              totalBytes === 0
                ? 0
                : Math.round(durationMs * (entry.logicalWriteBytes / totalBytes)),
          }) ?? Effect.void,
        { discard: true },
      );
    }
  }, Effect.uninterruptible);

  const scheduleFlush = Effect.fnUntraced(function* () {
    yield* Effect.forkIn(
      Effect.sleep(resolved.batchWindowMs).pipe(Effect.andThen(flush(true, false))),
      timerScope,
      { startImmediately: true },
    );
  });

  const close = Effect.fnUntraced(function* () {
    yield* flush(false, true);
    yield* Scope.close(timerScope, Exit.void);
  });

  const loggerViews = new Map<EventNdjsonStream, ProviderEventLoggers.EventNdjsonLogger>();
  const logger = (stream: EventNdjsonStream): ProviderEventLoggers.EventNdjsonLogger => {
    const existing = loggerViews.get(stream);
    if (existing) return existing;

    const write = Effect.fnUntraced(function* (event: unknown, threadId: ThreadId | null) {
      if (!shouldPersistProviderEvent(stream, event)) return;
      const bounded = boundProviderEventForLogging(event);
      let payload = yield* serializeEvent(bounded);
      if (payload === undefined) return;
      // Escaping can expand strings beyond their input size; summarize the already-sanitized value.
      if (Buffer.byteLength(payload) > MAX_RECORD_CHARACTERS) {
        payload = yield* serializeEvent(
          summarizeProviderEvent(bounded, { allowRawMediaExtraction: false }),
        );
        if (payload === undefined) return;
        if (Buffer.byteLength(payload) > MAX_RECORD_CHARACTERS) {
          payload = yield* serializeEvent({ truncated: true });
          if (payload === undefined) return;
        }
      }

      const observedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
      const line = `[${observedAt}] ${resolveStreamLabel(stream)}: ${payload}\n`;
      const bytes = Buffer.byteLength(line);
      const threadSegment = resolveThreadSegment(threadId);
      const action = yield* SynchronizedRef.modifyEffect(stateRef, (state) => {
        if (state.closed) {
          return Effect.succeed([{ flush: false }, state] as const);
        }
        const pending = state.pending;
        pending.push({ stream, threadSegment, line, bytes });
        const pendingBytes = state.pendingBytes + bytes;
        const flush =
          resolved.batchWindowMs === 0 ||
          pending.length >= resolved.maxBufferedRecords ||
          pendingBytes >= resolved.maxBufferedBytes;
        const schedule = !flush && !state.flushScheduled;
        const nextState = {
          ...state,
          pending,
          pendingBytes,
          flushScheduled: state.flushScheduled || schedule,
        };
        return (schedule ? scheduleFlush() : Effect.void).pipe(
          Effect.as([{ flush }, nextState] as const),
        );
      }).pipe(Effect.uninterruptible);

      if (action.flush) {
        yield* flush(false, false);
      }
    });

    const view = {
      filePath,
      write,
      close: () => Effect.void,
    } satisfies ProviderEventLoggers.EventNdjsonLogger;
    loggerViews.set(stream, view);
    return view;
  };

  return { filePath, logger, close } satisfies EventNdjsonLogStore;
});
