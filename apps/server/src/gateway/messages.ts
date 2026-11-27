import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import * as Sse from "effect/encoding/Sse";
import * as Stream from "effect/Stream";

import {
  findGatewayRoute,
  gatewayImageCapabilities,
  type GatewayImageCapabilities,
  type GatewayRoute,
  type GatewayVendor,
} from "./catalog.ts";
import type {
  GatewayEvent,
  GatewayFailure,
  GatewayFunctionTool,
  GatewayInputMessage,
  GatewayMediaPart,
  GatewayRequest,
  GatewayUpstream,
  GatewayUsage,
} from "./exchange.ts";
import {
  containsTypedImagePart,
  createGatewayImageValidator,
  type GatewayImage,
} from "./gatewayImage.ts";
import { gatewayRequestErrors } from "./gatewayRequestBody.ts";
import {
  DEFAULT_GATEWAY_UPSTREAM_LIMITS,
  encodeJsonValue,
  isPlainObject,
  jsonValueContainsCredential,
  parseToolArgumentsObject,
} from "./upstreamHttp.ts";

interface ParsedMessagesRequest {
  readonly route: GatewayRoute;
  readonly stream: boolean;
  readonly request: GatewayRequest;
}

interface MessagesErrorEnvelope {
  readonly type: "error";
  readonly error: {
    readonly type:
      | "invalid_request_error"
      | "not_found_error"
      | "authentication_error"
      | "permission_error"
      | "rate_limit_error"
      | "overloaded_error"
      | "api_error";
    readonly message: string;
  };
}

interface FormattedMessagesError {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: MessagesErrorEnvelope;
}

interface MessagesWireUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
}

type MessagesResponseContentBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: Schema.JsonObject;
    };

interface MessagesJsonResponse {
  readonly id: string;
  readonly type: "message";
  readonly role: "assistant";
  readonly model: string;
  readonly content: readonly MessagesResponseContentBlock[];
  readonly stop_reason: "end_turn" | "tool_use" | "max_tokens" | "stop_sequence";
  readonly stop_sequence: string | null;
  readonly usage: MessagesWireUsage;
}

export type MessagesExchangeResult =
  | {
      readonly kind: "json";
      readonly status: 200;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: MessagesJsonResponse;
    }
  | {
      readonly kind: "sse";
      readonly status: 200;
      readonly headers: Readonly<Record<string, string>>;
      readonly stream: Stream.Stream<string>;
    }
  | ({ readonly kind: "error" } & FormattedMessagesError);

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "model",
  "max_tokens",
  "messages",
  "system",
  "tools",
  "tool_choice",
  "stop_sequences",
  "stream",
  "metadata",
  "output_config",
]);

const ALLOWED_MESSAGE_KEYS = new Set(["role", "content"]);
const ALLOWED_TEXT_BLOCK_KEYS = new Set(["type", "text", "cache_control"]);
const ALLOWED_IMAGE_BLOCK_KEYS = new Set(["type", "source", "cache_control"]);
const ALLOWED_IMAGE_SOURCE_KEYS = new Set(["type", "media_type", "data"]);
const ALLOWED_TOOL_USE_KEYS = new Set(["type", "id", "name", "input", "cache_control"]);
const ALLOWED_TOOL_RESULT_KEYS = new Set([
  "type",
  "tool_use_id",
  "content",
  "is_error",
  "cache_control",
]);
const ALLOWED_TOOL_KEYS = new Set(["type", "name", "description", "input_schema", "cache_control"]);
const ALLOWED_TOOL_CHOICE_KEYS = new Set(["type", "name", "disable_parallel_tool_use"]);
const ALLOWED_METADATA_KEYS = new Set(["user_id"]);
const ALLOWED_OUTPUT_CONFIG_KEYS = new Set(["effort"]);
const ADVISORY_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);
const ALLOWED_CACHE_CONTROL_KEYS = new Set(["type", "ttl"]);

export function isAcceptedMessagesPath(pathWithQuery: string): boolean {
  return pathWithQuery === "/v1/messages" || pathWithQuery === "/v1/messages?beta=true";
}

