import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";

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
  GatewayInputMessage,
  GatewayMediaPart,
  GatewayRequest,
  GatewayTerminalEvent,
  GatewayText,
  GatewayUpstream,
  GatewayUsage,
} from "./exchange.ts";
import { createGatewayImageValidator } from "./gatewayImage.ts";
import {
  decodeGatewayToolArguments,
  gatewayRequestErrors,
  MAX_GATEWAY_REQUEST_BYTES,
} from "./gatewayRequestBody.ts";

const ToolName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));
const ItemId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,256}$/));
const HistoryItem = {
  id: Schema.optionalKey(ItemId),
  status: Schema.optionalKey(Schema.Literal("completed")),
};

const InputText = Schema.Struct({ type: Schema.Literal("input_text"), text: Schema.String });
const InputImage = Schema.Struct({
  type: Schema.Literal("input_image"),
  image_url: Schema.String,
  detail: Schema.optionalKey(Schema.Literal("high")),
});
const InputPart = Schema.Union([
  InputText,
  InputImage,
  Schema.Struct({
    type: Schema.Literal("output_text"),
    text: Schema.String,
    annotations: Schema.optionalKey(Schema.Array(Schema.Never)),
  }),
]);

const InputItem = Schema.Union([
  Schema.Struct({
    ...HistoryItem,
    type: Schema.optionalKey(Schema.Literal("message")),
    role: Schema.Literals(["system", "developer", "user", "assistant"]),
    content: Schema.Union([Schema.String, Schema.Array(InputPart)]),
  }),
  Schema.Struct({
    ...HistoryItem,
    type: Schema.Literal("function_call"),
    call_id: ItemId,
    name: ToolName,
    namespace: Schema.optionalKey(ToolName),
    arguments: Schema.String,
  }),
  Schema.Struct({
    ...HistoryItem,
    type: Schema.Literal("function_call_output"),
    call_id: ItemId,
    output: Schema.Union([Schema.String, Schema.Array(Schema.Union([InputText, InputImage]))]),
  }),
]);

const FunctionTool = Schema.Struct({
  type: Schema.Literal("function"),
  name: ToolName,
  description: Schema.optionalKey(Schema.String),
  parameters: Schema.JsonObject,
  strict: Schema.optionalKey(Schema.Boolean),
});

const NamespaceTool = Schema.Struct({
  type: Schema.Literal("namespace"),
  name: ToolName,
  description: Schema.optionalKey(Schema.String),
  tools: Schema.NonEmptyArray(FunctionTool),
});

const ClientMetadata = Schema.Struct({
  turn_id: Schema.optionalKey(Schema.String),
  thread_id: Schema.optionalKey(Schema.String),
  root_turn_id: Schema.optionalKey(Schema.String),
  "x-codex-installation-id": Schema.optionalKey(Schema.String),
  "x-codex-turn-metadata": Schema.optionalKey(Schema.String),
  session_id: Schema.optionalKey(Schema.String),
  "x-codex-window-id": Schema.optionalKey(Schema.String),
});

const ResponsesRequest = Schema.Struct({
  model: Schema.NonEmptyString,
  input: Schema.Union([Schema.String, Schema.Array(InputItem)]),
  instructions: Schema.optionalKey(Schema.String),
  stream: Schema.optionalKey(Schema.Boolean),
  store: Schema.optionalKey(Schema.Literal(false)),
  tools: Schema.optionalKey(Schema.Array(Schema.Union([FunctionTool, NamespaceTool]))),
  tool_choice: Schema.optionalKey(
    Schema.Union([
      Schema.Literals(["auto", "none", "required"]),
      Schema.Struct({ type: Schema.Literal("function"), name: ToolName }),
    ]),
  ),
  parallel_tool_calls: Schema.optionalKey(Schema.Boolean),
  max_output_tokens: Schema.optionalKey(Schema.Unknown),
  reasoning: Schema.optionalKey(Schema.Struct({ effort: Schema.Literal("none") })),
  include: Schema.optionalKey(Schema.Tuple([Schema.Literal("reasoning.encrypted_content")])),
  prompt_cache_key: Schema.optionalKey(Schema.String),
  client_metadata: Schema.optionalKey(ClientMetadata),
});

