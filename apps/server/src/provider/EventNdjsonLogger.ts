// @effect-diagnostics nodeBuiltinImport:off
/** Native and canonical views share write state to avoid races on the same thread file. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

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
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_RECORD_NODES = 1_025;
const MAX_RECORD_DEPTH = 16;
const MAX_EMBEDDED_JSON_DEPTH = 3;
const MAX_SUMMARY_DEPTH = 6;
const MAX_SUMMARY_FIELDS = 128;
const MAX_SUMMARY_TEXT_BYTES = 8 * 1024;
const GLOBAL_THREAD_SEGMENT = "_global";
const LOG_SCOPE = "provider-observability";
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
const IMAGE_DESCRIPTOR_KEYS = new Set([
  "source",
  "file",
  "url",
  "uri",
  "image",
  "imageUrl",
  "image_url",
  "inlineData",
  "inline_data",
]);
const OPAQUE_BASE64_KEYS = new Set(["dataBase64", "deltaBase64", "b64_json", "b64Json"]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MIGHT_CONTAIN_MEDIA_JSON_HINT =
  /image|base64|data:|inlinedata|inline_data|b64_json|b64json|buffer|blob|\\u/i;
const OPAQUE_JSON_MEDIA_HINT =
  /"(?:type|mimeType|mime_type|media_type|mediaType|mime|contentType|content_type)\\*"(?:\s|\\+[nrt])*:(?:\s|\\+[nrt])*\\*"(?:image|input_?image|content_?image|local_?image|generateImage|Buffer)|"(?:images|inlineData|inline_data|b64_json|b64Json|base64Data|base64_data|imageData|image_data|blob|dataBase64|deltaBase64)\\*"(?:\s|\\+[nrt])*:(?:\s|\\+[nrt])*\\*["[{]|data:image\\*\/|\\u00(?:22|5b|7b)/i;
const INLINE_SVG_DATA_URL_START = /data:image\/svg\+xml[^,\s"' `<>]{0,256},\s*</i;
const EMBEDDED_IMAGE_DATA_URL_PATTERN =
  /data:(image\/[a-z0-9.+-]{1,64})((?:;[^,\s"'`<>()[\]{}]{0,64}){0,4}),(?:(?<=;base64(?:;[^;,\s"'`<>()[\]{}]{0,64}){0,3},)[ \t]+(?=[A-Za-z0-9+/_-]))?([^\s"'`<>()[\]{}]*)/gi;
const OPAQUE_IMAGE_DATA_URL_PATTERN = /data:image\/[^\s"'`<>()[\]{}]*/gi;

type LogValue = null | boolean | number | string | LogRecord | LogValue[];
interface LogRecord {
  [key: string]: LogValue | undefined;
}

type OmittedMediaMetadata = {
  readonly omittedMedia: true;
  readonly mimeType?: string;
  readonly approxBytes?: number;
};
type ImageContext =
  | "image"
  | "cursor-generation-result"
  | "cursor-generation-value"
  | "cursor-user-message"
  | "cursor-user-images";

const OPAQUE_OMITTED_MEDIA = Object.freeze({ omittedMedia: true } as const);
const UNREADABLE = Symbol("unreadable provider diagnostic");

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

type ReadProperty = (object: object, key: string) => unknown;

export function shouldPersistProviderEvent(stream: EventNdjsonStream, event: unknown): boolean {
  return persistsProviderEvent(stream, event, Reflect.get);
}

