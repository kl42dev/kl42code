import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests run loopback HTTP/TLS stubs to verify fixed-origin upstream behavior.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests run a loopback HTTPS stub with a self-signed certificate to verify TLS refusal.
import * as NodeHttps from "node:https";
import * as NodeStreamConsumers from "node:stream/consumers";

import { findGatewayRoute, type GatewayRouteId } from "./catalog.ts";
import type { GatewayEvent, GatewayFailure, GatewayRequest } from "./exchange.ts";
import chatFixture from "./fixtures/chat-completions.json" with { type: "json" };
import {
  DEFAULT_GATEWAY_UPSTREAM_LIMITS,
  GatewayUpstreamLimitsRef,
  GatewayUpstreamTestLoopbackOrigin,
  decodeJsonValue,
  makeUpstreamRequestBody,
  openUpstreamSseStream,
} from "./upstreamHttp.ts";
import {
  callUpstreamChatCompletions,
  encodeUpstreamChatCompletionsBody,
} from "./upstreamChatCompletions.ts";

const FIXTURE_KEY = Redacted.make("fixture-only-chat-key");

// Non-secret self-signed 127.0.0.1 test certificate; rejected by bundled root CAs.
const SELF_SIGNED_TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const SELF_SIGNED_TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const flashRoute = Result.getOrThrow(findGatewayRoute("glm", "glm-5.3-flash"));
if (flashRoute.wire !== "chat-completions") throw new Error("Expected Chat Completions route");
const glmMessagesRoute = Result.getOrThrow(findGatewayRoute("glm", "glm-5.3"));

const fixtureTool = {
  name: "fixture_echo",
  description: "Return a fixture value.",
  inputSchema: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
    additionalProperties: false,
  },
} as const;

const firstRoundRequest: GatewayRequest = {
  input: [{ role: "user", content: [{ type: "text", text: "Request a fixture value." }] }],
  tools: [fixtureTool],
  maxOutputTokens: 128,
};

const secondRoundRequest: GatewayRequest = {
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
  tools: [fixtureTool],
  maxOutputTokens: 128,
};

