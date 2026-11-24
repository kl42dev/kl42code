import { expect, it } from "@effect/vitest";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sse from "effect/encoding/Sse";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture needs a direct HTTP client with no ambient proxy agent.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture pins SHA-256 digests of v1 wire bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeStreamConsumers from "node:stream/consumers";

import { findGatewayRoute, GatewayUpstreamDestination, type GatewayRoute } from "./catalog.ts";
import flashImages from "./fixtures/chat-completions-images.json" with { type: "json" };
import nativeMessages from "./fixtures/messages-images.json" with { type: "json" };
import nativeResponses from "./fixtures/responses-images.json" with { type: "json" };
import chatCompletions from "./fixtures/chat-completions.json" with { type: "json" };
import codexCatalog from "./fixtures/codex-model-catalog.json" with { type: "json" };
import messages from "./fixtures/messages.json" with { type: "json" };
import responses from "./fixtures/responses.json" with { type: "json" };

import { decodeGatewayRequestJson, encodeGatewayRequestBody } from "./gatewayRequestBody.ts";
import { parseMessagesRequest } from "./messages.ts";
import { decodeResponsesRequest, openResponses } from "./responses.ts";
import { encodeUpstreamChatCompletionsBody } from "./upstreamChatCompletions.ts";
import { encodeUpstreamMessagesBody } from "./upstreamMessages.ts";
import { isPlainObject } from "./upstreamHttp.ts";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

const decodeModelList = Schema.decodeUnknownSync(CodexSchema.V2ModelListResponse);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

interface FixtureRequest {
  readonly method: string;
  readonly path: string;
  readonly headerNames: readonly string[];
}

interface StreamFixture {
  readonly request: FixtureRequest;
  readonly exchanges: readonly {
    readonly body: unknown;
    readonly events: readonly (Readonly<Record<string, unknown>> | string)[];
  }[];
}

const headerValues: Readonly<Record<string, string>> = {
  authorization: "Bearer fixture-only",
  "content-type": "application/json",
  "anthropic-version": "2023-06-01",
  upgrade: "websocket",
};

const startFixtureServer = Effect.fn("GatewayFixtures.startServer")(function* (
  handler: NodeHttp.RequestListener,
) {
  const server = yield* Effect.acquireDisposable(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve, reject) => {
          const server = NodeHttp.createServer(handler);
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve(server);
          });
        }),
    ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture port unavailable");
  return `http://127.0.0.1:${address.port}`;
});

const sendFixtureRequest = Effect.fn("GatewayFixtures.sendRequest")(
  (origin: string, destination: URL, request: FixtureRequest, body?: unknown) =>
    Effect.promise(async (signal) => {
      if (destination.origin !== origin)
        throw new Error("Fixture request must stay on its stub origin");
      const headers = Object.fromEntries(
        request.headerNames.map((name) => {
          const value = headerValues[name];
          if (value === undefined) throw new Error(`Fixture header ${name} has no test value`);
          return [name, value];
        }),
      );
      const response = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
        const outgoing = NodeHttp.request(
          destination,
          { method: request.method, headers, agent: false, signal },
          resolve,
        );
        outgoing.once("error", reject);
        outgoing.end(JSON.stringify(body));
      });
      return {
        status: response.statusCode,
        contentType: response.headers["content-type"],
        body: await NodeStreamConsumers.text(response),
      };
    }),
);

function decodeEvents(body: string) {
  const events: { event: string; data: Schema.Json }[] = [];
  const parser = Sse.makeParser((event) => {
    if (event._tag === "Event") {
      events.push({
        event: event.event,
        data: event.data === "[DONE]" ? event.data : decodeJson(event.data),
      });
    }
  });
  const error = parser.feed(body);
  if (error !== undefined) throw error;
  return events;
}

