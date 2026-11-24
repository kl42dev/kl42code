import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { findGatewayRouteById, type GatewayRoute, type GatewayVendor } from "./catalog.ts";
import type { GatewayFailure, GatewayRequest } from "./exchange.ts";
import {
  decodeGatewayRequestJson,
  encodeGatewayRequestBody,
  MAX_GATEWAY_REQUEST_BYTES,
} from "./gatewayRequestBody.ts";
import { encodeMessagesReply, formatMessagesError, parseMessagesRequest } from "./messages.ts";
import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as ModelGateway from "./ModelGateway.ts";
import {
  decodeResponsesRequest,
  encodeResponsesError,
  encodeResponsesReply,
  responsesReplyPolicy,
} from "./responses.ts";
import {
  encodeUpstreamChatCompletionsBody,
  openUpstreamChatCompletions,
} from "./upstreamChatCompletions.ts";
import {
  GatewayUpstreamLimitsRef,
  isPlainObject,
  makeUpstreamRequestBody,
} from "./upstreamHttp.ts";
import { encodeUpstreamMessagesBody, openUpstreamMessages } from "./upstreamMessages.ts";

type ResolveKey = (vendor: GatewayVendor) => Effect.Effect<Redacted.Redacted<string> | undefined>;
type HandlerInput = Parameters<ModelGateway.GatewayHandler>[0];
type Protocol = "responses" | "messages";

type PreparedExchange = {
  readonly route: GatewayRoute;
  readonly stream: boolean;
  readonly body: ReturnType<typeof makeUpstreamRequestBody>;
} & (
  | { readonly protocol: "messages" }
  | { readonly protocol: "responses"; readonly toolPolicy: ReturnType<typeof responsesReplyPolicy> }
);

function encodeRequest(route: GatewayRoute, request: GatewayRequest, maxBytes: number) {
  return route.wire === "messages"
    ? Result.flatMap(encodeUpstreamMessagesBody(route.id, request), (body) =>
        encodeGatewayRequestBody(body, maxBytes),
      )
    : Result.flatMap(encodeUpstreamChatCompletionsBody(route.id, request), (body) =>
        encodeGatewayRequestBody(body, maxBytes),
      );
}

function prepareJson(
  protocol: Protocol,
  bytes: Uint8Array,
  { grant, reservation }: HandlerInput,
  maxBytes: number,
): Result.Result<PreparedExchange, GatewayFailure> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return Result.fail({ code: "invalid-input" });
  }
  const decoded = decodeGatewayRequestJson(text);
  if (
    Result.isFailure(decoded) ||
    !isPlainObject(decoded.success) ||
    typeof decoded.success.model !== "string"
  ) {
    return Result.fail({ code: "invalid-input" });
  }
  const selected = findGatewayRouteById(decoded.success.model);
  if (Result.isFailure(selected) || !grant.routeIds.includes(selected.success.id)) {
    return Result.fail({ code: "route-unavailable" });
  }
  const route = selected.success;
  const frontend =
    protocol === "responses"
      ? ({ protocol, parsed: decodeResponsesRequest(decoded.success, route.vendor) } as const)
      : ({ protocol, parsed: parseMessagesRequest(route.vendor, decoded.success) } as const);
  if (frontend.parsed._tag === "Failure") return Result.fail(frontend.parsed.failure);
  const { request, stream } = frontend.parsed.success;
  const encoded = encodeRequest(route, request, maxBytes);
  if (Result.isFailure(encoded)) return Result.fail(encoded.failure);
  const reply =
    frontend.protocol === "responses"
      ? {
          protocol: frontend.protocol,
          toolPolicy: responsesReplyPolicy(request, frontend.parsed.success.namespaces),
        }
      : { protocol: frontend.protocol };
  const release = reservation.transfer(encoded.success.byteLength);
  if (release === undefined) return Result.fail({ code: "local-overload" });
  return Result.succeed({
    ...reply,
    route,
    stream,
    body: makeUpstreamRequestBody(encoded.success, release),
  });
}