function hasOnlyAllowedKeys(
  obj: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function validateAdvisoryCacheControl(value: unknown): Result.Result<void, GatewayFailure> {
  if (value === undefined) return Result.succeed(undefined);
  if (!isPlainObject(value)) return Result.fail({ code: "invalid-input" });
  if (!hasOnlyAllowedKeys(value, ALLOWED_CACHE_CONTROL_KEYS)) {
    return Result.fail({ code: "unsupported-input" });
  }
  if (value.type !== "ephemeral") return Result.fail({ code: "unsupported-input" });
  if (value.ttl !== undefined && value.ttl !== "5m" && value.ttl !== "1h") {
    return Result.fail({ code: "unsupported-input" });
  }
  return Result.succeed(undefined);
}

function parseSystemInput(
  raw: unknown,
  imagesEnabled: boolean,
): Result.Result<readonly { readonly type: "text"; readonly text: string }[], GatewayFailure> {
  if (raw === undefined) return Result.succeed([]);
  if (typeof raw === "string") {
    return Result.succeed(raw.length > 0 ? [{ type: "text", text: raw }] : []);
  }
  if (!Array.isArray(raw)) return Result.fail({ code: "invalid-input" });
  const parts: { readonly type: "text"; readonly text: string }[] = [];
  for (const block of raw) {
    if (!isPlainObject(block)) return Result.fail({ code: "invalid-input" });
    if (block.type !== "text") {
      return Result.fail({
        code:
          block.type === "image" && imagesEnabled
            ? "unsupported-image-placement"
            : "unsupported-input",
      });
    }
    if (!hasOnlyAllowedKeys(block, ALLOWED_TEXT_BLOCK_KEYS)) {
      return Result.fail({ code: "unsupported-input" });
    }
    const cacheCheck = validateAdvisoryCacheControl(block.cache_control);
    if (Result.isFailure(cacheCheck)) return Result.fail(cacheCheck.failure);
    if (typeof block.text !== "string") return Result.fail({ code: "invalid-input" });
    parts.push({ type: "text", text: block.text });
  }
  return Result.succeed(parts);
}

function parseTools(raw: unknown): Result.Result<readonly GatewayFunctionTool[], GatewayFailure> {
  if (raw === undefined) return Result.succeed([]);
  if (!Array.isArray(raw)) return Result.fail({ code: "invalid-input" });

  const tools: GatewayFunctionTool[] = [];
  const seenNames = new Set<string>();
  for (const item of raw) {
    if (!isPlainObject(item)) return Result.fail({ code: "invalid-input" });
    if (item.type !== undefined && item.type !== "custom") {
      return Result.fail({ code: "unsupported-input" });
    }
    if (!hasOnlyAllowedKeys(item, ALLOWED_TOOL_KEYS)) {
      return Result.fail({ code: "unsupported-input" });
    }
    const cacheCheck = validateAdvisoryCacheControl(item.cache_control);
    if (Result.isFailure(cacheCheck)) return Result.fail(cacheCheck.failure);
    if (typeof item.name !== "string" || item.name.length === 0) {
      return Result.fail({ code: "invalid-input" });
    }
    if (seenNames.has(item.name)) return Result.fail({ code: "invalid-input" });
    seenNames.add(item.name);

    if (item.description !== undefined && typeof item.description !== "string") {
      return Result.fail({ code: "invalid-input" });
    }
    if (!isPlainObject(item.input_schema)) {
      return Result.fail({ code: "invalid-input" });
    }
    tools.push({
      name: item.name,
      ...(item.description !== undefined ? { description: item.description } : {}),
      inputSchema: item.input_schema as Schema.JsonObject,
    });
  }
  return Result.succeed(tools);
}

function parseToolChoice(
  raw: unknown,
  tools: readonly GatewayFunctionTool[],
): Result.Result<
  {
    readonly toolChoice?: GatewayRequest["toolChoice"];
    readonly parallelToolCalls?: boolean;
  },
  GatewayFailure
> {
  if (raw === undefined) return Result.succeed({});
  if (!isPlainObject(raw)) return Result.fail({ code: "invalid-input" });
  if (!hasOnlyAllowedKeys(raw, ALLOWED_TOOL_CHOICE_KEYS)) {
    return Result.fail({ code: "unsupported-input" });
  }

  const disableParallel = raw.disable_parallel_tool_use;
  if (disableParallel !== undefined && typeof disableParallel !== "boolean") {
    return Result.fail({ code: "invalid-input" });
  }

  switch (raw.type) {
    case "auto":
      if (raw.name !== undefined) return Result.fail({ code: "invalid-input" });
      return Result.succeed({
        toolChoice: "auto",
        ...(disableParallel === true ? { parallelToolCalls: false } : {}),
      });
    case "any":
      if (raw.name !== undefined) return Result.fail({ code: "invalid-input" });
      return Result.succeed({
        toolChoice: "required",
        ...(disableParallel === true ? { parallelToolCalls: false } : {}),
      });
    case "none":
      if (raw.name !== undefined || disableParallel !== undefined) {
        return Result.fail({ code: "invalid-input" });
      }
      return Result.succeed({ toolChoice: "none" });
    case "tool":
      if (typeof raw.name !== "string" || raw.name.length === 0) {
        return Result.fail({ code: "invalid-input" });
      }
      if (!tools.some((tool) => tool.name === raw.name)) {
        return Result.fail({ code: "invalid-input" });
      }
      return Result.succeed({
        toolChoice: { name: raw.name },
        ...(disableParallel === true ? { parallelToolCalls: false } : {}),
      });
    default:
      return Result.fail({ code: "unsupported-input" });
  }
}

function parseToolResultContent(
  raw: unknown,
  parseImage: (
    block: Readonly<Record<string, unknown>>,
  ) => Result.Result<GatewayImage, GatewayFailure>,
): Result.Result<string | readonly GatewayMediaPart[], GatewayFailure> {
  if (raw === undefined) return Result.succeed("");
  if (typeof raw === "string") return Result.succeed(raw);
  if (!Array.isArray(raw)) return Result.fail({ code: "invalid-input" });
  const parts: GatewayMediaPart[] = [];
  let hasImage = false;
  for (const item of raw) {
    if (!isPlainObject(item)) return Result.fail({ code: "invalid-input" });
    if (item.type === "image") {
      const image = parseImage(item);
      if (Result.isFailure(image)) return Result.fail(image.failure);
      parts.push(image.success);
      hasImage = true;
      continue;
    }
    if (item.type !== "text") return Result.fail({ code: "unsupported-input" });
    if (!hasOnlyAllowedKeys(item, ALLOWED_TEXT_BLOCK_KEYS)) {
      return Result.fail({ code: "unsupported-input" });
    }
    const cacheCheck = validateAdvisoryCacheControl(item.cache_control);
    if (Result.isFailure(cacheCheck)) return Result.fail(cacheCheck.failure);
    if (typeof item.text !== "string") return Result.fail({ code: "invalid-input" });
    parts.push({ type: "text", text: item.text });
  }
  return Result.succeed(
    hasImage
      ? parts
      : parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n"),
  );
}

export function parseMessagesRequest(
  vendor: GatewayVendor,
  body: unknown,
  imageSupport?: GatewayImageCapabilities,
): Result.Result<ParsedMessagesRequest, GatewayFailure> {
  if (!isPlainObject(body)) return Result.fail({ code: "invalid-input" });
  if (typeof body.model !== "string" || body.model.length === 0) {
    return Result.fail({ code: "invalid-input" });
  }

  const routeResult = findGatewayRoute(vendor, body.model);
  if (Result.isFailure(routeResult)) {
    return Result.fail({ code: "route-unavailable" });
  }
  const route = routeResult.success;
  const imageCapabilities = gatewayImageCapabilities(route, imageSupport);
  const imagesEnabled = imageCapabilities.attachments || imageCapabilities.toolResults;
  const images = createGatewayImageValidator();

  function parseImage(
    block: Readonly<Record<string, unknown>>,
    enabled: boolean,
  ): Result.Result<GatewayImage, GatewayFailure> {
    if (!enabled || !hasOnlyAllowedKeys(block, ALLOWED_IMAGE_BLOCK_KEYS)) {
      return Result.fail({ code: "unsupported-input" } as const);
    }
    const { source } = block;
    if (!isPlainObject(source) || typeof source.type !== "string") {
      return Result.fail({ code: "invalid-input" });
    }
    if (source.type !== "base64") {
      return Result.fail({ code: "unsupported-image-placement" });
    }
    if (typeof source.media_type !== "string" || typeof source.data !== "string") {
      return Result.fail({ code: "invalid-input" });
    }
    if (!hasOnlyAllowedKeys(source, ALLOWED_IMAGE_SOURCE_KEYS)) {
      return Result.fail({ code: "unsupported-input" });
    }
    const cacheCheck = validateAdvisoryCacheControl(block.cache_control);
    if (Result.isFailure(cacheCheck)) return Result.fail(cacheCheck.failure);
    return images.fromBase64(source.media_type, source.data);
  }

  if (!hasOnlyAllowedKeys(body, ALLOWED_TOP_LEVEL_KEYS)) {
    return Result.fail({ code: "unsupported-input" });
  }

  if (body.output_config !== undefined) {
    const outputConfig = body.output_config;
    if (!isPlainObject(outputConfig)) return Result.fail({ code: "invalid-input" });
    if (
      !hasOnlyAllowedKeys(outputConfig, ALLOWED_OUTPUT_CONFIG_KEYS) ||
      (outputConfig.effort !== undefined &&
        (typeof outputConfig.effort !== "string" ||
          !ADVISORY_EFFORT_LEVELS.has(outputConfig.effort)))
    ) {
      return Result.fail({ code: "unsupported-input" });
    }
  }

  if (body.metadata !== undefined) {
    if (!isPlainObject(body.metadata)) return Result.fail({ code: "invalid-input" });
    if (!hasOnlyAllowedKeys(body.metadata, ALLOWED_METADATA_KEYS)) {
      return Result.fail({ code: "unsupported-input" });
    }
    if (body.metadata.user_id !== undefined && typeof body.metadata.user_id !== "string") {
      return Result.fail({ code: "invalid-input" });
    }
  }

  const maxTokens = body.max_tokens;
  if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens < 1) {
    return Result.fail({ code: "invalid-input" });
  }

  let stream = false;
  if (body.stream !== undefined) {
    if (typeof body.stream !== "boolean") {
      return Result.fail({ code: "invalid-input" });
    }
    stream = body.stream;
  }

  let stopSequences: readonly string[] | undefined;
  if (body.stop_sequences !== undefined) {
    if (!Array.isArray(body.stop_sequences)) return Result.fail({ code: "invalid-input" });
    for (const seq of body.stop_sequences) {
      if (typeof seq !== "string" || seq.length === 0) {
        return Result.fail({ code: "invalid-input" });
      }
    }
    stopSequences = body.stop_sequences;
  }

  const systemResult = parseSystemInput(body.system, imagesEnabled);
  if (Result.isFailure(systemResult)) return Result.fail(systemResult.failure);

  const toolsResult = parseTools(body.tools);
  if (Result.isFailure(toolsResult)) return Result.fail(toolsResult.failure);

  const toolChoiceResult = parseToolChoice(body.tool_choice, toolsResult.success);
  if (Result.isFailure(toolChoiceResult)) return Result.fail(toolChoiceResult.failure);

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return Result.fail({ code: "invalid-input" });
  }

  const input: GatewayInputMessage[] = [];
  if (systemResult.success.length > 0) {
    input.push({ role: "system", content: systemResult.success });
  }

  let pendingToolCallIds = new Set<string>();
  let hasImage = false;
  let sawContentBeforeResults = false;

  for (const rawMessage of body.messages) {
    if (!isPlainObject(rawMessage)) return Result.fail({ code: "invalid-input" });
    if (!hasOnlyAllowedKeys(rawMessage, ALLOWED_MESSAGE_KEYS)) {
      return Result.fail({ code: "unsupported-input" });
    }
    const role = rawMessage.role;
    if (typeof role !== "string") return Result.fail({ code: "invalid-input" });

    if (role === "system") {
      if (pendingToolCallIds.size > 0 || rawMessage.content === undefined) {
        return Result.fail({ code: "invalid-input" });
      }
      const content = parseSystemInput(rawMessage.content, imagesEnabled);
      if (Result.isFailure(content)) return Result.fail(content.failure);
      if (content.success.length > 0) {
        input.push({ role: "system", content: content.success, inConversation: true });
      }
      continue;
    }

    if (role === "user") {
      const content: Extract<GatewayInputMessage, { readonly role: "user" }>["content"][number][] =
        [];
      const answeredIds = new Set<string>();

      if (typeof rawMessage.content === "string") {
        if (pendingToolCallIds.size > 0) return Result.fail({ code: "invalid-input" });
        content.push({ type: "text", text: rawMessage.content });
      } else if (Array.isArray(rawMessage.content) && rawMessage.content.length > 0) {
        for (const block of rawMessage.content) {
          if (!isPlainObject(block)) return Result.fail({ code: "invalid-input" });
          if (block.type === "text") {
            if (!hasOnlyAllowedKeys(block, ALLOWED_TEXT_BLOCK_KEYS)) {
              return Result.fail({ code: "unsupported-input" });
            }
            const cacheCheck = validateAdvisoryCacheControl(block.cache_control);
            if (Result.isFailure(cacheCheck)) return Result.fail(cacheCheck.failure);
            if (typeof block.text !== "string") return Result.fail({ code: "invalid-input" });
            sawContentBeforeResults ||= answeredIds.size < pendingToolCallIds.size;
            content.push({ type: "text", text: block.text });
          } else if (block.type === "image") {
            const image = parseImage(block, imageCapabilities.attachments);
            if (Result.isFailure(image)) return Result.fail(image.failure);
            sawContentBeforeResults ||= answeredIds.size < pendingToolCallIds.size;
            hasImage = true;
            content.push(image.success);
          } else if (block.type === "tool_result") {
            if (!hasOnlyAllowedKeys(block, ALLOWED_TOOL_RESULT_KEYS)) {
              return Result.fail({ code: "unsupported-input" });
            }
            const cacheCheck = validateAdvisoryCacheControl(block.cache_control);
            if (Result.isFailure(cacheCheck)) return Result.fail(cacheCheck.failure);
            if (typeof block.tool_use_id !== "string" || block.tool_use_id.length === 0) {
              return Result.fail({ code: "invalid-input" });
            }
            if (!pendingToolCallIds.has(block.tool_use_id) || answeredIds.has(block.tool_use_id)) {
              return Result.fail({ code: "invalid-input" });
            }
            answeredIds.add(block.tool_use_id);
            if (block.is_error !== undefined && typeof block.is_error !== "boolean") {
              return Result.fail({ code: "invalid-input" });
            }
            const resultContent = parseToolResultContent(block.content, (image) =>
              imageCapabilities.toolResults && block.is_error === true
                ? Result.fail({ code: "image-tool-error" })
                : parseImage(image, imageCapabilities.toolResults),
            );
            if (Result.isFailure(resultContent)) return Result.fail(resultContent.failure);
            hasImage ||= typeof resultContent.success !== "string";
            content.push({
              type: "tool-result",
              callId: block.tool_use_id,
              ...(typeof resultContent.success === "string"
                ? { text: resultContent.success }
                : { parts: resultContent.success }),
              ...(block.is_error === true ? { isError: true } : {}),
            });
          } else {
            return Result.fail({ code: "unsupported-input" });
          }
        }
        if (answeredIds.size !== pendingToolCallIds.size) {
          return Result.fail({ code: "invalid-input" });
        }
        pendingToolCallIds = new Set<string>();
      } else {
        return Result.fail({ code: "invalid-input" });
      }

      input.push({ role: "user", content });
      continue;
    }

    if (role === "assistant") {
      if (pendingToolCallIds.size > 0) return Result.fail({ code: "invalid-input" });
      const content: Extract<
        GatewayInputMessage,
        { readonly role: "assistant" }
      >["content"][number][] = [];
      const nextPending = new Set<string>();

      if (typeof rawMessage.content === "string") {
        content.push({ type: "text", text: rawMessage.content });
      } else if (Array.isArray(rawMessage.content) && rawMessage.content.length > 0) {
        for (const block of rawMessage.content) {
          if (!isPlainObject(block)) return Result.fail({ code: "invalid-input" });
          if (block.type === "text") {
            if (!hasOnlyAllowedKeys(block, ALLOWED_TEXT_BLOCK_KEYS)) {
              return Result.fail({ code: "unsupported-input" });
            }
            const cacheCheck = validateAdvisoryCacheControl(block.cache_control);
            if (Result.isFailure(cacheCheck)) return Result.fail(cacheCheck.failure);
            if (typeof block.text !== "string") return Result.fail({ code: "invalid-input" });
            content.push({ type: "text", text: block.text });
          } else if (block.type === "tool_use") {
            if (!hasOnlyAllowedKeys(block, ALLOWED_TOOL_USE_KEYS)) {
              return Result.fail({ code: "unsupported-input" });
            }
            const cacheCheck = validateAdvisoryCacheControl(block.cache_control);
            if (Result.isFailure(cacheCheck)) return Result.fail(cacheCheck.failure);
            if (
              typeof block.id !== "string" ||
              block.id.length === 0 ||
              typeof block.name !== "string" ||
              block.name.length === 0 ||
              !isPlainObject(block.input)
            ) {
              return Result.fail({ code: "invalid-input" });
            }
            if (nextPending.has(block.id)) return Result.fail({ code: "invalid-input" });
            if (containsTypedImagePart(block.input)) {
              return Result.fail({ code: "unsupported-image-placement" });
            }
            nextPending.add(block.id);
            content.push({
              type: "tool-call",
              callId: block.id,
              name: block.name,
              argumentsJson: encodeJsonValue(block.input),
            });
          } else {
            return Result.fail({
              code:
                block.type === "image" && imagesEnabled
                  ? "unsupported-image-placement"
                  : "unsupported-input",
            });
          }
        }
      } else {
        return Result.fail({ code: "invalid-input" });
      }

      pendingToolCallIds = nextPending;
      input.push({ role: "assistant", content });
      continue;
    }

    return Result.fail({ code: "unsupported-input" });
  }

  if (pendingToolCallIds.size > 0) {
    return Result.fail({ code: "invalid-input" });
  }
  if (hasImage && sawContentBeforeResults) {
    return Result.fail({ code: "unsupported-image-placement" });
  }
  if (
    !input.some(
      (message) =>
        message.role === "user" || message.role === "assistant" || message.inConversation,
    )
  ) {
    return Result.fail({ code: "invalid-input" });
  }

  return Result.succeed({
    route,
    stream,
    request: {
      input,
      tools: toolsResult.success,
      ...(toolChoiceResult.success.toolChoice !== undefined
        ? { toolChoice: toolChoiceResult.success.toolChoice }
        : {}),
      ...(toolChoiceResult.success.parallelToolCalls !== undefined
        ? { parallelToolCalls: toolChoiceResult.success.parallelToolCalls }
        : {}),
      maxOutputTokens: Math.min(maxTokens, route.maxOutputTokens),
      ...(stopSequences !== undefined ? { stopSequences } : {}),
    },
  });
}