const startHttpStub = Effect.fn("UpstreamChatTest.startHttpStub")(function* (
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

const startHttpsStub = Effect.fn("UpstreamChatTest.startHttpsStub")(function* (
  handler: NodeHttp.RequestListener,
) {
  const server = yield* Effect.acquireDisposable(
    Effect.promise(
      () =>
        new Promise<NodeHttps.Server>((resolve, reject) => {
          const s = NodeHttps.createServer(
            { key: SELF_SIGNED_TEST_KEY, cert: SELF_SIGNED_TEST_CERT },
            handler,
          );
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
  return `https://127.0.0.1:${address.port}`;
});

function writeDataOnlySse(
  response: NodeHttp.ServerResponse,
  payloads: readonly (Readonly<Record<string, unknown>> | string)[],
): void {
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  for (const payload of payloads) {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    response.write(`data: ${data}\n\n`);
  }
  response.end();
}

describe("upstreamChatCompletions", () => {
  it.effect(
    "rejects non-chat routes, missing credentials, and unsupported continuation input",
    () =>
      Effect.gen(function* () {
        const wrongWire = yield* callUpstreamChatCompletions(
          glmMessagesRoute.id,
          FIXTURE_KEY,
          firstRoundRequest,
        ).pipe(Effect.flip);
        expect(wrongWire).toEqual({ code: "route-unavailable" });

        const emptyKey = yield* callUpstreamChatCompletions(
          flashRoute.id,
          Redacted.make(""),
          firstRoundRequest,
        ).pipe(Effect.flip);
        expect(emptyKey).toEqual({ code: "missing-credential" });

        const withErrorToolResult = encodeUpstreamChatCompletionsBody(flashRoute.id, {
          input: [
            { role: "user", content: [{ type: "text", text: "run tool" }] },
            {
              role: "assistant",
              content: [
                { type: "tool-call", callId: "call_1", name: "fixture_echo", argumentsJson: "{}" },
              ],
            },
            {
              role: "user",
              content: [
                { type: "tool-result", callId: "call_1", text: "denied", isError: true },
                { type: "text", text: "follow up" },
              ],
            },
          ],
          tools: [fixtureTool],
        });
        expect(Result.isSuccess(withErrorToolResult)).toBe(true);
        if (Result.isSuccess(withErrorToolResult)) {
          // Tool results first, then trailing user text preserves order on Chat wire.
          expect(withErrorToolResult.success.messages.slice(-2)).toEqual([
            { role: "tool", tool_call_id: "call_1", content: "Error: denied" },
            { role: "user", content: "follow up" },
          ]);
        }

        const textBeforeToolResult = encodeUpstreamChatCompletionsBody(flashRoute.id, {
          input: [
            { role: "user", content: [{ type: "text", text: "run tool" }] },
            {
              role: "assistant",
              content: [
                { type: "tool-call", callId: "call_1", name: "fixture_echo", argumentsJson: "{}" },
              ],
            },
            {
              role: "user",
              content: [
                { type: "text", text: "text before result" },
                { type: "tool-result", callId: "call_1", text: "ok" },
                { type: "text", text: "text after result" },
              ],
            },
          ],
          tools: [fixtureTool],
        });
        expect(Result.isFailure(textBeforeToolResult) && textBeforeToolResult.failure).toEqual({
          code: "unsupported-input",
        });

        const withContinuation = encodeUpstreamChatCompletionsBody(flashRoute.id, {
          input: [
            { role: "user", content: [{ type: "text", text: "hi" }] },
            {
              role: "assistant",
              content: [{ type: "continuation", bytes: Redacted.make(new Uint8Array([9])) }],
            },
          ],
          tools: [],
        });
        expect(Result.isFailure(withContinuation) && withContinuation.failure).toEqual({
          code: "unsupported-input",
        });

        const strictToolTrue = encodeUpstreamChatCompletionsBody(flashRoute.id, {
          ...firstRoundRequest,
          tools: [{ ...fixtureTool, strict: true }],
        });
        expect(Result.isFailure(strictToolTrue) && strictToolTrue.failure).toEqual({
          code: "unsupported-input",
        });

        const strictToolFalse = encodeUpstreamChatCompletionsBody(flashRoute.id, {
          ...firstRoundRequest,
          tools: [{ ...fixtureTool, strict: false }],
        });
        expect(Result.isSuccess(strictToolFalse)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.live("streams the fixture tool and text exchanges with late usage after the stop chunk", () =>
    Effect.gen(function* () {
      const receivedBodies: unknown[] = [];
      const receivedHeaders: NodeHttp.IncomingHttpHeaders[] = [];
      const receivedPaths: string[] = [];

      const origin = yield* startHttpStub(async (req, res) => {
        const exchange = chatFixture.exchanges[receivedBodies.length];
        if (!exchange) {
          res.writeHead(500).end();
          return;
        }
        receivedPaths.push(req.url ?? "");
        receivedHeaders.push(req.headers);
        receivedBodies.push(decodeJsonValue(await NodeStreamConsumers.text(req)));
        writeDataOnlySse(res, exchange.events);
      });

      const runRound = (request: GatewayRequest) =>
        Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, request).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

      const round1 = yield* runRound(firstRoundRequest);
      const round2 = yield* runRound(secondRoundRequest);

      expect(receivedPaths).toEqual([
        "/api/coding/paas/v4/chat/completions",
        "/api/coding/paas/v4/chat/completions",
      ]);
      expect(receivedHeaders[0]?.authorization).toBe(`Bearer ${Redacted.value(FIXTURE_KEY)}`);
      expect(receivedHeaders[0]?.["anthropic-version"]).toBeUndefined();
      expect(receivedBodies).toEqual(chatFixture.exchanges.map((e) => e.body));

      expect(round1).toEqual([
        { type: "tool-call-start", index: 0, callId: "call_fixture", name: "fixture_echo" },
        { type: "tool-arguments-delta", index: 0, partialJson: '{"value":' },
        { type: "tool-arguments-delta", index: 0, partialJson: '"seed"}' },
        { type: "block-end", index: 0 },
        {
          type: "completed",
          stopReason: "tool-calls",
          usage: {
            inputTokens: 13,
            outputTokens: 5,
            cachedInputTokens: 2,
            reasoningTokens: 1,
          },
        },
      ] satisfies readonly GatewayEvent[]);

      expect(round2).toEqual([
        { type: "text-start", index: 0 },
        { type: "text-delta", index: 0, text: "Fixture result is 42." },
        { type: "block-end", index: 0 },
        {
          type: "completed",
          stopReason: "end-turn",
          usage: {
            inputTokens: 17,
            outputTokens: 4,
            cachedInputTokens: 2,
            reasoningTokens: 1,
          },
        },
      ] satisfies readonly GatewayEvent[]);
    }),
  );

  it.live(
    "handles uncached usage without inventing zero fields and ignores unknown vendor fields",
    () =>
      Effect.gen(function* () {
        const origin = yield* startHttpStub((_req, res) => {
          writeDataOnlySse(res, [
            {
              id: "chatcmpl-extra",
              object: "chat.completion.chunk",
              system_fingerprint: "fp_123",
              service_tier: "default",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    reasoning_content: "internal vendor reasoning",
                    content: "Plain reply.",
                    extra_delta_field: true,
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-extra",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "length" }],
            },
            {
              id: "chatcmpl-extra",
              object: "chat.completion.chunk",
              choices: [],
              usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
            },
            "[DONE]",
          ]);
        });

        const events = yield* Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(events).toEqual([
          { type: "text-start", index: 0 },
          { type: "text-delta", index: 0, text: "Plain reply." },
          { type: "block-end", index: 0 },
          {
            type: "completed",
            stopReason: "max-output-tokens",
            usage: { inputTokens: 11, outputTokens: 3 },
          },
        ]);
        const completed = events.at(-1);
        expect(completed?.type === "completed" && completed.usage).not.toHaveProperty(
          "cachedInputTokens",
        );
        expect(completed?.type === "completed" && completed.usage).not.toHaveProperty(
          "reasoningTokens",
        );
      }),
  );

  it.live.each([
    {
      name: "401 authentication",
      status: 401,
      headers: { "content-type": "application/json" },
      body: "secret-chat-401-body",
      expected: { code: "authentication" } satisfies GatewayFailure,
    },
    {
      name: "403 entitlement",
      status: 403,
      headers: { "content-type": "application/json" },
      body: "secret-chat-403-body",
      expected: { code: "entitlement" } satisfies GatewayFailure,
    },
    {
      name: "429 rate-limited with Retry-After",
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "15" },
      body: "secret-chat-429-body",
      expected: { code: "rate-limited", retryAfterSeconds: 15 } satisfies GatewayFailure,
    },
    {
      name: "502 upstream-unavailable",
      status: 502,
      headers: { "content-type": "text/plain" },
      body: "secret-chat-502-body",
      expected: { code: "upstream-unavailable" } satisfies GatewayFailure,
    },
    {
      name: "307 redirect refused",
      status: 307,
      headers: { location: "http://127.0.0.1:1/redirected" },
      body: "redirect-secret",
      expected: { code: "upstream-unavailable" } satisfies GatewayFailure,
    },
  ])(
    "maps synthetic HTTP $name without reflecting upstream body or key",
    ({ status, headers, body, expected }) =>
      Effect.gen(function* () {
        let requests = 0;
        const origin = yield* startHttpStub((_req, res) => {
          requests += 1;
          res.writeHead(status, headers).end(body);
        });

        const failure = yield* Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin), Effect.flip);

        expect(requests).toBe(1);
        expect(failure).toEqual(expected);
        const serialized = JSON.stringify(failure);
        expect(serialized).not.toContain(body);
        expect(serialized).not.toContain(Redacted.value(FIXTURE_KEY));
      }),
  );

  it.live("refuses an untrusted TLS certificate", () =>
    Effect.gen(function* () {
      let reached = false;
      const origin = yield* startHttpsStub((_req, res) => {
        reached = true;
        res.writeHead(200).end();
      });

      const failure = yield* Effect.scoped(
        callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest),
      ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin), Effect.flip);

      expect(reached).toBe(false);
      expect(failure).toEqual({ code: "upstream-unavailable" });
    }),
  );

  it.live(
    "emits sanitized failures on malformed JSON, truncated stream, and unsupported finish reason",
    () =>
      Effect.gen(function* () {
        let scenario = 0;
        const origin = yield* startHttpStub((_req, res) => {
          scenario += 1;
          if (scenario === 1) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("data: {broken\n\n");
            res.end();
          } else if (scenario === 2) {
            // Truncated before [DONE]
            writeDataOnlySse(res, chatFixture.exchanges[0]!.events.slice(0, 3));
          } else {
            writeDataOnlySse(res, [
              {
                id: "c1",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }],
              },
              "[DONE]",
            ]);
          }
        });

        const run = () =>
          Effect.scoped(
            callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(yield* run()).toEqual([
          { type: "failed", failure: { code: "invalid-upstream-response" } },
        ]);

        const truncated = yield* run();
        expect(truncated.at(-1)).toEqual({
          type: "failed",
          failure: { code: "invalid-upstream-response" },
        });
        expect(truncated.some((e) => e.type === "completed")).toBe(false);

        expect(yield* run()).toEqual([
          { type: "failed", failure: { code: "invalid-upstream-response" } },
        ]);
      }),
  );

  it.live.each(["type", "code"])("retains the typed overload from the Chat SSE error %s", (field) =>
    Effect.gen(function* () {
      const origin = yield* startHttpStub((_request, response) =>
        writeDataOnlySse(response, [
          { error: { [field]: "overloaded_error", message: "Synthetic vendor detail." } },
          "[DONE]",
        ]),
      );
      const events = yield* Effect.scoped(
        callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
          Effect.flatMap(Stream.runCollect),
        ),
      ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));
      expect(events).toEqual([{ type: "failed", failure: { code: "upstream-overloaded" } }]);
    }),
  );

  it.live("enforces output byte limits and cancels slow streams cleanly", () =>
    Effect.gen(function* () {
      const firstChunkSent = yield* Deferred.make<void>();
      const serverObservedClose = yield* Deferred.make<void>();
      let mode: "over-output" | "slow" = "over-output";

      const origin = yield* startHttpStub((req, res) => {
        if (mode === "over-output") {
          writeDataOnlySse(res, [
            {
              id: "c_big",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: { content: "y".repeat(512) }, finish_reason: null }],
            },
            "[DONE]",
          ]);
          return;
        }
        req.on("close", () => {
          Deferred.doneUnsafe(serverObservedClose, Exit.void);
        });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ id: "c_slow", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "slow-chat" }, finish_reason: null }] })}\n\n`,
        );
        Deferred.doneUnsafe(firstChunkSent, Exit.void);
      });

      const overLimit = yield* Effect.scoped(
        callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
          Effect.flatMap(Stream.runCollect),
        ),
      ).pipe(
        Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),
        Effect.provideService(GatewayUpstreamLimitsRef, {
          ...DEFAULT_GATEWAY_UPSTREAM_LIMITS,
          maxOutputBytes: 128,
        }),
      );
      expect(overLimit).toEqual([
        { type: "failed", failure: { code: "invalid-upstream-response" } },
      ]);

      mode = "slow";
      const scope = yield* Scope.make();
      const gotDelta = yield* Deferred.make<GatewayEvent>();
      const consumer = yield* Effect.forkDetach(
        Effect.gen(function* () {
          const stream = yield* callUpstreamChatCompletions(
            flashRoute.id,
            FIXTURE_KEY,
            firstRoundRequest,
          ).pipe(
            Scope.provide(scope),
            Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),
          );
          yield* stream.pipe(
            Stream.runForEach((event) =>
              event.type === "text-delta"
                ? Deferred.succeed(gotDelta, event).pipe(Effect.andThen(Effect.never))
                : Effect.void,
            ),
          );
        }),
      );

      yield* Deferred.await(firstChunkSent);
      expect(yield* Deferred.await(gotDelta)).toEqual({
        type: "text-delta",
        index: 0,
        text: "slow-chat",
      });

      yield* Fiber.interrupt(consumer);
      yield* Scope.close(scope, Exit.void);
      yield* Deferred.await(serverObservedClose);
    }),
  );

  it.live(
    "refuses altered routes, unknown route ids, and unlisted headers before opening a socket",
    () =>
      Effect.gen(function* () {
        let stubReached = false;
        const origin = yield* startHttpStub((_req, res) => {
          stubReached = true;
          res.writeHead(200, { "content-type": "text/event-stream" }).end();
        });

        const altered = {
          ...flashRoute,
          origin,
          path: "/altered-chat-path",
          authHeader: "x-altered-auth",
        };
        const alteredFailure = yield* Effect.scoped(
          callUpstreamChatCompletions(
            altered as unknown as GatewayRouteId,
            FIXTURE_KEY,
            firstRoundRequest,
          ),
        ).pipe(Effect.flip);
        expect(alteredFailure).toEqual({ code: "route-unavailable" });

        const unknownFailure = yield* Effect.scoped(
          callUpstreamChatCompletions(
            "unknown-chat" as unknown as GatewayRouteId,
            FIXTURE_KEY,
            firstRoundRequest,
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin), Effect.flip);
        expect(unknownFailure).toEqual({ code: "route-unavailable" });

        const extraHeaderFailure = yield* Effect.scoped(
          openUpstreamSseStream({
            routeId: flashRoute.id,
            wire: "chat-completions",
            apiKey: FIXTURE_KEY,
            body: makeUpstreamRequestBody(Buffer.from("{}")),
            extraHeaders: { "anthropic-version": "2023-06-01" },
            decoder: { onEvent: () => ({ events: [], done: true }), onEof: () => [] },
          }),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin), Effect.flip);
        expect(extraHeaderFailure).toEqual({ code: "invalid-input" });

        expect(stubReached).toBe(false);
      }),
  );

  it.live(
    "blocks reflected credentials across Chat fields and chunk splits while forwarding ordinary text unchanged",
    () =>
      Effect.gen(function* () {
        const syntheticSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24)}`;
        const syntheticKey = Redacted.make(syntheticSecret);
        const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
          id: "c_ref",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        });

        const scenarios: readonly {
          readonly name: string;
          readonly payloads: readonly (Readonly<Record<string, unknown>> | string)[];
        }[] = [
          {
            name: "chat-text-2-chunks",
            payloads: [
              chunk({ content: `a:${syntheticSecret.slice(0, 11)}` }),
              chunk({ content: `${syntheticSecret.slice(11)}:b` }),
              chunk({}, "stop"),
              "[DONE]",
            ],
          },
          {
            name: "chat-text-many-chunks",
            payloads: [
              ...[...syntheticSecret].map((ch) => chunk({ content: ch })),
              chunk({}, "stop"),
              "[DONE]",
            ],
          },
          {
            name: "chat-tool-id",
            payloads: [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${syntheticSecret}`,
                    type: "function",
                    function: { name: "fixture_echo", arguments: '{"value":"ok"}' },
                  },
                ],
              }),
              chunk({}, "tool_calls"),
              "[DONE]",
            ],
          },
          {
            name: "chat-tool-name",
            payloads: [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: `fn_${syntheticSecret}`, arguments: '{"value":"ok"}' },
                  },
                ],
              }),
              chunk({}, "tool_calls"),
              "[DONE]",
            ],
          },
          {
            name: "chat-tool-args-2-chunks",
            payloads: [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "fixture_echo",
                      arguments: `{"value":"${syntheticSecret.slice(0, 9)}`,
                    },
                  },
                ],
              }),
              chunk({
                tool_calls: [
                  { index: 0, function: { arguments: `${syntheticSecret.slice(9)}"}` } },
                ],
              }),
              chunk({}, "tool_calls"),
              "[DONE]",
            ],
          },
          {
            name: "chat-tool-args-many-chunks",
            payloads: [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "fixture_echo", arguments: '{"value":"' },
                  },
                ],
              }),
              ...[...syntheticSecret].map((ch) =>
                chunk({ tool_calls: [{ index: 0, function: { arguments: ch } }] }),
              ),
              chunk({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] }),
              chunk({}, "tool_calls"),
              "[DONE]",
            ],
          },
        ];

        let idx = 0;
        const origin = yield* startHttpStub((_req, res) => {
          const current = scenarios[idx++];
          if (current !== undefined) {
            writeDataOnlySse(res, current.payloads);
            return;
          }
          writeDataOnlySse(res, [
            chunk({ content: "Alpha " }),
            chunk({ content: "beta" }),
            chunk({ content: "!" }),
            chunk({}, "stop"),
            "[DONE]",
          ]);
        });

        for (const scenario of scenarios) {
          const events = yield* Effect.scoped(
            callUpstreamChatCompletions(flashRoute.id, syntheticKey, firstRoundRequest).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

          expect(events.at(-1), scenario.name).toEqual({
            type: "failed",
            failure: { code: "invalid-upstream-response" },
          });
          expect(
            events.some((e) => e.type === "completed"),
            scenario.name,
          ).toBe(false);
          const serialized = JSON.stringify(events);
          expect(serialized.includes(syntheticSecret), scenario.name).toBe(false);
          expect(serialized.includes(syntheticSecret.slice(0, 8)), scenario.name).toBe(false);
        }

        const benign = yield* Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, syntheticKey, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(
          benign
            .filter((e) => e.type === "text-delta")
            .map((e) => (e.type === "text-delta" ? e.text : "")),
        ).toEqual(["Alpha ", "beta", "!"]);
        expect(benign.at(-1)).toMatchObject({ type: "completed", stopReason: "end-turn" });
      }),
  );

  it.live(
    "blocks credentials split across separate Chat text blocks around an intervening tool call",
    () =>
      Effect.gen(function* () {
        const syntheticSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24)}`;
        const syntheticKey = Redacted.make(syntheticSecret);
        const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
          id: "c_split",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        });

        const origin = yield* startHttpStub((_req, res) => {
          writeDataOnlySse(res, [
            chunk({ content: syntheticSecret.slice(0, 12) }),
            chunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "fixture_echo", arguments: '{"value":"ok"}' },
                },
              ],
            }),
            chunk({ content: syntheticSecret.slice(12) }),
            chunk({}, "tool_calls"),
            "[DONE]",
          ]);
        });

        const events = yield* Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, syntheticKey, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(events.at(-1)).toEqual({
          type: "failed",
          failure: { code: "invalid-upstream-response" },
        });
        expect(events.some((e) => e.type === "completed")).toBe(false);
        const allText = events
          .filter((e) => e.type === "text-delta")
          .map((e) => (e.type === "text-delta" ? e.text : ""))
          .join("");
        expect(allText.includes(syntheticSecret)).toBe(false);
      }),
  );

  it.live(
    "keeps separate raw credential matchers per interleaved Chat tool call index without sharing progress across tools",
    () =>
      Effect.gen(function* () {
        const syntheticSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24)}`;
        const syntheticKey = Redacted.make(syntheticSecret);
        const crossToolSecret = `${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 8)}"}{"v":"${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 8)}`;
        const crossToolKey = Redacted.make(crossToolSecret);
        const [partA, partB] = crossToolSecret.split('"}');
        const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
          id: "c_interleaved_match",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        });

        let scenario = 0;
        const origin = yield* startHttpStub((_req, res) => {
          scenario += 1;
          if (scenario === 1) {
            // Credential split across two deltas of tool 0 with tool 1 deltas interleaved between them.
            writeDataOnlySse(res, [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_a",
                    type: "function",
                    function: {
                      name: "fixture_echo",
                      arguments: `{"value":"${syntheticSecret.slice(0, 12)}`,
                    },
                  },
                  {
                    index: 1,
                    id: "call_b",
                    type: "function",
                    function: { name: "fixture_echo", arguments: '{"value":"ordinary' },
                  },
                ],
              }),
              chunk({
                tool_calls: [
                  { index: 1, function: { arguments: ' text"}' } },
                  { index: 0, function: { arguments: `${syntheticSecret.slice(12)}"}` } },
                ],
              }),
              chunk({}, "tool_calls"),
              "[DONE]",
            ]);
            return;
          }
          // Interleaved tool calls do not share raw matcher progress across tool indices.
          writeDataOnlySse(res, [
            chunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call_a",
                  type: "function",
                  function: { name: "fixture_echo", arguments: `{"v":"${partA}"}` },
                },
                {
                  index: 1,
                  id: "call_b",
                  type: "function",
                  function: { name: "fixture_echo", arguments: `${partB}"}` },
                },
              ],
            }),
            chunk({}, "tool_calls"),
            "[DONE]",
          ]);
        });

        const blocked = yield* Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, syntheticKey, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(blocked.at(-1)).toEqual({
          type: "failed",
          failure: { code: "invalid-upstream-response" },
        });
        expect(blocked.some((e) => e.type === "completed")).toBe(false);
        expect(JSON.stringify(blocked).includes(syntheticSecret)).toBe(false);

        const separated = yield* Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, crossToolKey, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(separated.at(-1)).toEqual({ type: "completed", stopReason: "tool-calls" });
        expect(separated.filter((e) => e.type === "block-end")).toHaveLength(2);
      }),
  );

  it.live(
    "fails without block-end or completion on malformed tool JSON, missing [DONE], or empty tool_calls stop",
    () =>
      Effect.gen(function* () {
        const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
          id: "c_tool_bad",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        });

        const scenarios: readonly {
          readonly name: string;
          readonly payloads: readonly (Readonly<Record<string, unknown>> | string)[];
        }[] = [
          {
            name: "truncated-json",
            payloads: [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "fixture_echo", arguments: '{"value":' },
                  },
                ],
              }),
              chunk({}, "tool_calls"),
              "[DONE]",
            ],
          },
          {
            name: "non-object-json",
            payloads: [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "fixture_echo", arguments: "[1,2]" },
                  },
                ],
              }),
              chunk({}, "tool_calls"),
              "[DONE]",
            ],
          },
          {
            name: "missing-done-after-tool-finish",
            payloads: [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "fixture_echo", arguments: '{"value":"ok"}' },
                  },
                ],
              }),
              chunk({}, "tool_calls"),
            ],
          },
          {
            name: "tool-stop-with-no-calls",
            payloads: [chunk({ content: "just text" }), chunk({}, "tool_calls"), "[DONE]"],
          },
          {
            name: "whitespace-only-arguments",
            payloads: [
              chunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "fixture_echo", arguments: "   " },
                  },
                ],
              }),
              chunk({}, "tool_calls"),
              "[DONE]",
            ],
          },
        ];

        let idx = 0;
        const origin = yield* startHttpStub((_req, res) => {
          const current = scenarios[idx++];
          if (current !== undefined) {
            writeDataOnlySse(res, current.payloads);
            return;
          }
          res.writeHead(500).end();
        });

        for (const scenario of scenarios) {
          const events = yield* Effect.scoped(
            callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

          expect(events.at(-1), scenario.name).toEqual({
            type: "failed",
            failure: { code: "invalid-upstream-response" },
          });
          expect(
            events.some((e) => e.type === "completed"),
            scenario.name,
          ).toBe(false);
          expect(
            events.some((e) => e.type === "block-end"),
            scenario.name,
          ).toBe(false);
        }
      }),
  );

  it.live("treats absent or empty Chat tool arguments as an empty object exactly once", () =>
    Effect.gen(function* () {
      const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
        id: "c_tool_empty",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });

      const scenarios: readonly {
        readonly name: string;
        readonly payloads: readonly (Readonly<Record<string, unknown>> | string)[];
      }[] = [
        {
          name: "absent-arguments",
          payloads: [
            chunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "fixture_echo" },
                },
              ],
            }),
            chunk({}, "tool_calls"),
            "[DONE]",
          ],
        },
        {
          name: "empty-arguments",
          payloads: [
            chunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "fixture_echo", arguments: "" },
                },
              ],
            }),
            chunk({
              tool_calls: [{ index: 0, function: { arguments: "" } }],
            }),
            chunk({}, "tool_calls"),
            "[DONE]",
          ],
        },
        {
          name: "explicit-empty-object",
          payloads: [
            chunk({
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "fixture_echo", arguments: "{}" },
                },
              ],
            }),
            chunk({}, "tool_calls"),
            "[DONE]",
          ],
        },
      ];

      let idx = 0;
      const origin = yield* startHttpStub((_req, res) => {
        const current = scenarios[idx++];
        if (current !== undefined) {
          writeDataOnlySse(res, current.payloads);
          return;
        }
        res.writeHead(500).end();
      });

      for (const scenario of scenarios) {
        const events = yield* Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(events, scenario.name).toEqual([
          { type: "tool-call-start", index: 0, callId: "call_1", name: "fixture_echo" },
          { type: "tool-arguments-delta", index: 0, partialJson: "{}" },
          { type: "block-end", index: 0 },
          { type: "completed", stopReason: "tool-calls" },
        ]);
      }
    }),
  );

  it.live("keeps a Chat tool call live across intervening text deltas until [DONE]", () =>
    Effect.gen(function* () {
      const origin = yield* startHttpStub((_req, res) => {
        writeDataOnlySse(res, [
          {
            id: "c_interleave",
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
            id: "c_interleave",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { content: "thinking out loud" }, finish_reason: null }],
          },
          {
            id: "c_interleave",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: '"done"}' } }] },
                finish_reason: null,
              },
            ],
          },
          {
            id: "c_interleave",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
          "[DONE]",
        ]);
      });

      const events = yield* Effect.scoped(
        callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
          Effect.flatMap(Stream.runCollect),
        ),
      ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

      expect(events.at(-1)).toEqual({ type: "completed", stopReason: "tool-calls" });
      expect(events.filter((e) => e.type === "block-end" && e.index === 0)).toHaveLength(1);
      expect(
        events
          .filter((e) => e.type === "tool-arguments-delta" && e.index === 0)
          .map((e) => (e.type === "tool-arguments-delta" ? e.partialJson : ""))
          .join(""),
      ).toBe('{"value":"done"}');
    }),
  );

  it.live("rejects Chat deltas or competing finish reasons after finish_reason", () =>
    Effect.gen(function* () {
      const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
        id: "c_post_finish",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
      const scenarios: readonly {
        readonly name: string;
        readonly payloads: readonly (Readonly<Record<string, unknown>> | string)[];
      }[] = [
        {
          name: "text-and-second-finish-after-stop",
          payloads: [
            chunk({ content: "before" }),
            chunk({}, "stop"),
            chunk({ content: "after finish" }),
            chunk({}, "length"),
            "[DONE]",
          ],
        },
        {
          name: "second-finish-reason-only",
          payloads: [
            chunk({ content: "before" }),
            chunk({}, "stop"),
            chunk({}, "length"),
            "[DONE]",
          ],
        },
      ];

      let idx = 0;
      const origin = yield* startHttpStub((_req, res) => {
        const current = scenarios[idx++];
        if (current !== undefined) {
          writeDataOnlySse(res, current.payloads);
          return;
        }
        res.writeHead(500).end();
      });

      for (const scenario of scenarios) {
        const events = yield* Effect.scoped(
          callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(events.at(-1), scenario.name).toEqual({
          type: "failed",
          failure: { code: "invalid-upstream-response" },
        });
        expect(
          events.some((e) => e.type === "text-delta" && e.text === "after finish"),
          scenario.name,
        ).toBe(false);
        expect(
          events.some((e) => e.type === "completed"),
          scenario.name,
        ).toBe(false);
      }
    }),
  );

  it.live(
    "enforces maxSseEventBytes on raw UTF-8 bytes before dispatch across single, split, and multibyte feeds",
    () =>
      Effect.gen(function* () {
        const makeFrame = (content: string) =>
          `data: ${JSON.stringify({ id: "c_lim", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
        const doneTail = `data: ${JSON.stringify({ id: "c_lim", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

        const oversizedSingle = Buffer.from(`${makeFrame("x".repeat(512))}${doneTail}`, "utf8");
        // 55 three-byte UTF-8 characters: UTF-16 length is ~160 (< 220), UTF-8 byte length is ~270 (> 220).
        const multibyteFrame = Buffer.from(`${makeFrame("漢".repeat(55))}${doneTail}`, "utf8");
        const multiSmallFrames = Buffer.from(
          `${makeFrame("a".repeat(30))}${makeFrame("b".repeat(30))}${makeFrame("c".repeat(30))}${doneTail}`,
          "utf8",
        );

        let scenario = 0;
        const origin = yield* startHttpStub((_req, res) => {
          scenario += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (scenario === 1) {
            // One oversized event in a single write
            res.end(oversizedSingle);
          } else if (scenario === 2) {
            // Same oversized event split into 64-byte writes
            for (let offset = 0; offset < oversizedSingle.byteLength; offset += 64) {
              res.write(oversizedSingle.subarray(offset, offset + 64));
            }
            res.end();
          } else if (scenario === 3) {
            // Multibyte UTF-8 event split mid-character
            for (let offset = 0; offset < multibyteFrame.byteLength; offset += 17) {
              res.write(multibyteFrame.subarray(offset, offset + 17));
            }
            res.end();
          } else {
            // Multiple small valid events in one write whose combined bytes exceed 220
            res.end(multiSmallFrames);
          }
        });

        const run = () =>
          Effect.scoped(
            callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(
            Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),
            Effect.provideService(GatewayUpstreamLimitsRef, {
              ...DEFAULT_GATEWAY_UPSTREAM_LIMITS,
              maxSseEventBytes: 220,
            }),
          );

        for (const label of ["single-feed", "split-feed", "multibyte-feed"] as const) {
          const events = yield* run();
          expect(events, label).toEqual([
            { type: "failed", failure: { code: "invalid-upstream-response" } },
          ]);
        }

        const smallEvents = yield* run();
        expect(smallEvents.at(-1)).toEqual({ type: "completed", stopReason: "end-turn" });
        expect(
          smallEvents
            .filter((e) => e.type === "text-delta")
            .map((e) => (e.type === "text-delta" ? e.text : ""))
            .join(""),
        ).toBe(`${"a".repeat(30)}${"b".repeat(30)}${"c".repeat(30)}`);
      }),
  );

  it.live(
    "rejects Chat Completions usage where cached or reasoning subsets exceed their totals",
    () =>
      Effect.gen(function* () {
        let scenario = 0;
        const origin = yield* startHttpStub((_req, res) => {
          scenario += 1;
          const usage =
            scenario === 1
              ? {
                  prompt_tokens: 10,
                  completion_tokens: 5,
                  prompt_tokens_details: { cached_tokens: 11 },
                }
              : {
                  prompt_tokens: 10,
                  completion_tokens: 5,
                  completion_tokens_details: { reasoning_tokens: 6 },
                };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            [
              `data: ${JSON.stringify({ id: "c_bad", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
              `data: ${JSON.stringify({ id: "c_bad", object: "chat.completion.chunk", choices: [], usage })}`,
              "data: [DONE]",
            ].join("\n\n") + "\n\n",
          );
        });

        for (const label of ["cached-overflow", "reasoning-overflow"]) {
          const events = yield* Effect.scoped(
            callUpstreamChatCompletions(flashRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));
          expect(events, label).toEqual([
            { type: "failed", failure: { code: "invalid-upstream-response" } },
          ]);
        }
      }),
  );
});