function persistsProviderEvent(
  stream: EventNdjsonStream,
  event: unknown,
  read: ReadProperty,
): boolean {
  if (stream === "orchestration" || typeof event !== "object" || event === null) {
    return true;
  }
  try {
    const type = read(event, "type");
    if (typeof type === "string" && transientCanonicalEventTypes.has(type)) {
      return false;
    }
    if (stream !== "native") return true;

    const nested = read(event, "event");
    const envelope = typeof nested === "object" && nested !== null ? nested : event;
    // Decoded frames preserve raw-frame information without duplicating every token delta.
    const stage = read(envelope, "stage");
    if (stage === "raw") return false;
    const decodedPayload = read(envelope, "payload");
    const nativeEvent =
      stage === "decoded" && typeof decodedPayload === "object" && decodedPayload !== null
        ? decodedPayload
        : envelope;
    const method = read(nativeEvent, "method");
    if (
      typeof method === "string" &&
      (transientNativeMethods.has(method) ||
        method.startsWith("claude/stream_event/content_block_delta/"))
    ) {
      return false;
    }

    const nativeType = read(nativeEvent, "type");
    if (nativeType === "system" && read(nativeEvent, "subtype") === "thinking_tokens") {
      return false;
    }
    if (nativeType === "message.part.delta") return false;
    if (nativeType === "stream_event") {
      const streamEvent = read(nativeEvent, "event");
      if (
        typeof streamEvent === "object" &&
        streamEvent !== null &&
        read(streamEvent, "type") === "content_block_delta"
      ) {
        return false;
      }
    }

    if (nativeType === "interaction.update") {
      let update = read(nativeEvent, "update");
      if (typeof update !== "object" || update === null) return true;
      // Subagent updates arrive wrapped; keep the wrapper when it carries a lifecycle record.
      if (read(update, "type") === "tool-call-delta") {
        update = read(update, "taskUpdate");
        if (typeof update !== "object" || update === null) return true;
      }
      const updateType = read(update, "type");
      return typeof updateType !== "string" || !transientCursorUpdates.has(updateType);
    }

    const payload = read(nativeEvent, "payload");
    if (typeof payload !== "object" || payload === null) return true;

    if (method === "session/update") {
      const update = read(payload, "update");
      if (typeof update !== "object" || update === null) return true;
      const updateType = read(update, "sessionUpdate");
      return typeof updateType !== "string" || !transientAcpUpdates.has(updateType);
    }

    if (nativeType === "message.part.updated") {
      const properties = read(payload, "properties");
      if (typeof properties !== "object" || properties === null) return true;
      const part = read(properties, "part");
      if (typeof part !== "object" || part === null) return true;
      const partType = read(part, "type");
      if (partType === "text" || partType === "reasoning") return false;
      if (partType === "tool") {
        // Running snapshots repeat growing output.
        const state = read(part, "state");
        if (typeof state === "object" && state !== null) {
          return read(state, "status") !== "running";
        }
      }
      return true;
    }

    return true;
  } catch {
    return true;
  }
}

const diagnosticScalars = [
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
  "sessionId",
  "session_id",
  "processId",
  "processHandle",
  "status",
  "savedPath",
  "filePath",
  "uri",
  "is_error",
  "api_error_status",
  "terminal_reason",
  "stop_reason",
  "operation",
  "code",
  "willRetry",
  "message",
  "stack",
  "itemCount",
  "omittedCharacters",
] as const;
const diagnosticBranches = [
  "error",
  "event",
  "payload",
  "params",
  "result",
  "thread",
  "turn",
] as const;
const summaryFields = [...diagnosticScalars, ...diagnosticBranches, "turns", "items", "content"];

function isLogRecord(value: LogValue | undefined): value is LogRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function guard<A>(read: () => A): A | typeof UNREADABLE {
  try {
    return read();
  } catch {
    return UNREADABLE;
  }
}

function makeSnapshotReader(): ReadProperty {
  const observed = new WeakMap<object, Map<string, unknown>>();
  return (source, key) => {
    let fields = observed.get(source);
    if (fields === undefined) {
      fields = new Map();
      observed.set(source, fields);
    }
    if (!fields.has(key))
      fields.set(
        key,
        guard(() => Reflect.get(source, key)),
      );
    return fields.get(key);
  };
}