export function formatMessagesError(failure: GatewayFailure): FormattedMessagesError {
  const jsonHeaders: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
  };
  switch (failure.code) {
    case "request-too-large":
    case "unsupported-content-encoding":
    case "request-body-timeout":
    case "local-overload": {
      const [status, , type, , message] = gatewayRequestErrors[failure.code];
      return { status, headers: jsonHeaders, body: { type: "error", error: { type, message } } };
    }
    case "upstream-overloaded":
      return {
        status: 503,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: { type: "overloaded_error", message: "The upstream is overloaded." },
        },
      };
    case "media-budget-exceeded":
    case "unsupported-image-placement":
    case "unsupported-image-detail":
    case "unsupported-media-type":
    case "image-tool-error": {
      const [status, message] = (
        {
          "media-budget-exceeded": [413, "This image would exceed the conversation's image limit."],
          "unsupported-image-placement": [400, "Images are unsupported in this input position."],
          "unsupported-image-detail": [400, "This image detail is unsupported on the route."],
          "unsupported-media-type": [415, "Only valid inline PNG and JPEG images are supported."],
          "image-tool-error": [400, "A failed tool result cannot include an image."],
        } as const
      )[failure.code];
      return {
        status,
        headers: jsonHeaders,
        body: { type: "error", error: { type: "invalid_request_error", message } },
      };
    }
    case "invalid-input":
      return {
        status: 400,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: { type: "invalid_request_error", message: "Invalid request." },
        },
      };
    case "unsupported-input":
      return {
        status: 400,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Request uses a feature unsupported by this gateway route.",
          },
        },
      };
    case "route-unavailable":
      return {
        status: 404,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: {
            type: "not_found_error",
            message: "The requested model is unavailable for this gateway preset.",
          },
        },
      };
    case "missing-credential":
      return {
        status: 401,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: {
            type: "authentication_error",
            message: "Gateway vendor credential is not configured.",
          },
        },
      };
    case "authentication":
      return {
        status: 401,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: { type: "authentication_error", message: "Upstream authentication failed." },
        },
      };
    case "entitlement":
      return {
        status: 403,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: {
            type: "permission_error",
            message: "The configured vendor account is not entitled to this model route.",
          },
        },
      };
    case "rate-limited":
      return {
        status: 429,
        headers:
          failure.retryAfterSeconds !== undefined
            ? { ...jsonHeaders, "retry-after": String(failure.retryAfterSeconds) }
            : jsonHeaders,
        body: {
          type: "error",
          error: { type: "rate_limit_error", message: "Upstream rate limit reached." },
        },
      };
    case "timeout":
      return {
        status: 504,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: { type: "api_error", message: "Upstream request timed out." },
        },
      };
    case "upstream-unavailable":
      return {
        status: 502,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: { type: "api_error", message: "Upstream service is unavailable." },
        },
      };
    case "invalid-upstream-response":
      return {
        status: 502,
        headers: jsonHeaders,
        body: {
          type: "error",
          error: { type: "api_error", message: "Upstream returned an invalid response." },
        },
      };
  }
}

