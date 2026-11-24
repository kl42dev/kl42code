import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sse from "effect/encoding/Sse";
import * as Stream from "effect/Stream";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Gateway upstreams require direct HTTP/TLS requests with no ambient proxy or extra CA certificates.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Gateway upstreams require direct TLS certificate verification against bundled root CAs only.
import * as NodeHttps from "node:https";
import * as NodeTls from "node:tls";

import { findGatewayRouteById, type GatewayRoute, type GatewayRouteId } from "./catalog.ts";
import type { GatewayEvent, GatewayFailure } from "./exchange.ts";
import { MAX_GATEWAY_REQUEST_BYTES } from "./gatewayRequestBody.ts";

interface GatewayUpstreamLimits {
  readonly maxRequestBytes: number;
  readonly maxSseEventBytes: number;
  readonly maxOutputBytes: number;
  readonly connectTimeoutMs: number;
  readonly inactivityTimeoutMs: number;
  readonly maxRetryAfterSeconds: number;
}

export const DEFAULT_GATEWAY_UPSTREAM_LIMITS: GatewayUpstreamLimits = {
  maxRequestBytes: MAX_GATEWAY_REQUEST_BYTES,
  maxSseEventBytes: 1024 * 1024,
  maxOutputBytes: 8 * 1024 * 1024,
  connectTimeoutMs: 30_000,
  inactivityTimeoutMs: 120_000,
  maxRetryAfterSeconds: 3_600,
};

// Tests can override upstream size and timeout limits in the Effect context.
export const GatewayUpstreamLimitsRef = Context.Reference<GatewayUpstreamLimits>(
  "t3/gateway/GatewayUpstreamLimits",
  { defaultValue: () => DEFAULT_GATEWAY_UPSTREAM_LIMITS },
);

// Explicit test-only seam that accepts loopback origins only; production always uses the frozen catalog origin.
export const GatewayUpstreamTestLoopbackOrigin = Context.Reference<string | undefined>(
  "t3/gateway/GatewayUpstreamTestLoopbackOrigin",
  { defaultValue: () => undefined },
);

export interface SseEventDecoder {
  readonly onEvent: (event: Sse.Event) => {
    readonly events: readonly GatewayEvent[];
    readonly done: boolean;
  };
  readonly onEof: () => readonly GatewayEvent[];
}

export const decodeJsonValue = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
export const encodeJsonValue = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const BUNDLED_ROOT_CA_CERTS: string[] = [...NodeTls.rootCertificates];

export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseToolArgumentsObject(raw: string): Schema.JsonObject | undefined {
  if (raw.length === 0) return {};
  try {
    const parsed = decodeJsonValue(raw);
    return isPlainObject(parsed) ? (parsed as Schema.JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const HTTP_DATE_PATTERN =
  /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/u;

export function parseRetryAfterSeconds(
  headerValue: string | readonly string[] | undefined,
  nowMs: number,
  maxSeconds: number,
): number | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(seconds) || seconds < 0) return undefined;
    return Math.min(seconds, maxSeconds);
  }
  if (!HTTP_DATE_PATTERN.test(trimmed)) return undefined;
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return undefined;
  const deltaSeconds = Math.ceil((parsedDateMs - nowMs) / 1_000);
  return Math.min(Math.max(0, deltaSeconds), maxSeconds);
}

function classifyHttpStatusFailure(
  statusCode: number,
  retryAfterHeader: string | readonly string[] | undefined,
  nowMs: number,
  maxRetryAfterSeconds: number,
): GatewayFailure {
  if (statusCode === 401) return { code: "authentication" };
  if (statusCode === 403 || statusCode === 404) return { code: "entitlement" };
  if (statusCode === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader, nowMs, maxRetryAfterSeconds);
    return retryAfterSeconds !== undefined
      ? { code: "rate-limited", retryAfterSeconds }
      : { code: "rate-limited" };
  }
  if (statusCode === 529) return { code: "upstream-overloaded" };
  if ((statusCode >= 300 && statusCode < 400) || statusCode >= 500) {
    return { code: "upstream-unavailable" };
  }
  return { code: "invalid-upstream-response" };
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    hostname === "localhost"
  );
}

