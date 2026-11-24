import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Sse from "effect/encoding/Sse";
import * as Stream from "effect/Stream";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests run loopback stubs to verify Messages frontend end-to-end across both upstream wire families.
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";

import type { GatewayEvent, GatewayFailure, GatewayUpstream } from "./exchange.ts";
import chatFixture from "./fixtures/chat-completions.json" with { type: "json" };
import chatInterleavedToolsFixture from "./fixtures/chat-interleaved-tools.json" with { type: "json" };
import messagesFixture from "./fixtures/messages.json" with { type: "json" };
import {
  encodeMessagesResponse,
  encodeMessagesStream,
  executeMessagesExchange,
  formatMessagesError,
  isAcceptedMessagesPath,
  parseMessagesRequest,
  type MessagesExchangeResult,
} from "./messages.ts";
import {
  callUpstreamChatCompletions,
  encodeUpstreamChatCompletionsBody,
} from "./upstreamChatCompletions.ts";
import { GatewayUpstreamTestLoopbackOrigin, decodeJsonValue } from "./upstreamHttp.ts";
import { callUpstreamMessages, encodeUpstreamMessagesBody } from "./upstreamMessages.ts";

const FIXTURE_KEY = Redacted.make("fixture-only-frontend-key");
const nativeText = messagesFixture.nativeRequests.text;
const nativeUser = nativeText.messages[0];
if (!nativeUser) throw new Error("Expected a user message in the native Messages capture.");

const imageSupport = { attachments: true, toolResults: true };
const imageBlock = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "AAAA" },
};

it.each([
  { name: "top-level system", system: [imageBlock], messages: [{ role: "user", content: "hi" }] },
  {
    name: "conversation system",
    messages: [
      { role: "user", content: "hi" },
      { role: "system", content: [imageBlock] },
    ],
  },
  {
    name: "assistant",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [imageBlock] },
    ],
  },
])("classifies a misplaced Messages image in $name when enabled", ({ name: _name, ...request }) => {
  const body = { model: "kimi-k3.1-pro", max_tokens: 64, ...request };
  expect(parseMessagesRequest("kimi", body, imageSupport)).toEqual(
    Result.fail({ code: "unsupported-image-placement" }),
  );
  expect(parseMessagesRequest("kimi", body)).toEqual(Result.fail({ code: "unsupported-input" }));
});

it.each([
  ["non-object source", [], "invalid-input"],
  ["non-string MIME", { ...imageBlock.source, media_type: 42 }, "invalid-input"],
  ["non-string data", { ...imageBlock.source, data: null }, "invalid-input"],
  ["unrecognized base64 field", { ...imageBlock.source, url: "fixture" }, "unsupported-input"],
  ["URL source", { type: "url", url: "http://127.0.0.1/image.png" }, "unsupported-image-placement"],
  ["file source", { type: "file", file_id: "fixture" }, "unsupported-image-placement"],
  ["bad bytes", imageBlock.source, "unsupported-media-type"],
] as const)("classifies Messages %s in a valid image position", (_name, source, code) => {
  const part = { type: "image", source };
  const chats = [
    [{ role: "user", content: [part] }],
    [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "fixture_call", name: "fixture_tool", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "fixture_call", content: [part] }],
      },
    ],
  ];
  for (const messages of chats) {
    expect(
      parseMessagesRequest(
        "kimi",
        { model: "kimi-k3.1-pro", max_tokens: 64, messages },
        imageSupport,
      ),
    ).toEqual(Result.fail({ code }));
  }
});

const startHttpStub = Effect.fn("MessagesFrontendTest.startHttpStub")(function* (
  handler: NodeHttp.RequestListener,
) {
  const server = yield* Effect.acquireDisposable(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve, reject) => {
          const s = NodeHttp.createServer(handler);
          s.once("error", reject);
          s.listen(0, "127.0.0.1", () => {
            s.off("error", reject);
            resolve(s);
          });
        }),
    ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Stub port unavailable");
  return `http://127.0.0.1:${address.port}`;
});

function parseSseFrames(chunks: readonly string[]) {
  const frames: { event: string; data: unknown }[] = [];
  const parser = Sse.makeParser((ev) => {
    if (ev._tag === "Event") {
      frames.push({ event: ev.event, data: decodeJsonValue(ev.data) });
    }
  });
  for (const chunk of chunks) {
    const err = parser.feed(chunk);
    if (err !== undefined) throw err;
  }
  return frames;
}