function isUsageCount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function encodeMessagesUsage(
  usage: GatewayUsage | undefined,
): Result.Result<MessagesWireUsage, GatewayFailure> {
  const { inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens, reasoningTokens } =
    usage ?? {};
  if (
    [inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens, reasoningTokens].some(
      (value) => value !== undefined && !isUsageCount(value),
    ) ||
    (inputTokens !== undefined &&
      (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0) > inputTokens) ||
    (reasoningTokens !== undefined && outputTokens !== undefined && reasoningTokens > outputTokens)
  ) {
    return Result.fail({ code: "invalid-upstream-response" });
  }
  const uncachedInput =
    inputTokens === undefined
      ? 0
      : inputTokens - (cachedInputTokens ?? 0) - (cacheCreationTokens ?? 0);
  return Result.succeed({
    input_tokens: uncachedInput,
    output_tokens: outputTokens ?? 0,
    ...(cachedInputTokens !== undefined ? { cache_read_input_tokens: cachedInputTokens } : {}),
    ...(cacheCreationTokens !== undefined
      ? { cache_creation_input_tokens: cacheCreationTokens }
      : {}),
  });
}

function mapStopReasonOut(event: Extract<GatewayEvent, { readonly type: "completed" }>): {
  readonly stop_reason: MessagesJsonResponse["stop_reason"];
  readonly stop_sequence: string | null;
} {
  switch (event.stopReason) {
    case "end-turn":
      return { stop_reason: "end_turn", stop_sequence: null };
    case "tool-calls":
      return { stop_reason: "tool_use", stop_sequence: null };
    case "max-output-tokens":
      return { stop_reason: "max_tokens", stop_sequence: null };
    case "stop-sequence":
      return { stop_reason: "stop_sequence", stop_sequence: event.stopSequence };
  }
}

