import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import type * as Sse from "effect/encoding/Sse";

import { findGatewayRouteById, type GatewayRoute, type GatewayRouteId } from "./catalog.ts";
import type {
  GatewayEvent,
  GatewayFailure,
  GatewayMediaPart,
  GatewayRequest,
  GatewayUpstream,
  GatewayUsage,
} from "./exchange.ts";
import { decodeGatewayToolArguments, encodeGatewayRequestBody } from "./gatewayRequestBody.ts";
import {
  GatewayUpstreamLimitsRef,
  decodeJsonValue,
  isNonNegativeInteger,
  isPlainObject,
  jsonValueContainsCredential,
  makeUpstreamRequestBody,
  openUpstreamSseStream,
  parseToolArgumentsObject,
  type SseEventDecoder,
} from "./upstreamHttp.ts";

interface ChatCompletionsToolCallWire {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

type ChatUserPart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image_url";
      readonly image_url: { readonly url: string; readonly detail?: "high" };
    };

type ChatCompletionsMessageWire =
  | { readonly role: "system"; readonly content: string }
  | { readonly role: "user"; readonly content: string | readonly ChatUserPart[] }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls?: readonly ChatCompletionsToolCallWire[];
    }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

interface ChatCompletionsToolWire {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description?: string;
    readonly parameters: Schema.JsonObject;
    readonly strict?: boolean;
  };
}

type ChatCompletionsToolChoiceWire =
  | "auto"
  | "none"
  | "required"
  | { readonly type: "function"; readonly function: { readonly name: string } };

interface UpstreamChatCompletionsRequestBody {
  readonly model: string;
  readonly stream: true;
  readonly stream_options: { readonly include_usage: true };
  readonly max_tokens?: number;
  readonly messages: readonly ChatCompletionsMessageWire[];
  readonly tools?: readonly ChatCompletionsToolWire[];
  readonly tool_choice?: ChatCompletionsToolChoiceWire;
  readonly parallel_tool_calls?: boolean;
  readonly stop?: readonly string[];
}

function encodeUserPart(part: GatewayMediaPart): ChatUserPart {
  return part.type === "text"
    ? { type: "text", text: part.text }
    : {
        type: "image_url",
        image_url: {
          url: `data:${part.mime};base64,${Redacted.value(part.base64)}`,
          ...(part.detail === undefined ? {} : { detail: part.detail }),
        },
      };
}

