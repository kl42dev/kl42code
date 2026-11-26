import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The stub uses a direct loopback connection without an ambient proxy agent.
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";

import { findGatewayRouteById } from "./catalog.ts";
import type { GatewayEvent, GatewayFailure, GatewayUpstream } from "./exchange.ts";
import terminalFixture from "./fixtures/responses-terminal.json" with { type: "json" };
import responses from "./fixtures/responses.json" with { type: "json" };
import { decodeResponsesRequest, encodeResponsesError, openResponses } from "./responses.ts";
import { GatewayUpstreamTestLoopbackOrigin } from "./upstreamHttp.ts";

const [firstRound, secondRound] = responses.exchanges;
if (!firstRound || !secondRound) throw new Error("Expected two Responses exchanges");
const requestBody = firstRound.body;
const [prompt, call, result] = secondRound.body.input;
if (!prompt || !call || !result) throw new Error("Expected the tool round trip");

it("translates the pinned Responses history, tool definition and call linkage", () => {
  const decoded = Result.getOrThrow(decodeResponsesRequest(secondRound.body, "glm"));
  expect(decoded.route).toMatchObject({ id: "glm-5.3", wire: "messages" });
  expect(decoded.stream).toBe(true);
  expect(decoded.request).toEqual({
    input: [
      { role: "user", content: [{ type: "text", text: "Request a fixture value." }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            callId: "call_fixture",
            name: "fixture_echo",
            argumentsJson: '{"value":"seed"}',
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool-result", callId: "call_fixture", text: "fixture-result-42" }],
      },
    ],
    tools: [
      {
        name: "fixture_echo",
        description: "Return a fixture value.",
        inputSchema: requestBody.tools[0]?.parameters,
        strict: false,
      },
    ],
    parallelToolCalls: false,
    maxOutputTokens: 128,
  });
});

it("preserves text roles, content order, and parallel calls and results", () => {
  const decoded = Result.getOrThrow(
    decodeResponsesRequest(
      {
        ...requestBody,
        instructions: "Fixture instructions.",
        tool_choice: { type: "function", name: "fixture_echo" },
        parallel_tool_calls: true,
        input: [
          { type: "message", role: "developer", content: "Fixture developer text." },
          prompt,
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Fixture preface.", annotations: [] }],
          },
          call,
          { ...call, id: "fc_fixture_two", call_id: "call_fixture_two", arguments: "{}" },
          { ...result, call_id: "call_fixture_two", output: "second result" },
          result,
        ],
      },
      "glm",
    ),
  );
  expect(decoded.request.toolChoice).toEqual({ name: "fixture_echo" });
  expect(decoded.request.parallelToolCalls).toBe(true);
  expect(decoded.request.input).toEqual([
    { role: "system", content: [{ type: "text", text: "Fixture instructions." }] },
    { role: "developer", content: [{ type: "text", text: "Fixture developer text." }] },
    { role: "user", content: [{ type: "text", text: "Request a fixture value." }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Fixture preface." },
        {
          type: "tool-call",
          callId: "call_fixture",
          name: "fixture_echo",
          argumentsJson: '{"value":"seed"}',
        },
        {
          type: "tool-call",
          callId: "call_fixture_two",
          name: "fixture_echo",
          argumentsJson: "{}",
        },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool-result", callId: "call_fixture_two", text: "second result" },
        { type: "tool-result", callId: "call_fixture", text: "fixture-result-42" },
      ],
    },
  ]);
});

const { reasoning, include, prompt_cache_key, client_metadata, ...nativeTextBody } =
  responses.nativeRequests.text;

it.each([
  ["disabled reasoning", { reasoning }],
  ["the empty reasoning projection for disabled reasoning", { reasoning, include }],
  ["a prompt cache hint", { prompt_cache_key }],
  ["Codex request metadata", { client_metadata }],
  ["the captured native request", responses.nativeRequests.text],
])("drops %s without changing the translated request", (_name, overrides) => {
  const expected = Result.getOrThrow(decodeResponsesRequest(nativeTextBody, "glm"));
  expect(decodeResponsesRequest({ ...nativeTextBody, ...overrides }, "glm")).toEqual(
    Result.succeed(expected),
  );
});