function createMessageId(): string {
  return `msg_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24)}`;
}

function formatSseFrame(eventName: string, payload: unknown): string {
  return Sse.encoder.write({
    _tag: "Event",
    id: undefined,
    event: eventName,
    data: encodeJsonValue(payload),
  });
}

type BufferedStreamBlock =
  | {
      readonly kind: "text";
      readonly deltas: string[];
      ended: boolean;
      bytes: number;
    }
  | {
      readonly kind: "tool_use";
      readonly callId: string;
      readonly name: string;
      readonly deltas: string[];
      ended: boolean;
      bytes: number;
    };

export function encodeMessagesStream(
  events: Stream.Stream<GatewayEvent>,
  options: {
    readonly model: string;
    readonly messageId?: string;
    readonly maxBufferedBytes?: number;
  },
): Stream.Stream<string> {
  return Stream.suspend(() => {
    const messageId = options.messageId ?? createMessageId();
    const maxBufferedBytes =
      options.maxBufferedBytes ?? DEFAULT_GATEWAY_UPSTREAM_LIMITS.maxOutputBytes;
    let started = false;
    let terminated = false;
    let activeIndex = 0;
    let activeKind: "text" | "tool_use" | undefined;
    const bufferedBlocks = new Map<number, BufferedStreamBlock>();
    let bufferedBytes = 0;

    const ensureStart = (frames: string[]) => {
      if (started) return;
      started = true;
      frames.push(
        formatSseFrame("message_start", {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            model: options.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
      );
    };

    const failStream = (frames: string[], failure: GatewayFailure) => {
      terminated = true;
      bufferedBlocks.clear();
      bufferedBytes = 0;
      frames.push(formatSseFrame("error", formatMessagesError(failure).body));
      return frames;
    };

    const emitTextStart = (frames: string[], index: number) => {
      ensureStart(frames);
      frames.push(
        formatSseFrame("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        }),
      );
    };

    const emitTextDelta = (frames: string[], index: number, text: string) => {
      ensureStart(frames);
      frames.push(
        formatSseFrame("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text },
        }),
      );
    };

    const emitToolStart = (frames: string[], index: number, callId: string, name: string) => {
      ensureStart(frames);
      frames.push(
        formatSseFrame("content_block_start", {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: callId,
            name,
            input: {},
          },
        }),
      );
    };

    const emitToolDelta = (frames: string[], index: number, partialJson: string) => {
      ensureStart(frames);
      frames.push(
        formatSseFrame("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: partialJson },
        }),
      );
    };

    const emitBlockStop = (frames: string[], index: number) => {
      frames.push(
        formatSseFrame("content_block_stop", {
          type: "content_block_stop",
          index,
        }),
      );
    };

    const drainBuffered = (frames: string[]) => {
      while (activeKind === undefined) {
        const next = bufferedBlocks.get(activeIndex);
        if (next === undefined) break;
        bufferedBlocks.delete(activeIndex);
        bufferedBytes -= next.bytes;
        if (next.kind === "text") {
          emitTextStart(frames, activeIndex);
          for (const text of next.deltas) {
            emitTextDelta(frames, activeIndex, text);
          }
          activeKind = "text";
        } else {
          emitToolStart(frames, activeIndex, next.callId, next.name);
          for (const partialJson of next.deltas) {
            emitToolDelta(frames, activeIndex, partialJson);
          }
          activeKind = "tool_use";
        }
        if (next.ended) {
          emitBlockStop(frames, activeIndex);
          activeIndex += 1;
          activeKind = undefined;
        }
      }
    };

    const handleEvent = (event: GatewayEvent): readonly string[] => {
      if (terminated) return [];
      const frames: string[] = [];

      switch (event.type) {
        case "text-start":
          if (event.index < activeIndex) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          if (event.index === activeIndex) {
            if (activeKind !== undefined) {
              return failStream(frames, { code: "invalid-upstream-response" });
            }
            activeKind = "text";
            emitTextStart(frames, event.index);
            return frames;
          }
          if (bufferedBlocks.has(event.index)) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          bufferedBlocks.set(event.index, { kind: "text", deltas: [], ended: false, bytes: 0 });
          return frames;

        case "text-delta": {
          if (event.index < activeIndex) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          if (event.index === activeIndex) {
            if (activeKind !== "text") {
              return failStream(frames, { code: "invalid-upstream-response" });
            }
            emitTextDelta(frames, event.index, event.text);
            return frames;
          }
          const buffered = bufferedBlocks.get(event.index);
          if (buffered === undefined || buffered.kind !== "text" || buffered.ended) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          const deltaBytes = Buffer.byteLength(event.text, "utf8");
          bufferedBytes += deltaBytes;
          buffered.bytes += deltaBytes;
          if (bufferedBytes > maxBufferedBytes) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          buffered.deltas.push(event.text);
          return frames;
        }

        case "tool-call-start": {
          if (event.index < activeIndex) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          if (event.index === activeIndex) {
            if (activeKind !== undefined) {
              return failStream(frames, { code: "invalid-upstream-response" });
            }
            activeKind = "tool_use";
            emitToolStart(frames, event.index, event.callId, event.name);
            return frames;
          }
          if (bufferedBlocks.has(event.index)) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          const metaBytes =
            Buffer.byteLength(event.callId, "utf8") + Buffer.byteLength(event.name, "utf8");
          bufferedBytes += metaBytes;
          if (bufferedBytes > maxBufferedBytes) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          bufferedBlocks.set(event.index, {
            kind: "tool_use",
            callId: event.callId,
            name: event.name,
            deltas: [],
            ended: false,
            bytes: metaBytes,
          });
          return frames;
        }

        case "tool-arguments-delta": {
          if (event.index < activeIndex) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          if (event.index === activeIndex) {
            if (activeKind !== "tool_use") {
              return failStream(frames, { code: "invalid-upstream-response" });
            }
            emitToolDelta(frames, event.index, event.partialJson);
            return frames;
          }
          const buffered = bufferedBlocks.get(event.index);
          if (buffered === undefined || buffered.kind !== "tool_use" || buffered.ended) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          const deltaBytes = Buffer.byteLength(event.partialJson, "utf8");
          bufferedBytes += deltaBytes;
          buffered.bytes += deltaBytes;
          if (bufferedBytes > maxBufferedBytes) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          buffered.deltas.push(event.partialJson);
          return frames;
        }

        case "block-end": {
          if (event.index < activeIndex) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          if (event.index === activeIndex) {
            if (activeKind === undefined) {
              return failStream(frames, { code: "invalid-upstream-response" });
            }
            emitBlockStop(frames, event.index);
            activeIndex += 1;
            activeKind = undefined;
            drainBuffered(frames);
            return frames;
          }
          const buffered = bufferedBlocks.get(event.index);
          if (buffered === undefined || buffered.ended) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          buffered.ended = true;
          return frames;
        }

        case "continuation":
          return failStream(frames, { code: "unsupported-input" });

        case "completed": {
          if (activeKind !== undefined || bufferedBlocks.size > 0) {
            return failStream(frames, { code: "invalid-upstream-response" });
          }
          const usage = encodeMessagesUsage(event.usage);
          if (Result.isFailure(usage)) {
            return failStream(frames, usage.failure);
          }
          ensureStart(frames);
          terminated = true;
          const stop = mapStopReasonOut(event);
          frames.push(
            formatSseFrame("message_delta", {
              type: "message_delta",
              delta: stop,
              usage: usage.success,
            }),
          );
          frames.push(formatSseFrame("message_stop", { type: "message_stop" }));
          return frames;
        }

        case "failed":
          // Close after the terminal error without emitting message_stop or completing partial tool calls.
          return failStream(frames, event.failure);
      }
    };

    return events.pipe(
      Stream.flatMap((event) => Stream.fromArray(handleEvent(event))),
      Stream.concat(
        Stream.suspend(() =>
          terminated
            ? Stream.empty
            : Stream.make(
                formatSseFrame(
                  "error",
                  formatMessagesError({ code: "invalid-upstream-response" }).body,
                ),
              ),
        ),
      ),
    );
  });
}

