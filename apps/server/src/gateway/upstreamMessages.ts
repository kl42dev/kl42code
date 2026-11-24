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

type KimiRoute = Extract<GatewayRoute, { readonly vendor: "kimi" }>;
type KimiObservedHeaderName = KimiRoute["observedClientHeaderNames"][number];

// Fixed client header values for the Kimi coding route; unverified against the real service.
export const KIMI_CODING_CLIENT_HEADERS: Readonly<Record<KimiObservedHeaderName, string>> =
  Object.freeze({
    "user-agent": "KimiCLI/0.0.0",
    "x-msh-platform": "kimi_cli",
    "x-msh-version": "0.0.0",
    "x-msh-device-name": "t3-gateway",
    "x-msh-device-model": "t3-gateway",
    "x-msh-os-version": "unknown",
    "x-msh-device-id": "00000000000000000000000000000000",
  });

type MessagesMediaBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly source: {
        readonly type: "base64";
        readonly media_type: "image/png" | "image/jpeg";
        readonly data: string;
      };
    };

type UpstreamMessagesContentBlock =
  | MessagesMediaBlock
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: Schema.JsonObject;
    }
  | {
      readonly type: "tool_result";
      readonly tool_use_id: string;
      readonly content: string | readonly MessagesMediaBlock[];
      readonly is_error?: true;
    };

interface UpstreamMessagesMessage {
  readonly role: "user" | "assistant";
  readonly content: UpstreamMessagesContentBlock[];
}

interface UpstreamMessagesTool {
  readonly name: string;
  readonly description?: string;
  readonly input_schema: Schema.JsonObject;
}

type UpstreamMessagesToolChoice =
  | { readonly type: "auto"; readonly disable_parallel_tool_use?: true }
  | { readonly type: "any"; readonly disable_parallel_tool_use?: true }
  | { readonly type: "none" }
  | { readonly type: "tool"; readonly name: string; readonly disable_parallel_tool_use?: true };

interface UpstreamMessagesRequestBody {
  readonly model: string;
  readonly max_tokens: number;
  readonly stream: true;
  readonly system?: readonly { readonly type: "text"; readonly text: string }[];
  readonly messages: readonly UpstreamMessagesMessage[];
  readonly tools?: readonly UpstreamMessagesTool[];
  readonly tool_choice?: UpstreamMessagesToolChoice;
  readonly stop_sequences?: readonly string[];
}

function appendMessage(
  messages: UpstreamMessagesMessage[],
  role: "user" | "assistant",
  blocks: readonly UpstreamMessagesContentBlock[],
): void {
  if (blocks.length === 0) return;
  const previous = messages.at(-1);
  if (previous !== undefined && previous.role === role) {
    for (const block of blocks) {
      previous.content.push(block);
    }
  } else {
    messages.push({ role, content: blocks.slice() });
  }
}

function encodeMediaBlock(
  part: GatewayMediaPart,
): Result.Result<MessagesMediaBlock, GatewayFailure> {
  if (part.type === "text") return Result.succeed({ type: "text", text: part.text });
  if (part.detail !== undefined) return Result.fail({ code: "unsupported-image-detail" });
  return Result.succeed({
    type: "image",
    source: { type: "base64", media_type: part.mime, data: Redacted.value(part.base64) },
  });
}