const prepare = Effect.fn("ModelGatewayExchange.prepare")(
  (protocol: Protocol, input: HandlerInput) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { maxRequestBytes } = yield* GatewayUpstreamLimitsRef;
        const { buffer, length } = yield* restore(
          Stream.runFold(
            input.body,
            () => ({ buffer: Buffer.alloc(0), length: 0 }),
            (state, chunk) => {
              const next = state.length + chunk.byteLength;
              let buffer = state.buffer;
              if (next > buffer.byteLength) {
                const capacity = Math.max(
                  next,
                  input.declaredLength ??
                    Math.min(MAX_GATEWAY_REQUEST_BYTES, Math.max(4096, buffer.byteLength * 2)),
                );
                buffer = Buffer.allocUnsafe(capacity);
                state.buffer.copy(buffer, 0, 0, state.length);
              }
              buffer.set(chunk, state.length);
              return { buffer, length: next };
            },
          ),
        );

        const result = prepareJson(protocol, buffer.subarray(0, length), input, maxRequestBytes);
        if (Result.isFailure(result)) {
          input.reservation.release();
        } else {
          const preparedBody = result.success.body;
          yield* Effect.addFinalizer(() => Effect.sync(preparedBody.discard));
        }
        return result;
      }),
    ),
);

function handler(protocol: Protocol, resolveKey: ResolveKey) {
  const encodeError = protocol === "responses" ? encodeResponsesError : formatMessagesError;
  const replyError = (failure: GatewayFailure) => ({
    kind: "json" as const,
    ...encodeError(failure),
  });

  return Effect.fn("ModelGatewayExchange.handle")(function* (input: HandlerInput) {
    const prepared = yield* prepare(protocol, input);
    if (Result.isFailure(prepared)) return replyError(prepared.failure);
    const { route, body, stream } = prepared.success;
    const apiKey = yield* resolveKey(route.vendor);
    if (apiKey === undefined) {
      body.discard();
      return replyError({ code: "missing-credential" });
    }
    const upstream =
      route.wire === "messages"
        ? openUpstreamMessages(route, apiKey, body)
        : openUpstreamChatCompletions(route, apiKey, body);

    if (prepared.success.protocol === "responses") {
      const createdAt = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      const options = {
        model: route.id,
        stream,
        toolPolicy: prepared.success.toolPolicy,
        metadata: { id: `resp_${SecureRandom.uuidV4Unsafe()}` as const, createdAt },
      };
      const result = yield* upstream.pipe(
        Effect.catchDefect(() =>
          Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" }),
        ),
        Effect.flatMap((events) => encodeResponsesReply(events, options)),
        Effect.result,
      );
      if (Result.isFailure(result)) body.discard();
      return Result.isSuccess(result)
        ? { ...result.success, status: 200 }
        : replyError(result.failure);
    }

    const acquired = yield* upstream.pipe(Effect.result);
    if (Result.isFailure(acquired)) {
      body.discard();
      return replyError(acquired.failure);
    }
    const result = yield* encodeMessagesReply(acquired.success, {
      model: route.id,
      stream,
      apiKey,
    });
    if (result.kind === "sse") {
      return { kind: "sse" as const, status: result.status, body: result.stream };
    }
    const retryAfter = result.kind === "error" ? result.headers["retry-after"] : undefined;
    return {
      kind: "json" as const,
      status: result.status,
      ...(retryAfter === undefined ? {} : { headers: { "retry-after": retryAfter } }),
      body: result.body,
    };
  }) satisfies ModelGateway.GatewayHandler;
}

export const layerWith = (resolveKey: ResolveKey) =>
  ModelGateway.layerWith({
    handlers: {
      responses: handler("responses", resolveKey),
      messages: handler("messages", resolveKey),
    },
  });

export const layer = Layer.unwrap(
  Effect.map(GatewayCredentials.GatewayCredentials, ({ readForRequest }) =>
    layerWith(readForRequest),
  ),
);