type PendingJsonBlock =
  | { readonly kind: "text"; text: string }
  | { readonly kind: "tool_use"; readonly id: string; readonly name: string; json: string };

export const encodeMessagesResponse = Effect.fn("GatewayMessages.encodeResponse")(function* (
  events: Stream.Stream<GatewayEvent>,
  options: { readonly model: string; readonly messageId?: string },
) {
  const collected = yield* Stream.runCollect(events);
  const openBlocks = new Map<number, PendingJsonBlock>();
  const finishedBlocks = new Map<number, MessagesResponseContentBlock>();
  let terminal: Extract<GatewayEvent, { readonly type: "completed" }> | undefined;

  for (const event of collected) {
    switch (event.type) {
      case "text-start":
        if (openBlocks.has(event.index) || finishedBlocks.has(event.index)) {
          return yield* Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" });
        }
        openBlocks.set(event.index, { kind: "text", text: "" });
        break;

      case "text-delta": {
        const block = openBlocks.get(event.index);
        if (block === undefined || block.kind !== "text") {
          return yield* Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" });
        }
        block.text += event.text;
        break;
      }

      case "tool-call-start":
        if (openBlocks.has(event.index) || finishedBlocks.has(event.index)) {
          return yield* Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" });
        }
        openBlocks.set(event.index, {
          kind: "tool_use",
          id: event.callId,
          name: event.name,
          json: "",
        });
        break;

      case "tool-arguments-delta": {
        const block = openBlocks.get(event.index);
        if (block === undefined || block.kind !== "tool_use") {
          return yield* Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" });
        }
        block.json += event.partialJson;
        break;
      }

      case "block-end": {
        const block = openBlocks.get(event.index);
        if (block === undefined) {
          return yield* Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" });
        }
        openBlocks.delete(event.index);
        if (block.kind === "text") {
          finishedBlocks.set(event.index, { type: "text", text: block.text });
        } else {
          const parsedInput = parseToolArgumentsObject(block.json);
          if (parsedInput === undefined) {
            return yield* Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" });
          }
          finishedBlocks.set(event.index, {
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: parsedInput,
          });
        }
        break;
      }

      case "continuation":
        return yield* Effect.fail<GatewayFailure>({ code: "unsupported-input" });

      case "failed":
        return yield* Effect.fail(event.failure);

      case "completed":
        terminal = event;
        break;
    }
  }

  if (terminal === undefined || openBlocks.size > 0) {
    return yield* Effect.fail<GatewayFailure>({ code: "invalid-upstream-response" });
  }

  const orderedContent = [...finishedBlocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, block]) => block);
  const stop = mapStopReasonOut(terminal);

  const usage = encodeMessagesUsage(terminal.usage);
  if (Result.isFailure(usage)) {
    return yield* Effect.fail(usage.failure);
  }

  return {
    id: options.messageId ?? createMessageId(),
    type: "message",
    role: "assistant",
    model: options.model,
    content: orderedContent,
    stop_reason: stop.stop_reason,
    stop_sequence: stop.stop_sequence,
    usage: usage.success,
  } satisfies MessagesJsonResponse;
});