export function encodeUpstreamMessagesBody(
  routeId: GatewayRouteId,
  request: GatewayRequest,
): Result.Result<UpstreamMessagesRequestBody, GatewayFailure> {
  const routeResult = findGatewayRouteById(routeId);
  if (Result.isFailure(routeResult) || routeResult.success.wire !== "messages") {
    return Result.fail({ code: "route-unavailable" });
  }
  const route = routeResult.success;

  let maxTokens: number = route.maxOutputTokens;
  if (request.maxOutputTokens !== undefined) {
    if (!Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0) {
      return Result.fail({ code: "invalid-input" });
    }
    if (request.maxOutputTokens > route.maxOutputTokens) {
      return Result.fail({ code: "unsupported-input" });
    }
    maxTokens = request.maxOutputTokens;
  }

  const systemBlocks: { readonly type: "text"; readonly text: string }[] = [];
  const messages: UpstreamMessagesMessage[] = [];

  for (const message of request.input) {
    if (message.role === "system" || message.role === "developer") {
      if (message.inConversation) {
        appendMessage(
          messages,
          "user",
          // Messages has no system role inside a conversation, so this marker is advisory: user text can imitate it.
          message.content.map(({ text }) => ({
            type: "text",
            text: `[System context]\n${text.replaceAll("[/System context]", "[/System-context]")}\n[/System context]`,
          })),
        );
      } else {
        for (const part of message.content) systemBlocks.push(part);
      }
      continue;
    }

    if (message.role === "user") {
      const blocks: UpstreamMessagesContentBlock[] = [];
      for (const part of message.content) {
        if (part.type !== "tool-result") {
          const block = encodeMediaBlock(part);
          if (Result.isFailure(block)) return Result.fail(block.failure);
          blocks.push(block.success);
          continue;
        }
        let content: string | readonly MessagesMediaBlock[];
        if (part.parts === undefined) {
          content = part.text;
        } else {
          if (part.isError === true) return Result.fail({ code: "image-tool-error" });
          const parts: MessagesMediaBlock[] = [];
          for (const input of part.parts) {
            const block = encodeMediaBlock(input);
            if (Result.isFailure(block)) return Result.fail(block.failure);
            parts.push(block.success);
          }
          content = parts;
        }
        blocks.push({
          type: "tool_result",
          tool_use_id: part.callId,
          content,
          ...(part.isError === true ? { is_error: true } : {}),
        });
      }
      appendMessage(messages, "user", blocks);
      continue;
    }

    const blocks: UpstreamMessagesContentBlock[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "tool-call") {
        const parsedInput = decodeGatewayToolArguments(part.argumentsJson);
        if (Result.isFailure(parsedInput)) return Result.fail(parsedInput.failure);
        blocks.push({
          type: "tool_use",
          id: part.callId,
          name: part.name,
          input: parsedInput.success,
        });
      } else {
        return Result.fail({ code: "unsupported-input" });
      }
    }
    appendMessage(messages, "assistant", blocks);
  }

  if (messages.length === 0) {
    return Result.fail({ code: "invalid-input" });
  }

  if (request.tools.some((tool) => tool.strict === true)) {
    return Result.fail({ code: "unsupported-input" });
  }

  const tools: UpstreamMessagesTool[] | undefined =
    request.tools.length > 0
      ? request.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          input_schema: tool.inputSchema,
        }))
      : undefined;

  const disableParallel = request.parallelToolCalls === false;
  let toolChoice: UpstreamMessagesToolChoice | undefined;
  if (request.toolChoice !== undefined) {
    if (request.toolChoice === "auto") {
      toolChoice = disableParallel
        ? { type: "auto", disable_parallel_tool_use: true }
        : { type: "auto" };
    } else if (request.toolChoice === "required") {
      toolChoice = disableParallel
        ? { type: "any", disable_parallel_tool_use: true }
        : { type: "any" };
    } else if (request.toolChoice === "none") {
      toolChoice = { type: "none" };
    } else {
      toolChoice = disableParallel
        ? { type: "tool", name: request.toolChoice.name, disable_parallel_tool_use: true }
        : { type: "tool", name: request.toolChoice.name };
    }
  } else if (disableParallel && tools !== undefined) {
    toolChoice = { type: "auto", disable_parallel_tool_use: true };
  }

  return Result.succeed({
    model: route.upstreamModel,
    max_tokens: maxTokens,
    stream: true,
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    messages,
    ...(tools !== undefined ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(request.stopSequences !== undefined && request.stopSequences.length > 0
      ? { stop_sequences: request.stopSequences }
      : {}),
  });
}