function captureDiagnosticEnvelope(event: unknown, read: ReadProperty): LogRecord {
  let remainingFields = MAX_SUMMARY_FIELDS;
  let remainingText = MAX_SUMMARY_TEXT_BYTES;
  const ancestors = new WeakSet<object>();
  function capture(value: unknown, depth: number): LogRecord {
    const out: LogRecord = {};
    if (depth >= MAX_SUMMARY_DEPTH || !isObjectLike(value) || ancestors.has(value)) return out;
    if (guard(() => Array.isArray(value)) !== false) return out;
    ancestors.add(value);
    const proxy = NodeUtil.types.isProxy(value);
    const ownValue = (key: string) =>
      proxy || Object.hasOwn(value, key) ? read(value, key) : undefined;
    for (const key of diagnosticScalars) {
      if (remainingFields === 0) break;
      const entry = ownValue(key);
      if (typeof entry === "string" && entry.length <= Math.min(1024, remainingText)) {
        out[key] = entry;
        remainingText -= entry.length;
      } else if (entry === null || typeof entry === "boolean") {
        out[key] = entry;
      } else if (typeof entry === "number" && Number.isFinite(entry)) {
        out[key] = entry;
      } else {
        continue;
      }
      remainingFields -= 1;
    }
    for (const key of diagnosticBranches) {
      if (remainingFields === 0) break;
      const entry = ownValue(key);
      if (!isObjectLike(entry)) continue;
      remainingFields -= 1;
      const nested = capture(entry, depth + 1);
      if (Object.keys(nested).length > 0) out[key] = nested;
    }
    ancestors.delete(value);
    return out;
  }
  return capture(event, 0);
}

function restoreDiagnosticEnvelope(value: LogValue, envelope: LogRecord): LogValue {
  if (Object.keys(envelope).length === 0) return value;
  if (!isLogRecord(value) || value === OPAQUE_OMITTED_MEDIA) {
    return { ...envelope, omittedMedia: true };
  }
  for (const [key, entry] of Object.entries(envelope)) {
    const current = value[key];
    if (current === undefined || current === OPAQUE_OMITTED_MEDIA) {
      value[key] = entry;
    } else if (isLogRecord(current) && isLogRecord(entry)) {
      value[key] = restoreDiagnosticEnvelope(current, entry);
    }
  }
  return value;
}