function resolveUpstreamDestination(
  route: GatewayRoute,
  testLoopbackOrigin: string | undefined,
): URL | undefined {
  if (testLoopbackOrigin === undefined) {
    try {
      const url = new URL(route.path, route.origin);
      if (url.protocol !== "https:" || url.origin !== route.origin || url.pathname !== route.path) {
        return undefined;
      }
      return url;
    } catch {
      return undefined;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(testLoopbackOrigin);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !isLoopbackHost(parsed.hostname) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return undefined;
  }
  return new URL(route.path, parsed.origin);
}

const RESERVED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "content-type",
  "accept",
  "transfer-encoding",
  "connection",
]);

const VALID_HTTP_HEADER_VALUE_PATTERN = /^[\t\x20-\x7e\x80-\xff]*$/;

function isValidHttpHeaderValue(value: string): boolean {
  return VALID_HTTP_HEADER_VALUE_PATTERN.test(value);
}

function getAllowedExtraHeaders(route: GatewayRoute): ReadonlySet<string> {
  if (route.wire === "messages") {
    return new Set([
      "anthropic-version",
      ...("observedClientHeaderNames" in route ? route.observedClientHeaderNames : []),
    ]);
  }
  return new Set();
}

function isEventStreamContentType(contentType: string | readonly string[] | undefined): boolean {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType;
  if (typeof raw !== "string") return false;
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "text/event-stream";
}

function failEvent(failure: GatewayFailure): GatewayEvent {
  return { type: "failed", failure };
}

function createSseEventByteLimiter(maxEventBytes: number): (chunk: Uint8Array) => boolean {
  let currentEventBytes = 0;
  let atLineStart = true;
  let pendingCr = false;
  let blankLineAfterCr = false;

  return (chunk: Uint8Array): boolean => {
    for (let i = 0; i < chunk.byteLength; i += 1) {
      const b = chunk[i]!;
      if (pendingCr) {
        pendingCr = false;
        if (b === 0x0a) {
          if (blankLineAfterCr) {
            blankLineAfterCr = false;
            continue;
          }
          currentEventBytes += 1;
          if (currentEventBytes > maxEventBytes) return false;
          continue;
        }
        if (blankLineAfterCr) {
          blankLineAfterCr = false;
        }
      }

      if (b === 0x0d || b === 0x0a) {
        if (atLineStart) {
          currentEventBytes = 0;
          if (b === 0x0d) {
            pendingCr = true;
            blankLineAfterCr = true;
          }
          continue;
        }
        currentEventBytes += 1;
        if (currentEventBytes > maxEventBytes) return false;
        atLineStart = true;
        if (b === 0x0d) {
          pendingCr = true;
        }
        continue;
      }

      atLineStart = false;
      currentEventBytes += 1;
      if (currentEventBytes > maxEventBytes) return false;
    }
    return true;
  };
}

function containsCredential(value: string, secret: string): boolean {
  return secret.length > 0 && value.includes(secret);
}

export function jsonValueContainsCredential(value: unknown, secret: string): boolean {
  if (secret.length === 0) return false;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (current.includes(secret)) return true;
      continue;
    }
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        stack.push(current[i]);
      }
      continue;
    }
    if (isPlainObject(current)) {
      for (const [k, v] of Object.entries(current)) {
        if (k.includes(secret)) return true;
        stack.push(v);
      }
    }
  }
  return false;
}

function buildKmpPrefixTable(pattern: string): Int32Array {
  const table = new Int32Array(pattern.length);
  let j = 0;
  for (let i = 1; i < pattern.length; i += 1) {
    while (j > 0 && pattern.charCodeAt(i) !== pattern.charCodeAt(j)) {
      j = table[j - 1]!;
    }
    if (pattern.charCodeAt(i) === pattern.charCodeAt(j)) {
      j += 1;
    }
    table[i] = j;
  }
  return table;
}

interface StreamingSecretMatcher {
  readonly feed: (chunk: string) => { readonly matched: boolean; readonly release: string };
  readonly flush: () => string;
  readonly getMatchedLen: () => number;
}