export function encodeUpstreamChatCompletionsBody(
  routeId: GatewayRouteId,
  request: GatewayRequest,
): Result.Result<UpstreamChatCompletionsRequestBody, GatewayFailure> {
  const routeResult = findGatewayRouteById(routeId);
  if (Result.isFailure(routeResult) || routeResult.success.wire !== "chat-completions") {
    return Result.fail({ code: "route-unavailable" });
  }
  const route = routeResult.success;

  if (request.maxOutputTokens !== undefined) {
    if (!Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0) {
      return Result.fail({ code: "invalid-input" });
    }
    if (request.maxOutputTokens > route.maxOutputTokens) {
      return Result.fail({ code: "unsupported-input" });
    }
  }

  const messages: ChatCompletionsMessageWire[] = [];
  let imageIndex = 0;

  for (let index = 0; index < request.input.length; index++) {
    const message = request.input[index]!;
    if (message.role === "system" || message.role === "developer") {
      const content = message.content.map((part) => part.text).join("\n\n");
      if (content.length > 0) {
        messages.push({ role: "system", content });
      }
      continue;
    }

    if (message.role === "user") {
      const firstUserParts: GatewayMediaPart[] = [];
      const toolImages: ChatUserPart[] = [];
      for (const part of message.content) {
        if (part.type === "tool-result") {
          if (firstUserParts.length > 0) return Result.fail({ code: "unsupported-input" });
          let content: string;
          if (part.parts === undefined) {
            content =
              part.isError === true
                ? part.text.length > 0
                  ? `Error: ${part.text}`
                  : "Error"
                : part.text;
          } else {
            if (part.isError === true) return Result.fail({ code: "image-tool-error" });
            content = part.parts
              .map((item) => {
                if (item.type === "text") return item.text;
                const marker = `[T3 tool image ${++imageIndex}]`;
                toolImages.push({ type: "text", text: marker }, encodeUserPart(item));
                return marker;
              })
              .join("\n");
          }
          messages.push({ role: "tool", tool_call_id: part.callId, content });
        } else {
          firstUserParts.push(part);
        }
      }
      if (toolImages.length > 0) {
        const content = [...toolImages, ...firstUserParts.map(encodeUserPart)];
        while (request.input[index + 1]?.role === "user") {
          const next = request.input[index + 1];
          if (next?.role !== "user" || !next.content.every((part) => part.type !== "tool-result"))
            break;
          for (const part of next.content) content.push(encodeUserPart(part));
          index++;
        }
        messages.push({ role: "user", content });
      } else if (!firstUserParts.every((part) => part.type === "text")) {
        messages.push({ role: "user", content: firstUserParts.map(encodeUserPart) });
      } else if (firstUserParts.length > 0) {
        messages.push({
          role: "user",
          content: firstUserParts.map((part) => part.text).join("\n"),
        });
      }
      continue;
    }

    const textParts: string[] = [];
    const toolCalls: ChatCompletionsToolCallWire[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        textParts.push(part.text);
      } else if (part.type === "tool-call") {
        const parsedArgs = decodeGatewayToolArguments(part.argumentsJson);
        if (Result.isFailure(parsedArgs)) return Result.fail(parsedArgs.failure);
        toolCalls.push({
          id: part.callId,
          type: "function",
          function: {
            name: part.name,
            arguments: part.argumentsJson,
          },
        });
      } else {
        return Result.fail({ code: "unsupported-input" });
      }
    }

    if (toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("") : null,
        tool_calls: toolCalls,
      });
    } else if (textParts.length > 0) {
      messages.push({ role: "assistant", content: textParts.join("") });
    }
  }

  if (messages.length === 0) {
    return Result.fail({ code: "invalid-input" });
  }

  if (request.tools.some((tool) => tool.strict === true)) {
    return Result.fail({ code: "unsupported-input" });
  }

  const tools: ChatCompletionsToolWire[] | undefined =
    request.tools.length > 0
      ? request.tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            ...(tool.description !== undefined ? { description: tool.description } : {}),
            parameters: tool.inputSchema,
            ...(tool.strict === false ? { strict: false } : {}),
          },
        }))
      : undefined;

  let toolChoice: ChatCompletionsToolChoiceWire | undefined;
  if (request.toolChoice !== undefined) {
    if (
      request.toolChoice === "auto" ||
      request.toolChoice === "none" ||
      request.toolChoice === "required"
    ) {
      toolChoice = request.toolChoice;
    } else {
      toolChoice = { type: "function", function: { name: request.toolChoice.name } };
    }
  }

  return Result.succeed({
    model: route.upstreamModel,
    stream: true,
    stream_options: { include_usage: true },
    ...(request.maxOutputTokens !== undefined ? { max_tokens: request.maxOutputTokens } : {}),
    messages,
    ...(tools !== undefined ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(request.parallelToolCalls !== undefined && tools !== undefined
      ? { parallel_tool_calls: request.parallelToolCalls }
      : {}),
    ...(request.stopSequences !== undefined && request.stopSequences.length > 0
      ? { stop: request.stopSequences }
      : {}),
  });
}

function classifyChatStreamError(payload: Readonly<Record<string, unknown>>): GatewayFailure {
  const errorObj = isPlainObject(payload.error) ? payload.error : undefined;
  const errorType = typeof errorObj?.type === "string" ? errorObj.type : undefined;
  const errorCode = typeof errorObj?.code === "string" ? errorObj.code : undefined;
  if (errorType === "authentication_error" || errorCode === "invalid_api_key") {
    return { code: "authentication" };
  }
  if (
    errorType === "permission_error" ||
    errorCode === "model_not_found" ||
    errorCode === "insufficient_quota"
  ) {
    return { code: "entitlement" };
  }
  if (errorType === "rate_limit_error" || errorCode === "rate_limit_exceeded") {
    return { code: "rate-limited" };
  }
  if (errorType === "overloaded_error" || errorCode === "overloaded_error") {
    return { code: "upstream-overloaded" };
  }
  return { code: "upstream-unavailable" };
}