const decodeRequest = Schema.decodeUnknownResult(ResponsesRequest, { onExcessProperty: "error" });
const decodeArguments = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.JsonObject));
const invalidInput = { code: "invalid-input" } as const satisfies GatewayFailure;
const unsupportedInput = { code: "unsupported-input" } as const satisfies GatewayFailure;
const unsupportedImagePlacement = { code: "unsupported-image-placement" } as const;
const invalidUpstream = { code: "invalid-upstream-response" } as const satisfies GatewayFailure;
const isToolName = Schema.is(ToolName);

type ToolNamespaces = ReadonlyMap<string, { readonly name: string; readonly namespace: string }>;

function aliasToolName(namespace: string | undefined, name: string) {
  return namespace === undefined ? name : `${namespace}__${name}`;
}

type InputMessageDraft<Message extends GatewayInputMessage = GatewayInputMessage> =
  Message extends GatewayInputMessage
    ? { role: Message["role"]; content: Message["content"][number][] }
    : never;

function translateInput(
  input: typeof ResponsesRequest.Type.input,
  instructions: string | undefined,
  imageCapabilities: GatewayImageCapabilities,
  namespaces: ToolNamespaces,
): Result.Result<readonly GatewayInputMessage[], GatewayFailure> {
  const messages: InputMessageDraft[] = [];
  if (instructions !== undefined) {
    messages.push({ role: "system", content: [{ type: "text", text: instructions }] });
  }
  if (typeof input === "string") {
    messages.push({ role: "user", content: [{ type: "text", text: input }] });
    return Result.succeed(messages);
  }

  const seenCalls = new Set<string>();
  const pendingCalls = new Set<string>();
  const images = createGatewayImageValidator();
  let hasImage = false;

  function mediaParts(
    parts: readonly (typeof InputText.Type | typeof InputImage.Type)[],
    enabled: boolean,
  ): Result.Result<GatewayMediaPart[], GatewayFailure> {
    const content: GatewayMediaPart[] = [];
    for (const part of parts) {
      if (part.type === "input_text") {
        content.push({ type: "text", text: part.text });
      } else {
        if (!enabled) return Result.fail(unsupportedInput);
        const image = images.fromDataUrl(part.image_url, part.detail);
        if (Result.isFailure(image)) return Result.fail(image.failure);
        hasImage = true;
        content.push(image.success);
      }
    }
    return Result.succeed(content);
  }

  let receivingResults = false;
  for (const item of input) {
    const previous = messages.at(-1);
    switch (item.type) {
      case "function_call": {
        const name = aliasToolName(item.namespace, item.name);
        const declared = namespaces.get(name);
        if (
          (item.namespace !== undefined && !imageCapabilities.toolResults) ||
          item.namespace !== declared?.namespace ||
          (declared !== undefined && declared.name !== item.name)
        ) {
          return Result.fail(unsupportedInput);
        }
        if (receivingResults || seenCalls.has(item.call_id)) {
          return Result.fail(invalidInput);
        }
        const args = decodeGatewayToolArguments(item.arguments);
        if (Result.isFailure(args)) return Result.fail(args.failure);
        seenCalls.add(item.call_id);
        pendingCalls.add(item.call_id);
        const call = {
          type: "tool-call" as const,
          callId: item.call_id,
          name,
          argumentsJson: item.arguments,
        };
        if (previous?.role === "assistant") previous.content.push(call);
        else messages.push({ role: "assistant", content: [call] });
        break;
      }
      case "function_call_output": {
        if (!pendingCalls.delete(item.call_id)) return Result.fail(invalidInput);
        const result = { type: "tool-result" as const, callId: item.call_id };
        let content: Extract<GatewayInputMessage, { readonly role: "user" }>["content"][number];
        if (typeof item.output === "string") {
          content = { ...result, text: item.output };
        } else {
          if (!imageCapabilities.toolResults) return Result.fail(unsupportedInput);
          const parts = mediaParts(item.output, true);
          if (Result.isFailure(parts)) return Result.fail(parts.failure);
          content = parts.success.some((part) => part.type === "image")
            ? { ...result, parts: parts.success }
            : {
                ...result,
                text: parts.success
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join("\n"),
              };
        }
        if (receivingResults && previous?.role === "user") previous.content.push(content);
        else messages.push({ role: "user", content: [content] });
        receivingResults = pendingCalls.size > 0;
        break;
      }
      default: {
        if (pendingCalls.size > 0 && (receivingResults || item.role !== "assistant")) {
          return Result.fail(invalidInput);
        }
        const parts =
          typeof item.content === "string"
            ? [{ type: "input_text" as const, text: item.content }]
            : item.content;
        if (item.role === "user") {
          const input = [];
          for (const part of parts) {
            if (part.type === "output_text") return Result.fail(invalidInput);
            input.push(part);
          }
          const content = mediaParts(input, imageCapabilities.attachments);
          if (Result.isFailure(content)) return Result.fail(content.failure);
          messages.push({ role: "user", content: content.success });
          break;
        }
        const content: GatewayText[] = [];
        for (const part of parts) {
          if (part.type === "input_image") {
            return Result.fail(
              imageCapabilities.attachments || imageCapabilities.toolResults
                ? unsupportedImagePlacement
                : unsupportedInput,
            );
          }
          if (part.type === "output_text" && item.role !== "assistant")
            return Result.fail(invalidInput);
          content.push({ type: "text" as const, text: part.text });
        }
        if (pendingCalls.size > 0 && previous?.role === "assistant") {
          for (const part of content) previous.content.push(part);
        } else {
          messages.push({ role: item.role, content });
        }
      }
    }
  }
  if (pendingCalls.size > 0) return Result.fail(invalidInput);
  // Text-only histories retain the v1 instruction prefix on Messages.
  if (!hasImage) return Result.succeed(messages);
  let sawConversation = false;
  return Result.succeed(
    messages.map((message) => {
      if (message.role === "system" || message.role === "developer") {
        return sawConversation ? { ...message, inConversation: true as const } : message;
      }
      sawConversation = true;
      return message;
    }),
  );
}