it("translates the capture's tool result and resumed assistant history", () => {
  const { text, toolHistory, resumedHistory } = responses.nativeRequests;
  const toolRound = Result.getOrThrow(
    decodeResponsesRequest({ ...text, input: [...text.input, ...toolHistory] }, "glm"),
  );
  expect(toolRound.request.input.slice(-2)).toEqual([
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          callId: "call_fixture",
          name: "exec_command",
          argumentsJson: '{"cmd":"printf fixture-result-42"}',
        },
      ],
    },
    {
      role: "user",
      content: [{ type: "tool-result", callId: "call_fixture", text: "fixture-result-42" }],
    },
  ]);
  const resumed = Result.getOrThrow(
    decodeResponsesRequest({ ...text, input: [...text.input, ...resumedHistory] }, "glm"),
  );
  expect(resumed.request.input.slice(-2)).toEqual([
    { role: "assistant", content: [{ type: "text", text: "Fixture result is 42." }] },
    { role: "user", content: [{ type: "text", text: "<fixture prompt>" }] },
  ]);
});

it.each([
  ["stored responses", { store: true }],
  ["response ID lookup", { previous_response_id: "resp_fixture_1" }],
  ["background execution", { background: true }],
  ["reasoning controls", { reasoning: { effort: "high" } }],
  ["reasoning projections", { include: ["reasoning.encrypted_content"] }],
  ["reasoning summaries", { reasoning: { effort: "none", summary: "auto" } }],
  ["another projection", { reasoning, include: ["message.input_image.image_url"] }],
  ["service tier", { service_tier: "priority" }],
  ["prompt cache retention", { prompt_cache_retention: "24h" }],
  ["malformed cache hint", { prompt_cache_key: 42 }],
  ["an unknown client metadata field", { client_metadata: { arbitrary: "fixture" } }],
  ["malformed client metadata", { client_metadata: { session_id: {} } }],
  ["requested output schema", { text: { format: { type: "json_schema" } } }],
  ["a user-specified upstream", { base_url: "http://127.0.0.1:1" }],
  ["a hosted tool", { tools: [{ type: "web_search" }] }],
  ["an unknown function field", { tools: [{ ...requestBody.tools[0], cache_control: {} }] }],
  [
    "an image URL",
    { input: [{ ...prompt, content: [{ type: "input_image", image_url: "fixture" }] }] },
  ],
  ["a file reference", { input: [{ type: "item_reference", id: "file_fixture" }] }],
  ["an opaque continuation", { input: [{ type: "reasoning", encrypted_content: "fixture" }] }],
  [
    "binary tool output",
    { input: [prompt, call, { ...result, output: [{ type: "input_file" }] }] },
  ],
  ["an unfinished call in history", { input: [prompt, { ...call, status: "incomplete" }, result] }],
  ["an excessively large output limit", { max_output_tokens: 131_073 }],
] as const)("rejects %s", (_name, overrides) => {
  expect(Result.isFailure(decodeResponsesRequest({ ...requestBody, ...overrides }, "glm"))).toBe(
    true,
  );
});

it.each([
  ["a missing call", [prompt, result]],
  ["a missing result", [prompt, call]],
  ["a result for a different ID", [prompt, call, { ...result, call_id: "call_other" }]],
  ["a repeated call ID", [prompt, call, call, result]],
  ["a repeated result", [prompt, call, result, result]],
  ["a reordered turn", [prompt, call, prompt, result]],
  ["truncated arguments", [prompt, { ...call, arguments: '{"value":' }, result]],
  ["non-object arguments", [prompt, { ...call, arguments: "[]" }, result]],
] as const)("rejects %s without consulting response state", (_name, input) => {
  expect(decodeResponsesRequest({ ...requestBody, input }, "glm")).toEqual(
    Result.fail({ code: "invalid-input" }),
  );
});