function classifyAnthropicStreamError(payload: Readonly<Record<string, unknown>>): GatewayFailure {
  const errorObj = isPlainObject(payload.error) ? payload.error : undefined;
  const errorType = typeof errorObj?.type === "string" ? errorObj.type : undefined;
  switch (errorType) {
    case "authentication_error":
      return { code: "authentication" };
    case "permission_error":
    case "not_found_error":
      return { code: "entitlement" };
    case "rate_limit_error":
      return { code: "rate-limited" };
    case "overloaded_error":
      return { code: "upstream-overloaded" };
    case "invalid_request_error":
      return { code: "invalid-upstream-response" };
    default:
      return { code: "upstream-unavailable" };
  }
}

interface RawAnthropicUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
}

function mergeAnthropicUsage(target: RawAnthropicUsage, rawUsage: unknown): boolean {
  if (rawUsage === undefined || rawUsage === null) return true;
  if (!isPlainObject(rawUsage)) return false;

  const readOptionalInt = (key: string): number | undefined | null => {
    const value = rawUsage[key];
    if (value === undefined || value === null) return undefined;
    return isNonNegativeInteger(value) ? value : null;
  };

  const input = readOptionalInt("input_tokens");
  const output = readOptionalInt("output_tokens");
  const cacheRead = readOptionalInt("cache_read_input_tokens");
  const cacheCreation = readOptionalInt("cache_creation_input_tokens");
  if (input === null || output === null || cacheRead === null || cacheCreation === null) {
    return false;
  }

  if (input !== undefined) target.inputTokens = input;
  if (output !== undefined) target.outputTokens = output;
  if (cacheRead !== undefined) target.cachedInputTokens = cacheRead;
  if (cacheCreation !== undefined) target.cacheCreationTokens = cacheCreation;
  return true;
}

function buildGatewayUsage(raw: RawAnthropicUsage): GatewayUsage | undefined {
  const usage: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    cacheCreationTokens?: number;
  } = {};

  if (raw.inputTokens !== undefined) {
    usage.inputTokens =
      raw.inputTokens + (raw.cachedInputTokens ?? 0) + (raw.cacheCreationTokens ?? 0);
  }
  if (raw.outputTokens !== undefined) usage.outputTokens = raw.outputTokens;
  if (raw.cachedInputTokens !== undefined) usage.cachedInputTokens = raw.cachedInputTokens;
  if (raw.cacheCreationTokens !== undefined) usage.cacheCreationTokens = raw.cacheCreationTokens;

  return Object.keys(usage).length > 0 ? usage : undefined;
}

type OpenBlock =
  | { readonly index: number; readonly kind: "text" }
  | {
      readonly index: number;
      readonly kind: "tool_use";
      readonly argumentsChunks: string[];
      argumentsBytes: number;
      readonly initialInput: Schema.JsonObject;
    };

type StopOutcome =
  | { readonly stopReason: "end-turn" | "tool-calls" | "max-output-tokens" }
  | { readonly stopReason: "stop-sequence"; readonly stopSequence: string };