function createStreamingSecretMatcher(
  secret: string,
  table: Int32Array,
  initialMatchedLen = 0,
): StreamingSecretMatcher {
  let matchedLen = initialMatchedLen;
  let heldLen = 0;
  return {
    feed(chunk: string) {
      if (chunk.length === 0 || secret.length === 0) {
        return { matched: false, release: chunk };
      }
      const prevHeld = heldLen > 0 ? secret.slice(matchedLen - heldLen, matchedLen) : "";
      let j = matchedLen;
      for (let i = 0; i < chunk.length; i += 1) {
        const code = chunk.charCodeAt(i);
        while (j > 0 && secret.charCodeAt(j) !== code) {
          j = table[j - 1]!;
        }
        if (secret.charCodeAt(j) === code) {
          j += 1;
        }
        if (j === secret.length) {
          matchedLen = 0;
          heldLen = 0;
          return { matched: true, release: "" };
        }
      }
      const nextHeldLen = Math.min(j, prevHeld.length + chunk.length);
      matchedLen = j;
      heldLen = nextHeldLen;
      if (prevHeld.length === 0 && nextHeldLen === 0) {
        return { matched: false, release: chunk };
      }
      const combined = prevHeld + chunk;
      const release = nextHeldLen > 0 ? combined.slice(0, combined.length - nextHeldLen) : combined;
      return { matched: false, release };
    },
    flush() {
      if (heldLen === 0) return "";
      const tail = secret.slice(matchedLen - heldLen, matchedLen);
      heldLen = 0;
      return tail;
    },
    getMatchedLen() {
      return matchedLen;
    },
  };
}

function createCredentialReflectionDecoder(
  inner: SseEventDecoder,
  secret: string,
): SseEventDecoder {
  const table = buildKmpPrefixTable(secret);
  const textMatcher = createStreamingSecretMatcher(secret, table);
  let activeTextIndex: number | undefined;
  const blockKinds = new Map<number, "text" | "tool">();
  const toolMatchers = new Map<number, StreamingSecretMatcher>();
  let lastToolMatchedLen = 0;
  let toolInterleaved = false;
  let terminated = false;

  const resetState = () => {
    activeTextIndex = undefined;
    lastToolMatchedLen = 0;
    toolInterleaved = false;
    blockKinds.clear();
    toolMatchers.clear();
  };

  const filterBatch = (
    rawEvents: readonly GatewayEvent[],
    innerDone: boolean,
  ): { readonly events: readonly GatewayEvent[]; readonly done: boolean } => {
    if (terminated) return { events: [], done: true };
    const out: GatewayEvent[] = [];

    const abortReflection = () => {
      terminated = true;
      resetState();
      out.push(failEvent({ code: "invalid-upstream-response" }));
      return { events: out, done: true };
    };

    for (const event of rawEvents) {
      switch (event.type) {
        case "text-start":
          if (activeTextIndex !== undefined && activeTextIndex !== event.index) {
            return abortReflection();
          }
          activeTextIndex = event.index;
          blockKinds.set(event.index, "text");
          out.push(event);
          break;

        case "text-delta": {
          if (activeTextIndex !== undefined && activeTextIndex !== event.index) {
            return abortReflection();
          }
          activeTextIndex = event.index;
          blockKinds.set(event.index, "text");
          const step = textMatcher.feed(event.text);
          if (step.matched) return abortReflection();
          if (step.release.length > 0 || event.text.length === 0) {
            out.push({ type: "text-delta", index: event.index, text: step.release });
          }
          break;
        }

        case "tool-call-start": {
          if (containsCredential(event.callId, secret) || containsCredential(event.name, secret)) {
            return abortReflection();
          }
          const initialMatchedLen = toolMatchers.size === 0 ? lastToolMatchedLen : 0;
          if (toolMatchers.size > 0) {
            toolInterleaved = true;
          }
          lastToolMatchedLen = 0;
          blockKinds.set(event.index, "tool");
          toolMatchers.set(
            event.index,
            createStreamingSecretMatcher(secret, table, initialMatchedLen),
          );
          out.push(event);
          break;
        }

        case "tool-arguments-delta": {
          let matcher = toolMatchers.get(event.index);
          if (matcher === undefined) {
            const initialMatchedLen = toolMatchers.size === 0 ? lastToolMatchedLen : 0;
            if (toolMatchers.size > 0) {
              toolInterleaved = true;
            }
            lastToolMatchedLen = 0;
            matcher = createStreamingSecretMatcher(secret, table, initialMatchedLen);
            toolMatchers.set(event.index, matcher);
            blockKinds.set(event.index, "tool");
          }
          const step = matcher.feed(event.partialJson);
          if (step.matched) return abortReflection();
          if (step.release.length > 0 || event.partialJson.length === 0) {
            out.push({
              type: "tool-arguments-delta",
              index: event.index,
              partialJson: step.release,
            });
          }
          break;
        }

        case "block-end": {
          const kind = blockKinds.get(event.index);
          blockKinds.delete(event.index);
          if (kind === "text") {
            if (activeTextIndex === event.index) {
              const tail = textMatcher.flush();
              activeTextIndex = undefined;
              if (tail.length > 0) {
                out.push({ type: "text-delta", index: event.index, text: tail });
              }
            }
          } else if (kind === "tool") {
            const matcher = toolMatchers.get(event.index);
            if (matcher !== undefined) {
              const tail = matcher.flush();
              toolMatchers.delete(event.index);
              if (toolMatchers.size === 0) {
                lastToolMatchedLen = toolInterleaved ? 0 : matcher.getMatchedLen();
                toolInterleaved = false;
              }
              if (tail.length > 0) {
                out.push({ type: "tool-arguments-delta", index: event.index, partialJson: tail });
              }
            }
          }
          out.push(event);
          break;
        }

        case "completed":
          if (
            event.stopReason === "stop-sequence" &&
            containsCredential(event.stopSequence, secret)
          ) {
            return abortReflection();
          }
          terminated = true;
          resetState();
          out.push(event);
          return { events: out, done: true };

        case "failed":
          terminated = true;
          resetState();
          out.push(event);
          return { events: out, done: true };

        case "continuation":
          out.push(event);
          break;
      }
    }

    if (innerDone) {
      terminated = true;
      resetState();
    }
    return { events: out, done: innerDone };
  };

  return {
    onEvent(event) {
      if (terminated) return { events: [], done: true };
      const step = inner.onEvent(event);
      return filterBatch(step.events, step.done);
    },
    onEof() {
      if (terminated) return [];
      return filterBatch(inner.onEof(), true).events;
    },
  };
}