export function decodeResponsesRequest(
  body: unknown,
  vendor: GatewayVendor,
  imageSupport?: GatewayImageCapabilities,
): Result.Result<
  {
    readonly route: GatewayRoute;
    readonly request: GatewayRequest;
    readonly stream: boolean;
    readonly namespaces: ToolNamespaces;
  },
  GatewayFailure
> {
  const decoded = decodeRequest(body);
  if (Result.isFailure(decoded)) return Result.fail({ code: "unsupported-input" });
  const data = decoded.success;
  // Codex asks for the encrypted projection even when reasoning is disabled.
  if (data.include !== undefined && data.reasoning === undefined) {
    return Result.fail({ code: "unsupported-input" });
  }
  const route = findGatewayRoute(vendor, data.model);
  if (Result.isFailure(route)) return Result.fail({ code: "route-unavailable" });
  const imageCapabilities = gatewayImageCapabilities(route.success, imageSupport);

  const limit = data.max_output_tokens;
  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > route.success.maxOutputTokens)
  ) {
    return Result.fail(invalidInput);
  }

  const tools: GatewayRequest["tools"][number][] = [];
  const namespaces: Map<string, { name: string; namespace: string }> = new Map();
  const names = new Set<string>();
  let namespaceDescriptionBytes = 0;
  for (const declaration of data.tools ?? []) {
    const namespace = declaration.type === "namespace" ? declaration.name : undefined;
    if (namespace !== undefined && !imageCapabilities.toolResults)
      return Result.fail(unsupportedInput);
    const functions = declaration.type === "namespace" ? declaration.tools : [declaration];
    const guidance = declaration.type === "namespace" ? declaration.description : undefined;
    if (guidance) {
      namespaceDescriptionBytes += Buffer.byteLength(JSON.stringify(guidance)) * functions.length;
      if (namespaceDescriptionBytes > MAX_GATEWAY_REQUEST_BYTES) {
        return Result.fail({ code: "request-too-large" });
      }
    }
    for (const { name, description: toolDescription, parameters, strict } of functions) {
      const alias = aliasToolName(namespace, name);
      if (!isToolName(alias) || names.has(alias)) return Result.fail(invalidInput);
      names.add(alias);
      if (namespace !== undefined) namespaces.set(alias, { name, namespace });
      const description = guidance
        ? toolDescription
          ? `${guidance}\n\n${toolDescription}`
          : guidance
        : toolDescription;
      tools.push({
        name: alias,
        inputSchema: parameters,
        ...(description === undefined ? {} : { description }),
        ...(strict === undefined ? {} : { strict }),
      });
    }
  }
  const history = translateInput(data.input, data.instructions, imageCapabilities, namespaces);
  if (Result.isFailure(history)) return Result.fail(history.failure);

  const choice = data.tool_choice;
  if (
    (choice === "required" && names.size === 0) ||
    (typeof choice === "object" && (!names.has(choice.name) || namespaces.has(choice.name)))
  ) {
    return Result.fail(invalidInput);
  }

  return Result.succeed({
    route: route.success,
    namespaces,
    stream: data.stream ?? false,
    request: {
      input: history.success,
      tools,
      ...(choice === undefined
        ? {}
        : { toolChoice: typeof choice === "object" ? { name: choice.name } : choice }),
      ...(limit === undefined ? {} : { maxOutputTokens: limit }),
      ...(data.parallel_tool_calls === undefined
        ? {}
        : { parallelToolCalls: data.parallel_tool_calls }),
    },
  });
}

