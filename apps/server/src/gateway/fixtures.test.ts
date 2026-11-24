import { expect, it } from "@effect/vitest";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sse from "effect/encoding/Sse";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture needs a direct HTTP client with no ambient proxy agent.
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";

import { findGatewayRoute, GatewayUpstreamDestination, type GatewayRoute } from "./catalog.ts";
import chatCompletions from "./fixtures/chat-completions.json" with { type: "json" };
import codexCatalog from "./fixtures/codex-model-catalog.json" with { type: "json" };
import messages from "./fixtures/messages.json" with { type: "json" };
import responses from "./fixtures/responses.json" with { type: "json" };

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