it("accepts the selected route's limit and rejects unknown, cross-preset and malformed limits", () => {
  expect(
    Result.getOrThrow(decodeResponsesRequest({ ...requestBody, max_output_tokens: 131_072 }, "glm"))
      .request.maxOutputTokens,
  ).toBe(131_072);
  for (const model of ["kimi-k3.1-pro", "GLM-5.3", "glm", "glm-5.3 "]) {
    expect(decodeResponsesRequest({ ...requestBody, model }, "glm")).toEqual(
      Result.fail({ code: "route-unavailable" }),
    );
  }
  for (const max_output_tokens of [0, -1, 1.5, "128", Infinity]) {
    expect(decodeResponsesRequest({ ...requestBody, max_output_tokens }, "glm")).toEqual(
      Result.fail({ code: "invalid-input" }),
    );
  }
});

it("requires unique function names and only permits choosing a defined function", () => {
  for (const overrides of [
    { tools: [...requestBody.tools, ...requestBody.tools] },
    { tool_choice: { type: "function", name: "unknown_function" } },
    { tools: [], tool_choice: "required" },
  ]) {
    expect(decodeResponsesRequest({ ...requestBody, ...overrides }, "glm")).toEqual(
      Result.fail({ code: "invalid-input" }),
    );
  }
});

const fixtureApiKey = Redacted.make("fixture-only");
const upstreamDetails = "fixture-private-upstream-details";
const fixtureMetadata = { id: "resp_fixture_1", createdAt: 1 } as const;
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const decodeReturnedCall = Schema.decodeUnknownSync(
  Schema.Struct({
    response: Schema.Struct({
      output: Schema.Tuple([
        Schema.Struct({
          type: Schema.Literal("function_call"),
          id: Schema.String,
          call_id: Schema.String,
          name: Schema.String,
          arguments: Schema.String,
          status: Schema.Literal("completed"),
        }),
      ]),
    }),
  }),
);

const StubEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["text-start", "block-end"]), index: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("text-delta"), index: Schema.Number, text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("tool-call-start"),
    index: Schema.Number,
    callId: Schema.String,
    name: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("tool-arguments-delta"),
    index: Schema.Number,
    partialJson: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("completed"),
    stopReason: Schema.Literals(["end-turn", "tool-calls", "max-output-tokens"]),
    usage: Schema.optionalKey(
      Schema.Struct({
        inputTokens: Schema.optionalKey(Schema.Number),
        outputTokens: Schema.optionalKey(Schema.Number),
        cachedInputTokens: Schema.optionalKey(Schema.Number),
        cacheCreationTokens: Schema.optionalKey(Schema.Number),
        reasoningTokens: Schema.optionalKey(Schema.Number),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("completed"),
    stopReason: Schema.Literal("stop-sequence"),
    stopSequence: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    failure: Schema.Struct({
      code: Schema.Literals(["upstream-unavailable", "invalid-upstream-response"]),
      message: Schema.optionalKey(Schema.String),
      header: Schema.optionalKey(Schema.String),
    }),
  }),
]);
const decodeStubEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(StubEvent));

type StubRound =
  | { readonly events: readonly GatewayEvent[]; readonly leaveOpen?: boolean }
  | { readonly status: 429; readonly retryAfter: string };

