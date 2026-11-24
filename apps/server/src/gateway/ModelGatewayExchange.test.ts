// @effect-diagnostics nodeBuiltinImport:off -- The fixture uses disposable loopback HTTP sockets.
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";

import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as ModelGatewayConfiguration from "./ModelGatewayConfiguration.ts";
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
  rounds: readonly {
    readonly apiKey: Redacted.Redacted<string>;
    readonly sse: string;
    readonly leaveOpen?: boolean;
  }[],
) {
  const closed = Promise.withResolvers<void>();
  const received: { path: string | undefined; body: unknown; authorized: boolean }[] = [];
  const server = yield* Effect.acquireDisposable(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve, reject) => {
          const listener = NodeHttp.createServer(async (request, response) => {
            const round = rounds[received.length];
            const authorized =
              round !== undefined &&
              request.headers.authorization === `Bearer ${Redacted.value(round.apiKey)}`;
            const body = await NodeStreamConsumers.json(request).catch(() => undefined);
            received.push({ path: request.url, body, authorized });
            if (!authorized || !round || body === undefined) {
              response.writeHead(400).end();
              return;
            }
            response.writeHead(200, { "content-type": "text/event-stream" });
            if (round.leaveOpen) {
              response.once("close", () => closed.resolve());
              response.write(round.sse);
            } else {
              response.end(round.sse);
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

function submitRequest(
  baseUrl: string,
  credential: Redacted.Redacted<string>,
  path: string,
  body: string | Uint8Array,
) {
  return Effect.promise(
    () =>
      new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
        const request = NodeHttp.request(
          new URL(path, baseUrl),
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
}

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
      const { origin, received, closed } = yield* startStub([
        { apiKey, sse: sse(scenario.textFrames) },
        { apiKey, sse: sse(scenario.toolFrames) },
        { apiKey, sse: sse(scenario.textFrames) },
        { apiKey, sse: sse(scenario.textFrames.slice(0, 3)), leaveOpen: true },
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
          submitRequest(baseUrl, credential, scenario.path, body);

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

it.live.each(["responses", "messages"] as const)(
  "checks split Chat Completions usage at the end of the %s stream",
  (protocol) =>
    Effect.gen(function* () {
      const apiKey = Redacted.make(SecureRandom.uuidV4Unsafe());
      const early = [
        {
          choices: [{ index: 0, delta: { content: "Fixture result is 42." }, finish_reason: null }],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { completion_tokens_details: { reasoning_tokens: 2 } } },
      ];
      const { origin } = yield* startStub([
        {
          apiKey,
          sse: sse([...early, { choices: [], usage: { completion_tokens: 4 } }, "[DONE]"]),
        },
        { apiKey, sse: sse([...early, "[DONE]"]) },
      ]);
      yield* Effect.gen(function* () {
        const gateway = yield* ModelGateway;
        const { baseUrl, credential } = yield* gateway.acquireGrant({
          instanceId: ProviderInstanceId.make("split-usage-fixture"),
          protocol,
          routeIds: ["glm-5.3-flash"],
        });
        const fixture = protocol === "responses" ? responses : messages;
        const body = JSON.stringify({
          ...fixture.nativeRequests.text,
          stream: true,
          model: "glm-5.3-flash",
        });
        const terminal = protocol === "responses" ? "response.completed" : "message_stop";
        const reply = yield* submitRequest(baseUrl, credential, fixture.request.path, body);
        const wire = yield* Effect.promise(() => NodeStreamConsumers.text(reply));
        expect(wire).toContain(`event: ${terminal}\n`);
        expect(wire).toContain('"input_tokens":10,"output_tokens":4');
        if (protocol === "responses") expect(wire).toContain('"reasoning_tokens":2');

        const invalid = yield* submitRequest(baseUrl, credential, fixture.request.path, body);
        const failure = yield* Effect.promise(() => NodeStreamConsumers.text(invalid));
        const failedEvent = protocol === "responses" ? "response.failed" : "error";
        expect(failure).toContain(`event: ${failedEvent}\n`);
        expect(failure).not.toContain(`event: ${terminal}\n`);
      }).pipe(
        Effect.provide(
          ModelGatewayExchange.layerWith(() => Effect.succeed(apiKey)).pipe(
            Layer.provide(Layer.succeed(GatewayUpstreamTestLoopbackOrigin, origin)),
          ),
        ),
      );
    }),
);

it.live(
  "replaces a shared key at admission, restores failed writes, and revokes open streams on clear",
  () =>
    Effect.gen(function* () {
      const firstKey = Redacted.make(SecureRandom.uuidV4Unsafe());
      const nextKey = Redacted.make(SecureRandom.uuidV4Unsafe());
      const rejectedKey = Redacted.make(SecureRandom.uuidV4Unsafe());
      const stub = yield* startStub([
        { apiKey: firstKey, sse: sse(messagesText.events.slice(0, 3)), leaveOpen: true },
        { apiKey: firstKey, sse: sse(messagesText.events) },
        { apiKey: nextKey, sse: sse(messagesText.events) },
      ]);
      const stored = new Map<string, Uint8Array>();
      const secretStore = Layer.mock(ServerSecretStore.ServerSecretStore, {
        get: (slot) => Effect.sync(() => Option.fromNullishOr(stored.get(slot))),
        set: (slot, bytes) =>
          Effect.suspend(() => {
            stored.set(slot, bytes);
            return new TextDecoder().decode(bytes) === Redacted.value(rejectedKey)
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: "fixture",
                    cause: Redacted.value(rejectedKey),
                  }),
                )
              : Effect.void;
          }),
        remove: (slot) =>
          Effect.sync(() => {
            stored.delete(slot);
          }),
      });
      const gatewayLayer = ModelGatewayExchange.layer.pipe(
        Layer.provide(Layer.succeed(GatewayUpstreamTestLoopbackOrigin, stub.origin)),
        Layer.provideMerge(GatewayCredentials.layer),
        Layer.provide(secretStore),
      );
      yield* Effect.gen(function* () {
        const gateway = yield* ModelGateway;
        const replace = (key: Redacted.Redacted<string>) =>
          ModelGatewayConfiguration.configure({
            operation: "replaceVendorKey",
            vendor: "glm",
            key,
          });
        const clear = ModelGatewayConfiguration.configure({
          operation: "clearVendorKey",
          vendor: "glm",
        });
        yield* replace(firstKey);
        expect(gateway.boundPort()).toBeUndefined();
        expect([...stored.keys()]).toEqual(["model-gateway-glm"]);

        const grant = yield* gateway.acquireGrant({
          instanceId: ProviderInstanceId.make("glm-fixture"),
          protocol: "responses",
          routeIds: ["glm-5.3"],
        });
        const submit = (stream: boolean) =>
          submitRequest(
            grant.baseUrl,
            grant.credential,
            responses.request.path,
            JSON.stringify({
              ...responsesTool.body,
              stream,
            }),
          );

        const streaming = yield* submit(true);
        expect(streaming.statusCode).toBe(200);
        yield* Effect.promise(() => new Promise((resolve) => streaming.once("data", resolve)));
        const failure = yield* replace(rejectedKey).pipe(Effect.flip);
        expect(JSON.stringify(failure).includes(Redacted.value(rejectedKey))).toBe(false);
        const afterFailure = yield* submit(false);
        expect(afterFailure.statusCode).toBe(200);
        yield* Effect.promise(() => NodeStreamConsumers.text(afterFailure));

        yield* replace(nextKey);
        const afterReplace = yield* submit(false);
        expect(afterReplace.statusCode).toBe(200);
        yield* Effect.promise(() => NodeStreamConsumers.text(afterReplace));
        expect(stub.received.map(({ authorized }) => authorized)).toEqual([true, true, true]);
        expect(streaming.destroyed).toBe(false);

        yield* clear;
        yield* Effect.promise(() => stub.closed);
        const revoked = yield* submit(false);
        expect(revoked.statusCode).toBe(401);
        yield* Effect.promise(() => NodeStreamConsumers.text(revoked));
        expect(stub.received).toHaveLength(3);
        expect(stored.size).toBe(0);
      }).pipe(Effect.provide(Layer.merge(gatewayLayer, ServerSettingsService.layerTest())));
    }),
);