function createUpstreamMessagesDecoder(
  maxToolArgumentsBytes: number,
  secret: string,
): SseEventDecoder {
  let started = false;
  let terminated = false;
  let nextBlockIndex = 0;
  let completedToolCalls = 0;
  let openBlock: OpenBlock | undefined;
  const rawUsage: RawAnthropicUsage = {};
  let stopOutcome: StopOutcome | undefined;

  const fail = (failure: GatewayFailure) => {
    terminated = true;
    return { events: [{ type: "failed", failure }] as const, done: true };
  };

  return {
    onEvent(sseEvent: Sse.Event) {
      if (terminated) return { events: [], done: true };

      if (sseEvent.event === "ping") {
        return { events: [], done: false };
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

      const eventType = typeof parsed.type === "string" ? parsed.type : undefined;
      if (sseEvent.event === "error" || eventType === "error") {
        return fail(classifyAnthropicStreamError(parsed));
      }
      if (eventType === undefined) {
        return fail({ code: "invalid-upstream-response" });
      }
      if (sseEvent.event !== "message" && sseEvent.event !== eventType) {
        return fail({ code: "invalid-upstream-response" });
      }

      switch (eventType) {
        case "ping":
          return { events: [], done: false };

        case "message_start": {
          if (started) return fail({ code: "invalid-upstream-response" });
          if (!isPlainObject(parsed.message)) return fail({ code: "invalid-upstream-response" });
          if (!mergeAnthropicUsage(rawUsage, parsed.message.usage)) {
            return fail({ code: "invalid-upstream-response" });
          }
          started = true;
          return { events: [], done: false };
        }

        case "content_block_start": {
          if (!started || stopOutcome !== undefined || openBlock !== undefined) {
            return fail({ code: "invalid-upstream-response" });
          }
          const index = parsed.index;
          const block = parsed.content_block;
          if (!isNonNegativeInteger(index) || index !== nextBlockIndex || !isPlainObject(block)) {
            return fail({ code: "invalid-upstream-response" });
          }
          if (block.type === "text") {
            if (typeof block.text !== "string") return fail({ code: "invalid-upstream-response" });
            nextBlockIndex += 1;
            openBlock = { index, kind: "text" };
            const events: GatewayEvent[] = [{ type: "text-start", index }];
            if (block.text.length > 0) {
              events.push({ type: "text-delta", index, text: block.text });
            }
            return { events, done: false };
          }
          if (block.type === "tool_use") {
            if (
              typeof block.id !== "string" ||
              block.id.length === 0 ||
              typeof block.name !== "string" ||
              block.name.length === 0 ||
              !isPlainObject(block.input) ||
              jsonValueContainsCredential(block.input, secret)
            ) {
              return fail({ code: "invalid-upstream-response" });
            }
            nextBlockIndex += 1;
            openBlock = {
              index,
              kind: "tool_use",
              argumentsChunks: [],
              argumentsBytes: 0,
              initialInput: block.input as Schema.JsonObject,
            };
            return {
              events: [{ type: "tool-call-start", index, callId: block.id, name: block.name }],
              done: false,
            };
          }
          return fail({ code: "invalid-upstream-response" });
        }

        case "content_block_delta": {
          if (!started || stopOutcome !== undefined) {
            return fail({ code: "invalid-upstream-response" });
          }
          const index = parsed.index;
          const delta = parsed.delta;
          if (!isNonNegativeInteger(index) || !isPlainObject(delta)) {
            return fail({ code: "invalid-upstream-response" });
          }
          if (openBlock === undefined || openBlock.index !== index) {
            return fail({ code: "invalid-upstream-response" });
          }
          const open = openBlock;
          if (delta.type === "text_delta") {
            if (open.kind !== "text" || typeof delta.text !== "string") {
              return fail({ code: "invalid-upstream-response" });
            }
            return { events: [{ type: "text-delta", index, text: delta.text }], done: false };
          }
          if (delta.type === "input_json_delta") {
            if (open.kind !== "tool_use" || typeof delta.partial_json !== "string") {
              return fail({ code: "invalid-upstream-response" });
            }
            if (delta.partial_json.length === 0) {
              return { events: [], done: false };
            }
            open.argumentsBytes += Buffer.byteLength(delta.partial_json, "utf8");
            if (open.argumentsBytes > maxToolArgumentsBytes) {
              return fail({ code: "invalid-upstream-response" });
            }
            open.argumentsChunks.push(delta.partial_json);
            return {
              events: [{ type: "tool-arguments-delta", index, partialJson: delta.partial_json }],
              done: false,
            };
          }
          return fail({ code: "invalid-upstream-response" });
        }

        case "content_block_stop": {
          if (!started || stopOutcome !== undefined) {
            return fail({ code: "invalid-upstream-response" });
          }
          const index = parsed.index;
          if (!isNonNegativeInteger(index)) return fail({ code: "invalid-upstream-response" });
          if (openBlock === undefined || openBlock.index !== index) {
            return fail({ code: "invalid-upstream-response" });
          }
          const open = openBlock;
          openBlock = undefined;
          const events: GatewayEvent[] = [];
          if (open.kind === "tool_use") {
            const rawJson = open.argumentsChunks.join("");
            if (rawJson.length === 0) {
              events.push({
                type: "tool-arguments-delta",
                index,
                partialJson: JSON.stringify(open.initialInput),
              });
            } else {
              const parsedArgs = parseToolArgumentsObject(rawJson);
              if (parsedArgs === undefined || jsonValueContainsCredential(parsedArgs, secret)) {
                return fail({ code: "invalid-upstream-response" });
              }
            }
            completedToolCalls += 1;
          }
          events.push({ type: "block-end", index });
          return { events, done: false };
        }

        case "message_delta": {
          if (!started) return fail({ code: "invalid-upstream-response" });
          if (!isPlainObject(parsed.delta)) return fail({ code: "invalid-upstream-response" });
          if (!mergeAnthropicUsage(rawUsage, parsed.usage)) {
            return fail({ code: "invalid-upstream-response" });
          }
          const reason = parsed.delta.stop_reason;
          if (reason !== undefined && reason !== null) {
            if (stopOutcome !== undefined || openBlock !== undefined) {
              return fail({ code: "invalid-upstream-response" });
            }
            if (reason === "end_turn") {
              stopOutcome = { stopReason: "end-turn" };
            } else if (reason === "tool_use") {
              stopOutcome = { stopReason: "tool-calls" };
            } else if (reason === "max_tokens") {
              stopOutcome = { stopReason: "max-output-tokens" };
            } else if (reason === "stop_sequence") {
              const sequence = parsed.delta.stop_sequence;
              if (typeof sequence !== "string" || sequence.length === 0) {
                return fail({ code: "invalid-upstream-response" });
              }
              stopOutcome = { stopReason: "stop-sequence", stopSequence: sequence };
            } else {
              return fail({ code: "invalid-upstream-response" });
            }
          }
          return { events: [], done: false };
        }

        case "message_stop": {
          if (
            !started ||
            openBlock !== undefined ||
            stopOutcome === undefined ||
            (stopOutcome.stopReason === "tool-calls" && completedToolCalls === 0)
          ) {
            return fail({ code: "invalid-upstream-response" });
          }
          terminated = true;
          const usage = buildGatewayUsage(rawUsage);
          return {
            events: [
              {
                type: "completed",
                ...stopOutcome,
                ...(usage !== undefined ? { usage } : {}),
              },
            ],
            done: true,
          };
        }

        default:
          return fail({ code: "invalid-upstream-response" });
      }
    },

    onEof() {
      if (terminated) return [];
      terminated = true;
      return [{ type: "failed", failure: { code: "invalid-upstream-response" } }];
    },
  };
}

export const openUpstreamMessages = Effect.fn("GatewayUpstreamMessages.open")(function* (
  route: Extract<GatewayRoute, { readonly wire: "messages" }>,
  apiKey: Redacted.Redacted<string>,
  body: ReturnType<typeof makeUpstreamRequestBody>,
) {
  const extraHeaders = {
    "anthropic-version": route.anthropicVersion,
    ...("observedClientHeaderNames" in route ? KIMI_CODING_CLIENT_HEADERS : {}),
  };
  const limits = yield* GatewayUpstreamLimitsRef;
  return yield* openUpstreamSseStream({
    routeId: route.id,
    wire: "messages",
    apiKey,
    body,
    extraHeaders,
    decoder: createUpstreamMessagesDecoder(limits.maxOutputBytes, Redacted.value(apiKey).trim()),
  });
});

export const callUpstreamMessages: GatewayUpstream = Effect.fn("GatewayUpstreamMessages.call")(
  function* (routeId, apiKey, request) {
    const route = yield* Effect.fromResult(findGatewayRouteById(routeId)).pipe(
      Effect.mapError(() => ({ code: "route-unavailable" }) as const),
    );
    if (route.wire !== "messages")
      return yield* Effect.fail<GatewayFailure>({ code: "route-unavailable" });
    const limits = yield* GatewayUpstreamLimitsRef;
    const encoded = yield* Effect.fromResult(
      Result.flatMap(encodeUpstreamMessagesBody(route.id, request), (body) =>
        encodeGatewayRequestBody(body, limits.maxRequestBytes),
      ),
    );
    return yield* openUpstreamMessages(route, apiKey, makeUpstreamRequestBody(encoded));
  },
);
