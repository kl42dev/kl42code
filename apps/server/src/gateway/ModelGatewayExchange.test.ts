// @effect-diagnostics nodeBuiltinImport:off -- The fixture uses disposable loopback HTTP sockets.
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";

import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as GatewayCredentials from "./GatewayCredentials.ts";
import * as ModelGatewayConfiguration from "./ModelGatewayConfiguration.ts";
import chat from "./fixtures/chat-completions.json" with { type: "json" };
import nativeMessages from "./fixtures/messages-images.json" with { type: "json" };
import messages from "./fixtures/messages.json" with { type: "json" };
import nativeResponses from "./fixtures/responses-images.json" with { type: "json" };
import responses from "./fixtures/responses.json" with { type: "json" };
import { GatewayRequestBufferLimit } from "./gatewayRequestBody.ts";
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
    readonly holdHeaders?: boolean;
    readonly onRequest?: () => void;
    readonly onClose?: () => void;
    readonly status?: number;
  }[],
) {
  const closed = Promise.withResolvers<void>();
  const received: { path: string | undefined; body: unknown; authorized: boolean }[] = [];
  let dials = 0;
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
            round.onRequest?.();
            if (round.holdHeaders === true) {
              response.once("close", () => {
                round.onClose?.();
                closed.resolve();
              });
              return;
            }
            if (round.status !== undefined) {
              response.writeHead(round.status).end("Synthetic vendor detail.");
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
          listener.on("connection", () => dials++);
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
  return {
    origin: `http://127.0.0.1:${address.port}`,
    received,
    closed: closed.promise,
    dials: () => dials,
  };
});