function parseChatUsage(
  rawUsage: unknown,
): Result.Result<GatewayUsage | undefined, GatewayFailure> {
  if (rawUsage === undefined || rawUsage === null) return Result.succeed(undefined);
  if (!isPlainObject(rawUsage)) return Result.fail({ code: "invalid-upstream-response" });

  const readOptionalInt = (
    obj: Readonly<Record<string, unknown>>,
    key: string,
  ): Result.Result<number | undefined, GatewayFailure> => {
    const value = obj[key];
    if (value === undefined || value === null) return Result.succeed(undefined);
    return isNonNegativeInteger(value)
      ? Result.succeed(value)
      : Result.fail({ code: "invalid-upstream-response" });
  };

  const inputTokens = readOptionalInt(rawUsage, "prompt_tokens");
  const outputTokens = readOptionalInt(rawUsage, "completion_tokens");
  if (Result.isFailure(inputTokens) || Result.isFailure(outputTokens)) {
    return Result.fail({ code: "invalid-upstream-response" });
  }

  let cachedInputTokens: number | undefined;
  if (rawUsage.prompt_tokens_details !== undefined && rawUsage.prompt_tokens_details !== null) {
    if (!isPlainObject(rawUsage.prompt_tokens_details)) {
      return Result.fail({ code: "invalid-upstream-response" });
    }
    const parsedCached = readOptionalInt(rawUsage.prompt_tokens_details, "cached_tokens");
    if (Result.isFailure(parsedCached)) return Result.fail(parsedCached.failure);
    cachedInputTokens = parsedCached.success;
  }

  let reasoningTokens: number | undefined;
  if (
    rawUsage.completion_tokens_details !== undefined &&
    rawUsage.completion_tokens_details !== null
  ) {
    if (!isPlainObject(rawUsage.completion_tokens_details)) {
      return Result.fail({ code: "invalid-upstream-response" });
    }
    const parsedReasoning = readOptionalInt(rawUsage.completion_tokens_details, "reasoning_tokens");
    if (Result.isFailure(parsedReasoning)) return Result.fail(parsedReasoning.failure);
    reasoningTokens = parsedReasoning.success;
  }

  const usage: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    reasoningTokens?: number;
  } = {};
  if (inputTokens.success !== undefined) usage.inputTokens = inputTokens.success;
  if (outputTokens.success !== undefined) usage.outputTokens = outputTokens.success;
  if (cachedInputTokens !== undefined) usage.cachedInputTokens = cachedInputTokens;
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens;

  return Result.succeed(Object.keys(usage).length > 0 ? usage : undefined);
}

interface OpenChatToolCall {
  readonly blockIndex: number;
  readonly callId: string;
  readonly name: string;
  readonly argumentsChunks: string[];
  argumentsBytes: number;
}