const responseErrors = {
  "invalid-input": [400, "invalid_request_error", "invalid_input", "The request is invalid."],
  "unsupported-input": [
    400,
    "invalid_request_error",
    "unsupported_input",
    "The request uses unsupported Responses input.",
  ],
  "unsupported-image-placement": [
    400,
    "invalid_request_error",
    "unsupported_image_placement",
    "Images are unsupported in this input position.",
  ],
  "unsupported-image-detail": [
    400,
    "invalid_request_error",
    "unsupported_image_detail",
    "This image detail is unsupported on the route.",
  ],
  "unsupported-media-type": [
    415,
    "invalid_request_error",
    "unsupported_media_type",
    "Only valid inline PNG and JPEG images are supported.",
  ],
  "image-tool-error": [
    400,
    "invalid_request_error",
    "image_tool_error",
    "A failed tool result cannot include an image.",
  ],
  "media-budget-exceeded": [
    413,
    "invalid_request_error",
    "media_budget_exceeded",
    "This image would exceed the conversation's image limit.",
  ],
  "route-unavailable": [
    404,
    "invalid_request_error",
    "model_not_found",
    "The model is unavailable.",
  ],
  "missing-credential": [
    503,
    "server_error",
    "missing_credential",
    "The upstream credential is missing.",
  ],
  authentication: [
    401,
    "authentication_error",
    "upstream_authentication",
    "Upstream authentication failed.",
  ],
  entitlement: [
    403,
    "permission_error",
    "upstream_entitlement",
    "The upstream denied model access.",
  ],
  "rate-limited": [
    429,
    "rate_limit_error",
    "rate_limit_exceeded",
    "The upstream rate limit was reached.",
  ],
  "upstream-unavailable": [
    502,
    "server_error",
    "upstream_unavailable",
    "The upstream is unavailable.",
  ],
  "upstream-overloaded": [
    503,
    "server_error",
    "upstream_overloaded",
    "The upstream is overloaded.",
  ],
  "invalid-upstream-response": [
    502,
    "server_error",
    "invalid_upstream_response",
    "The upstream returned an invalid response.",
  ],
  timeout: [504, "server_error", "upstream_timeout", "The upstream request timed out."],
} as const satisfies Record<
  Exclude<GatewayFailure["code"], keyof typeof gatewayRequestErrors>,
  readonly [number, string, string, string]
>;

function isCount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function sanitizeFailure(failure: GatewayFailure): GatewayFailure {
  if (
    !Object.hasOwn(responseErrors, failure.code) &&
    !Object.hasOwn(gatewayRequestErrors, failure.code)
  ) {
    return invalidUpstream;
  }
  if (failure.code === "rate-limited" && isCount(failure.retryAfterSeconds)) {
    return { code: failure.code, retryAfterSeconds: failure.retryAfterSeconds };
  }
  return { code: failure.code };
}

export function encodeResponsesError(failure: GatewayFailure) {
  const safe = sanitizeFailure(failure);
  if (safe.code in gatewayRequestErrors) {
    const [status, type, , code, message] =
      gatewayRequestErrors[safe.code as keyof typeof gatewayRequestErrors];
    return { status, headers: {}, body: { error: { type, code, message } } };
  }
  const [status, type, code, message] = responseErrors[safe.code as keyof typeof responseErrors];
  const seconds = safe.code === "rate-limited" ? safe.retryAfterSeconds : undefined;
  return {
    status,
    headers: seconds === undefined ? {} : { "retry-after": String(seconds) },
    body: { error: { type, code, message } },
  };
}