const replayStream = Effect.fn("GatewayFixtures.replayStream")(function* (
  fixture: StreamFixture,
  upstream?: { readonly route: GatewayRoute; readonly path: string },
) {
  const received: Schema.Json[] = [];
  const expectedPath = upstream?.path ?? fixture.request.path;
  const origin = yield* startFixtureServer(async (request, response) => {
    const exchange = fixture.exchanges[received.length];
    if (
      exchange === undefined ||
      request.method !== fixture.request.method ||
      request.url !== expectedPath ||
      !fixture.request.headerNames.every((name) => request.headers[name] === headerValues[name])
    ) {
      response.writeHead(400).end();
      return;
    }
    try {
      received.push(decodeJson(await NodeStreamConsumers.text(request)));
    } catch {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const payload of exchange.events) {
      const name =
        typeof payload !== "string" && typeof payload.type === "string"
          ? `event: ${payload.type}\n`
          : "";
      const data = typeof payload === "string" ? payload : JSON.stringify(payload);
      response.write(`${name}data: ${data}\n\n`);
    }
    response.end();
  });
  const destination = upstream
    ? yield* GatewayUpstreamDestination.pipe(
        Effect.map((resolve) => resolve(upstream.route)),
        Effect.provideService(GatewayUpstreamDestination, (route) => new URL(route.path, origin)),
      )
    : new URL(fixture.request.path, origin);
  const rounds = [];
  for (const exchange of fixture.exchanges) {
    const reply = yield* sendFixtureRequest(origin, destination, fixture.request, exchange.body);
    expect(reply.status).toBe(200);
    expect(reply.contentType).toBe("text/event-stream");
    const events = decodeEvents(reply.body);
    expect(events).toHaveLength(exchange.events.length);
    rounds.push(events);
  }
  expect(received).toEqual(fixture.exchanges.map((exchange) => exchange.body));
  return { rounds, received };
});

it("pins the distinct native Codex catalog and app-server model list shapes", () => {
  const route = Result.getOrThrow(findGatewayRoute("glm", "glm-5.3"));
  expect(codexCatalog.models).toEqual([
    expect.objectContaining({
      slug: route.id,
      display_name: route.name,
      context_window: route.contextWindow,
      input_modalities: ["text"],
      supported_in_api: true,
      prefer_websockets: false,
      supports_reasoning_effort_updates: false,
    }),
  ]);
  expect(codexCatalog).not.toHaveProperty("data");

  const list = decodeModelList(responses.modelList);
  expect(list.data).toEqual([
    expect.objectContaining({
      id: route.id,
      model: route.id,
      isDefault: route.isDefault,
      hidden: false,
      inputModalities: ["text"],
    }),
  ]);
});

it.live("replays the observed versioned catalog GET and rejects a Responses upgrade", () =>
  Effect.gen(function* () {
    const [discovery, websocket] = responses.observedAuxiliaryRequests;
    if (!discovery || !websocket) throw new Error("Expected both observed Codex probes");
    const origin = yield* startFixtureServer((request, response) => {
      if (request.method === "GET" && request.url === "/v1/models?client_version=0.171.0") {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(codexCatalog));
      } else if (
        request.method === "GET" &&
        request.url === "/v1/responses" &&
        request.headers.upgrade === "websocket"
      ) {
        response.writeHead(405).end();
      } else {
        response.writeHead(404).end();
      }
    });
    const metadata = yield* sendFixtureRequest(origin, new URL(discovery.path, origin), discovery);
    expect(metadata).toEqual({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(codexCatalog),
    });
    const upgrade = yield* sendFixtureRequest(origin, new URL(websocket.path, origin), websocket);
    expect(upgrade.status).toBe(405);
  }),
);

it.live("replays the Responses function item, linked result and terminal usage", () =>
  Effect.gen(function* () {
    const { rounds, received } = yield* replayStream(responses);
    expect(rounds[0]?.map((frame) => frame.event)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(rounds[0]?.at(-1)?.data).toMatchObject({
      response: {
        output: [{ id: "fc_fixture", call_id: "call_fixture", arguments: '{"value":"seed"}' }],
      },
    });
    expect(received[1]).toMatchObject({
      input: expect.arrayContaining([
        { type: "function_call_output", call_id: "call_fixture", output: "fixture-result-42" },
      ]),
    });
    expect(rounds[1]?.at(-1)).toMatchObject({
      event: "response.completed",
      data: {
        response: {
          output: [{ content: [{ type: "output_text", text: "Fixture result is 42." }] }],
          usage: { input_tokens: 17, output_tokens: 4, total_tokens: 21 },
        },
      },
    });
  }),
);

it.live.each([
  { name: "Claude beta path", upstream: undefined },
  {
    name: "Z.AI Messages upstream",
    upstream: {
      route: Result.getOrThrow(findGatewayRoute("glm", "glm-5.3")),
      path: "/api/anthropic/v1/messages",
    },
  },
  {
    name: "Kimi coding Messages upstream",
    upstream: {
      route: Result.getOrThrow(findGatewayRoute("kimi", "kimi-k3.1-pro")),
      path: "/coding/v1/messages",
    },
  },
])("replays the Messages tool block and linked result on the $name", ({ upstream }) =>
  Effect.gen(function* () {
    const { rounds, received } = yield* replayStream(messages, upstream);
    expect(rounds[0]?.[1]).toMatchObject({
      event: "content_block_start",
      data: {
        index: 0,
        content_block: { type: "tool_use", id: "call_fixture", name: "fixture_echo" },
      },
    });
    expect(rounds[0]?.at(-2)).toMatchObject({ data: { delta: { stop_reason: "tool_use" } } });
    expect(received[1]).toMatchObject({
      messages: expect.arrayContaining([
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_fixture", content: "fixture-result-42" },
          ],
        },
      ]),
    });
    expect(rounds[1]?.at(-2)).toMatchObject({
      event: "message_delta",
      data: { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
    });
    expect(rounds[1]?.at(-1)?.event).toBe("message_stop");
  }),
);