function snapshotProviderEvent(event: unknown, read: ReadProperty) {
  // Reserve failure context before spending the body budget.
  const envelope = captureDiagnosticEnvelope(event, read);
  const ancestors = new WeakSet<object>();
  const serializers = new WeakMap<object, unknown>();
  const enumerated = new WeakMap<object, string[] | typeof UNREADABLE>();
  let remainingNodes = MAX_RECORD_NODES;
  let remainingBytes = MAX_RECORD_BYTES;
  let summarize = false;

  function omit() {
    summarize = true;
    return OPAQUE_OMITTED_MEDIA;
  }

  function fitsText(value: string): boolean {
    if (value.length > remainingBytes) return false;
    const bytes = Buffer.byteLength(value);
    if (bytes > remainingBytes) {
      remainingBytes = 0;
      return false;
    }
    remainingBytes -= bytes;
    return true;
  }

  function keysOf(value: object) {
    const cached = enumerated.get(value);
    if (cached !== undefined) return cached;
    const keys = guard(() => {
      if (!NodeUtil.types.isProxy(value)) return Object.keys(value);
      const keys = Reflect.ownKeys(value);
      if (keys.length > remainingNodes) return UNREADABLE;
      return keys.filter(
        (key): key is string =>
          typeof key === "string" &&
          Object.getOwnPropertyDescriptor(value, key)?.enumerable === true,
      );
    });
    enumerated.set(value, keys);
    return keys;
  }

  function copy(
    value: unknown,
    key: string,
    depth: number,
    serialize = true,
  ): LogValue | undefined {
    if (remainingNodes <= 0) return omit();
    remainingNodes -= 1;
    if (value === UNREADABLE) return omit();
    if (typeof value === "string") return fitsText(value) ? value : omit();
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (!isObjectLike(value)) {
      if (value === null || typeof value === "boolean") return value;
      return typeof value === "bigint" ? omit() : undefined;
    }
    if (depth >= MAX_RECORD_DEPTH) return OPAQUE_OMITTED_MEDIA;
    if (ancestors.has(value)) return omit();
    if (ArrayBuffer.isView(value) || NodeUtil.types.isAnyArrayBuffer(value)) {
      const length = read(value, "byteLength");
      return length === UNREADABLE
        ? omit()
        : makeOmittedMedia(undefined, typeof length === "number" ? length : undefined);
    }

    ancestors.add(value);
    try {
      if (serialize) {
        const toJSON = read(value, "toJSON");
        if (toJSON === UNREADABLE) return omit();
        if (typeof toJSON === "function") {
          if (!serializers.has(value)) {
            serializers.set(
              value,
              guard(() => Reflect.apply(toJSON, value, [key])),
            );
          }
          const replacement = serializers.get(value);
          if (replacement !== value) return copy(replacement, key, depth, false);
        }
      }
      if (typeof value === "function") return undefined;

      const array = guard(() => Array.isArray(value));
      if (array === UNREADABLE) return omit();
      if (array) {
        const length = read(value, "length");
        if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)
          return omit();
        if (length > remainingNodes) {
          summarize = true;
          return { itemCount: length };
        }
        const entries: LogValue[] = [];
        for (let index = 0; index < length; index += 1) {
          if (remainingNodes <= 0) break;
          const indexKey = String(index);
          entries.push(copyEntry(value, indexKey, depth + 1) ?? null);
        }
        if (entries.length === length) return entries;
        summarize = true;
        return { itemCount: length };
      }

      const keys = keysOf(value);
      if (keys === UNREADABLE || keys.length > remainingNodes) return omit();
      const entries: Array<[string, LogValue]> = [];
      for (const key of keys) {
        if (remainingNodes <= 0) {
          omit();
          break;
        }
        if (!fitsText(key)) {
          remainingNodes -= 1;
          omit();
          continue;
        }
        const entry = copyEntry(value, key, depth + 1);
        if (entry !== undefined) entries.push([key, entry]);
      }
      return Object.fromEntries(entries);
    } finally {
      ancestors.delete(value);
    }
  }

  function copyEntry(source: object, key: string, depth: number): LogValue | undefined {
    return copy(depth > MAX_RECORD_DEPTH ? null : read(source, key), key, depth);
  }

  const value = copy(event, "", 0) ?? null;
  return {
    value: summarize ? restoreDiagnosticEnvelope(value, envelope) : value,
    envelope,
    summarize,
  };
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

function base64ImageMime(value: LogValue | undefined): string | undefined {
  if (typeof value !== "string" || value.length < 4) return undefined;
  const prefix = value.slice(0, 32);
  if (!looksLikeBase64(prefix)) return undefined;
  const bytes = Buffer.from(prefix, "base64");
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const header = bytes.toString("latin1", 0, 12);
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.slice(8) === "WEBP") return "image/webp";
  return undefined;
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
    if (trimmed.length <= MAX_RECORD_BYTES && /[ \t]/.test(trimmed.slice(commaIndex + 1))) {
      return null;
    }
    return makeOmittedMedia(mimeType, approxBase64Bytes(trimmed, commaIndex + 1, trimmed.length));
  }
  return makeOmittedMedia(mimeType, Math.max(0, trimmed.length - (commaIndex + 1)));
}