const startLoopbackStub = Effect.fn("GatewayResponsesFixture.startStub")(function* (
  rounds: readonly StubRound[],
) {
  const received: { path: string | undefined; body: Schema.Json }[] = [];
  const closed = Promise.withResolvers<void>();
  const server = yield* Effect.acquireDisposable(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve, reject) => {
          const listener = NodeHttp.createServer(async (request, response) => {
            const round = rounds[received.length];
            if (
              !round ||
              request.method !== "POST" ||
              request.headers.authorization !== `Bearer ${Redacted.value(fixtureApiKey)}`
            ) {
              response.writeHead(400).end();
              return;
            }
            try {
              const body = decodeJson(await NodeStreamConsumers.text(request));
              received.push({ path: request.url, body });
            } catch {
              response.writeHead(400).end();
              return;
            }
            if ("status" in round) {
              response
                .writeHead(round.status, { "retry-after": round.retryAfter })
                .end(upstreamDetails);
              return;
            }
            if (round.leaveOpen) response.once("close", () => closed.resolve());
            response.writeHead(200, { "content-type": "text/event-stream" });
            for (const event of round.events) {
              response.write(`data: ${JSON.stringify(event)}\n\n`);
            }
            if (!round.leaveOpen) response.end();
          });
          listener.once("error", reject);
          listener.listen(0, "127.0.0.1", () => {
            listener.off("error", reject);
            resolve(listener);
          });
        }),
    ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture port unavailable");
  const origin = `http://127.0.0.1:${address.port}`;

  const unavailable = { code: "upstream-unavailable" } as const;
  const upstream: GatewayUpstream = Effect.fn("GatewayResponsesFixture.upstream")(
    function* (routeId, apiKey, request) {
      const loopback = yield* GatewayUpstreamTestLoopbackOrigin;
      const route = findGatewayRouteById(routeId);
      if (loopback !== origin || Result.isFailure(route)) return yield* Effect.fail(unavailable);
      const destination = new URL(route.success.path, loopback);
      const response = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: (signal) =>
            new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
              const outgoing = NodeHttp.request(
                destination,
                {
                  method: "POST",
                  headers: { authorization: `Bearer ${Redacted.value(apiKey)}` },
                  agent: false,
                  signal,
                },
                resolve,
              );
              outgoing.once("error", reject);
              outgoing.end(JSON.stringify(request));
            }),
          catch: () => unavailable,
        }),
        (response) => Effect.sync(() => response.destroy()),
      );
      if (response.statusCode === 429) {
        return yield* Effect.fail({
          code: "rate-limited" as const,
          retryAfterSeconds: Number(response.headers["retry-after"]),
          body: yield* Effect.promise(() => NodeStreamConsumers.text(response)),
        });
      }
      if (response.statusCode !== 200) return yield* Effect.fail(unavailable);
      return Stream.fromAsyncIterable<Uint8Array, GatewayFailure>(response, () => unavailable).pipe(
        Stream.decodeText,
        Stream.pipeThroughChannel(Sse.decode()),
        Stream.mapEffect((event) => decodeStubEvent(event.data)),
        Stream.catch(() =>
          Stream.succeed({
            type: "failed" as const,
            failure: { code: "invalid-upstream-response" as const },
          }),
        ),
      );
    },
  );

  return {
    received,
    closed: closed.promise,
    open: (
      body: unknown,
      metadata: { id: `resp_${string}`; createdAt: number } = fixtureMetadata,
    ) =>
      openResponses(body, { vendor: "glm", apiKey: fixtureApiKey, metadata, upstream }).pipe(
        Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),
      ),
  };
});

const readFrames = Effect.fn("GatewayResponsesFixture.readFrames")(function* (
  body: Stream.Stream<string>,
) {
  const frames = yield* body.pipe(Stream.pipeThroughChannel(Sse.decode()), Stream.runCollect);
  return frames.map((frame) => ({ event: frame.event, data: decodeJson(frame.data) }));
});

const callStart = {
  type: "tool-call-start",
  index: 17,
  callId: "call_fixture",
  name: "fixture_echo",
} as const satisfies GatewayEvent;
const callDelta = {
  type: "tool-arguments-delta",
  index: 17,
  partialJson: '{"value":',
} as const satisfies GatewayEvent;
const callEvents = [
  callStart,
  callDelta,
  { ...callDelta, partialJson: '"seed"}' },
  { type: "block-end", index: 17 },
] as const satisfies readonly GatewayEvent[];
const callStop = {
  type: "completed",
  stopReason: "tool-calls",
  usage: { inputTokens: 13, outputTokens: 5, cachedInputTokens: 2, reasoningTokens: 1 },
} as const satisfies GatewayEvent;

function expectedFrames(exchange: NonNullable<(typeof responses.exchanges)[number]>) {
  return exchange.events.map((event) => ({
    event: event.type,
    data: decodeJson(
      JSON.stringify(event)
        .replaceAll('"fc_fixture"', '"fc_fixture_1_0"')
        .replaceAll('"msg_fixture"', '"msg_fixture_2_0"'),
    ),
  }));
}