it.live("replays Chat Completions with a linked result and usage after the stop chunk", () =>
  Effect.gen(function* () {
    const route = Result.getOrThrow(findGatewayRoute("glm", "glm-5.3-flash"));
    const resolve = yield* GatewayUpstreamDestination;
    expect(resolve(route).href).toBe("https://api.z.ai/api/coding/paas/v4/chat/completions");
    const { rounds, received } = yield* replayStream(chatCompletions, {
      route,
      path: chatCompletions.request.path,
    });
    expect(rounds[0]?.[1]?.data).toMatchObject({
      choices: [{ delta: { tool_calls: [{ id: "call_fixture", index: 0 }] } }],
    });
    expect(received[1]).toMatchObject({
      messages: expect.arrayContaining([
        { role: "tool", tool_call_id: "call_fixture", content: "fixture-result-42" },
      ]),
    });
    expect(rounds[1]?.slice(-3).map((frame) => frame.data)).toMatchObject([
      { choices: [{ finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 } },
      "[DONE]",
    ]);
  }),
);

const images = { attachments: true, toolResults: true };
const flash = "glm-5.3-flash";
const kimi = "kimi-k3.1-pro";

it.each([
  {
    frontend: "Responses",
    model: "glm-5.3",
    digests: [
      "f638073db82702c5df3c108c2719b04acb9b649dbf904d290d26458c2f3c4037",
      "a925b533e8ce40cf6ff5326b215c8e32b31f94f944bd32a87c717d0b16214664",
    ],
  },
  {
    frontend: "Responses",
    model: flash,
    digests: [
      "4cfbe13ab9315fbf9b69e4242176ecc037d1cd5ad08a03e68660cf9a24895a81",
      "8974268a08b5ecd0448f92aef41e281753847e9cf3c0eb97a145e0c5cd892aa3",
    ],
  },
  {
    frontend: "Messages",
    model: "glm-5.3",
    digests: [
      "08d635aa3adaac0fb2c55a28df5b03d02a000b6a0ceaffaacd2df8628fe0df2f",
      "27b9185cecf2e82ad0af1238fa8875f90518978a3a4e89fbe0af37366f5a7003",
    ],
  },
  {
    frontend: "Messages",
    model: flash,
    digests: [
      "fdd9690dd1f2ce33401d8106d93698216d5e6779ead39c7a9cf123bbc079cfb2",
      "5788af46186b9d30fe4d2093c1dadfde7c8c083f5d45ec0f13a536ced3f538f6",
    ],
  },
] as const)(
  "retains v1 $frontend request bytes to $model for start and replay",
  ({ frontend, model, digests }) => {
    const exchanges = frontend === "Responses" ? responses.exchanges : messages.exchanges;
    expect(
      exchanges.map(({ body }) => {
        const input = { ...body, model };
        const { request } = Result.getOrThrow(
          frontend === "Responses"
            ? decodeResponsesRequest(input, "glm")
            : parseMessagesRequest("glm", input),
        );
        const encoded =
          model === flash
            ? Result.getOrThrow(encodeUpstreamChatCompletionsBody(flash, request))
            : Result.getOrThrow(encodeUpstreamMessagesBody(model, request));
        const bytes = Result.getOrThrow(encodeGatewayRequestBody(encoded, 4 * 1024 * 1024));
        return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      }),
    ).toEqual(digests);
  },
);

function withoutDetail(body: unknown): unknown {
  return JSON.parse(JSON.stringify(body), (_, value: unknown) => {
    if (!isPlainObject(value) || value.type !== "input_image") return value;
    return { type: value.type, image_url: value.image_url };
  });
}

it("translates representable Responses images to Messages and refuses captured high detail", () => {
  const attachment = nativeResponses.nativeRequests.mixedAttachment.body;
  const parallel = nativeResponses.nativeRequests.parallelDynamicTools.body;
  for (const body of [attachment, parallel]) {
    const { request } = Result.getOrThrow(decodeResponsesRequest(body, "kimi", images));
    expect(encodeUpstreamMessagesBody(kimi, request)).toEqual(
      Result.fail({ code: "unsupported-image-detail" }),
    );
  }

  const sourceParts = attachment.input.flatMap((item) =>
    item.role === "user" ? item.content : [],
  );
  const normalized = Result.getOrThrow(
    decodeResponsesRequest(withoutDetail(attachment), "kimi", images),
  );
  const outgoing = Result.getOrThrow(encodeUpstreamMessagesBody(kimi, normalized.request));
  expect(outgoing.messages[0]?.content).toEqual(
    sourceParts.map((part) => {
      if (part.type === "input_text") return { type: "text", text: part.text };
      const [prefix, data] = part.image_url!.split(",");
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: prefix?.includes("jpeg") ? "image/jpeg" : "image/png",
          data,
        },
      };
    }),
  );

  const separate = attachment.input.find((item) =>
    item.content.some((part) => part.type === "input_image"),
  )!;
  const withTrailing = { ...parallel, input: [...parallel.input, separate] };
  const decoded = Result.getOrThrow(
    decodeResponsesRequest(withoutDetail(withTrailing), "kimi", images),
  );
  const result = Result.getOrThrow(encodeUpstreamMessagesBody(kimi, decoded.request));
  expect(result.messages.at(-1)?.content).toEqual([
    {
      type: "tool_result",
      tool_use_id: "fixture-id-5",
      content: [
        { type: "text", text: "<fixture>" },
        { type: "text", text: "<fixture>" },
        expect.objectContaining({
          type: "image",
          source: expect.objectContaining({ media_type: "image/png" }),
        }),
      ],
    },
    {
      type: "tool_result",
      tool_use_id: "fixture-id-6",
      content: [
        { type: "text", text: "<fixture>" },
        expect.objectContaining({
          type: "image",
          source: expect.objectContaining({ media_type: "image/png" }),
        }),
      ],
    },
    { type: "text", text: "<fixture>" },
    expect.objectContaining({
      type: "image",
      source: expect.objectContaining({ media_type: "image/png" }),
    }),
    { type: "text", text: "<fixture>" },
    expect.objectContaining({
      type: "image",
      source: expect.objectContaining({ media_type: "image/jpeg" }),
    }),
  ]);
});