function replaceEmbeddedImageDataUrls(value: string): string | OmittedMediaMetadata {
  if (!/data:image\//i.test(value)) return value;
  let replaced = value;
  const inlineSvg = INLINE_SVG_DATA_URL_START.exec(value);
  if (inlineSvg !== null) {
    let end = -1;
    for (const close of value.matchAll(/<\/svg>/gi)) {
      end = close.index + close[0].length;
    }
    if (end < inlineSvg.index + inlineSvg[0].length + "</svg>".length) {
      return OPAQUE_OMITTED_MEDIA;
    }
    const tail = value.slice(end);
    const bodyStart = inlineSvg.index + inlineSvg[0].indexOf(",") + 1;
    const metadata = makeOmittedMedia("image/svg+xml", end - bodyStart);
    replaced = value.slice(0, inlineSvg.index) + formatOmittedMediaPlaceholder(metadata) + tail;
  }
  if (
    /data:image\/svg\+xml/i.test(replaced) &&
    /<(?:svg\b|\?xml\b|!--|!doctype\b)/i.test(replaced)
  ) {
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

function imageMimeType(record: LogRecord): string | undefined {
  for (const key of IMAGE_MIME_KEYS) {
    const mime = normalizeSafeImageMimeType(record[key]);
    if (mime !== undefined) return mime;
  }
  return normalizeSafeImageMimeType(record.type);
}

function hasSpecificMimeType(record: LogRecord): boolean {
  for (const key of IMAGE_MIME_KEYS) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const mime = value.trim().toLowerCase();
    if (mime !== "" && mime !== "application/octet-stream") return true;
  }
  return false;
}

function hasMalformedImageMime(record: LogRecord): boolean {
  for (const key of IMAGE_MIME_KEYS) {
    const value = record[key];
    if (
      typeof value === "string" &&
      /^image\//i.test(value.trim()) &&
      normalizeSafeImageMimeType(value) === undefined
    ) {
      return true;
    }
  }
  return false;
}

function imageType(record: LogRecord): string {
  return typeof record.type === "string" ? record.type.trim().toLowerCase() : "";
}

function readOmission(record: LogRecord): OmittedMediaMetadata | undefined {
  if (record.omittedMedia !== true) return undefined;
  return makeOmittedMedia(
    imageMimeType(record),
    typeof record.approxBytes === "number" ? record.approxBytes : undefined,
  );
}

function imageBodyOmission(value: LogValue): OmittedMediaMetadata | undefined {
  if (typeof value === "string" && value.length > 0) {
    return (
      parseStandaloneImageDataUrl(value.trim()) ??
      makeOmittedMedia(
        undefined,
        looksLikeBase64(value) ? approxBase64Bytes(value, 0, value.length) : undefined,
      )
    );
  }
  if (Array.isArray(value)) return makeOmittedMedia(undefined, value.length);
  if (isLogRecord(value)) return readOmission(value) ?? OPAQUE_OMITTED_MEDIA;
  return undefined;
}

function sanitizeString(value: string, jsonDepth: number): string | OmittedMediaMetadata {
  const trimmed = value.trim();
  const standalone = parseStandaloneImageDataUrl(trimmed);
  if (standalone !== null) return standalone;

  const first = trimmed[0];
  if (first === "{" || first === "[" || first === '"') {
    const last = trimmed.at(-1);
    const complete =
      (first === "{" && last === "}") ||
      (first === "[" && last === "]") ||
      (first === '"' && last === '"' && trimmed.length >= 2);
    if (
      complete &&
      jsonDepth < MAX_EMBEDDED_JSON_DEPTH &&
      MIGHT_CONTAIN_MEDIA_JSON_HINT.test(trimmed)
    ) {
      try {
        const parsed = JSON.parse(trimmed) as LogValue;
        if (!fitsRecordNodes(parsed)) return OPAQUE_OMITTED_MEDIA;
        const sanitized = sanitizePlainValue(parsed, 0, jsonDepth + 1);
        if (sanitized === parsed) return value;
        return fitsRecordNodes(sanitized) ? JSON.stringify(sanitized) : OPAQUE_OMITTED_MEDIA;
      } catch {
        if (OPAQUE_JSON_MEDIA_HINT.test(trimmed)) return OPAQUE_OMITTED_MEDIA;
      }
    } else if (
      (!complete || jsonDepth >= MAX_EMBEDDED_JSON_DEPTH) &&
      OPAQUE_JSON_MEDIA_HINT.test(trimmed)
    ) {
      return OPAQUE_OMITTED_MEDIA;
    }
  }

  return replaceEmbeddedImageDataUrls(value);
}

function sanitizePlainValue(
  value: LogValue,
  depth = 0,
  jsonDepth = 0,
  context?: ImageContext,
): LogValue {
  if (depth > MAX_RECORD_DEPTH) return OPAQUE_OMITTED_MEDIA;
  if (typeof value === "string") {
    const sanitized = sanitizeString(value, jsonDepth);
    return depth === MAX_RECORD_DEPTH && typeof sanitized !== "string"
      ? formatOmittedMediaPlaceholder(sanitized)
      : sanitized;
  }
  if (depth === MAX_RECORD_DEPTH && value !== null && typeof value === "object") {
    return OPAQUE_OMITTED_MEDIA;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const entries = value.map((entry) => {
      const isCursorImage =
        context === "cursor-user-images" && isLogRecord(entry) && entry.type === "base64";
      const safe = sanitizePlainValue(
        entry,
        depth + 1,
        jsonDepth,
        isCursorImage ? "image" : undefined,
      );
      changed ||= safe !== entry;
      return safe;
    });
    return changed ? entries : value;
  }
  if (!isLogRecord(value)) return value;

  const keys = Object.keys(value);
  if (value.type === "Buffer" && Array.isArray(value.data)) {
    return makeOmittedMedia(undefined, value.data.length);
  }
  if (hasMalformedImageMime(value)) return OPAQUE_OMITTED_MEDIA;
  const type = imageType(value);
  const mimeType =
    imageMimeType(value) ??
    (typeof value.uri === "string" && !hasSpecificMimeType(value)
      ? base64ImageMime(value.blob)
      : undefined);
  const generation = IMAGE_GENERATION_TYPE_VALUES.has(type);
  const image =
    context === "image" ||
    IMAGE_TYPE_VALUES.has(type) ||
    mimeType !== undefined ||
    (context === "cursor-generation-value" &&
      ((typeof value.imageData === "string" && value.imageData.length > 0) ||
        (typeof value.image_data === "string" && value.image_data.length > 0)));
  let changed = false;
  let omitted: OmittedMediaMetadata | undefined;
  let reserved: Set<string> | undefined;
  let suffixes: Map<string, number> | undefined;
  const entries: Array<[string, LogValue]> = [];
  for (const key of keys) {
    const entry = value[key];
    if (entry === undefined) continue;
    if ((image && IMAGE_PAYLOAD_KEYS.has(key)) || (generation && key === "result")) {
      const omission = imageBodyOmission(entry);
      if (omission !== undefined) {
        omitted ??= omission;
        changed = true;
        continue;
      }
    }
    const inspectedKey = sanitizeString(key, jsonDepth);
    let safeKey = key;
    if (inspectedKey !== key) {
      changed = true;
      const base =
        typeof inspectedKey === "string"
          ? "[omittedMedia]"
          : formatOmittedMediaPlaceholder(inspectedKey);
      reserved ??= new Set(keys);
      suffixes ??= new Map();
      let suffix = suffixes.get(base) ?? 1;
      safeKey = suffix === 1 ? base : base + "#" + suffix;
      while (reserved.has(safeKey)) {
        suffix += 1;
        safeKey = base + "#" + suffix;
      }
      suffixes.set(base, suffix + 1);
      reserved.add(safeKey);
    }

    let childContext: ImageContext | undefined;
    if (image && IMAGE_DESCRIPTOR_KEYS.has(key)) childContext = "image";
    if (type === "generateimage" && key === "result") childContext = "cursor-generation-result";
    if (context === "cursor-generation-result" && key === "value") {
      childContext = "cursor-generation-value";
    }
    if (type === "user-message-appended" && key === "userMessage") {
      childContext = "cursor-user-message";
    }
    if (context === "cursor-user-message" && key === "images") childContext = "cursor-user-images";
    const binaryMime = OPAQUE_BASE64_KEYS.has(key) ? base64ImageMime(entry) : undefined;
    const binaryOmission =
      binaryMime !== undefined && typeof entry === "string"
        ? makeOmittedMedia(binaryMime, approxBase64Bytes(entry, 0, entry.length))
        : undefined;
    const cleaned =
      binaryOmission === undefined
        ? sanitizePlainValue(entry, depth + 1, jsonDepth, childContext)
        : depth + 1 === MAX_RECORD_DEPTH
          ? formatOmittedMediaPlaceholder(binaryOmission)
          : binaryOmission;
    changed ||= cleaned !== entry;
    entries.push([safeKey, cleaned]);
  }
  if (!changed) return value;
  const result = Object.fromEntries(entries);
  return omitted === undefined
    ? result
    : { ...result, ...makeOmittedMedia(mimeType ?? omitted.mimeType, omitted.approxBytes) };
}

function extractOmission(record: LogRecord, depth = 0): OmittedMediaMetadata | undefined {
  const direct = readOmission(record);
  if (depth >= 4 || (direct?.mimeType !== undefined && direct.approxBytes !== undefined)) {
    return direct;
  }
  let metadata = direct;
  for (const key of IMAGE_DESCRIPTOR_KEYS) {
    const descriptor = record[key];
    if (!isLogRecord(descriptor)) continue;
    const nested = extractOmission(descriptor, depth + 1);
    if (nested === undefined) continue;
    metadata = makeOmittedMedia(
      metadata?.mimeType ?? nested.mimeType,
      metadata?.approxBytes ?? nested.approxBytes,
    );
    if (metadata.mimeType !== undefined && metadata.approxBytes !== undefined) break;
  }
  return metadata;
}

function summarizeProviderEvent(value: LogValue): LogValue {
  let remainingFields = MAX_SUMMARY_FIELDS;
  let remainingText = MAX_SUMMARY_TEXT_BYTES;
  function summarize(entry: LogValue, depth: number): LogValue {
    if (typeof entry === "string") {
      if (entry.length <= Math.min(1_024, remainingText)) {
        const bytes = Buffer.byteLength(JSON.stringify(entry));
        if (bytes <= remainingText) {
          remainingText -= bytes;
          return entry;
        }
      }
      return { omittedCharacters: entry.length };
    }
    if (Array.isArray(entry)) return { itemCount: entry.length };
    if (!isLogRecord(entry)) return entry;

    const media = extractOmission(entry);
    const result: LogRecord = media === undefined ? { truncated: true } : { ...media };
    if (depth >= MAX_SUMMARY_DEPTH) return result;
    for (const key of summaryFields) {
      if (remainingFields === 0) break;
      if (key === "type" && media !== undefined && IMAGE_TYPE_VALUES.has(imageType(entry))) {
        continue;
      }
      const nested = entry[key];
      if (nested === undefined) continue;
      remainingFields -= 1;
      result[key] = summarize(nested, depth + 1);
    }
    return result;
  }
  return summarize(value, 0);
}

function fitsRecordNodes(value: LogValue): boolean {
  let remaining = MAX_RECORD_NODES;
  function fits(entry: LogValue | undefined, depth: number): boolean {
    if (remaining-- <= 0) return false;
    if (depth === MAX_RECORD_DEPTH) return true;
    if (Array.isArray(entry)) return entry.every((child) => fits(child, depth + 1));
    return !isLogRecord(entry) || Object.values(entry).every((child) => fits(child, depth + 1));
  }
  return fits(value, 0);
}

function prepareProviderEvent(event: unknown, stream?: EventNdjsonStream) {
  const read = makeSnapshotReader();
  if (stream !== undefined && !persistsProviderEvent(stream, event, read)) return undefined;
  const snapshot = snapshotProviderEvent(event, read);
  const value = sanitizePlainValue(snapshot.value);
  if (!snapshot.summarize && fitsRecordNodes(value)) {
    const payload = JSON.stringify(value);
    if (Buffer.byteLength(payload) <= MAX_RECORD_BYTES) return { value, payload };
  }
  // The JSON copy can leave out non-enumerable error details needed by a summary.
  const reserved = snapshot.summarize ? undefined : sanitizePlainValue(snapshot.envelope);
  const summary = summarizeProviderEvent(
    isLogRecord(reserved) ? restoreDiagnosticEnvelope(value, reserved) : value,
  );
  return { value: summary, payload: JSON.stringify(summary) };
}

export function boundProviderEventForLogging(event: unknown): unknown {
  return prepareProviderEvent(event)?.value;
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
      const prepared = prepareProviderEvent(event, stream);
      if (prepared === undefined) return;
      const { payload } = prepared;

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