type ChunkReadResult =
  | { readonly kind: "chunk"; readonly bytes: Uint8Array }
  | { readonly kind: "eof" }
  | { readonly kind: "error" };

// Pull-based chunk reader keeps the socket paused between pulls for linear backpressure.
const readNextResponseChunk = Effect.fnUntraced(function* (
  response: NodeHttp.IncomingMessage,
  inactivityTimeoutMs: number,
) {
  const pulled = yield* Effect.callback<ChunkReadResult>((resume) => {
    let settled = false;
    const finish = (result: ChunkReadResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resume(Effect.succeed(result));
    };
    const tryRead = () => {
      const chunk: unknown = response.read();
      if (chunk !== null) {
        const bytes =
          typeof chunk === "string"
            ? Buffer.from(chunk, "utf8")
            : chunk instanceof Uint8Array
              ? chunk
              : Buffer.from(String(chunk), "utf8");
        finish({ kind: "chunk", bytes });
        return true;
      }
      if (response.readableEnded) {
        finish({ kind: "eof" });
        return true;
      }
      if (response.destroyed || response.errored !== null) {
        finish({ kind: "error" });
        return true;
      }
      return false;
    };
    const onReadable = () => {
      tryRead();
    };
    const onEnd = () => {
      if (!tryRead()) finish({ kind: "eof" });
    };
    const onError = () => {
      finish({ kind: "error" });
    };
    const onClose = () => {
      if (!tryRead()) {
        finish(response.complete ? { kind: "eof" } : { kind: "error" });
      }
    };
    const cleanup = () => {
      response.off("readable", onReadable);
      response.off("end", onEnd);
      response.off("error", onError);
      response.off("close", onClose);
    };

    if (tryRead()) return;
    response.on("readable", onReadable);
    response.on("end", onEnd);
    response.on("error", onError);
    response.on("close", onClose);
    return Effect.sync(cleanup);
  }).pipe(Effect.timeoutOption(Duration.millis(inactivityTimeoutMs)));

  return Option.isSome(pulled) ? pulled.value : ({ kind: "timeout" } as const);
});

export function makeUpstreamRequestBody(bytes: Buffer, release = () => {}) {
  let pending: Buffer | undefined = bytes;
  return {
    byteLength: bytes.byteLength,
    discard() {
      if (pending === undefined) return;
      pending = undefined;
      release();
    },
    writeTo(request: NodeHttp.ClientRequest) {
      const body = pending;
      if (body === undefined) throw new Error("The gateway request body has already been used.");
      pending = undefined;
      function settleWrite() {
        request.off("finish", settleWrite);
        request.off("close", settleWrite);
        release();
      }
      request.once("finish", settleWrite);
      request.once("close", settleWrite);
      request.end(body);
    },
  };
}