function createUpstreamChatCompletionsDecoder(
  maxToolArgumentsBytes: number,
  secret: string,
): SseEventDecoder {
  let terminated = false;
  let nextBlockIndex = 0;
  let openTextBlockIndex: number | undefined;
  let completedToolCalls = 0;
  const openToolCalls = new Map<number, OpenChatToolCall>();
  let stopReason: "end-turn" | "tool-calls" | "max-output-tokens" | undefined;
  let observedUsage: GatewayUsage | undefined;

  const fail = (failure: GatewayFailure) => {
    terminated = true;
    return { events: [{ type: "failed", failure }] as const, done: true };
  };

  const closeOpenBlocks = (out: GatewayEvent[]): boolean => {
    const toolCalls = [...openToolCalls.values()].sort((a, b) => a.blockIndex - b.blockIndex);
    const emptyToolIndices = new Set<number>();
    for (const openCall of toolCalls) {
      const rawJson = openCall.argumentsChunks.join("");
      const parsedArgs = parseToolArgumentsObject(rawJson);
      if (parsedArgs === undefined || jsonValueContainsCredential(parsedArgs, secret)) {
        return false;
      }
      if (rawJson.length === 0) {
        emptyToolIndices.add(openCall.blockIndex);
      }
    }
    const indicesToClose: number[] = [];
    if (openTextBlockIndex !== undefined) {
      indicesToClose.push(openTextBlockIndex);
      openTextBlockIndex = undefined;
    }
    for (const openCall of toolCalls) {
      indicesToClose.push(openCall.blockIndex);
      completedToolCalls += 1;
    }
    openToolCalls.clear();
    indicesToClose.sort((a, b) => a - b);
    for (const index of indicesToClose) {
      if (emptyToolIndices.has(index)) {
        out.push({ type: "tool-arguments-delta", index, partialJson: "{}" });
      }
      out.push({ type: "block-end", index });
    }
    return true;
  };

  return {
    onEvent(sseEvent: Sse.Event) {
      if (terminated) return { events: [], done: true };

      const trimmedData = sseEvent.data.trim();
      if (trimmedData === "[DONE]") {
        if (stopReason === undefined) {
          return fail({ code: "invalid-upstream-response" });
        }
        // The totals and their subsets can arrive in separate usage frames.
        const { inputTokens, cachedInputTokens, outputTokens, reasoningTokens } =
          observedUsage ?? {};
        if (
          (inputTokens !== undefined &&
            cachedInputTokens !== undefined &&
            cachedInputTokens > inputTokens) ||
          (outputTokens !== undefined &&
            reasoningTokens !== undefined &&
            reasoningTokens > outputTokens)
        ) {
          return fail({ code: "invalid-upstream-response" });
        }
        const events: GatewayEvent[] = [];
        if (!closeOpenBlocks(events)) {
          return fail({ code: "invalid-upstream-response" });
        }
        if (stopReason === "tool-calls" && completedToolCalls === 0) {
          return fail({ code: "invalid-upstream-response" });
        }
        terminated = true;
        events.push({
          type: "completed",
          stopReason,
          ...(observedUsage !== undefined ? { usage: observedUsage } : {}),
        });
        return { events, done: true };
      }

      let parsed: unknown;
      try {
        parsed = decodeJsonValue(sseEvent.data);
      } catch {
        return fail({ code: "invalid-upstream-response" });
      }
      if (!isPlainObject(parsed)) {
        return fail({ code: "invalid-upstream-response" });
      }
      if (parsed.error !== undefined) {
        return fail(classifyChatStreamError(parsed));
      }

      if (parsed.usage !== undefined && parsed.usage !== null) {
        const parsedUsage = parseChatUsage(parsed.usage);
        if (Result.isFailure(parsedUsage)) return fail(parsedUsage.failure);
        if (parsedUsage.success !== undefined) {
          observedUsage = { ...observedUsage, ...parsedUsage.success };
        }
      }

      if (!Array.isArray(parsed.choices)) {
        return fail({ code: "invalid-upstream-response" });
      }
      if (stopReason !== undefined) {
        if (parsed.choices.length > 0 || parsed.usage === undefined || parsed.usage === null) {
          return fail({ code: "invalid-upstream-response" });
        }
        return { events: [], done: false };
      }
      if (parsed.choices.length === 0) {
        return { events: [], done: false };
      }

      const choice = parsed.choices[0];
      if (!isPlainObject(choice)) {
        return fail({ code: "invalid-upstream-response" });
      }

      const events: GatewayEvent[] = [];
      const delta = choice.delta;
      if (delta !== undefined && delta !== null) {
        if (!isPlainObject(delta)) {
          return fail({ code: "invalid-upstream-response" });
        }

        if (delta.content !== undefined && delta.content !== null) {
          if (typeof delta.content !== "string") {
            return fail({ code: "invalid-upstream-response" });
          }
          if (delta.content.length > 0) {
            if (openTextBlockIndex === undefined) {
              openTextBlockIndex = nextBlockIndex++;
              events.push({ type: "text-start", index: openTextBlockIndex });
            }
            events.push({ type: "text-delta", index: openTextBlockIndex, text: delta.content });
          }
        }

        if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
          if (!Array.isArray(delta.tool_calls)) {
            return fail({ code: "invalid-upstream-response" });
          }
          if (openTextBlockIndex !== undefined) {
            events.push({ type: "block-end", index: openTextBlockIndex });
            openTextBlockIndex = undefined;
          }
          for (const rawToolCall of delta.tool_calls) {
            if (!isPlainObject(rawToolCall) || !isNonNegativeInteger(rawToolCall.index)) {
              return fail({ code: "invalid-upstream-response" });
            }
            const fn = rawToolCall.function;
            if (fn !== undefined && !isPlainObject(fn)) {
              return fail({ code: "invalid-upstream-response" });
            }
            const existing = openToolCalls.get(rawToolCall.index);
            if (existing === undefined) {
              const callId = rawToolCall.id;
              const name = fn?.name;
              if (
                typeof callId !== "string" ||
                callId.length === 0 ||
                typeof name !== "string" ||
                name.length === 0
              ) {
                return fail({ code: "invalid-upstream-response" });
              }
              const blockIndex = nextBlockIndex++;
              const newCall: OpenChatToolCall = {
                blockIndex,
                callId,
                name,
                argumentsChunks: [],
                argumentsBytes: 0,
              };
              openToolCalls.set(rawToolCall.index, newCall);
              events.push({ type: "tool-call-start", index: blockIndex, callId, name });
              if (fn?.arguments !== undefined && fn.arguments !== null) {
                if (typeof fn.arguments !== "string") {
                  return fail({ code: "invalid-upstream-response" });
                }
                if (fn.arguments.length > 0) {
                  newCall.argumentsBytes += Buffer.byteLength(fn.arguments, "utf8");
                  if (newCall.argumentsBytes > maxToolArgumentsBytes) {
                    return fail({ code: "invalid-upstream-response" });
                  }
                  newCall.argumentsChunks.push(fn.arguments);
                  events.push({
                    type: "tool-arguments-delta",
                    index: blockIndex,
                    partialJson: fn.arguments,
                  });
                }
              }
            } else {
              if (rawToolCall.id !== undefined && rawToolCall.id !== existing.callId) {
                return fail({ code: "invalid-upstream-response" });
              }
              if (fn?.name !== undefined && fn.name !== existing.name) {
                return fail({ code: "invalid-upstream-response" });
              }
              if (fn?.arguments !== undefined && fn.arguments !== null) {
                if (typeof fn.arguments !== "string") {
                  return fail({ code: "invalid-upstream-response" });
                }
                if (fn.arguments.length > 0) {
                  existing.argumentsBytes += Buffer.byteLength(fn.arguments, "utf8");
                  if (existing.argumentsBytes > maxToolArgumentsBytes) {
                    return fail({ code: "invalid-upstream-response" });
                  }
                  existing.argumentsChunks.push(fn.arguments);
                  events.push({
                    type: "tool-arguments-delta",
                    index: existing.blockIndex,
                    partialJson: fn.arguments,
                  });
                }
              }
            }
          }
        }
      }

      const finishReason = choice.finish_reason;
      if (finishReason !== undefined && finishReason !== null) {
        if (finishReason === "stop") {
          stopReason = "end-turn";
        } else if (finishReason === "tool_calls") {
          stopReason = "tool-calls";
        } else if (finishReason === "length") {
          stopReason = "max-output-tokens";
        } else {
          return fail({ code: "invalid-upstream-response" });
        }
      }

      return { events, done: false };
    },

    onEof() {
      if (terminated) return [];
      terminated = true;
      return [{ type: "failed", failure: { code: "invalid-upstream-response" } }];
    },
  };
}