export const encodeMessagesReply = Effect.fn("GatewayMessages.encodeReply")(function* (
  upstream: Stream.Stream<GatewayEvent>,
  options: {
    readonly model: GatewayRoute["id"];
    readonly stream: boolean;
    readonly apiKey: Redacted.Redacted<string>;
    readonly messageId?: string;
  },
) {
  const encodeOptions = {
    model: options.model,
    ...(options.messageId !== undefined ? { messageId: options.messageId } : {}),
  };

  if (options.stream) {
    return {
      kind: "sse",
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
      stream: encodeMessagesStream(upstream, encodeOptions),
    } satisfies MessagesExchangeResult;
  }

  const jsonResult = yield* encodeMessagesResponse(upstream, encodeOptions).pipe(Effect.result);
  if (Result.isFailure(jsonResult)) {
    return {
      kind: "error",
      ...formatMessagesError(jsonResult.failure),
    } satisfies MessagesExchangeResult;
  }

  const trimmedSecret = Redacted.value(options.apiKey).trim();
  if (jsonValueContainsCredential(jsonResult.success, trimmedSecret)) {
    return {
      kind: "error",
      ...formatMessagesError({ code: "invalid-upstream-response" }),
    } satisfies MessagesExchangeResult;
  }

  return {
    kind: "json",
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: jsonResult.success,
  } satisfies MessagesExchangeResult;
});

