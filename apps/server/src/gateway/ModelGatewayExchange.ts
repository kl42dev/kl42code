import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { findGatewayRouteById, type GatewayVendor } from "./catalog.ts";
import type { GatewayFailure, GatewayUpstream } from "./exchange.ts";
import { executeMessagesExchange, formatMessagesError } from "./messages.ts";
import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as ModelGateway from "./ModelGateway.ts";
import { encodeResponsesError, openResponses } from "./responses.ts";
import { callUpstreamChatCompletions } from "./upstreamChatCompletions.ts";
import { decodeJsonValue, isPlainObject } from "./upstreamHttp.ts";
import { callUpstreamMessages } from "./upstreamMessages.ts";

type ResolveKey = (vendor: GatewayVendor) => Effect.Effect<Redacted.Redacted<string> | undefined>;

function handler(protocol: "responses" | "messages", resolveKey: ResolveKey) {
  const encodeError = protocol === "responses" ? encodeResponsesError : formatMessagesError;
  const replyError = (failure: GatewayFailure) => ({
    kind: "json" as const,
    ...encodeError(failure),
  });

  return Effect.fn("ModelGatewayExchange.handle")(function* ({
    grant,
    path,
    body,
  }: Parameters<ModelGateway.GatewayHandler>[0]) {
    const bytes = yield* Stream.runCollect(body);
    const decoded = yield* Effect.try({
      try: () =>
        decodeJsonValue(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes))),
      catch: () => "invalid-input" as const,
    }).pipe(Effect.result);
    if (
      Result.isFailure(decoded) ||
      !isPlainObject(decoded.success) ||
      typeof decoded.success.model !== "string"
    ) {
      return replyError({ code: "invalid-input" });
    }

    const route = findGatewayRouteById(decoded.success.model);
    if (Result.isFailure(route) || !grant.routeIds.includes(route.success.id)) {
      return replyError({ code: "route-unavailable" });
    }

    const { vendor, wire, id } = route.success;
    const apiKey = yield* resolveKey(vendor);
    if (apiKey === undefined) return replyError({ code: "missing-credential" });
    const call = wire === "messages" ? callUpstreamMessages : callUpstreamChatCompletions;
    const upstream: GatewayUpstream = (routeId, key, request) =>
      routeId === id ? call(routeId, key, request) : Effect.fail({ code: "route-unavailable" });

    if (protocol === "responses") {
      const createdAt = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      const result = yield* openResponses(decoded.success, {
        vendor,
        apiKey,
        upstream,
        metadata: { id: `resp_${SecureRandom.uuidV4Unsafe()}`, createdAt },
      }).pipe(Effect.result);
      return Result.isSuccess(result)
        ? { ...result.success, status: 200 }
        : replyError(result.failure);
    }

    const result = yield* executeMessagesExchange({
      vendor,
      path,
      body: decoded.success,
      apiKey,
      upstream,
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