export const openUpstreamChatCompletions = Effect.fn("GatewayUpstreamChatCompletions.open")(
  function* (
    route: Extract<GatewayRoute, { readonly wire: "chat-completions" }>,
    apiKey: Redacted.Redacted<string>,
    body: ReturnType<typeof makeUpstreamRequestBody>,
  ) {
    const limits = yield* GatewayUpstreamLimitsRef;
    return yield* openUpstreamSseStream({
      routeId: route.id,
      wire: "chat-completions",
      apiKey,
      body,
      decoder: createUpstreamChatCompletionsDecoder(
        limits.maxOutputBytes,
        Redacted.value(apiKey).trim(),
      ),
    });
  },
);

export const callUpstreamChatCompletions: GatewayUpstream = Effect.fn(
  "GatewayUpstreamChatCompletions.call",
)(function* (routeId, apiKey, request) {
  const route = yield* Effect.fromResult(findGatewayRouteById(routeId)).pipe(
    Effect.mapError(() => ({ code: "route-unavailable" }) as const),
  );
  if (route.wire !== "chat-completions")
    return yield* Effect.fail<GatewayFailure>({ code: "route-unavailable" });
  const limits = yield* GatewayUpstreamLimitsRef;
  const encoded = yield* Effect.fromResult(
    Result.flatMap(encodeUpstreamChatCompletionsBody(route.id, request), (body) =>
      encodeGatewayRequestBody(body, limits.maxRequestBytes),
    ),
  );
  return yield* openUpstreamChatCompletions(route, apiKey, makeUpstreamRequestBody(encoded));
});
