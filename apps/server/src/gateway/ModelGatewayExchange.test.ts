// @effect-diagnostics nodeBuiltinImport:off -- The fixture uses disposable loopback HTTP sockets.
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";

import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import chat from "./fixtures/chat-completions.json" with { type: "json" };
import messages from "./fixtures/messages.json" with { type: "json" };
import responses from "./fixtures/responses.json" with { type: "json" };
import { ModelGateway } from "./ModelGateway.ts";
import * as ModelGatewayExchange from "./ModelGatewayExchange.ts";
import { decodeJsonValue, GatewayUpstreamTestLoopbackOrigin } from "./upstreamHttp.ts";

const [messagesTool, messagesText] = messages.exchanges;
const [chatTool, chatText] = chat.exchanges;
const [responsesTool] = responses.exchanges;
if (!messagesTool || !messagesText || !chatTool || !chatText || !responsesTool) {
  throw new Error("Gateway round-trip fixtures are incomplete.");
}

function sse(events: readonly unknown[]) {
  return events
    .map((event) => (typeof event === "string" ? event : JSON.stringify(event)))
    .map((data) => `data: ${data}\n\n`)
    .join("");
}

const startStub = Effect.fn("GatewayExchangeTest.startStub")(function* (
  apiKey: Redacted.Redacted<string>,
  texts: readonly string[],
) {
  const closed = Promise.withResolvers<void>();
  const received: { path: string | undefined; body: unknown; authorized: boolean }[] = [];
  const server = yield* Effect.acquireDisposable(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve, reject) => {
          const listener = NodeHttp.createServer(async (request, response) => {
            const authorized = request.headers.authorization === `Bearer ${Redacted.value(apiKey)}`;
            const body = await NodeStreamConsumers.json(request).catch(() => undefined);
            const index = received.length;
            received.push({ path: request.url, body, authorized });
            const reply = texts[index];
            if (!authorized || reply === undefined || body === undefined) {
              response.writeHead(400).end();
              return;
            }
            response.writeHead(200, { "content-type": "text/event-stream" });
            if (index === texts.length - 1) {
              response.once("close", () => closed.resolve());
              response.write(reply);
            } else {
              response.end(reply);
            }
          });
          listener.once("error", reject);
          listener.listen(0, "127.0.0.1", () => {
            listener.off("error", reject);
            resolve(listener);
          });
        }),
    ),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing stub address.");
  return { origin: `http://127.0.0.1:${address.port}`, received, closed: closed.promise };
});

const scenarios = [
  {
    protocol: "responses",
    path: responses.request.path,
    route: "glm-5.3",
    denied: "glm-5.3-flash",
    vendorPath: "/api/anthropic/v1/messages",
    toolFrames: messagesTool.events,
    textFrames: messagesText.events,
    start: { ...responsesTool.body, stream: false },
    assertContinuation: (body: unknown) =>
      expect(body).toMatchObject({
        messages: [
          { role: "user" },
          { role: "assistant", content: [{ type: "tool_use", id: "call_fixture" }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "call_fixture" }] },
        ],
      }),
    continueWith: (reply: unknown) => {
      expect(reply).toMatchObject({
        status: "completed",
        output: [{ type: "function_call", call_id: "call_fixture", arguments: '{"value":"seed"}' }],
      });
      const { output } = reply as { output: readonly unknown[] };
      return {
        ...responsesTool.body,
        input: [
          ...responsesTool.body.input,
          ...output,
          { type: "function_call_output", call_id: "call_fixture", output: "fixture-result-42" },
        ],
      };
    },
    textTerminal: "response.completed",
  },
  {
    protocol: "messages",
    path: messages.request.path,
    route: "glm-5.3-flash",
    denied: "glm-5.3",
    vendorPath: "/api/coding/paas/v4/chat/completions",
    toolFrames: chatTool.events,
    textFrames: chatText.events,
    start: { ...messagesTool.body, stream: false, model: "glm-5.3-flash" },
    assertContinuation: (body: unknown) =>
      expect(body).toMatchObject({
        messages: [
          { role: "user" },
          { role: "assistant", tool_calls: [{ id: "call_fixture" }] },
          { role: "tool", tool_call_id: "call_fixture", content: "fixture-result-42" },
        ],
      }),
    continueWith: (reply: unknown) => {
      expect(reply).toMatchObject({
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "call_fixture", input: { value: "seed" } }],
      });
      const { content } = reply as { content: readonly unknown[] };
      return {
        ...messagesTool.body,
        model: "glm-5.3-flash",
        messages: [
          ...messagesTool.body.messages,
          { role: "assistant", content },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "call_fixture", content: "fixture-result-42" },
            ],
          },
        ],
      };
    },
    textTerminal: "message_stop",
  },
] as const;

