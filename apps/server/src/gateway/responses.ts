import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { findGatewayRoute, type GatewayRoute, type GatewayVendor } from "./catalog.ts";
import type { GatewayFailure, GatewayInputMessage, GatewayRequest } from "./exchange.ts";

const ToolName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));
const ItemId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,256}$/));
const HistoryItem = {
  id: Schema.optionalKey(ItemId),
  status: Schema.optionalKey(Schema.Literal("completed")),
};

const TextPart = Schema.Union([
  Schema.Struct({ type: Schema.Literal("input_text"), text: Schema.String }),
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
    content: Schema.Union([Schema.String, Schema.Array(TextPart)]),
  }),
  Schema.Struct({
    ...HistoryItem,
    type: Schema.Literal("function_call"),
    call_id: ItemId,
    name: ToolName,
    arguments: Schema.String,
  }),
  Schema.Struct({
    ...HistoryItem,
    type: Schema.Literal("function_call_output"),
    call_id: ItemId,
    output: Schema.String,
  }),
]);

const FunctionTool = Schema.Struct({
  type: Schema.Literal("function"),
  name: ToolName,
  description: Schema.optionalKey(Schema.String),
  parameters: Schema.JsonObject,
  strict: Schema.optionalKey(Schema.Boolean),
});

const ResponsesRequest = Schema.Struct({
  model: Schema.NonEmptyString,
  input: Schema.Union([Schema.String, Schema.Array(InputItem)]),
  instructions: Schema.optionalKey(Schema.String),
  stream: Schema.optionalKey(Schema.Boolean),
  store: Schema.optionalKey(Schema.Literal(false)),
  tools: Schema.optionalKey(Schema.Array(FunctionTool)),
  tool_choice: Schema.optionalKey(
    Schema.Union([
      Schema.Literals(["auto", "none", "required"]),
      Schema.Struct({ type: Schema.Literal("function"), name: ToolName }),
    ]),
  ),
  parallel_tool_calls: Schema.optionalKey(Schema.Boolean),
  max_output_tokens: Schema.optionalKey(Schema.Unknown),
});

const decodeRequest = Schema.decodeUnknownResult(ResponsesRequest, { onExcessProperty: "error" });
const decodeArguments = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.JsonObject));
const invalidInput = { code: "invalid-input" } as const satisfies GatewayFailure;

type InputMessageDraft<Message extends GatewayInputMessage = GatewayInputMessage> =
  Message extends GatewayInputMessage
    ? { role: Message["role"]; content: Message["content"][number][] }
    : never;

function translateInput(
  input: typeof ResponsesRequest.Type.input,
  instructions: string | undefined,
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
  let receivingResults = false;
  for (const item of input) {
    const previous = messages.at(-1);
    switch (item.type) {
      case "function_call": {
        if (
          receivingResults ||
          seenCalls.has(item.call_id) ||
          Result.isFailure(decodeArguments(item.arguments))
        ) {
          return Result.fail(invalidInput);
        }
        seenCalls.add(item.call_id);
        pendingCalls.add(item.call_id);
        const call = {
          type: "tool-call" as const,
          callId: item.call_id,
          name: item.name,
          argumentsJson: item.arguments,
        };
        if (previous?.role === "assistant") previous.content.push(call);
        else messages.push({ role: "assistant", content: [call] });
        break;
      }
      case "function_call_output": {
        if (!pendingCalls.delete(item.call_id)) return Result.fail(invalidInput);
        const result = { type: "tool-result" as const, callId: item.call_id, text: item.output };
        if (receivingResults && previous?.role === "user") previous.content.push(result);
        else messages.push({ role: "user", content: [result] });
        receivingResults = pendingCalls.size > 0;
        break;
      }
      default: {
        if (pendingCalls.size > 0 && (receivingResults || item.role !== "assistant")) {
          return Result.fail(invalidInput);
        }
        const content = [];
        const parts =
          typeof item.content === "string"
            ? [{ type: "input_text" as const, text: item.content }]
            : item.content;
        for (const part of parts) {
          if (part.type === "output_text" && item.role !== "assistant") {
            return Result.fail(invalidInput);
          }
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
  return pendingCalls.size === 0 ? Result.succeed(messages) : Result.fail(invalidInput);
}

export function decodeResponsesRequest(
  body: unknown,
  vendor: GatewayVendor,
): Result.Result<
  { readonly route: GatewayRoute; readonly request: GatewayRequest; readonly stream: boolean },
  GatewayFailure
> {
  const decoded = decodeRequest(body);
  if (Result.isFailure(decoded)) return Result.fail({ code: "unsupported-input" });
  const data = decoded.success;
  const route = findGatewayRoute(vendor, data.model);
  if (Result.isFailure(route)) return Result.fail({ code: "route-unavailable" });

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

  const history = translateInput(data.input, data.instructions);
  if (Result.isFailure(history)) return Result.fail(history.failure);

  const tools = (data.tools ?? []).map(({ name, description, parameters, strict }) => ({
    name,
    inputSchema: parameters,
    ...(description === undefined ? {} : { description }),
    ...(strict === undefined ? {} : { strict }),
  }));
  const names = new Set(tools.map((tool) => tool.name));
  const choice = data.tool_choice;
  if (
    names.size !== tools.length ||
    (choice === "required" && names.size === 0) ||
    (typeof choice === "object" && !names.has(choice.name))
  ) {
    return Result.fail(invalidInput);
  }

  return Result.succeed({
    route: route.success,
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