it.each(["system", "developer"])(
  "keeps a late Responses %s between image-bearing Messages user blocks",
  (role) => {
    const { image_url } = flashImages.trailingAttachment;
    const attachment = { type: "input_image", image_url };
    const [, data] = image_url.split(",");
    const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data } };
    const encode = (content: unknown, support?: typeof images) => {
      const decoded = Result.getOrThrow(
        decodeResponsesRequest(
          {
            model: kimi,
            input: [
              { role: "developer", content: "Leading instruction." },
              { role: "user", content },
              { role, content: "Positional instruction." },
              { role: "user", content: "After instruction." },
            ],
          },
          "kimi",
          support,
        ),
      );
      return Result.getOrThrow(encodeUpstreamMessagesBody(kimi, decoded.request));
    };
    const media = encode([attachment], images);
    expect(media.system).toEqual([{ type: "text", text: "Leading instruction." }]);
    expect(media.messages).toEqual([
      {
        role: "user",
        content: [
          image,
          { type: "text", text: "[System context]\nPositional instruction.\n[/System context]" },
          { type: "text", text: "After instruction." },
        ],
      },
    ]);

    const legacy = encode("Before instruction.");
    expect(encode("Before instruction.", images)).toEqual(legacy);
    expect(legacy.system).toEqual([
      { type: "text", text: "Leading instruction." },
      { type: "text", text: "Positional instruction." },
    ]);
    expect(legacy.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Before instruction." },
          { type: "text", text: "After instruction." },
        ],
      },
    ]);
  },
);