it.live("replays both Responses exchanges with the emitted call and observed late usage", () =>
  Effect.gen(function* () {
    const stub = yield* startLoopbackStub([
      { events: [...callEvents, callStop] },
      {
        events: [
          { type: "text-start", index: 3 },
          { type: "text-delta", index: 3, text: "Fixture result is 42." },
          { type: "block-end", index: 3 },
          {
            type: "completed",
            stopReason: "end-turn",
            usage: { inputTokens: 17, outputTokens: 4, cachedInputTokens: 2, reasoningTokens: 1 },
          },
        ],
      },
    ]);
    const first = yield* stub.open(requestBody);
    if (first.kind !== "sse") throw new Error("Expected SSE");
    const firstFrames = yield* readFrames(first.body);
    expect(firstFrames).toEqual(expectedFrames(firstRound));
    const emitted = decodeReturnedCall(firstFrames.at(-1)?.data).response.output[0];

    const second = yield* stub.open(
      { ...secondRound.body, input: [prompt, emitted, { ...result, call_id: emitted.call_id }] },
      { id: "resp_fixture_2", createdAt: 1 },
    );
    if (second.kind !== "sse") throw new Error("Expected SSE");
    expect(yield* readFrames(second.body)).toEqual(expectedFrames(secondRound));
    expect(stub.received).toHaveLength(2);
    expect(stub.received.map(({ path }) => path)).toEqual([
      "/api/anthropic/v1/messages",
      "/api/anthropic/v1/messages",
    ]);
    expect(stub.received[1]?.body).toMatchObject({
      maxOutputTokens: 128,
      input: [
        { role: "user", content: [{ type: "text", text: "Request a fixture value." }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              callId: "call_fixture",
              name: "fixture_echo",
              argumentsJson: '{"value":"seed"}',
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool-result", callId: "call_fixture", text: "fixture-result-42" }],
        },
      ],
    });

    expect(
      yield* Effect.result(stub.open({ ...requestBody, previous_response_id: "resp_fixture_1" })),
    ).toEqual(Result.fail({ code: "unsupported-input" }));
    expect(stub.received).toHaveLength(2);
  }),
);

const parallelStart = { ...callStart, index: 42, callId: "call_fixture_two" };
const parallelEvents = [
  callStart,
  parallelStart,
  callDelta,
  { ...callDelta, index: 42, partialJson: '{"value":"two"}' },
  { type: "block-end", index: 42 },
  { ...callDelta, partialJson: '"seed"}' },
  { type: "block-end", index: 17 },
] as const satisfies readonly GatewayEvent[];

it.live("keeps interleaved function deltas and completion in their original positions", () =>
  Effect.gen(function* () {
    const stub = yield* startLoopbackStub([{ events: [...parallelEvents, callStop] }]);
    const reply = yield* stub.open({
      ...requestBody,
      parallel_tool_calls: true,
      model: "glm-5.3-flash",
    });
    if (reply.kind !== "sse") throw new Error("Expected SSE");
    const frames = yield* readFrames(reply.body);
    expect(stub.received[0]?.path).toBe("/api/coding/paas/v4/chat/completions");
    expect(
      frames.filter((frame) => frame.event === "response.function_call_arguments.delta"),
    ).toMatchObject([
      { data: { output_index: 0, item_id: "fc_fixture_1_0", delta: '{"value":' } },
      { data: { output_index: 1, item_id: "fc_fixture_1_1", delta: '{"value":"two"}' } },
      { data: { output_index: 0, item_id: "fc_fixture_1_0", delta: '"seed"}' } },
    ]);
    expect(frames.filter((frame) => frame.event === "response.output_item.done")).toMatchObject([
      {
        data: { output_index: 0, item: { call_id: "call_fixture", arguments: '{"value":"seed"}' } },
      },
      {
        data: {
          output_index: 1,
          item: { call_id: "call_fixture_two", arguments: '{"value":"two"}' },
        },
      },
    ]);
    expect(frames.at(-1)).toMatchObject({
      event: "response.completed",
      data: {
        response: {
          output: [{ call_id: "call_fixture" }, { call_id: "call_fixture_two" }],
        },
      },
    });
  }),
);

const invalidStreams: readonly {
  name: string;
  events: readonly GatewayEvent[];
  parallelToolCalls?: boolean;
}[] = [
  { name: "a truncated stream even after a complete argument block", events: callEvents },
  { name: "an unstarted index", events: [{ ...callDelta, index: 3 }, ...callEvents, callStop] },
  {
    name: "a text delta on a tool block",
    events: [
      callStart,
      { type: "text-delta", index: 17, text: " " },
      ...callEvents.slice(1),
      callStop,
    ],
  },
  { name: "the same index twice", events: [callStart, ...callEvents, callStop] },
  {
    name: "the same call ID twice",
    events: [
      callStart,
      { ...parallelStart, callId: callStart.callId },
      ...parallelEvents.slice(2),
      callStop,
    ],
  },
  {
    name: "multiple calls with parallel execution disabled",
    events: [...parallelEvents, callStop],
    parallelToolCalls: false,
  },
  {
    name: "an undeclared tool",
    events: [{ ...callStart, name: "fixture_unknown" }, ...callEvents.slice(1), callStop],
  },
  {
    name: "an oversized delta",
    events: [
      callStart,
      { ...callDelta, partialJson: JSON.stringify({ value: "x".repeat(256 * 1_024) }) },
      { type: "block-end", index: 17 },
      callStop,
    ],
  },
  { name: "a success terminal with an open call", events: [callStart, callDelta, callStop] },
  { name: "an event after successful termination", events: [...callEvents, callStop, callStop] },
  {
    name: "one malformed argument block among otherwise valid calls",
    events: [...parallelEvents.slice(0, -2), { type: "block-end", index: 17 }, callStop],
  },
];

it.live.each(invalidStreams)(
  "fails $name without finalizing a function item",
  ({ events, parallelToolCalls = true }) =>
    Effect.gen(function* () {
      const stub = yield* startLoopbackStub([{ events }]);
      const reply = yield* stub.open({ ...requestBody, parallel_tool_calls: parallelToolCalls });
      if (reply.kind !== "sse") throw new Error("Expected SSE");
      const frames = yield* readFrames(reply.body);
      expect(frames.map((frame) => frame.event)).not.toContain(
        "response.function_call_arguments.done",
      );
      expect(frames.map((frame) => frame.event)).not.toContain("response.output_item.done");
      expect(frames.map((frame) => frame.event)).not.toContain("response.completed");
      expect(frames.at(-1)).toEqual({
        event: "response.failed",
        data: {
          type: "response.failed",
          sequence_number: frames.length - 1,
          response: terminalFixture.invalidUpstream,
        },
      });
      expect(stub.received).toHaveLength(1);
    }),
);

it.live.each([true, false])("reports length limits and partial calls with stream=%s", (stream) =>
  Effect.gen(function* () {
    const stub = yield* startLoopbackStub([
      {
        events: [
          { type: "text-start", index: 4 },
          { type: "text-delta", index: 4, text: "Fixture preface." },
          { type: "block-end", index: 4 },
          callStart,
          callDelta,
          {
            type: "completed",
            stopReason: "max-output-tokens",
            usage: { inputTokens: 12, outputTokens: 3 },
          },
        ],
      },
    ]);
    const reply = yield* stub.open({ ...requestBody, stream, max_output_tokens: 3 });
    if (reply.kind === "json") {
      expect(stream).toBe(false);
      expect(reply.body).toEqual(terminalFixture.maxOutputTokens.response);
    } else {
      expect(stream).toBe(true);
      const frames = yield* readFrames(reply.body);
      expect(frames.map((frame) => frame.event)).not.toContain(
        "response.function_call_arguments.done",
      );
      expect(frames.filter((frame) => frame.event === "response.output_item.done")).toHaveLength(1);
      expect(frames.at(-1)).toEqual({
        event: "response.incomplete",
        data: terminalFixture.maxOutputTokens,
      });
    }
  }),
);

it.live("maps a stop sequence to completed JSON without exposing it or fabricating usage", () =>
  Effect.gen(function* () {
    const stub = yield* startLoopbackStub([
      {
        events: [{ type: "completed", stopReason: "stop-sequence", stopSequence: "fixture-stop" }],
      },
    ]);
    expect(yield* stub.open({ ...requestBody, stream: false })).toEqual({
      kind: "json",
      body: {
        id: "resp_fixture_1",
        object: "response",
        created_at: 1,
        model: "glm-5.3",
        status: "completed",
        incomplete_details: null,
        output: [],
        usage: null,
      },
    });
  }),
);

it.live("rejects Responses usage whose cache read and write portions exceed input tokens", () =>
  Effect.gen(function* () {
    const stub = yield* startLoopbackStub([
      {
        events: [
          {
            type: "completed",
            stopReason: "end-turn",
            usage: {
              inputTokens: 10,
              outputTokens: 4,
              cachedInputTokens: 7,
              cacheCreationTokens: 4,
            },
          },
        ],
      },
    ]);
    const reply = yield* Effect.result(stub.open({ ...requestBody, stream: false }));
    expect(reply).toEqual(Result.fail({ code: "invalid-upstream-response" }));
  }),
);

it.live.each([
  { retryAfter: "12", headers: { "retry-after": "12" } },
  { retryAfter: "-1", headers: {} },
  { retryAfter: "1.5", headers: {} },
  { retryAfter: "9007199254740992", headers: {} },
])(
  "serializes a fixed 429 JSON error with validated Retry-After ($retryAfter)",
  ({ retryAfter, headers }) =>
    Effect.gen(function* () {
      const stub = yield* startLoopbackStub([{ status: 429, retryAfter }]);
      const reply = yield* Effect.result(stub.open(requestBody));
      if (Result.isSuccess(reply)) throw new Error("Expected an acquisition failure");
      expect(reply.failure).toEqual({
        code: "rate-limited",
        ...("retry-after" in headers ? { retryAfterSeconds: Number(headers["retry-after"]) } : {}),
      });
      expect(encodeResponsesError(reply.failure)).toEqual({
        status: 429,
        headers,
        body: {
          error: {
            code: "rate_limit_exceeded",
            type: "rate_limit_error",
            message: "The upstream rate limit was reached.",
          },
        },
      });
      expect(stub.received).toHaveLength(1);
    }),
);

it.live.each([true, false])(
  "sanitizes upstream failures after output starts with stream=%s",
  (stream) =>
    Effect.gen(function* () {
      const failure = {
        code: "upstream-unavailable",
        message: upstreamDetails,
        header: upstreamDetails,
      } as const;
      const stub = yield* startLoopbackStub([
        {
          events: [
            { type: "text-start", index: 0 },
            { type: "text-delta", index: 0, text: "Fixture text." },
            { type: "failed", failure },
          ],
        },
      ]);
      const reply = yield* Effect.result(stub.open({ ...requestBody, stream }));
      if (!stream) {
        expect(reply).toEqual(Result.fail({ code: "upstream-unavailable" }));
        return;
      }
      if (Result.isFailure(reply) || reply.success.kind !== "sse") throw new Error("Expected SSE");
      const frames = yield* readFrames(reply.success.body);
      expect(frames.map((frame) => frame.event)).toEqual([
        "response.created",
        "response.in_progress",
        "response.output_item.added",
        "response.content_part.added",
        "response.output_text.delta",
        "response.failed",
      ]);
      expect(frames.at(-1)).toMatchObject({
        data: {
          response: {
            status: "failed",
            error: {
              code: "upstream_unavailable",
              type: "server_error",
              message: "The upstream is unavailable.",
            },
          },
        },
      });
      expect(JSON.stringify(frames)).not.toContain(upstreamDetails);
      expect(stub.received).toHaveLength(1);
    }),
);

it.live("interrupts the loopback exchange when a reader cancels after a delta", () =>
  Effect.gen(function* () {
    const stub = yield* startLoopbackStub([
      {
        events: [
          { type: "text-start", index: 0 },
          { type: "text-delta", index: 0, text: "Before cancel." },
        ],
        leaveOpen: true,
      },
    ]);
    const sawDelta = Promise.withResolvers<void>();
    const fiber = yield* Effect.gen(function* () {
      const reply = yield* stub.open(requestBody);
      if (reply.kind !== "sse") throw new Error("Expected SSE");
      yield* reply.body.pipe(
        Stream.runForEach((frame) =>
          Effect.sync(() => {
            if (frame.includes("response.output_text.delta")) sawDelta.resolve();
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.forkScoped);
    yield* Effect.promise(() => sawDelta.promise);
    yield* Fiber.interrupt(fiber);
    yield* Effect.promise(() => stub.closed);
    expect(stub.received).toHaveLength(1);
  }),
);