function submitRequest(
  baseUrl: string,
  credential: Redacted.Redacted<string>,
  path: string,
  body: string | Uint8Array,
  headers?: NodeHttp.OutgoingHttpHeaders,
) {
  return Effect.promise(
    (signal) =>
      new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
        const request = NodeHttp.request(
          new URL(path, baseUrl),
          { method: "POST", agent: false, signal, headers },
          (response) => {
            response.on("error", () => {});
            resolve(response);
          },
        );
        request.on("error", (error: NodeJS.ErrnoException) =>
          reject(
            new Error(
              `Loopback fixture request failed (${error.code ?? "unknown"}, ${Buffer.byteLength(body)} request bytes).`,
            ),
          ),
        );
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

const replyText = (reply: NodeHttp.IncomingMessage) =>
  Effect.promise(() => NodeStreamConsumers.text(reply));

const requestLimit = 4 * 1024 * 1024;

it.live.each(scenarios)(
  "rejects unauthorized or unprepared $protocol requests before a key read or dial",
  (scenario) =>
    Effect.gen(function* () {
      const apiKey = Redacted.make(SecureRandom.uuidV4Unsafe());
      const upstream = yield* startStub([]);
      let keyReads = 0;
      yield* Effect.gen(function* () {
        const gateway = yield* ModelGateway;
        const { baseUrl, credential } = yield* gateway.acquireGrant({
          instanceId: ProviderInstanceId.make("preparation-fixture"),
          protocol: scenario.protocol,
          routeIds: [scenario.route],
        });
        const isResponses = scenario.protocol === "responses";
        const invalid = isResponses
          ? '{"error":{"type":"invalid_request_error","code":"invalid_input","message":"The request is invalid."}}'
          : '{"type":"error","error":{"type":"invalid_request_error","message":"Invalid request."}}';
        const unsupported = isResponses
          ? '{"error":{"type":"invalid_request_error","code":"unsupported_input","message":"The request uses unsupported Responses input."}}'
          : '{"type":"error","error":{"type":"invalid_request_error","message":"Request uses a feature unsupported by this gateway route."}}';
        const routeUnavailable = isResponses
          ? '{"error":{"type":"invalid_request_error","code":"model_not_found","message":"The model is unavailable."}}'
          : '{"type":"error","error":{"type":"not_found_error","message":"The requested model is unavailable for this gateway preset."}}';
        const nativeMedia = isResponses
          ? nativeResponses.nativeRequests.mixedAttachment.body
          : nativeMessages.nativeRequests.mixedAttachment.body;
        const refused = [
          { label: "malformed JSON", body: "{", status: 400, wire: invalid },
          {
            label: "malformed UTF-8",
            body: new Uint8Array([0xc3, 0x28]),
            status: 400,
            wire: invalid,
          },
          {
            label: "deep JSON",
            body: `{"model":"${scenario.route}","nested":${"[".repeat(65)}0${"]".repeat(65)}}`,
            status: 400,
            wire: invalid,
          },
          {
            label: "dense JSON",
            body: `{"model":"${scenario.route}","dense":[${"0,".repeat(100_000)}0]}`,
            status: 400,
            wire: invalid,
          },
          {
            label: "escaped duplicate route field",
            body: `{"model":"${scenario.denied}","m\\u006fdel":"${scenario.route}"}`,
            status: 400,
            wire: invalid,
          },
          {
            label: "disallowed route",
            body: JSON.stringify({ ...scenario.start, model: scenario.denied }),
            status: 404,
            wire: routeUnavailable,
          },
          {
            label: "unknown frontend field",
            body: JSON.stringify({ ...scenario.start, fixture_unknown: true }),
            status: 400,
            wire: unsupported,
          },
          {
            label: "closed image capability",
            body: JSON.stringify({ ...nativeMedia, model: scenario.route }),
            status: 400,
            wire: unsupported,
          },
        ];
        const unauthorized = yield* submitRequest(
          baseUrl,
          Redacted.make("x".repeat(43)),
          scenario.path,
          JSON.stringify(scenario.start),
        );
        expect(unauthorized.statusCode).toBe(401);
        yield* replyText(unauthorized);

        for (const { label, body, status, wire } of refused) {
          const response = yield* submitRequest(baseUrl, credential, scenario.path, body);
          expect(response.statusCode, label).toBe(status);
          expect(yield* replyText(response), label).toBe(wire);
        }
        expect(keyReads).toBe(0);
        expect(upstream.dials()).toBe(0);
      }).pipe(
        Effect.provide(
          ModelGatewayExchange.layerWith(() =>
            Effect.sync(() => {
              keyReads++;
              return apiKey;
            }),
          ).pipe(Layer.provide(Layer.succeed(GatewayUpstreamTestLoopbackOrigin, upstream.origin))),
        ),
      );
    }),
);

it.live("refuses both 4 MiB inbound and translation-expanded overflow before key lookup", () =>
  Effect.gen(function* () {
    const apiKey = Redacted.make(SecureRandom.uuidV4Unsafe());
    const upstream = yield* startStub([]);
    let reads = 0;
    yield* Effect.gen(function* () {
      const gateway = yield* ModelGateway;
      const grant = yield* gateway.acquireGrant({
        instanceId: ProviderInstanceId.make("overflow-fixture"),
        protocol: "messages",
        routeIds: ["glm-5.3"],
      });
      const body = (text: string) =>
        JSON.stringify({
          model: "glm-5.3",
          max_tokens: 1,
          messages: [
            { role: "user", content: "Start." },
            { role: "system", content: text },
          ],
        });
      const expanded = body("x".repeat(requestLimit - Buffer.byteLength(body(""))));
      expect(Buffer.byteLength(expanded)).toBe(requestLimit);
      const raw = yield* submitRequest(grant.baseUrl, grant.credential, messages.request.path, "", {
        "content-length": requestLimit + 1,
      });
      const translated = yield* submitRequest(
        grant.baseUrl,
        grant.credential,
        messages.request.path,
        expanded,
      );
      expect(raw.statusCode).toBe(413);
      expect(translated.statusCode).toBe(413);
      expect(yield* replyText(translated)).toBe(yield* replyText(raw));
      expect(reads).toBe(0);
      expect(upstream.dials()).toBe(0);
    }).pipe(
      Effect.provide(
        ModelGatewayExchange.layerWith(() =>
          Effect.sync(() => {
            reads++;
            return apiKey;
          }),
        ).pipe(Layer.provide(Layer.succeed(GatewayUpstreamTestLoopbackOrigin, upstream.origin))),
      ),
    );
  }),
);

it.live.each(scenarios)(
  "returns fixed and distinct HTTP failures from an overloaded $protocol vendor",
  (scenario) =>
    Effect.gen(function* () {
      const apiKey = Redacted.make(SecureRandom.uuidV4Unsafe());
      const upstream = yield* startStub([
        { apiKey, sse: "", status: 529 },
        { apiKey, sse: "", status: 503 },
      ]);
      const gatewayLayer = ModelGatewayExchange.layerWith(() => Effect.succeed(apiKey)).pipe(
        Layer.provide(Layer.succeed(GatewayUpstreamTestLoopbackOrigin, upstream.origin)),
      );
      yield* Effect.gen(function* () {
        const gateway = yield* ModelGateway;
        const grant = yield* gateway.acquireGrant({
          instanceId: ProviderInstanceId.make("vendor-overload-fixture"),
          protocol: scenario.protocol,
          routeIds: [scenario.route],
        });
        const submit = () =>
          submitRequest(
            grant.baseUrl,
            grant.credential,
            scenario.path,
            JSON.stringify(scenario.start),
          );
        const overload = yield* submit();
        const unavailable = yield* submit();
        expect(overload.statusCode).toBe(503);
        expect(yield* replyText(overload)).toBe(
          scenario.protocol === "responses"
            ? '{"error":{"type":"server_error","code":"upstream_overloaded","message":"The upstream is overloaded."}}'
            : '{"type":"error","error":{"type":"overloaded_error","message":"The upstream is overloaded."}}',
        );
        expect(unavailable.statusCode).toBe(502);
        expect(yield* replyText(unavailable)).not.toContain("Synthetic vendor detail.");
        expect(upstream.dials()).toBe(2);
      }).pipe(Effect.provide(gatewayLayer));
    }),
);

it.live("releases large request reservations while two different vendors withhold headers", () =>
  Effect.gen(function* () {
    const apiKey = Redacted.make(SecureRandom.uuidV4Unsafe());
    const rounds = [0, 1, 2].map((index) => {
      const received = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      return {
        received: received.promise,
        closed: closed.promise,
        reply: {
          apiKey,
          sse: sse(index === 1 ? chatText.events : messagesText.events),
          holdHeaders: index !== 2,
          onRequest: () => received.resolve(),
          onClose: () => closed.resolve(),
        },
      };
    });
    const upstream = yield* startStub(rounds.map(({ reply }) => reply));
    const reads: string[] = [];
    const gatewayLayer = ModelGatewayExchange.layerWith((vendor) =>
      Effect.sync(() => {
        reads.push(vendor);
        return apiKey;
      }),
    ).pipe(
      Layer.provide(Layer.succeed(GatewayUpstreamTestLoopbackOrigin, upstream.origin)),
      Layer.provide(Layer.succeed(GatewayRequestBufferLimit, 56 * 1024 * 1024)),
    );
    yield* Effect.gen(function* () {
      const gateway = yield* ModelGateway;
      const codex = yield* gateway.acquireGrant({
        instanceId: ProviderInstanceId.make("large-codex-fixture"),
        protocol: "responses",
        routeIds: ["kimi-k3.1-pro"],
      });
      const claude = yield* gateway.acquireGrant({
        instanceId: ProviderInstanceId.make("large-claude-fixture"),
        protocol: "messages",
        routeIds: ["glm-5.3-flash"],
      });
      const large = " ".repeat(3 * 1024 * 1024);
      const claudeBody = JSON.stringify({
        model: "glm-5.3-flash",
        messages: [{ role: "user", content: large }],
        max_tokens: 1,
      });
      const codexBody = JSON.stringify({ model: "kimi-k3.1-pro", input: large });
      const codexPost = () =>
        submitRequest(codex.baseUrl, codex.credential, responses.request.path, codexBody);
      const first = yield* Effect.forkChild(codexPost());
      expect(
        yield* Effect.raceFirst(
          Effect.promise(() => rounds[0]!.received).pipe(Effect.as("dialed")),
          Fiber.join(first).pipe(Effect.map((reply) => reply.statusCode)),
        ),
      ).toBe("dialed");

      const second = yield* Effect.forkChild(
        submitRequest(claude.baseUrl, claude.credential, messages.request.path, claudeBody),
      );
      expect(
        yield* Effect.raceFirst(
          Effect.promise(() => rounds[1]!.received).pipe(Effect.as("dialed")),
          Fiber.join(second).pipe(Effect.map((reply) => reply.statusCode)),
        ),
      ).toBe("dialed");

      const third = yield* codexPost();
      expect(third.statusCode).toBe(200);
      yield* replyText(third);
      expect(reads).toEqual(["kimi", "glm", "kimi"]);
      expect(upstream.dials()).toBe(3);

      yield* Fiber.interrupt(first);
      yield* Fiber.interrupt(second);
      yield* Effect.promise(() => Promise.all([rounds[0]!.closed, rounds[1]!.closed]));
    }).pipe(Effect.provide(gatewayLayer));
  }),
);