it.live.each(scenarios)(
  "runs $protocol through the lazy listener with a text and tool round trip, route refusal and disconnect",
  (scenario) =>
    Effect.gen(function* () {
      const apiKey = Redacted.make(SecureRandom.uuidV4Unsafe());
      const { origin, received, closed } = yield* startStub(apiKey, [
        sse(scenario.textFrames),
        sse(scenario.toolFrames),
        sse(scenario.textFrames),
        sse(scenario.textFrames.slice(0, 3)),
      ]);
      yield* Effect.gen(function* () {
        const gateway = yield* ModelGateway;
        expect(gateway.boundPort()).toBeUndefined();
        const { baseUrl, credential } = yield* gateway.acquireGrant({
          instanceId: ProviderInstanceId.make("fixture"),
          protocol: scenario.protocol,
          routeIds: [scenario.route],
        });

        const submit = (body: string | Uint8Array) =>
          Effect.promise(
            () =>
              new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
                const request = NodeHttp.request(
                  new URL(scenario.path, baseUrl),
                  { method: "POST", agent: false },
                  (response) => {
                    response.on("error", () => {});
                    resolve(response);
                  },
                );
                request.on("error", () => reject(new Error("Loopback fixture request failed.")));
                request.setHeader("authorization", `Bearer ${Redacted.value(credential)}`);
                request.end(body);
              }),
          );

        const invalidJson = yield* submit("{");
        expect(invalidJson.statusCode).toBe(400);
        yield* Effect.promise(() => NodeStreamConsumers.text(invalidJson));
        const invalidUtf8 = yield* submit(new Uint8Array([0xff]));
        expect(invalidUtf8.statusCode).toBe(400);
        yield* Effect.promise(() => NodeStreamConsumers.text(invalidUtf8));
        const denied = yield* submit(JSON.stringify({ ...scenario.start, model: scenario.denied }));
        expect(denied.statusCode).toBe(404);
        yield* Effect.promise(() => NodeStreamConsumers.text(denied));
        expect(received).toEqual([]);

        const text = yield* submit(JSON.stringify({ ...scenario.start, stream: true }));
        expect(text.statusCode).toBe(200);
        const textFrames = yield* Effect.promise(() => NodeStreamConsumers.text(text));
        expect(textFrames).toContain("Fixture result is 42.");
        expect(textFrames).toContain(scenario.textTerminal);

        const tool = yield* submit(JSON.stringify(scenario.start));
        expect(tool.statusCode).toBe(200);
        const toolReply = decodeJsonValue(
          yield* Effect.promise(() => NodeStreamConsumers.text(tool)),
        );
        const continuation = yield* submit(JSON.stringify(scenario.continueWith(toolReply)));
        expect(continuation.statusCode).toBe(200);
        expect(yield* Effect.promise(() => NodeStreamConsumers.text(continuation))).toContain(
          "Fixture result is 42.",
        );
        expect(received.map(({ path, authorized }) => ({ path, authorized }))).toEqual(
          Array.from({ length: 3 }, () => ({ path: scenario.vendorPath, authorized: true })),
        );
        scenario.assertContinuation(received[2]?.body);

        const open = yield* submit(JSON.stringify({ ...scenario.start, stream: true }));
        expect(open.statusCode).toBe(200);
        yield* Effect.promise(() => new Promise((resolve) => open.once("data", resolve)));
        open.destroy();
        yield* Effect.promise(() => closed);
        expect(received).toHaveLength(4);
      }).pipe(
        Effect.provide(
          ModelGatewayExchange.layerWith(() => Effect.succeed(apiKey)).pipe(
            Layer.provide(Layer.succeed(GatewayUpstreamTestLoopbackOrigin, origin)),
          ),
        ),
      );
    }),
);