it("rebuilds Messages attachment and nested result bytes in order and treats cache hints as advisory", () => {
  const attachment = nativeMessages.nativeRequests.mixedAttachment.body;
  const parsed = Result.getOrThrow(parseMessagesRequest("kimi", attachment, images));
  const outgoing = Result.getOrThrow(encodeUpstreamMessagesBody(kimi, parsed.request));
  const original = attachment.messages[0]!.content;
  if (!Array.isArray(original)) throw new Error("Expected the native attachment fixture.");
  expect(outgoing.messages[0]?.content.slice(0, original.length)).toEqual(
    original.map(({ cache_control: _cache, ...part }) => part),
  );

  const parallel = nativeMessages.nativeRequests.parallelSdkMcp.body;
  const toolParsed = Result.getOrThrow(parseMessagesRequest("kimi", parallel, images));
  const toolEncoded = Result.getOrThrow(encodeUpstreamMessagesBody(kimi, toolParsed.request));
  const toolResults = parallel.messages.at(-1)!.content;
  if (!Array.isArray(toolResults)) throw new Error("Expected the native tool fixture.");
  expect(toolEncoded.messages.at(-1)?.content).toEqual(
    toolResults.map((part) => {
      if (!("cache_control" in part)) return part;
      const { cache_control: _cache, ...rest } = part;
      return rest;
    }),
  );
});

it("encodes Responses tool images as linked Flash results and one ordered multipart user segment", () => {
  const body = nativeResponses.nativeRequests.parallelDynamicTools.body;
  const input = body.input.map((item) =>
    item.type === "function_call_output" && item.call_id === "fixture-id-5"
      ? { ...item, output: [...item.output!, { type: "input_text", text: "First result suffix." }] }
      : item,
  );
  const parsed = Result.getOrThrow(
    decodeResponsesRequest(
      {
        ...body,
        model: flash,
        input: [
          ...input,
          {
            role: "user",
            content: [
              { type: "input_text", text: "User before attachment." },
              flashImages.trailingAttachment,
              { type: "input_text", text: "User after attachment." },
            ],
          },
          { role: "user", content: "Adjacent user text." },
          { role: "system", content: "Positional system context." },
          { role: "user", content: "Next user segment." },
        ],
      },
      "glm",
      images,
    ),
  );
  const encoded = Result.getOrThrow(encodeUpstreamChatCompletionsBody(flash, parsed.request));
  expect(encoded.messages.slice(-6)).toEqual(flashImages.messages);
});