function encodeUsage(usage: GatewayUsage | undefined) {
  if (usage === undefined) return Result.succeed(null);
  const { inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cacheCreationTokens } =
    usage;
  if (
    [inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cacheCreationTokens].some(
      (value) => value !== undefined && !isCount(value),
    ) ||
    (inputTokens !== undefined &&
      (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0) > inputTokens) ||
    (reasoningTokens !== undefined && outputTokens !== undefined && reasoningTokens > outputTokens)
  ) {
    return Result.fail(invalidUpstream);
  }
  if (inputTokens === undefined || outputTokens === undefined) return Result.succeed(null);
  const total = inputTokens + outputTokens;
  if (!isCount(total)) return Result.fail(invalidUpstream);
  return Result.succeed({
    input_tokens: inputTokens,
    ...(cachedInputTokens === undefined
      ? {}
      : { input_tokens_details: { cached_tokens: cachedInputTokens } }),
    output_tokens: outputTokens,
    ...(reasoningTokens === undefined
      ? {}
      : { output_tokens_details: { reasoning_tokens: reasoningTokens } }),
    total_tokens: total,
  });
}

interface ResponseMetadata {
  readonly id: `resp_${string}`;
  readonly createdAt: number;
}

type ResponseContext = ResponseMetadata & { readonly model: GatewayRoute["id"] };
type ItemStatus = "in_progress" | "completed" | "incomplete";
type FinalStatus = "completed" | "incomplete";
type ResponseStatus = ItemStatus | "failed";

type OutputBlock = {
  readonly outputIndex: number;
  readonly id: string;
  content: string;
  ended: boolean;
} & (
  | { readonly type: "text" }
  | {
      readonly type: "tool";
      readonly callId: string;
      readonly name: string;
      readonly namespace?: string;
    }
);

function outputText(text: string) {
  return { type: "output_text", text, annotations: [] } as const;
}

function outputItem(block: OutputBlock, status: ItemStatus) {
  if (block.type === "tool") {
    return {
      type: "function_call",
      id: block.id,
      call_id: block.callId,
      name: block.name,
      ...(block.namespace === undefined ? {} : { namespace: block.namespace }),
      arguments: block.content,
      status,
    } as const;
  }
  return {
    type: "message",
    id: block.id,
    role: "assistant",
    status,
    content: status === "in_progress" ? [] : [outputText(block.content)],
  } as const;
}

function responseObject<Status extends ResponseStatus>(
  context: ResponseContext,
  status: Status,
  output: readonly ReturnType<typeof outputItem>[],
  usage: Result.Result.Success<ReturnType<typeof encodeUsage>>,
) {
  return {
    id: context.id,
    object: "response",
    created_at: context.createdAt,
    model: context.model,
    status,
    incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
    output,
    usage,
  } as const;
}

type OutputPosition = { readonly item_id: string; readonly output_index: number };
type TextPosition = OutputPosition & { readonly content_index: 0 };
type ResponseFrame =
  | {
      readonly type: "response.created" | "response.in_progress";
      readonly response: ReturnType<typeof responseObject<"in_progress">>;
    }
  | {
      readonly type: "response.completed" | "response.incomplete";
      readonly response: ReturnType<typeof responseObject<FinalStatus>>;
    }
  | {
      readonly type: "response.output_item.added" | "response.output_item.done";
      readonly output_index: number;
      readonly item: ReturnType<typeof outputItem>;
    }
  | (TextPosition & {
      readonly type: "response.content_part.added" | "response.content_part.done";
      readonly part: ReturnType<typeof outputText>;
    })
  | (TextPosition & { readonly type: "response.output_text.delta"; readonly delta: string })
  | (TextPosition & { readonly type: "response.output_text.done"; readonly text: string })
  | (OutputPosition & {
      readonly type: "response.function_call_arguments.delta";
      readonly delta: string;
    })
  | (OutputPosition & {
      readonly type: "response.function_call_arguments.done";
      readonly name: string;
      readonly arguments: string;
    });

const maxOutputItems = 1_024;
const maxDeltaChars = 256 * 1_024;
const maxOutputChars = 4 * 1_024 * 1_024;
const isItemId = Schema.is(ItemId);

export function responsesReplyPolicy(request: GatewayRequest, namespaces: ToolNamespaces) {
  return {
    toolNames: new Set(request.tools.map((tool) => tool.name)),
    namespaces,
    toolChoice: request.toolChoice,
    parallelToolCalls: request.parallelToolCalls,
  };
}