export const openUpstreamSseStream = Effect.fn("GatewayUpstream.openSseStream")(
  function* (options: {
    readonly routeId: GatewayRouteId;
    readonly wire: GatewayRoute["wire"];
    readonly apiKey: Redacted.Redacted<string>;
    readonly body: ReturnType<typeof makeUpstreamRequestBody>;
    readonly extraHeaders?: Readonly<Record<string, string>>;
    readonly decoder: SseEventDecoder;
  }) {
    const routeResult = findGatewayRouteById(options.routeId);
    if (Result.isFailure(routeResult) || routeResult.success.wire !== options.wire) {
      return yield* Effect.fail<GatewayFailure>({ code: "route-unavailable" });
    }
    const route = routeResult.success;

    const key = Redacted.value(options.apiKey).trim();
    if (key.length === 0) {
      return yield* Effect.fail<GatewayFailure>({ code: "missing-credential" });
    }
    const authHeaderValue = `${route.authScheme} ${key}`;
    if (!isValidHttpHeaderValue(key) || !isValidHttpHeaderValue(authHeaderValue)) {
      return yield* Effect.fail<GatewayFailure>({ code: "authentication" });
    }

    const allowedExtraHeaders = getAllowedExtraHeaders(route);
    const authHeaderLower = route.authHeader.toLowerCase();
    const sanitizedExtraHeaders: Record<string, string> = {};
    if (options.extraHeaders !== undefined) {
      for (const [rawName, value] of Object.entries(options.extraHeaders)) {
        const lowerName = rawName.toLowerCase();
        if (
          RESERVED_HEADER_NAMES.has(lowerName) ||
          lowerName === authHeaderLower ||
          !allowedExtraHeaders.has(lowerName) ||
          typeof value !== "string" ||
          !isValidHttpHeaderValue(value)
        ) {
          return yield* Effect.fail<GatewayFailure>({ code: "invalid-input" });
        }
        sanitizedExtraHeaders[lowerName] = value;
      }
    }

    const limits = yield* GatewayUpstreamLimitsRef;
    if (options.body.byteLength > limits.maxRequestBytes) {
      return yield* Effect.fail<GatewayFailure>({ code: "request-too-large" });
    }

    const testLoopbackOrigin = yield* GatewayUpstreamTestLoopbackOrigin;
    const destination = resolveUpstreamDestination(route, testLoopbackOrigin);
    if (destination === undefined) {
      return yield* Effect.fail<GatewayFailure>({ code: "upstream-unavailable" });
    }

    const headers: Record<string, string> = {
      ...sanitizedExtraHeaders,
      "content-type": "application/json",
      "content-length": String(options.body.byteLength),
      accept: "text/event-stream",
    };

    const swallowError = () => {};

    let outgoing: NodeHttp.ClientRequest | undefined;
    let incoming: NodeHttp.IncomingMessage | undefined;

    const destroyHandles = () => {
      if (incoming !== undefined && !incoming.destroyed) {
        incoming.destroy();
      }
      if (outgoing !== undefined && !outgoing.destroyed) {
        outgoing.destroy();
      }
    };

    yield* Effect.addFinalizer(() => Effect.sync(destroyHandles));

    const responseOption = yield* Effect.callback<NodeHttp.IncomingMessage, GatewayFailure>(
      (resume) => {
        let settled = false;
        const onResponse = (response: NodeHttp.IncomingMessage) => {
          // Keep an error listener attached through response teardown.
          response.on("error", swallowError);
          if (settled) {
            response.destroy();
            return;
          }
          settled = true;
          incoming = response;
          response.pause();
          resume(Effect.succeed(response));
        };
        const onError = () => {
          if (settled) return;
          settled = true;
          resume(Effect.fail({ code: "upstream-unavailable" }));
        };

        try {
          const request =
            destination.protocol === "https:"
              ? NodeHttps.request(
                  destination,
                  {
                    method: "POST",
                    headers,
                    agent: false,
                    rejectUnauthorized: true,
                    ca: BUNDLED_ROOT_CA_CERTS,
                  },
                  onResponse,
                )
              : NodeHttp.request(
                  destination,
                  {
                    method: "POST",
                    headers,
                    agent: false,
                  },
                  onResponse,
                );
          outgoing = request;
          // Keep error listeners attached on the request and socket until close (including interrupt/timeout teardown).
          request.on("error", onError);
          request.on("socket", (socket) => {
            socket.on("error", swallowError);
          });
          if (request.socket !== null) {
            request.socket.on("error", swallowError);
          }
          // Set the vendor credential after request creation so Node's dial/debug options never carry it.
          request.setHeader(route.authHeader, authHeaderValue);
          options.body.writeTo(request);
        } catch {
          if (!settled) {
            settled = true;
            destroyHandles();
            resume(Effect.fail({ code: "upstream-unavailable" }));
          }
          return Effect.void;
        }

        return Effect.sync(() => {
          if (!settled) {
            settled = true;
            destroyHandles();
          }
        });
      },
    ).pipe(Effect.timeoutOption(Duration.millis(limits.connectTimeoutMs)));

    if (Option.isNone(responseOption)) {
      destroyHandles();
      return yield* Effect.fail<GatewayFailure>({ code: "timeout" });
    }

    const response = responseOption.value;
    const statusCode = response.statusCode ?? 0;
    if (statusCode !== 200) {
      const retryAfter = response.headers["retry-after"];
      destroyHandles();
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Effect.fail(
        classifyHttpStatusFailure(statusCode, retryAfter, nowMs, limits.maxRetryAfterSeconds),
      );
    }

    if (!isEventStreamContentType(response.headers["content-type"])) {
      destroyHandles();
      return yield* Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" });
    }

    const filteredDecoder = createCredentialReflectionDecoder(options.decoder, key);
    const checkEventByteLimit = createSseEventByteLimiter(limits.maxSseEventBytes);
    const textDecoder = new TextDecoder("utf-8", { fatal: false });
    const pendingEvents: Sse.Event[] = [];
    const parser = Sse.makeParser(
      (event) => {
        if (event._tag === "Event") pendingEvents.push(event);
      },
      { maxEventSize: limits.maxSseEventBytes },
    );

    interface PumpState {
      readonly totalBytes: number;
    }

    const drainPending = (): { readonly events: GatewayEvent[]; readonly done: boolean } => {
      const emitted: GatewayEvent[] = [];
      while (pendingEvents.length > 0) {
        const next = pendingEvents.shift()!;
        const step = filteredDecoder.onEvent(next);
        for (const event of step.events) {
          emitted.push(event);
        }
        if (step.done) {
          pendingEvents.length = 0;
          destroyHandles();
          return { events: emitted, done: true };
        }
      }
      return { events: emitted, done: false };
    };

    // Per-chunk pump stays untraced; the enclosing openSseStream operation already owns the span.
    const pullChunk = Effect.fnUntraced(function* (state: PumpState) {
      const next = yield* readNextResponseChunk(response, limits.inactivityTimeoutMs);
      if (next.kind === "timeout") {
        destroyHandles();
        return [[failEvent({ code: "timeout" })], Option.none<PumpState>()] as const;
      }
      if (next.kind === "error") {
        destroyHandles();
        return [[failEvent({ code: "upstream-unavailable" })], Option.none<PumpState>()] as const;
      }
      if (next.kind === "eof") {
        if (!response.complete) {
          destroyHandles();
          return [[failEvent({ code: "upstream-unavailable" })], Option.none<PumpState>()] as const;
        }
        const trailingText = textDecoder.decode();
        if (trailingText.length > 0) {
          const parseError = parser.feed(trailingText);
          if (parseError !== undefined) {
            destroyHandles();
            return [
              [failEvent({ code: "invalid-upstream-response" })],
              Option.none<PumpState>(),
            ] as const;
          }
        }
        const drained = drainPending();
        if (drained.done) {
          return [drained.events, Option.none<PumpState>()] as const;
        }
        destroyHandles();
        return [[...drained.events, ...filteredDecoder.onEof()], Option.none<PumpState>()] as const;
      }

      const totalBytes = state.totalBytes + next.bytes.byteLength;
      if (totalBytes > limits.maxOutputBytes || !checkEventByteLimit(next.bytes)) {
        destroyHandles();
        return [
          [failEvent({ code: "invalid-upstream-response" })],
          Option.none<PumpState>(),
        ] as const;
      }

      const text = textDecoder.decode(next.bytes, { stream: true });
      const parseError = parser.feed(text);
      if (parseError !== undefined) {
        destroyHandles();
        return [
          [failEvent({ code: "invalid-upstream-response" })],
          Option.none<PumpState>(),
        ] as const;
      }

      const drained = drainPending();
      return [
        drained.events,
        drained.done ? Option.none<PumpState>() : Option.some<PumpState>({ totalBytes }),
      ] as const;
    });

    return Stream.paginate<PumpState, GatewayEvent>({ totalBytes: 0 }, pullChunk);
  },
);