export const executeMessagesExchange = Effect.fn("GatewayMessages.executeExchange")(
  function* (options: {
    readonly vendor: GatewayVendor;
    readonly path: string;
    readonly body: unknown;
    readonly apiKey: Redacted.Redacted<string>;
    readonly upstream: GatewayUpstream;
    readonly messageId?: string;
  }) {
    if (!isAcceptedMessagesPath(options.path)) {
      return {
        kind: "error",
        ...formatMessagesError({ code: "route-unavailable" }),
      } satisfies MessagesExchangeResult;
    }

    const parsed = parseMessagesRequest(options.vendor, options.body);
    if (Result.isFailure(parsed)) {
      return {
        kind: "error",
        ...formatMessagesError(parsed.failure),
      } satisfies MessagesExchangeResult;
    }

    const upstreamResult = yield* options
      .upstream(parsed.success.route.id, options.apiKey, parsed.success.request)
      .pipe(Effect.result);

    if (Result.isFailure(upstreamResult)) {
      return {
        kind: "error",
        ...formatMessagesError(upstreamResult.failure),
      } satisfies MessagesExchangeResult;
    }

    return yield* encodeMessagesReply(upstreamResult.success, {
      model: parsed.success.route.id,
      stream: parsed.success.stream,
      apiKey: options.apiKey,
      ...(options.messageId === undefined ? {} : { messageId: options.messageId }),
    });
  },
);