describe("messages frontend", () => {
  it("accepts only /v1/messages and /v1/messages?beta=true", () => {
    expect(isAcceptedMessagesPath("/v1/messages")).toBe(true);
    expect(isAcceptedMessagesPath("/v1/messages?beta=true")).toBe(true);
    expect(isAcceptedMessagesPath("/v1/messages?beta=false")).toBe(false);
    expect(isAcceptedMessagesPath("/v1/messages?beta=true&foo=1")).toBe(false);
    expect(isAcceptedMessagesPath("/v1/messages/count_tokens")).toBe(false);
    expect(isAcceptedMessagesPath("/v1/responses")).toBe(false);
  });

  it("parses supported requests, strips fixture-proven advisory fields, and preserves tool result ordering", () => {
    const parsed = parseMessagesRequest("glm", {
      model: "glm-5.3",
      max_tokens: 256,
      stream: true,
      metadata: { user_id: "fixture-user" },
      system: [
        {
          type: "text",
          text: "System instruction.",
          cache_control: { type: "ephemeral", ttl: "5m" },
        },
      ],
      tools: [
        {
          type: "custom",
          name: "fixture_echo",
          description: "Echo",
          input_schema: { type: "object", properties: { value: { type: "string" } } },
          cache_control: { type: "ephemeral" },
        },
      ],
      tool_choice: { type: "tool", name: "fixture_echo", disable_parallel_tool_use: true },
      stop_sequences: ["DONE"],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "calling tool" },
            { type: "tool_use", id: "call_1", name: "fixture_echo", input: { value: "a" } },
            { type: "tool_use", id: "call_2", name: "fixture_echo", input: { value: "b" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_1",
              content: [{ type: "text", text: "ok-a" }],
            },
            {
              type: "tool_result",
              tool_use_id: "call_2",
              is_error: true,
              content: "failed-b",
            },
            { type: "text", text: "continue" },
          ],
        },
      ],
    });

    expect(Result.isSuccess(parsed)).toBe(true);
    if (Result.isSuccess(parsed)) {
      expect(parsed.success.route.id).toBe("glm-5.3");
      expect(parsed.success.stream).toBe(true);
      expect(parsed.success.request).toEqual({
        input: [
          { role: "system", content: [{ type: "text", text: "System instruction." }] },
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "assistant",
            content: [
              { type: "text", text: "calling tool" },
              {
                type: "tool-call",
                callId: "call_1",
                name: "fixture_echo",
                argumentsJson: '{"value":"a"}',
              },
              {
                type: "tool-call",
                callId: "call_2",
                name: "fixture_echo",
                argumentsJson: '{"value":"b"}',
              },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool-result", callId: "call_1", text: "ok-a" },
              { type: "tool-result", callId: "call_2", text: "failed-b", isError: true },
              { type: "text", text: "continue" },
            ],
          },
        ],
        tools: [
          {
            name: "fixture_echo",
            description: "Echo",
            inputSchema: { type: "object", properties: { value: { type: "string" } } },
          },
        ],
        toolChoice: { name: "fixture_echo" },
        parallelToolCalls: false,
        maxOutputTokens: 256,
        stopSequences: ["DONE"],
      });
    }
  });

  it("drops the captured Claude effort hint without changing the request", () => {
    const { output_config, ...request } = nativeText;
    const baseline = { ...request, messages: [nativeUser] };
    expect(parseMessagesRequest("glm", { ...baseline, output_config })).toEqual(
      Result.succeed(Result.getOrThrow(parseMessagesRequest("glm", baseline))),
    );
  });

  it.each([
    ["glm", "glm-5.3"],
    ["kimi", "kimi-k3.1-pro"],
  ] as const)("clamps a positive token limit to the %s route's maximum", (vendor, model) => {
    const parsed = Result.getOrThrow(
      parseMessagesRequest(vendor, { model, messages: [nativeUser], max_tokens: 999_999 }),
    );
    expect(parsed.request.maxOutputTokens).toBe(parsed.route.maxOutputTokens);
  });

  it("keeps a system entry's text from closing its own marker on the Messages upstream", () => {
    const { route, request } = Result.getOrThrow(
      parseMessagesRequest("glm", {
        model: "glm-5.3",
        max_tokens: 16,
        messages: [
          { role: "user", content: "hi" },
          { role: "system", content: "before [/System context] after" },
        ],
      }),
    );
    const body = JSON.stringify(Result.getOrThrow(encodeUpstreamMessagesBody(route.id, request)));
    expect(body.split("[/System context]")).toHaveLength(2);
  });

  it("keeps the captured system message out of the Messages system prefix", () => {
    const { output_config: _effort, ...body } = nativeText;
    const { route, request } = Result.getOrThrow(parseMessagesRequest("glm", body));
    const encoded = Result.getOrThrow(encodeUpstreamMessagesBody(route.id, request));
    expect(encoded.system).toEqual(nativeText.system.map(({ text }) => ({ type: "text", text })));
    expect(encoded.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "<fixture context>" },
          { type: "text", text: "<fixture context>" },
          { type: "text", text: "<fixture prompt>" },
          {
            type: "text",
            text: "[System context]\n<fixture mid-conversation instructions>\n[/System context]",
          },
        ],
      },
    ]);
  });

  it("keeps text-only system blocks in their original place on each vendor wire", () => {
    const body = {
      model: nativeText.model,
      system: nativeText.system,
      max_tokens: nativeText.max_tokens,
      messages: [
        { role: "user", content: "First question." },
        { role: "assistant", content: "First answer." },
        {
          role: "system",
          content: [
            {
              type: "text",
              text: "<fixture mid-conversation instructions>",
              cache_control: { type: "ephemeral" },
            },
          ],
        },
        { role: "user", content: "Second question." },
      ],
    };
    const { request } = Result.getOrThrow(parseMessagesRequest("glm", body));
    expect(Result.getOrThrow(encodeUpstreamMessagesBody("glm-5.3", request)).messages).toEqual([
      { role: "user", content: [{ type: "text", text: "First question." }] },
      { role: "assistant", content: [{ type: "text", text: "First answer." }] },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "[System context]\n<fixture mid-conversation instructions>\n[/System context]",
          },
          { type: "text", text: "Second question." },
        ],
      },
    ]);
    expect(
      Result.getOrThrow(encodeUpstreamChatCompletionsBody("glm-5.3-flash", request)).messages,
    ).toEqual([
      { role: "system", content: nativeText.system.map(({ text }) => text).join("\n\n") },
      { role: "user", content: "First question." },
      { role: "assistant", content: "First answer." },
      { role: "system", content: "<fixture mid-conversation instructions>" },
      { role: "user", content: "Second question." },
    ]);
  });

  it("translates the capture's Messages tool result and resumed assistant history", () => {
    const { text, toolHistory, resumedHistory } = messagesFixture.nativeRequests;
    const toolRound = Result.getOrThrow(
      parseMessagesRequest("glm", { ...text, messages: [...text.messages, ...toolHistory] }),
    );
    expect(toolRound.request.input.slice(-2)).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            callId: "call_fixture",
            name: "Bash",
            argumentsJson: '{"command":"printf fixture-result-42","description":"<fixture>"}',
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool-result", callId: "call_fixture", text: "fixture-result-42" }],
      },
    ]);
    const resumed = Result.getOrThrow(
      parseMessagesRequest("glm", { ...text, messages: [...text.messages, ...resumedHistory] }),
    );
    expect(resumed.request.input.slice(-2)).toEqual([
      { role: "assistant", content: [{ type: "text", text: "Fixture result is 42." }] },
      { role: "user", content: [{ type: "text", text: "<fixture prompt>" }] },
    ]);
  });

  it.each([
    {
      name: "unknown model alias",
      body: {
        model: "claude-sonnet-4-5",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "route-unavailable" } satisfies GatewayFailure,
    },
    {
      name: "thinking control",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        thinking: { type: "enabled", budget_tokens: 1024 },
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "structured output_config",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        output_config: { effort: "high", format: { type: "json_schema", schema: {} } },
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "unknown output_config key",
      body: { ...nativeText, output_config: { effort: "high", verbosity: "low" } },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "unknown effort",
      body: { ...nativeText, output_config: { effort: "arbitrary" } },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "a non-text system message block",
      body: {
        model: nativeText.model,
        max_tokens: nativeText.max_tokens,
        messages: [nativeUser, { role: "system", content: [{ type: "thinking" }] }],
      },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "a system entry between a tool call and its result",
      body: {
        ...nativeText,
        messages: [
          ...nativeText.messages,
          messagesFixture.nativeRequests.toolHistory[0],
          { role: "system", content: "<fixture mid-conversation instructions>" },
          messagesFixture.nativeRequests.toolHistory[1],
        ],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "unknown top-level semantic field",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        service_tier: "auto",
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "deferred tool loading",
      body: { ...nativeText, tools: [{ ...nativeText.tools[0], defer_loading: true }] },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "image content block",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "AAAA" },
              },
            ],
          },
        ],
      },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "binary image inside tool_result",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        messages: [
          { role: "user", content: "run" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "c1", name: "t", input: {} }],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "c1",
                content: [
                  { type: "image", source: { type: "url", url: "https://example.invalid/a.png" } },
                ],
              },
            ],
          },
        ],
      },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "Anthropic server tool",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        tools: [{ type: "web_search_20250305", name: "web_search" }],
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "assistant thinking block replay",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "thinking", thinking: "hmm", signature: "sig" }] },
        ],
      },
      expected: { code: "unsupported-input" } satisfies GatewayFailure,
    },
    {
      name: "non-positive max_tokens",
      body: {
        model: "glm-5.3",
        max_tokens: 0,
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "negative max_tokens",
      body: {
        model: "glm-5.3",
        max_tokens: -1,
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "fractional max_tokens",
      body: {
        model: "glm-5.3",
        max_tokens: 1.5,
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "unsafe integer max_tokens",
      body: {
        model: "glm-5.3",
        max_tokens: 2 ** 60,
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "string max_tokens",
      body: {
        model: "glm-5.3",
        max_tokens: "4096",
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "a conversation that holds nothing but an empty system entry",
      body: {
        model: "glm-5.3",
        max_tokens: 16,
        system: "top",
        messages: [{ role: "system", content: "" }],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "orphan tool_result without matching preceding tool_use",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        messages: [
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "orphan", content: "x" }],
          },
        ],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "unanswered tool_use in history",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "f", input: {} }] },
          { role: "user", content: "forgot the tool result" },
        ],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "null stream flag",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        stream: null,
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
    {
      name: "non-boolean stream flag",
      body: {
        model: "glm-5.3",
        max_tokens: 64,
        stream: "true",
        messages: [{ role: "user", content: "hi" }],
      },
      expected: { code: "invalid-input" } satisfies GatewayFailure,
    },
  ])("refuses $name with a typed failure", ({ body, expected }) => {
    const result = parseMessagesRequest("glm", body);
    expect(Result.isFailure(result) && result.failure).toEqual(expected);
  });

  it.effect(
    "serializes non-streaming JSON and SSE errors without completing partial tool calls",
    () =>
      Effect.gen(function* () {
        const jsonOk = yield* encodeMessagesResponse(
          Stream.fromArray<GatewayEvent>([
            { type: "tool-call-start", index: 0, callId: "call_1", name: "fixture_echo" },
            { type: "tool-arguments-delta", index: 0, partialJson: '{"value":"seed"}' },
            { type: "block-end", index: 0 },
            {
              type: "completed",
              stopReason: "tool-calls",
              usage: {
                inputTokens: 13,
                outputTokens: 5,
                cachedInputTokens: 2,
                cacheCreationTokens: 1,
              },
            },
          ]),
          { model: "glm-5.3", messageId: "msg_json_1" },
        );

        expect(jsonOk).toEqual({
          id: "msg_json_1",
          type: "message",
          role: "assistant",
          model: "glm-5.3",
          content: [
            { type: "tool_use", id: "call_1", name: "fixture_echo", input: { value: "seed" } },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 1,
          },
        });

        // Mid-stream failure after partial tool call must emit error and never message_stop or content_block_stop.
        const sseAfterPartialTool = yield* Stream.runCollect(
          encodeMessagesStream(
            Stream.fromArray<GatewayEvent>([
              { type: "tool-call-start", index: 0, callId: "call_partial", name: "fixture_echo" },
              { type: "tool-arguments-delta", index: 0, partialJson: '{"value":' },
              { type: "failed", failure: { code: "upstream-unavailable" } },
            ]),
            { model: "glm-5.3", messageId: "msg_err_1" },
          ),
        );
        const parsedFrames = parseSseFrames(sseAfterPartialTool);
        expect(parsedFrames.map((f) => f.event)).toEqual([
          "message_start",
          "content_block_start",
          "content_block_delta",
          "error",
        ]);
        expect(parsedFrames.at(-1)?.data).toEqual(
          formatMessagesError({ code: "upstream-unavailable" }).body,
        );

        // Truncated event stream with no terminal event emits error and never message_stop.
        const sseTruncated = yield* Stream.runCollect(
          encodeMessagesStream(Stream.fromArray<GatewayEvent>([{ type: "text-start", index: 0 }]), {
            model: "glm-5.3",
            messageId: "msg_trunc_1",
          }),
        );
        expect(parseSseFrames(sseTruncated).map((f) => f.event)).toEqual([
          "message_start",
          "content_block_start",
          "error",
        ]);

        // Rate-limit formatting preserves status 429 and validated retry-after.
        const formatted429 = formatMessagesError({ code: "rate-limited", retryAfterSeconds: 30 });
        expect(formatted429.status).toBe(429);
        expect(formatted429.headers["retry-after"]).toBe("30");
        expect(formatted429.body.error.type).toBe("rate_limit_error");
      }),
  );

  it.effect("rejects inconsistent Messages usage and preserves the native zero placeholders", () =>
    Effect.gen(function* () {
      const invalidSplitSse = yield* Stream.runCollect(
        encodeMessagesStream(
          Stream.fromArray<GatewayEvent>([
            { type: "text-start", index: 0 },
            { type: "text-delta", index: 0, text: "hi" },
            { type: "block-end", index: 0 },
            {
              type: "completed",
              stopReason: "end-turn",
              usage: {
                inputTokens: 10,
                outputTokens: 5,
                cachedInputTokens: 7,
                cacheCreationTokens: 4,
              },
            },
          ]),
          { model: "glm-5.3", messageId: "msg_bad_cache" },
        ),
      );
      expect(parseSseFrames(invalidSplitSse).at(-1)?.event).toBe("error");

      const invalidReasoningJson = yield* encodeMessagesResponse(
        Stream.fromArray<GatewayEvent>([
          {
            type: "completed",
            stopReason: "end-turn",
            usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 6 },
          },
        ]),
        { model: "glm-5.3-flash", messageId: "msg_bad_reasoning" },
      ).pipe(Effect.result);
      expect(invalidReasoningJson).toEqual(Result.fail({ code: "invalid-upstream-response" }));

      for (const [usage, expected] of [
        [undefined, { input_tokens: 0, output_tokens: 0 }],
        [{ outputTokens: 4 }, { input_tokens: 0, output_tokens: 4 }],
      ] as const) {
        const exchange = Stream.fromArray<GatewayEvent>([
          { type: "text-start", index: 0 },
          { type: "text-delta", index: 0, text: "ok" },
          { type: "block-end", index: 0 },
          {
            type: "completed",
            stopReason: "end-turn",
            ...(usage === undefined ? {} : { usage }),
          },
        ]);
        const options = { model: "glm-5.3", messageId: "msg_no_usage" } as const;
        const frames = parseSseFrames(
          yield* Stream.runCollect(encodeMessagesStream(exchange, options)),
        );
        expect(frames.at(-2)?.data).toEqual({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: expected,
        });
        expect((yield* encodeMessagesResponse(exchange, options)).usage).toEqual(expected);
      }
    }),
  );

  it.effect(
    "handles non-streaming JSON mode and pre-stream 429 errors through executeMessagesExchange",
    () =>
      Effect.gen(function* () {
        const okResult = yield* executeMessagesExchange({
          vendor: "kimi",
          path: "/v1/messages",
          body: {
            model: "kimi-k3.1-pro",
            max_tokens: 64,
            stream: false,
            messages: [{ role: "user", content: "hi" }],
          },
          apiKey: FIXTURE_KEY,
          messageId: "msg_kimi_json",
          upstream: (routeId) => {
            expect(routeId).toBe("kimi-k3.1-pro");
            return Effect.succeed(
              Stream.fromArray<GatewayEvent>([
                { type: "text-start", index: 0 },
                { type: "text-delta", index: 0, text: "Hello from Kimi" },
                { type: "block-end", index: 0 },
                {
                  type: "completed",
                  stopReason: "end-turn",
                  usage: { inputTokens: 8, outputTokens: 3 },
                },
              ]),
            );
          },
        });
        expect(okResult).toEqual({
          kind: "json",
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: {
            id: "msg_kimi_json",
            type: "message",
            role: "assistant",
            model: "kimi-k3.1-pro",
            content: [{ type: "text", text: "Hello from Kimi" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 8, output_tokens: 3 },
          },
        });

        const rateLimited = yield* executeMessagesExchange({
          vendor: "kimi",
          path: "/v1/messages?beta=true",
          body: {
            model: "kimi-k3.1-pro",
            max_tokens: 64,
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          },
          apiKey: FIXTURE_KEY,
          upstream: () => Effect.fail({ code: "rate-limited", retryAfterSeconds: 12 }),
        });
        expect(rateLimited).toEqual({
          kind: "error",
          status: 429,
          headers: { "content-type": "application/json; charset=utf-8", "retry-after": "12" },
          body: {
            type: "error",
            error: { type: "rate_limit_error", message: "Upstream rate limit reached." },
          },
        });

        const badPath = yield* executeMessagesExchange({
          vendor: "kimi",
          path: "/v1/messages/count_tokens",
          body: {
            model: "kimi-k3.1-pro",
            max_tokens: 64,
            messages: [{ role: "user", content: "hi" }],
          },
          apiKey: FIXTURE_KEY,
          upstream: () => Effect.fail({ code: "upstream-unavailable" }),
        });
        expect(badPath.kind === "error" && badPath.status).toBe(404);
      }).pipe(Effect.scoped),
  );

  it.live(
    "streams a full fixture-proven two-turn Messages exchange through both Messages and Chat Completions upstreams",
    () =>
      Effect.gen(function* () {
        let messagesRound = 0;
        let chatRound = 0;
        const origin = yield* startHttpStub(async (req, res) => {
          if (req.url === "/api/anthropic/v1/messages") {
            const exchange = messagesFixture.exchanges[messagesRound++];
            if (!exchange) {
              res.writeHead(500).end();
              return;
            }
            expect(decodeJsonValue(await NodeStreamConsumers.text(req))).toEqual(exchange.body);
            res.writeHead(200, { "content-type": "text/event-stream" });
            for (const payload of exchange.events) {
              res.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
            }
            res.end();
            return;
          }
          if (req.url === "/api/coding/paas/v4/chat/completions") {
            const exchange = chatFixture.exchanges[chatRound++];
            if (!exchange) {
              res.writeHead(500).end();
              return;
            }
            expect(decodeJsonValue(await NodeStreamConsumers.text(req))).toEqual(exchange.body);
            res.writeHead(200, { "content-type": "text/event-stream" });
            for (const payload of exchange.events) {
              const data = typeof payload === "string" ? payload : JSON.stringify(payload);
              res.write(`data: ${data}\n\n`);
            }
            res.end();
            return;
          }
          res.writeHead(404).end();
        });

        const runSse = (body: unknown, upstream: GatewayUpstream, messageId: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const result: MessagesExchangeResult = yield* executeMessagesExchange({
                vendor: "glm",
                path: "/v1/messages?beta=true",
                body,
                apiKey: FIXTURE_KEY,
                upstream,
                messageId,
              });
              expect(result.kind).toBe("sse");
              if (result.kind !== "sse") throw new Error("Expected SSE result");
              const chunks = yield* Stream.runCollect(result.stream);
              return parseSseFrames(chunks);
            }),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        // 1. Same-wire Messages -> GLM-5.3 Messages upstream
        const msgRound1 = yield* runSse(
          messagesFixture.exchanges[0]!.body,
          callUpstreamMessages,
          "msg_same_1",
        );
        const msgRound2 = yield* runSse(
          messagesFixture.exchanges[1]!.body,
          callUpstreamMessages,
          "msg_same_2",
        );
        expect(msgRound1.map((f) => f.event)).toEqual([
          "message_start",
          "content_block_start",
          "content_block_delta",
          "content_block_delta",
          "content_block_stop",
          "message_delta",
          "message_stop",
        ]);
        expect(msgRound1.at(-2)?.data).toEqual({
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 1,
          },
        });
        expect(msgRound2.at(-2)?.data).toEqual({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: {
            input_tokens: 14,
            output_tokens: 4,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 1,
          },
        });

        // 2. Cross-wire Messages -> GLM-5.3 Flash Chat Completions upstream
        const flashBody1 = { ...messagesFixture.exchanges[0]!.body, model: "glm-5.3-flash" };
        const flashBody2 = { ...messagesFixture.exchanges[1]!.body, model: "glm-5.3-flash" };
        const chatRound1 = yield* runSse(flashBody1, callUpstreamChatCompletions, "msg_cross_1");
        const chatRound2 = yield* runSse(flashBody2, callUpstreamChatCompletions, "msg_cross_2");

        expect(chatRound1.map((f) => f.event)).toEqual([
          "message_start",
          "content_block_start",
          "content_block_delta",
          "content_block_delta",
          "content_block_stop",
          "message_delta",
          "message_stop",
        ]);
        expect(chatRound1.at(-2)?.data).toEqual({
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: {
            input_tokens: 11,
            output_tokens: 5,
            cache_read_input_tokens: 2,
          },
        });
        expect(chatRound2.at(-2)?.data).toEqual({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: {
            input_tokens: 15,
            output_tokens: 4,
            cache_read_input_tokens: 2,
          },
        });
        expect(chatRound2[2]?.data).toEqual({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Fixture result is 42." },
        });
      }),
  );

  it.live(
    "blocks reflected credentials in non-streaming JSON responses including escaped JSON",
    () =>
      Effect.gen(function* () {
        const syntheticSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 20)}`;
        const syntheticKey = Redacted.make(syntheticSecret);
        const escapedFirstChar = `\\u${syntheticSecret.charCodeAt(0).toString(16).padStart(4, "0")}${syntheticSecret.slice(1)}`;

        let callNum = 0;
        const origin = yield* startHttpStub((_req, res) => {
          callNum += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          const payloads =
            callNum === 1
              ? [
                  {
                    type: "message_start",
                    message: {
                      id: "m1",
                      type: "message",
                      role: "assistant",
                      content: [],
                      usage: {},
                    },
                  },
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: syntheticSecret.slice(0, 8) },
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: syntheticSecret.slice(8) },
                  },
                  { type: "content_block_stop", index: 0 },
                  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
                  { type: "message_stop" },
                ]
              : [
                  {
                    type: "message_start",
                    message: {
                      id: "m2",
                      type: "message",
                      role: "assistant",
                      content: [],
                      usage: {},
                    },
                  },
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                      type: "tool_use",
                      id: "call_1",
                      name: "fixture_echo",
                      input: {},
                    },
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                      type: "input_json_delta",
                      partial_json: `{"value":"${escapedFirstChar}"}`,
                    },
                  },
                  { type: "content_block_stop", index: 0 },
                  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
                  { type: "message_stop" },
                ];
          for (const payload of payloads) {
            res.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
          }
          res.end();
        });

        for (let i = 0; i < 2; i++) {
          const result = yield* Effect.scoped(
            executeMessagesExchange({
              vendor: "glm",
              path: "/v1/messages",
              body: {
                model: "glm-5.3",
                max_tokens: 64,
                stream: false,
                messages: [{ role: "user", content: "hi" }],
              },
              apiKey: syntheticKey,
              upstream: callUpstreamMessages,
            }),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

          expect(result.kind).toBe("error");
          expect(result.status).toBe(502);
          expect(JSON.stringify(result).includes(syntheticSecret)).toBe(false);
        }
      }),
  );

  it.live(
    "blocks decoded reflected credentials in tool arguments across both wire families, streaming and non-streaming",
    () =>
      Effect.gen(function* () {
        const genHex = () => SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24);
        const encodeUnicodeEscapes = (value: string) =>
          [...value].map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

        const baseSecret = genHex();
        const punctuatedSecret = `${genHex().slice(0, 12)}"\\${genHex().slice(0, 12)}`;

        const cases: readonly {
          readonly label: string;
          readonly credential: string;
          readonly argsJson: string;
        }[] = [
          {
            label: "literal",
            credential: baseSecret,
            argsJson: JSON.stringify({ value: baseSecret }),
          },
          {
            label: "nested-json-string",
            credential: baseSecret,
            argsJson: JSON.stringify({ encoded: JSON.stringify({ value: baseSecret }) }),
          },
          {
            label: "json-escapes",
            credential: baseSecret,
            argsJson: `{"value":"${encodeUnicodeEscapes(baseSecret)}"}`,
          },
          {
            label: "mixed-json-escapes",
            credential: baseSecret,
            argsJson: `{"value":"${baseSecret.slice(0, 8)}${encodeUnicodeEscapes(baseSecret.slice(8, 16))}${baseSecret.slice(16)}"}`,
          },
          {
            label: "ordinary-json-punctuation",
            credential: punctuatedSecret,
            argsJson: JSON.stringify({ value: punctuatedSecret }),
          },
          {
            label: "nested-in-array",
            credential: punctuatedSecret,
            argsJson: JSON.stringify({ items: ["safe", [punctuatedSecret]] }),
          },
          {
            label: "object-key",
            credential: punctuatedSecret,
            argsJson: JSON.stringify({ [punctuatedSecret]: "ok" }),
          },
          {
            label: "escaped-object-key",
            credential: baseSecret,
            argsJson: `{"${encodeUnicodeEscapes(baseSecret)}":"ok"}`,
          },
        ];

        const makePayloads = (wire: "messages" | "chat", argsJson: string) => {
          const chunks = argsJson.match(/[\s\S]{1,17}/gu) ?? [argsJson];
          if (wire === "messages") {
            return [
              {
                type: "message_start",
                message: {
                  id: "m_dec",
                  type: "message",
                  role: "assistant",
                  content: [],
                  usage: {},
                },
              },
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
              },
              ...chunks.map((partial_json) => ({
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json },
              })),
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ];
          }
          return [
            {
              id: "c_dec",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "fixture_echo", arguments: chunks[0] ?? "" },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            ...chunks.slice(1).map((args) => ({
              id: "c_dec",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: { tool_calls: [{ index: 0, function: { arguments: args } }] },
                  finish_reason: null,
                },
              ],
            })),
            {
              id: "c_dec",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            },
            "[DONE]",
          ];
        };

        let nextSpec: { readonly wire: "messages" | "chat"; readonly argsJson: string } = {
          wire: "messages",
          argsJson: "{}",
        };
        const origin = yield* startHttpStub((_req, res) => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const payloads = makePayloads(nextSpec.wire, nextSpec.argsJson);
          for (const payload of payloads) {
            if (nextSpec.wire === "messages" && typeof payload !== "string" && "type" in payload) {
              res.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
            } else {
              const data = typeof payload === "string" ? payload : JSON.stringify(payload);
              res.write(`data: ${data}\n\n`);
            }
          }
          res.end();
        });

        const expectedErrorBody = formatMessagesError({
          code: "invalid-upstream-response",
        }).body;

        for (const wire of ["messages", "chat"] as const) {
          const model = wire === "messages" ? "glm-5.3" : "glm-5.3-flash";
          const upstream = wire === "messages" ? callUpstreamMessages : callUpstreamChatCompletions;

          for (const testCase of cases) {
            for (const stream of [true, false] as const) {
              nextSpec = { wire, argsJson: testCase.argsJson };
              const tag = `${wire}:${testCase.label}:stream=${String(stream)}`;
              if (stream) {
                const frames = yield* Effect.scoped(
                  Effect.gen(function* () {
                    const res = yield* executeMessagesExchange({
                      vendor: "glm",
                      path: "/v1/messages",
                      body: {
                        model,
                        max_tokens: 64,
                        stream: true,
                        messages: [{ role: "user", content: "hi" }],
                      },
                      apiKey: Redacted.make(testCase.credential),
                      upstream,
                    });
                    expect(res.kind, tag).toBe("sse");
                    if (res.kind !== "sse") throw new Error("Expected SSE");
                    return parseSseFrames(yield* Stream.runCollect(res.stream));
                  }),
                ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

                expect(frames.at(-1)?.event, tag).toBe("error");
                expect(frames.at(-1)?.data, tag).toEqual(expectedErrorBody);
                expect(
                  frames.some((f) => f.event === "content_block_stop"),
                  tag,
                ).toBe(false);
                expect(
                  frames.some((f) => f.event === "message_stop"),
                  tag,
                ).toBe(false);
              } else {
                const res = yield* Effect.scoped(
                  executeMessagesExchange({
                    vendor: "glm",
                    path: "/v1/messages",
                    body: {
                      model,
                      max_tokens: 64,
                      stream: false,
                      messages: [{ role: "user", content: "hi" }],
                    },
                    apiKey: Redacted.make(testCase.credential),
                    upstream,
                  }),
                ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

                expect(res.kind, tag).toBe("error");
                expect(res.status, tag).toBe(502);
                if (res.kind === "error") {
                  expect(res.body, tag).toEqual(expectedErrorBody);
                }
                expect(JSON.stringify(res).includes(testCase.credential), tag).toBe(false);
              }
            }
          }
        }

        // Non-streaming frontend check walks parsed strings directly even if an upstream missed it.
        for (const [label, argsJson] of [
          ["direct-punctuation", JSON.stringify({ value: punctuatedSecret })],
          ["direct-array", JSON.stringify({ items: [[punctuatedSecret]] })],
          ["direct-key", JSON.stringify({ [punctuatedSecret]: 1 })],
        ] as const) {
          const directRes = yield* Effect.scoped(
            executeMessagesExchange({
              vendor: "glm",
              path: "/v1/messages",
              body: {
                model: "glm-5.3",
                max_tokens: 64,
                stream: false,
                messages: [{ role: "user", content: "hi" }],
              },
              apiKey: Redacted.make(punctuatedSecret),
              upstream: () =>
                Effect.succeed(
                  Stream.fromArray<GatewayEvent>([
                    { type: "tool-call-start", index: 0, callId: "call_1", name: "fixture_echo" },
                    { type: "tool-arguments-delta", index: 0, partialJson: argsJson },
                    { type: "block-end", index: 0 },
                    { type: "completed", stopReason: "tool-calls" },
                  ]),
                ),
            }),
          );
          expect(directRes.kind, label).toBe("error");
          expect(directRes.status, label).toBe(502);
        }
      }),
  );

  it.live(
    "never emits content_block_stop or message_stop when streaming tool calls are incomplete",
    () =>
      Effect.gen(function* () {
        let chatCall = 0;
        const origin = yield* startHttpStub((req, res) => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (req.url === "/api/anthropic/v1/messages") {
            const payloads = [
              {
                type: "message_start",
                message: {
                  id: "m_bad",
                  type: "message",
                  role: "assistant",
                  content: [],
                  usage: {},
                },
              },
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: '{"value":' },
              },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ];
            for (const p of payloads) {
              res.write(`event: ${p.type}\ndata: ${JSON.stringify(p)}\n\n`);
            }
            res.end();
            return;
          }
          chatCall += 1;
          const chatPayloads =
            chatCall === 1
              ? [
                  {
                    id: "c1",
                    object: "chat.completion.chunk",
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              id: "call_1",
                              type: "function",
                              function: { name: "fixture_echo", arguments: '{"value":' },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  },
                  {
                    id: "c1",
                    object: "chat.completion.chunk",
                    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                  },
                  "[DONE]",
                ]
              : [
                  {
                    id: "c2",
                    object: "chat.completion.chunk",
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              id: "call_1",
                              type: "function",
                              function: { name: "fixture_echo", arguments: '{"value":"ok"}' },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  },
                  {
                    id: "c2",
                    object: "chat.completion.chunk",
                    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                  },
                ];
          for (const p of chatPayloads) {
            const data = typeof p === "string" ? p : JSON.stringify(p);
            res.write(`data: ${data}\n\n`);
          }
          res.end();
        });

        for (const [model, upstream] of [
          ["glm-5.3", callUpstreamMessages],
          ["glm-5.3-flash", callUpstreamChatCompletions],
          ["glm-5.3-flash", callUpstreamChatCompletions],
        ] as const) {
          const result = yield* Effect.scoped(
            Effect.gen(function* () {
              const res = yield* executeMessagesExchange({
                vendor: "glm",
                path: "/v1/messages?beta=true",
                body: {
                  model,
                  max_tokens: 64,
                  stream: true,
                  messages: [{ role: "user", content: "hi" }],
                },
                apiKey: FIXTURE_KEY,
                upstream,
              });
              expect(res.kind).toBe("sse");
              if (res.kind !== "sse") throw new Error("Expected SSE");
              return parseSseFrames(yield* Stream.runCollect(res.stream));
            }),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

          expect(result.some((f) => f.event === "content_block_stop")).toBe(false);
          expect(result.some((f) => f.event === "message_stop")).toBe(false);
          expect(result.at(-1)?.event).toBe("error");
        }
      }),
  );

  it.live(
    "serializes interleaved two-tool Chat deltas as sequential Messages blocks and builds final content",
    () =>
      Effect.gen(function* () {
        const origin = yield* startHttpStub((_req, res) => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const payload of chatInterleavedToolsFixture.events) {
            const data = typeof payload === "string" ? payload : JSON.stringify(payload);
            res.write(`data: ${data}\n\n`);
          }
          res.end();
        });

        const sseResult = yield* Effect.scoped(
          Effect.gen(function* () {
            const res = yield* executeMessagesExchange({
              vendor: "glm",
              path: "/v1/messages?beta=true",
              body: {
                model: "glm-5.3-flash",
                max_tokens: 64,
                stream: true,
                messages: [{ role: "user", content: "run two tools" }],
              },
              apiKey: FIXTURE_KEY,
              upstream: callUpstreamChatCompletions,
              messageId: "msg_interleaved_sse",
            });
            expect(res.kind).toBe("sse");
            if (res.kind !== "sse") throw new Error("Expected SSE");
            return parseSseFrames(yield* Stream.runCollect(res.stream));
          }),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        // Blocks must be strictly sequential: block 0 starts, streams, and stops before block 1 starts.
        expect(
          sseResult.map((f) => {
            const d = f.data as Record<string, unknown>;
            return "index" in d ? `${f.event}:${String(d.index)}` : f.event;
          }),
        ).toEqual([
          "message_start",
          "content_block_start:0",
          "content_block_delta:0",
          "content_block_delta:0",
          "content_block_stop:0",
          "content_block_start:1",
          "content_block_delta:1",
          "content_block_delta:1",
          "content_block_stop:1",
          "message_delta",
          "message_stop",
        ]);

        const jsonResult = yield* Effect.scoped(
          executeMessagesExchange({
            vendor: "glm",
            path: "/v1/messages",
            body: {
              model: "glm-5.3-flash",
              max_tokens: 64,
              stream: false,
              messages: [{ role: "user", content: "run two tools" }],
            },
            apiKey: FIXTURE_KEY,
            upstream: callUpstreamChatCompletions,
            messageId: "msg_interleaved_json",
          }),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(jsonResult.kind).toBe("json");
        if (jsonResult.kind === "json") {
          expect(jsonResult.body.content).toEqual([
            { type: "tool_use", id: "call_a", name: "fixture_echo", input: { value: "first" } },
            { type: "tool_use", id: "call_b", name: "fixture_echo", input: { value: "second" } },
          ]);
        }

        // Later-block buffering is bounded and fails cleanly when exceeded.
        const overBufferFrames = parseSseFrames(
          yield* Stream.runCollect(
            encodeMessagesStream(
              Stream.fromArray<GatewayEvent>([
                { type: "tool-call-start", index: 0, callId: "call_a", name: "fixture_echo" },
                { type: "tool-call-start", index: 1, callId: "call_b", name: "fixture_echo" },
                { type: "tool-arguments-delta", index: 1, partialJson: "x".repeat(128) },
                { type: "block-end", index: 0 },
                { type: "block-end", index: 1 },
                { type: "completed", stopReason: "tool-calls" },
              ]),
              { model: "glm-5.3-flash", messageId: "msg_overbuf", maxBufferedBytes: 64 },
            ),
          ),
        );
        expect(overBufferFrames.at(-1)?.event).toBe("error");
        expect(overBufferFrames.some((f) => f.event === "content_block_stop")).toBe(false);
        expect(overBufferFrames.some((f) => f.event === "message_stop")).toBe(false);
      }),
  );

  it.live("returns a typed 401 error without defect when the stored credential is malformed", () =>
    Effect.gen(function* () {
      let stubReached = false;
      const origin = yield* startHttpStub((_req, res) => {
        stubReached = true;
        res.writeHead(200, { "content-type": "text/event-stream" }).end();
      });

      const malformedSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 16)}\nline2`;
      const result = yield* Effect.scoped(
        executeMessagesExchange({
          vendor: "glm",
          path: "/v1/messages",
          body: {
            model: "glm-5.3",
            max_tokens: 64,
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          },
          apiKey: Redacted.make(malformedSecret),
          upstream: callUpstreamMessages,
        }),
      ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

      expect(stubReached).toBe(false);
      expect(result).toEqual({
        kind: "error",
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          type: "error",
          error: { type: "authentication_error", message: "Upstream authentication failed." },
        },
      });
      expect(JSON.stringify(result).includes(malformedSecret.slice(0, 8))).toBe(false);
    }),
  );

  it.live(
    "forwards ordinary fragments identically on Messages and Chat and splits only at live credential prefix boundaries",
    () =>
      Effect.gen(function* () {
        const suffix = SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 23);
        const nonPrefixKey = Redacted.make(`a${suffix}`);
        const ePrefixKey = Redacted.make(`e${suffix}`);

        const ordinaryParts = ["ordinary ", "text ", "🙂", " here"];
        const mismatchParts = ["ordinary ", " here", "!"];

        let nextSpec: { readonly wire: "messages" | "chat"; readonly parts: readonly string[] } = {
          wire: "messages",
          parts: ordinaryParts,
        };

        const origin = yield* startHttpStub((_req, res) => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (nextSpec.wire === "messages") {
            const payloads = [
              {
                type: "message_start",
                message: {
                  id: "m_frag",
                  type: "message",
                  role: "assistant",
                  content: [],
                  usage: {},
                },
              },
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              ...nextSpec.parts.map((text) => ({
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text },
              })),
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
              { type: "message_stop" },
            ];
            for (const payload of payloads) {
              res.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
            }
          } else {
            const payloads = [
              ...nextSpec.parts.map((content) => ({
                id: "c_frag",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: { content }, finish_reason: null }],
              })),
              {
                id: "c_frag",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              },
              "[DONE]",
            ];
            for (const payload of payloads) {
              const data = typeof payload === "string" ? payload : JSON.stringify(payload);
              res.write(`data: ${data}\n\n`);
            }
          }
          res.end();
        });

        const collectTextDeltas = (
          wire: "messages" | "chat",
          apiKey: Redacted.Redacted<string>,
          parts: readonly string[],
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              nextSpec = { wire, parts };
              const res = yield* executeMessagesExchange({
                vendor: "glm",
                path: "/v1/messages",
                body: {
                  model: wire === "messages" ? "glm-5.3" : "glm-5.3-flash",
                  max_tokens: 64,
                  stream: true,
                  messages: [{ role: "user", content: "hi" }],
                },
                apiKey,
                upstream: wire === "messages" ? callUpstreamMessages : callUpstreamChatCompletions,
              });
              expect(res.kind).toBe("sse");
              if (res.kind !== "sse") throw new Error("Expected SSE");
              const frames = parseSseFrames(yield* Stream.runCollect(res.stream));
              expect(frames.at(-1)?.event).toBe("message_stop");
              return frames
                .filter((f) => f.event === "content_block_delta")
                .map((f) => (f.data as { readonly delta: { readonly text: string } }).delta.text);
            }),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        for (const wire of ["messages", "chat"] as const) {
          expect(
            yield* collectTextDeltas(wire, nonPrefixKey, ordinaryParts),
            `${wire}:exact`,
          ).toEqual(ordinaryParts);
          expect(
            yield* collectTextDeltas(wire, ePrefixKey, ordinaryParts),
            `${wire}:trailing-prefix-flush`,
          ).toEqual(["ordinary ", "text ", "🙂", " her", "e"]);
          expect(
            yield* collectTextDeltas(wire, ePrefixKey, mismatchParts),
            `${wire}:midstream-mismatch-release`,
          ).toEqual(["ordinary ", " her", "e!"]);
        }
      }),
  );
});