function translateFrames(
  upstream: Stream.Stream<GatewayEvent>,
  context: ResponseContext,
  {
    toolNames,
    namespaces,
    toolChoice: choice,
    parallelToolCalls,
  }: ReturnType<typeof responsesReplyPolicy>,
): Stream.Stream<ResponseFrame, GatewayFailure> {
  return Stream.suspend(() => {
    const blocks = new Map<number, OutputBlock>();
    const toolIds = new Set<string>();
    let outputChars = 0;
    let terminal: Extract<GatewayTerminalEvent, { type: "completed" }> | undefined;

    function startBlock(
      event: Extract<GatewayEvent, { type: "text-start" | "tool-call-start" }>,
    ): Result.Result<readonly ResponseFrame[], GatewayFailure> {
      const outputIndex = blocks.size;
      if (!isCount(event.index) || blocks.has(event.index) || outputIndex >= maxOutputItems) {
        return Result.fail(invalidUpstream);
      }
      const suffix = `${context.id.slice(5)}_${outputIndex}`;
      const base = { outputIndex, content: "", ended: false };
      if (event.type === "tool-call-start") {
        if (
          !isItemId(event.callId) ||
          toolIds.has(event.callId) ||
          !toolNames.has(event.name) ||
          choice === "none" ||
          (typeof choice === "object" && choice.name !== event.name) ||
          (parallelToolCalls === false && toolIds.size > 0)
        ) {
          return Result.fail(invalidUpstream);
        }
        toolIds.add(event.callId);
        const tool = namespaces.get(event.name);
        const block = {
          ...base,
          type: "tool",
          id: `fc_${suffix}`,
          callId: event.callId,
          name: tool?.name ?? event.name,
          ...(tool === undefined ? {} : { namespace: tool.namespace }),
        } as const;
        blocks.set(event.index, block);
        return Result.succeed([
          {
            type: "response.output_item.added",
            output_index: outputIndex,
            item: outputItem(block, "in_progress"),
          },
        ]);
      }
      const block = { ...base, type: "text", id: `msg_${suffix}` } as const;
      blocks.set(event.index, block);
      return Result.succeed([
        {
          type: "response.output_item.added",
          output_index: outputIndex,
          item: outputItem(block, "in_progress"),
        },
        {
          type: "response.content_part.added",
          item_id: block.id,
          output_index: outputIndex,
          content_index: 0,
          part: outputText(""),
        },
      ]);
    }

    function accept(event: GatewayEvent): Result.Result<readonly ResponseFrame[], GatewayFailure> {
      if (terminal !== undefined) return Result.fail(invalidUpstream);
      switch (event.type) {
        case "failed":
          return Result.fail(sanitizeFailure(event.failure));
        case "completed":
          terminal = event;
          return Result.succeed([]);
        case "text-start":
        case "tool-call-start":
          return startBlock(event);
        case "continuation":
          return Result.fail(invalidUpstream);
      }

      const block = blocks.get(event.index);
      if (block === undefined || block.ended) return Result.fail(invalidUpstream);
      const position = { item_id: block.id, output_index: block.outputIndex };
      if (event.type === "block-end") {
        block.ended = true;
        if (block.type === "tool") return Result.succeed([]);
        return Result.succeed([
          { type: "response.output_text.done", ...position, content_index: 0, text: block.content },
          {
            type: "response.content_part.done",
            ...position,
            content_index: 0,
            part: outputText(block.content),
          },
          {
            type: "response.output_item.done",
            output_index: block.outputIndex,
            item: outputItem(block, "completed"),
          },
        ]);
      }

      const text = event.type === "text-delta";
      const delta = text ? event.text : event.partialJson;
      if (
        text !== (block.type === "text") ||
        typeof delta !== "string" ||
        delta.length > maxDeltaChars ||
        outputChars + delta.length > maxOutputChars
      ) {
        return Result.fail(invalidUpstream);
      }
      outputChars += delta.length;
      block.content += delta;
      return Result.succeed([
        text
          ? { type: "response.output_text.delta", ...position, content_index: 0, delta }
          : { type: "response.function_call_arguments.delta", ...position, delta },
      ]);
    }

    function finish(): Result.Result<readonly ResponseFrame[], GatewayFailure> {
      if (terminal === undefined) return Result.fail(invalidUpstream);
      const limited = terminal.stopReason === "max-output-tokens";
      if (
        !limited &&
        (toolIds.size > 0 !== (terminal.stopReason === "tool-calls") ||
          (toolIds.size === 0 && (choice === "required" || typeof choice === "object")))
      ) {
        return Result.fail(invalidUpstream);
      }
      const usage = encodeUsage(terminal.usage);
      if (Result.isFailure(usage)) return Result.fail(usage.failure);

      const output: ReturnType<typeof outputItem>[] = [];
      const frames: ResponseFrame[] = [];
      for (const block of blocks.values()) {
        if (!limited && !block.ended) return Result.fail(invalidUpstream);
        const incomplete = limited && (block.type === "tool" || !block.ended);
        const item = outputItem(block, incomplete ? "incomplete" : "completed");
        output.push(item);
        if (block.type !== "tool" || incomplete) continue;

        // Publish callable items only after the whole exchange and all its arguments validate.
        if (Result.isFailure(decodeArguments(block.content))) return Result.fail(invalidUpstream);
        frames.push(
          {
            type: "response.function_call_arguments.done",
            item_id: block.id,
            output_index: block.outputIndex,
            name: block.name,
            arguments: block.content,
          },
          { type: "response.output_item.done", output_index: block.outputIndex, item },
        );
      }
      frames.push({
        type: limited ? "response.incomplete" : "response.completed",
        response: responseObject(
          context,
          limited ? "incomplete" : "completed",
          output,
          usage.success,
        ),
      });
      return Result.succeed(frames);
    }

    const initial = responseObject(context, "in_progress", [], null);
    return Stream.fromIterable<ResponseFrame>([
      { type: "response.created", response: initial },
      { type: "response.in_progress", response: initial },
    ]).pipe(
      Stream.concat(
        upstream.pipe(
          Stream.concat(Stream.succeed(undefined)),
          Stream.mapEffect((event) =>
            Effect.fromResult(event === undefined ? finish() : accept(event)),
          ),
          Stream.flattenIterable,
        ),
      ),
      Stream.catchDefect(() => Stream.fail(invalidUpstream)),
    );
  });
}