it("keeps Messages tool association, trailing user parts and positional system context on Flash", () => {
  const body = nativeMessages.nativeRequests.parallelSdkMcp.body;
  const { request } = Result.getOrThrow(
    parseMessagesRequest(
      "glm",
      {
        ...body,
        model: flash,
        messages: [
          ...body.messages.map((message, index) =>
            index === body.messages.length - 1 && Array.isArray(message.content)
              ? {
                  ...message,
                  content: [...message.content, { type: "text", text: "Same message suffix." }],
                }
              : message,
          ),
          { role: "user", content: "Adjacent user text." },
          { role: "system", content: "Positional system context." },
          { role: "user", content: "Next user segment." },
        ],
      },
      images,
    ),
  );
  const encoded = Result.getOrThrow(encodeUpstreamChatCompletionsBody(flash, request));
  const results = body.messages.at(-1)?.content;
  if (!Array.isArray(results)) throw new Error("Expected the native nested tool results.");
  const sources = results.flatMap((result) =>
    result.type === "tool_result" && "content" in result
      ? result.content.flatMap((part) => (part.type === "image" ? [part.source] : []))
      : [],
  );
  const image = (index: number) => ({
    type: "image_url",
    image_url: { url: `data:${sources[index]?.media_type};base64,${sources[index]?.data}` },
  });
  expect(encoded.messages.slice(-5)).toEqual([
    {
      role: "tool",
      tool_call_id: "fixture-id-1",
      content: "<fixture>\n<fixture>\n[T3 tool image 1]\n<fixture>",
    },
    {
      role: "tool",
      tool_call_id: "fixture-id-2",
      content: "<fixture>\n[T3 tool image 2]\n<fixture>",
    },
    {
      role: "user",
      content: [
        { type: "text", text: "[T3 tool image 1]" },
        image(0),
        { type: "text", text: "[T3 tool image 2]" },
        image(1),
        { type: "text", text: "Same message suffix." },
        { type: "text", text: "Adjacent user text." },
      ],
    },
    { role: "system", content: "Positional system context." },
    { role: "user", content: "Next user segment." },
  ]);
  const attachment = nativeMessages.nativeRequests.mixedAttachment.body;
  const parsed = Result.getOrThrow(
    parseMessagesRequest("glm", { ...attachment, model: flash }, images),
  );
  const flashAttachment = Result.getOrThrow(
    encodeUpstreamChatCompletionsBody(flash, parsed.request),
  );
  const original = attachment.messages[0]!.content;
  if (!Array.isArray(original)) throw new Error("Expected the native attachment fixture.");
  expect(flashAttachment.messages.find((message) => message.role === "user")?.content).toEqual(
    original.map((part) =>
      part.type === "image" && part.source !== undefined
        ? {
            type: "image_url",
            image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` },
          }
        : { type: "text", text: part.text },
    ),
  );
});

it.effect(
  "qualifies the captured Responses namespace shape privately and maps tool calls back to the namespace",
  () =>
    Effect.gen(function* () {
      const body = { ...nativeResponses.nativeRequests.parallelHttpMcp.body, model: flash };
      expect(decodeResponsesRequest(body, "glm")).toEqual(
        Result.fail({ code: "unsupported-input" }),
      );
      const { request } = Result.getOrThrow(decodeResponsesRequest(body, "glm", images));
      const names = ["mcp__fixture__preview_snapshot", "mcp__fixture__device_screenshot"];
      expect(request.tools.map((tool) => tool.name)).toEqual(names.toReversed());
      const encoded = Result.getOrThrow(encodeUpstreamChatCompletionsBody(flash, request));
      expect(encoded.messages.findLast((message) => message.role === "assistant")).toMatchObject({
        tool_calls: names.map((name) => ({ function: { name } })),
      });
      const reply = yield* openResponses(
        { ...body, stream: false },
        {
          vendor: "glm",
          apiKey: Redacted.make("fixture-only"),
          metadata: { id: "resp_fixture", createdAt: 1 },
          imageSupport: images,
          upstream: () =>
            Effect.succeed(
              Stream.make(
                { type: "tool-call-start", index: 0, callId: "call_fixture", name: names[0]! },
                { type: "tool-arguments-delta", index: 0, partialJson: "{}" },
                { type: "block-end", index: 0 },
                { type: "completed", stopReason: "tool-calls" },
              ),
            ),
        },
      );
      expect(reply).toMatchObject({
        kind: "json",
        body: {
          output: [
            {
              type: "function_call",
              call_id: "call_fixture",
              name: "preview_snapshot",
              namespace: "mcp__fixture",
              arguments: "{}",
            },
          ],
        },
      });
    }),
);

it("carries namespace guidance on every flattened tool in both upstream families", () => {
  const requestBody = {
    input: "Use a fixture tool.",
    tools: [
      {
        type: "namespace",
        name: "fixture",
        description: "Shared server guidance.",
        tools: [
          { type: "function", name: "first", description: "Tool guidance.", parameters: {} },
          { type: "function", name: "second", parameters: {} },
        ],
      },
    ],
  };
  const expected = [
    { name: "fixture__first", description: "Shared server guidance.\n\nTool guidance." },
    { name: "fixture__second", description: "Shared server guidance." },
  ];
  const forMessages = Result.getOrThrow(
    decodeResponsesRequest({ ...requestBody, model: kimi }, "kimi", images),
  );
  const forChat = Result.getOrThrow(
    decodeResponsesRequest({ ...requestBody, model: flash }, "glm", images),
  );
  expect(
    Result.getOrThrow(encodeUpstreamMessagesBody(kimi, forMessages.request)).tools,
  ).toMatchObject(expected);
  expect(
    Result.getOrThrow(encodeUpstreamChatCompletionsBody(flash, forChat.request)).tools,
  ).toMatchObject(expected.map((tool) => ({ type: "function", function: tool })));
  expect(decodeResponsesRequest({ ...requestBody, model: kimi }, "kimi")).toEqual(
    Result.fail({ code: "unsupported-input" }),
  );
});

it("bounds repeated namespace guidance before encoding the tool catalog", () => {
  expect(
    decodeResponsesRequest(
      {
        model: kimi,
        input: "Use a fixture tool.",
        tools: [
          {
            type: "namespace",
            name: "fixture",
            description: "x".repeat(1024 * 1024),
            tools: Array.from({ length: 5 }, (_, index) => ({
              type: "function",
              name: `tool_${index}`,
              parameters: {},
            })),
          },
        ],
      },
      "kimi",
      images,
    ),
  ).toEqual(Result.fail({ code: "request-too-large" }));
});

it("rejects an interleaved Codex image while the parallel tools still owe a result", () => {
  const body = nativeResponses.nativeRequests.parallelDynamicTools.body;
  const between = body.input.findLastIndex((item) => item.type === "function_call_output");
  expect(
    decodeResponsesRequest(
      {
        ...body,
        input: [
          ...body.input.slice(0, between),
          { role: "user", content: [flashImages.trailingAttachment] },
          ...body.input.slice(between),
        ],
      },
      "kimi",
      images,
    ),
  ).toEqual(Result.fail({ code: "invalid-input" }));
});

it("rejects an image-bearing Messages error and content ahead of an outstanding tool result", () => {
  const body = nativeMessages.nativeRequests.parallelSdkMcp.body;
  const [first, second] = body.messages.at(-1)!.content;
  const replaceResults = (content: readonly unknown[]) => ({
    ...body,
    messages: [...body.messages.slice(0, -1), { role: "user", content }],
  });
  expect(
    parseMessagesRequest(
      "kimi",
      replaceResults([{ ...(first as object), is_error: true }, second]),
      images,
    ),
  ).toEqual(Result.fail({ code: "image-tool-error" }));
  expect(
    parseMessagesRequest(
      "kimi",
      replaceResults([first, { type: "text", text: "Too early." }, second]),
      images,
    ),
  ).toEqual(Result.fail({ code: "unsupported-image-placement" }));
});

it.each([
  [
    "assistant image",
    { role: "assistant", content: [flashImages.trailingAttachment] },
    "unsupported-image-placement",
  ],
  [
    "instruction image",
    { role: "developer", content: [flashImages.trailingAttachment] },
    "unsupported-image-placement",
  ],
  [
    "file id",
    { role: "user", content: [{ type: "input_image", file_id: "file_fixture" }] },
    "unsupported-input",
  ],
  [
    "unobserved detail",
    { role: "user", content: [{ ...flashImages.trailingAttachment, detail: "original" }] },
    "unsupported-input",
  ],
  [
    "remote URL",
    {
      role: "user",
      content: [{ ...flashImages.trailingAttachment, image_url: "http://127.0.0.1/image.png" }],
    },
    "unsupported-image-placement",
  ],
])("refuses Responses %s", (_, item, code) => {
  expect(decodeResponsesRequest({ model: flash, input: [item] }, "glm", images)).toEqual(
    Result.fail({ code }),
  );
});

it("keeps each image placement independently disabled and GLM-5.3 text-only", () => {
  const attachment = nativeResponses.nativeRequests.mixedAttachment.body;
  const tools = nativeResponses.nativeRequests.parallelDynamicTools.body;
  expect(
    decodeResponsesRequest(attachment, "kimi", { attachments: false, toolResults: true }),
  ).toEqual(Result.fail({ code: "unsupported-input" }));
  expect(decodeResponsesRequest(tools, "kimi", { attachments: true, toolResults: false })).toEqual(
    Result.fail({ code: "unsupported-input" }),
  );
  expect(decodeResponsesRequest({ ...attachment, model: "glm-5.3" }, "glm", images)).toEqual(
    Result.fail({ code: "unsupported-input" }),
  );
  const claude = nativeMessages.nativeRequests.mixedAttachment.body;
  expect(parseMessagesRequest("kimi", claude)).toEqual(Result.fail({ code: "unsupported-input" }));
  expect(parseMessagesRequest("glm", { ...claude, model: "glm-5.3" }, images)).toEqual(
    Result.fail({ code: "unsupported-input" }),
  );
});

it("admits the captured v1 native text, tool and resume JSON within the structural budget", () => {
  for (const fixture of [responses, messages]) {
    for (const body of Object.values(fixture.nativeRequests)) {
      const text = JSON.stringify(body);
      expect(decodeGatewayRequestJson(text)).toEqual(Result.succeed(body));
    }
  }
});