export const encodeResponsesReply = Effect.fn("GatewayResponses.encodeReply")(function* (
  upstream: Stream.Stream<GatewayEvent>,
  options: {
    readonly model: GatewayRoute["id"];
    readonly metadata: ResponseMetadata;
    readonly stream: boolean;
    readonly toolPolicy: ReturnType<typeof responsesReplyPolicy>;
  },
) {
  const context = { ...options.metadata, model: options.model };
  const frames = translateFrames(upstream, context, options.toolPolicy);
  if (options.stream) {
    const body = frames.pipe(
      Stream.catch((failure) =>
        Stream.succeed({
          type: "response.failed",
          response: {
            ...responseObject(context, "failed", [], null),
            ...encodeResponsesError(failure).body,
          },
        }),
      ),
      Stream.mapAccum(
        () => 0,
        (sequence, frame) => [
          sequence + 1,
          [
            Sse.encoder.write({
              _tag: "Event",
              event: frame.type,
              data: JSON.stringify({ ...frame, sequence_number: sequence }),
              id: undefined,
            }),
          ],
        ],
      ),
    );
    return { kind: "sse", body } as const;
  }

  const last = yield* Stream.runLast(frames);
  if (
    Option.isNone(last) ||
    (last.value.type !== "response.completed" && last.value.type !== "response.incomplete")
  ) {
    return yield* Effect.fail(invalidUpstream);
  }
  return { kind: "json", body: last.value.response } as const;
});

export const openResponses = Effect.fn("GatewayResponses.open")(function* (
  body: unknown,
  options: {
    readonly vendor: GatewayVendor;
    readonly apiKey: Redacted.Redacted<string>;
    readonly metadata: ResponseMetadata;
    readonly upstream: GatewayUpstream;
    readonly imageSupport?: GatewayImageCapabilities;
  },
) {
  const { route, request, stream, namespaces } = yield* Effect.fromResult(
    decodeResponsesRequest(body, options.vendor, options.imageSupport),
  );
  const upstream = yield* Effect.suspend(() =>
    options.upstream(route.id, options.apiKey, request),
  ).pipe(
    Effect.mapError(sanitizeFailure),
    Effect.catchDefect(() => Effect.fail(invalidUpstream)),
  );
  return yield* encodeResponsesReply(upstream, {
    model: route.id,
    metadata: options.metadata,
    stream,
    toolPolicy: responsesReplyPolicy(request, namespaces),
  });
});
