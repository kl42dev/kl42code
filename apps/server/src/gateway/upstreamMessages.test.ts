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
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests spawn child Node processes to observe process survival on pre-header abort and timeout.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests run loopback HTTP/TLS stubs to verify fixed-origin upstream behavior.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests run a loopback HTTPS stub with a self-signed certificate to verify TLS refusal.
import * as NodeHttps from "node:https";
import * as NodeStreamConsumers from "node:stream/consumers";

import { findGatewayRoute, type GatewayRouteId } from "./catalog.ts";
import type { GatewayEvent, GatewayFailure, GatewayRequest } from "./exchange.ts";
import messagesFixture from "./fixtures/messages.json" with { type: "json" };
import {
  DEFAULT_GATEWAY_UPSTREAM_LIMITS,
  GatewayUpstreamLimitsRef,
  GatewayUpstreamTestLoopbackOrigin,
  decodeJsonValue,
  makeUpstreamRequestBody,
  openUpstreamSseStream,
  parseRetryAfterSeconds,
} from "./upstreamHttp.ts";
import {
  KIMI_CODING_CLIENT_HEADERS,
  callUpstreamMessages,
  encodeUpstreamMessagesBody,
} from "./upstreamMessages.ts";

const FIXTURE_KEY = Redacted.make("fixture-only-messages-key");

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

const glmRoute = Result.getOrThrow(findGatewayRoute("glm", "glm-5.3"));
if (glmRoute.wire !== "messages") throw new Error("Expected GLM-5.3 Messages route");
const kimiRoute = Result.getOrThrow(findGatewayRoute("kimi", "kimi-k3.1-pro"));
const flashRoute = Result.getOrThrow(findGatewayRoute("glm", "glm-5.3-flash"));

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

const startHttpStub = Effect.fn("UpstreamMessagesTest.startHttpStub")(function* (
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

const startHttpsStub = Effect.fn("UpstreamMessagesTest.startHttpsStub")(function* (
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

it.live("retains the outbound reservation until an interrupted writer closes", () =>
  Effect.gen(function* () {
    const origin = yield* startHttpStub((_request, response) => response.end());
    const closed = Promise.withResolvers<void>();
    const request = NodeHttp.request(new URL("/fixture", origin), { method: "POST", agent: false });
    request.on("error", () => {});
    request.once("close", () => closed.resolve());
    let releases = 0;
    const body = makeUpstreamRequestBody(Buffer.alloc(4096), () => releases++);
    body.writeTo(request);
    body.discard();
    expect(releases).toBe(0);
    request.destroy();
    yield* Effect.promise(() => closed.promise);
    expect(request.writableFinished).toBe(false);
    expect(releases).toBe(1);
  }),
);

function writeSsePayloads(
  response: NodeHttp.ServerResponse,
  payloads: readonly Readonly<Record<string, unknown>>[],
): void {
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  for (const payload of payloads) {
    const eventName = typeof payload.type === "string" ? payload.type : "message";
    response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  }
  response.end();
}

function spawnTestNodeChild(
  script: string,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string>>,
) {
  const serverRoot = new URL("../..", import.meta.url);
  return NodeChildProcess.spawn(process.execPath, ["--input-type=module", "-e", script, ...args], {
    cwd: serverRoot,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function waitForChildClose(child: NodeChildProcess.ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
}

describe("upstreamMessages", () => {
  it.effect("rejects non-messages routes and unsupported continuation input before I/O", () =>
    Effect.gen(function* () {
      const wrongWire = yield* callUpstreamMessages(
        flashRoute.id,
        FIXTURE_KEY,
        firstRoundRequest,
      ).pipe(Effect.flip);
      expect(wrongWire).toEqual({ code: "route-unavailable" });

      const emptyKey = yield* callUpstreamMessages(
        glmRoute.id,
        Redacted.make("   "),
        firstRoundRequest,
      ).pipe(Effect.flip);
      expect(emptyKey).toEqual({ code: "missing-credential" });

      const overLimit = encodeUpstreamMessagesBody(glmRoute.id, {
        ...firstRoundRequest,
        maxOutputTokens: glmRoute.maxOutputTokens + 1,
      });
      expect(Result.isFailure(overLimit) && overLimit.failure).toEqual({
        code: "unsupported-input",
      });

      const withContinuation = encodeUpstreamMessagesBody(glmRoute.id, {
        input: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "assistant",
            content: [{ type: "continuation", bytes: Redacted.make(new Uint8Array([1, 2, 3])) }],
          },
        ],
        tools: [],
      });
      expect(Result.isFailure(withContinuation) && withContinuation.failure).toEqual({
        code: "unsupported-input",
      });

      const preservedOrder = encodeUpstreamMessagesBody(glmRoute.id, {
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
              { type: "text", text: "before" },
              { type: "tool-result", callId: "call_1", text: "res" },
              { type: "text", text: "after" },
            ],
          },
        ],
        tools: [fixtureTool],
      });
      expect(Result.isSuccess(preservedOrder)).toBe(true);
      if (Result.isSuccess(preservedOrder)) {
        expect(preservedOrder.success.messages.at(-1)?.content).toEqual([
          { type: "text", text: "before" },
          { type: "tool_result", tool_use_id: "call_1", content: "res" },
          { type: "text", text: "after" },
        ]);
      }

      const strictToolTrue = encodeUpstreamMessagesBody(glmRoute.id, {
        ...firstRoundRequest,
        tools: [{ ...fixtureTool, strict: true }],
      });
      expect(Result.isFailure(strictToolTrue) && strictToolTrue.failure).toEqual({
        code: "unsupported-input",
      });

      const strictToolFalse = encodeUpstreamMessagesBody(glmRoute.id, {
        ...firstRoundRequest,
        tools: [{ ...fixtureTool, strict: false }],
      });
      expect(Result.isSuccess(strictToolFalse)).toBe(true);

      const overBodyBytes = yield* callUpstreamMessages(
        glmRoute.id,
        FIXTURE_KEY,
        firstRoundRequest,
      ).pipe(
        Effect.provideService(GatewayUpstreamLimitsRef, {
          ...DEFAULT_GATEWAY_UPSTREAM_LIMITS,
          maxRequestBytes: 32,
        }),
        Effect.flip,
      );
      expect(overBodyBytes).toEqual({ code: "request-too-large" });

      expect(parseRetryAfterSeconds("120", 1_000, 60)).toBe(60);
      expect(
        parseRetryAfterSeconds(
          "Mon, 23 Nov 2026 00:01:00 GMT",
          Date.parse("Mon, 23 Nov 2026 00:00:15 GMT"),
          3_600,
        ),
      ).toBe(45);
      expect(parseRetryAfterSeconds("-5", 1_000, 60)).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.live(
    "streams a multi-message text and tool exchange with cached usage and fixed GLM headers",
    () =>
      Effect.gen(function* () {
        const receivedBodies: unknown[] = [];
        const receivedHeaders: NodeHttp.IncomingHttpHeaders[] = [];
        const receivedPaths: string[] = [];

        const origin = yield* startHttpStub(async (req, res) => {
          const exchange = messagesFixture.exchanges[receivedBodies.length];
          if (!exchange) {
            res.writeHead(500).end();
            return;
          }
          receivedPaths.push(req.url ?? "");
          receivedHeaders.push(req.headers);
          receivedBodies.push(decodeJsonValue(await NodeStreamConsumers.text(req)));
          writeSsePayloads(res, exchange.events);
        });

        const runRound = (request: GatewayRequest) =>
          Effect.scoped(
            callUpstreamMessages(glmRoute.id, FIXTURE_KEY, request).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        const round1 = yield* runRound(firstRoundRequest);
        const round2 = yield* runRound(secondRoundRequest);

        expect(receivedPaths).toEqual(["/api/anthropic/v1/messages", "/api/anthropic/v1/messages"]);
        expect(receivedHeaders[0]?.authorization).toBe(`Bearer ${Redacted.value(FIXTURE_KEY)}`);
        expect(receivedHeaders[0]?.["anthropic-version"]).toBe("2023-06-01");
        expect(receivedHeaders[0]?.["x-msh-platform"]).toBeUndefined();
        expect(receivedBodies).toEqual(messagesFixture.exchanges.map((e) => e.body));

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
              cacheCreationTokens: 1,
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
              cacheCreationTokens: 1,
            },
          },
        ] satisfies readonly GatewayEvent[]);
      }),
  );

  it.live(
    "sends fixed Kimi coding headers and upstream model ID, and preserves uncached usage and unknown fields",
    () =>
      Effect.gen(function* () {
        let seenHeaders: NodeHttp.IncomingHttpHeaders | undefined;
        let seenBody: unknown;
        let seenPath = "";

        const origin = yield* startHttpStub(async (req, res) => {
          seenPath = req.url ?? "";
          seenHeaders = req.headers;
          seenBody = decodeJsonValue(await NodeStreamConsumers.text(req));
          writeSsePayloads(res, [
            {
              type: "message_start",
              extra_envelope_field: "ignored",
              message: {
                id: "msg_kimi_1",
                type: "message",
                role: "assistant",
                model: "k3.1-pro",
                service_tier: "standard",
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 20, output_tokens: 0, extra_counter: 99 },
              },
            },
            { type: "ping" },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "Hello", vendor_note: true },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: " world", obfuscation: "abc" },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "stop_sequence", stop_sequence: "END" },
              usage: { output_tokens: 7 },
            },
            { type: "message_stop" },
          ]);
        });

        const events = yield* Effect.scoped(
          callUpstreamMessages(kimiRoute.id, FIXTURE_KEY, {
            ...firstRoundRequest,
            stopSequences: ["END"],
          }).pipe(Effect.flatMap(Stream.runCollect)),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(seenPath).toBe("/coding/v1/messages");
        expect(seenBody).toMatchObject({ model: "k3.1-pro", stop_sequences: ["END"] });
        expect(seenHeaders?.authorization).toBe(`Bearer ${Redacted.value(FIXTURE_KEY)}`);
        expect(seenHeaders?.["anthropic-version"]).toBe("2023-06-01");
        for (const [headerName, expectedValue] of Object.entries(KIMI_CODING_CLIENT_HEADERS)) {
          expect(seenHeaders?.[headerName]).toBe(expectedValue);
        }

        expect(events).toEqual([
          { type: "text-start", index: 0 },
          { type: "text-delta", index: 0, text: "Hello" },
          { type: "text-delta", index: 0, text: " world" },
          { type: "block-end", index: 0 },
          {
            type: "completed",
            stopReason: "stop-sequence",
            stopSequence: "END",
            usage: { inputTokens: 20, outputTokens: 7 },
          },
        ]);
        // Absent cache counters remain absent rather than zero.
        const completed = events.at(-1);
        expect(completed?.type === "completed" && completed.usage).not.toHaveProperty(
          "cachedInputTokens",
        );
        expect(completed?.type === "completed" && completed.usage).not.toHaveProperty(
          "cacheCreationTokens",
        );
      }),
  );

  it.live.each([
    {
      name: "401 authentication without reflecting body",
      status: 401,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: { message: "secret-upstream-detail-401" } }),
      expected: { code: "authentication" } satisfies GatewayFailure,
    },
    {
      name: "403 entitlement without reflecting body",
      status: 403,
      headers: { "content-type": "application/json" },
      body: "forbidden-secret-plan-body",
      expected: { code: "entitlement" } satisfies GatewayFailure,
    },
    {
      name: "429 rate-limited with numeric Retry-After",
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "42" },
      body: "rate-limit-upstream-body",
      expected: { code: "rate-limited", retryAfterSeconds: 42 } satisfies GatewayFailure,
    },
    {
      name: "429 rate-limited ignores malformed Retry-After",
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "not-a-date" },
      body: "rate-limit-garbage",
      expected: { code: "rate-limited" } satisfies GatewayFailure,
    },
    {
      name: "200 non-SSE content-type is rejected",
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"error":"unexpected json"}',
      expected: { code: "invalid-upstream-response" } satisfies GatewayFailure,
    },
    {
      name: "503 upstream-unavailable without reflecting body",
      status: 503,
      headers: { "content-type": "text/plain" },
      body: "internal-stack-trace-503",
      expected: { code: "upstream-unavailable" } satisfies GatewayFailure,
    },
    {
      name: "302 redirect is refused and never followed",
      status: 302,
      headers: { location: "http://127.0.0.1:1/steal-key" },
      body: "redirect-body",
      expected: { code: "upstream-unavailable" } satisfies GatewayFailure,
    },
  ])("maps synthetic HTTP $name", ({ status, headers, body, expected }) =>
    Effect.gen(function* () {
      let requestCount = 0;
      const origin = yield* startHttpStub((_req, res) => {
        requestCount += 1;
        res.writeHead(status, headers).end(body);
      });

      const failure = yield* Effect.scoped(
        callUpstreamMessages(glmRoute.id, FIXTURE_KEY, firstRoundRequest),
      ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin), Effect.flip);

      expect(requestCount).toBe(1);
      expect(failure).toEqual(expected);
      const serialized = JSON.stringify(failure);
      expect(serialized).not.toContain(body);
      expect(serialized).not.toContain(Redacted.value(FIXTURE_KEY));
    }),
  );

  it.live("refuses an untrusted TLS certificate without leaking credentials", () =>
    Effect.gen(function* () {
      let handlerCalled = false;
      const origin = yield* startHttpsStub((_req, res) => {
        handlerCalled = true;
        res.writeHead(200).end();
      });

      const failure = yield* Effect.scoped(
        callUpstreamMessages(glmRoute.id, FIXTURE_KEY, firstRoundRequest),
      ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin), Effect.flip);

      expect(handlerCalled).toBe(false);
      expect(failure).toEqual({ code: "upstream-unavailable" });
    }),
  );

  it.live(
    "emits sanitized failures for malformed JSON, unsupported stop reason, and truncated streams",
    () =>
      Effect.gen(function* () {
        let scenario = 0;
        const origin = yield* startHttpStub((_req, res) => {
          scenario += 1;
          if (scenario === 1) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("event: message_start\ndata: {not-valid-json\n\n");
            res.end();
          } else if (scenario === 2) {
            // Truncated after tool call start and partial args — never completes.
            writeSsePayloads(res, messagesFixture.exchanges[0]!.events.slice(0, 3));
          } else if (scenario === 3) {
            writeSsePayloads(res, [
              {
                type: "message_start",
                message: { id: "m1", type: "message", role: "assistant", content: [], usage: {} },
              },
              { type: "message_delta", delta: { stop_reason: "refusal" }, usage: {} },
              { type: "message_stop" },
            ]);
          } else if (scenario === 4) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "do-not-echo-this-secret-error" } })}\n\n`,
            );
            res.end();
          } else {
            writeSsePayloads(res, [
              {
                type: "error",
                error: { type: "overloaded_error", message: "Synthetic vendor detail." },
              },
            ]);
          }
        });

        const run = () =>
          Effect.scoped(
            callUpstreamMessages(glmRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        const malformed = yield* run();
        expect(malformed).toEqual([
          { type: "failed", failure: { code: "invalid-upstream-response" } },
        ]);

        const truncated = yield* run();
        expect(truncated.at(-1)).toEqual({
          type: "failed",
          failure: { code: "invalid-upstream-response" },
        });
        expect(truncated.some((e) => e.type === "completed")).toBe(false);

        const unsupportedStop = yield* run();
        expect(unsupportedStop).toEqual([
          { type: "failed", failure: { code: "invalid-upstream-response" } },
        ]);

        const streamError = yield* run();
        expect(streamError).toEqual([{ type: "failed", failure: { code: "rate-limited" } }]);
        expect(JSON.stringify(streamError)).not.toContain("do-not-echo-this-secret-error");
        expect(yield* run()).toEqual([
          { type: "failed", failure: { code: "upstream-overloaded" } },
        ]);
      }),
  );

  it.live(
    "enforces SSE frame size limits and cancels slow upstream streams when scope closes",
    () =>
      Effect.gen(function* () {
        const firstChunkSent = yield* Deferred.make<void>();
        const serverObservedClose = yield* Deferred.make<void>();
        let mode: "oversized" | "slow" = "oversized";

        const origin = yield* startHttpStub((req, res) => {
          if (mode === "oversized") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(512) } })}\n\n`,
            );
            res.end();
            return;
          }
          req.on("close", () => {
            Deferred.doneUnsafe(serverObservedClose, Exit.void);
          });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m_slow", type: "message", role: "assistant", content: [], usage: {} } })}\n\n`,
          );
          res.write(
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "slow-part" } })}\n\n`,
          );
          Deferred.doneUnsafe(firstChunkSent, Exit.void);
        });

        const oversizedEvents = yield* Effect.scoped(
          callUpstreamMessages(glmRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(
          Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),
          Effect.provideService(GatewayUpstreamLimitsRef, {
            ...DEFAULT_GATEWAY_UPSTREAM_LIMITS,
            maxSseEventBytes: 128,
          }),
        );
        expect(oversizedEvents).toEqual([
          { type: "failed", failure: { code: "invalid-upstream-response" } },
        ]);

        mode = "slow";
        const scope = yield* Scope.make();
        const gotFirstDelta = yield* Deferred.make<GatewayEvent>();
        const consumer = yield* Effect.forkDetach(
          Effect.gen(function* () {
            const stream = yield* callUpstreamMessages(
              glmRoute.id,
              FIXTURE_KEY,
              firstRoundRequest,
            ).pipe(
              Scope.provide(scope),
              Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),
            );
            yield* stream.pipe(
              Stream.runForEach((event) =>
                event.type === "text-delta"
                  ? Deferred.succeed(gotFirstDelta, event).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
              ),
            );
          }),
        );

        yield* Deferred.await(firstChunkSent);
        const delta = yield* Deferred.await(gotFirstDelta);
        expect(delta).toEqual({ type: "text-delta", index: 0, text: "slow-part" });

        yield* Fiber.interrupt(consumer);
        yield* Scope.close(scope, Exit.void);
        yield* Deferred.await(serverObservedClose);
      }),
  );

  it.live(
    "survives abort and connect timeout before response headers without unhandled errors",
    () =>
      Effect.gen(function* () {
        const childScript = [
          'import * as Effect from "effect/Effect";',
          'import * as Fiber from "effect/Fiber";',
          'import * as Redacted from "effect/Redacted";',
          'import * as Result from "effect/Result";',
          'import { DEFAULT_GATEWAY_UPSTREAM_LIMITS, GatewayUpstreamLimitsRef, GatewayUpstreamTestLoopbackOrigin } from "./src/gateway/upstreamHttp.ts";',
          'import { callUpstreamMessages } from "./src/gateway/upstreamMessages.ts";',
          "const origin = process.argv[1];",
          "const mode = process.argv[2];",
          'const credential = Redacted.make("fixture-only-preheader-key");',
          'const req = { input: [{ role: "user", content: [{ type: "text", text: "Hello" }] }], tools: [] };',
          'const op = callUpstreamMessages("glm-5.3", credential, req).pipe(',
          "  Effect.scoped,",
          "  Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),",
          ");",
          'if (mode === "timeout") {',
          "  const res = await Effect.runPromise(",
          "    op.pipe(",
          "      Effect.provideService(GatewayUpstreamLimitsRef, {",
          "        ...DEFAULT_GATEWAY_UPSTREAM_LIMITS,",
          "        connectTimeoutMs: 50,",
          "      }),",
          "      Effect.result,",
          "    ),",
          "  );",
          '  console.log(JSON.stringify({ code: Result.isFailure(res) ? res.failure.code : "ok" }));',
          "} else {",
          "  const fiber = Effect.runFork(op);",
          '  await new Promise((resolve) => { process.stdin.resume(); process.stdin.once("end", resolve); });',
          "  await Effect.runPromise(Fiber.interrupt(fiber));",
          "  console.log(JSON.stringify({ interrupted: true }));",
          "}",
        ].join("\n");

        for (const mode of ["abort", "timeout"] as const) {
          const admitted = yield* Deferred.make<void>();
          const socketClosed = yield* Deferred.make<void>();
          const origin = yield* startHttpStub((req) => {
            req.resume();
            req.socket.once("close", () => {
              Deferred.doneUnsafe(socketClosed, Exit.void);
            });
            Deferred.doneUnsafe(admitted, Exit.void);
          });

          const child = spawnTestNodeChild(childScript, [origin, mode]);
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
          });
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
          });

          yield* Deferred.await(admitted);
          child.stdin.end();

          const exitCode = yield* Effect.promise(() => waitForChildClose(child));
          yield* Deferred.await(socketClosed);

          expect(exitCode, `mode=${mode} stderr=${stderr}`).toBe(0);
          const parsed = decodeJsonValue(stdout.trim());
          if (mode === "timeout") {
            expect(parsed).toEqual({ code: "timeout" });
          } else {
            expect(parsed).toEqual({ interrupted: true });
          }
        }
      }),
  );

  it.live(
    "refuses altered routes, unknown route ids, and Host headers before opening a socket",
    () =>
      Effect.gen(function* () {
        let stubReached = false;
        const origin = yield* startHttpStub((_req, res) => {
          stubReached = true;
          res.writeHead(200, { "content-type": "text/event-stream" }).end();
        });

        const altered = {
          ...glmRoute,
          origin,
          path: "/altered-path",
          authHeader: "x-altered-auth",
        };
        const alteredFailure = yield* Effect.scoped(
          callUpstreamMessages(
            altered as unknown as GatewayRouteId,
            FIXTURE_KEY,
            firstRoundRequest,
          ),
        ).pipe(Effect.flip);
        expect(alteredFailure).toEqual({ code: "route-unavailable" });

        const unknownFailure = yield* Effect.scoped(
          callUpstreamMessages(
            "unknown-route" as unknown as GatewayRouteId,
            FIXTURE_KEY,
            firstRoundRequest,
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin), Effect.flip);
        expect(unknownFailure).toEqual({ code: "route-unavailable" });

        const nonLoopbackOriginFailure = yield* Effect.scoped(
          callUpstreamMessages(glmRoute.id, FIXTURE_KEY, firstRoundRequest),
        ).pipe(
          Effect.provideService(GatewayUpstreamTestLoopbackOrigin, "https://example.invalid"),
          Effect.flip,
        );
        expect(nonLoopbackOriginFailure).toEqual({ code: "upstream-unavailable" });

        for (const badHeaders of [
          { Host: "evil.invalid" },
          { host: "evil.invalid" },
          { Authorization: "Bearer spoofed" },
          { "Content-Length": "1" },
          { "x-unlisted": "1" },
        ] as readonly Readonly<Record<string, string>>[]) {
          const headerFailure = yield* Effect.scoped(
            openUpstreamSseStream({
              routeId: glmRoute.id,
              wire: "messages",
              apiKey: FIXTURE_KEY,
              body: makeUpstreamRequestBody(Buffer.from("{}")),
              extraHeaders: badHeaders,
              decoder: { onEvent: () => ({ events: [], done: true }), onEof: () => [] },
            }),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin), Effect.flip);
          expect(headerFailure).toEqual({ code: "invalid-input" });
        }
        expect(stubReached).toBe(false);
      }),
  );

  it.live(
    "blocks reflected credentials across fields and chunk splits while forwarding ordinary text unchanged",
    () =>
      Effect.gen(function* () {
        const syntheticSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24)}`;
        const syntheticKey = Redacted.make(syntheticSecret);
        const msgStart = {
          type: "message_start",
          message: { id: "m_ref", type: "message", role: "assistant", content: [], usage: {} },
        };

        type Scenario = {
          readonly name: string;
          readonly payloads: readonly Readonly<Record<string, unknown>>[];
          readonly keepOpen?: boolean;
        };

        const scenarios: readonly Scenario[] = [
          {
            name: "text-2-chunks",
            keepOpen: true,
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: `before:${syntheticSecret.slice(0, 10)}` },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: `${syntheticSecret.slice(10)}:after` },
              },
            ],
          },
          {
            name: "text-many-chunks",
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              ...[...syntheticSecret].map((ch) => ({
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: ch },
              })),
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "tool-id",
            payloads: [
              msgStart,
              {
                type: "content_block_start",
                index: 0,
                content_block: {
                  type: "tool_use",
                  id: `call_${syntheticSecret}`,
                  name: "fixture_echo",
                  input: {},
                },
              },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "tool-name",
            payloads: [
              msgStart,
              {
                type: "content_block_start",
                index: 0,
                content_block: {
                  type: "tool_use",
                  id: "call_1",
                  name: `fn_${syntheticSecret}`,
                  input: {},
                },
              },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "tool-args-2-chunks",
            payloads: [
              msgStart,
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "input_json_delta",
                  partial_json: `{"value":"${syntheticSecret.slice(0, 9)}`,
                },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "input_json_delta",
                  partial_json: `${syntheticSecret.slice(9)}"}`,
                },
              },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "tool-args-many-chunks",
            payloads: [
              msgStart,
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: '{"v":"' },
              },
              ...[...syntheticSecret].map((ch) => ({
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: ch },
              })),
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: '"}' },
              },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "stop-sequence",
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "ok" },
              },
              { type: "content_block_stop", index: 0 },
              {
                type: "message_delta",
                delta: { stop_reason: "stop_sequence", stop_sequence: syntheticSecret },
                usage: {},
              },
              { type: "message_stop" },
            ],
          },
        ];

        let scenarioIdx = 0;
        let openSocketClosed: Deferred.Deferred<void> | undefined;
        const origin = yield* startHttpStub((req, res) => {
          const current = scenarios[scenarioIdx++];
          if (current !== undefined) {
            if (current.keepOpen) {
              req.socket.once("close", () => {
                if (openSocketClosed !== undefined) {
                  Deferred.doneUnsafe(openSocketClosed, Exit.void);
                }
              });
              res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
              for (const payload of current.payloads) {
                const eventName = typeof payload.type === "string" ? payload.type : "message";
                res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
              }
              return;
            }
            writeSsePayloads(res, current.payloads);
            return;
          }
          // Non-matching ordinary fragments + partial-prefix false alarm
          writeSsePayloads(res, [
            msgStart,
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Hello " },
            },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "!" } },
            { type: "content_block_stop", index: 0 },
            { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 1,
              delta: { type: "text_delta", text: syntheticSecret.slice(0, 6) },
            },
            {
              type: "content_block_delta",
              index: 1,
              delta: { type: "text_delta", text: "-safe" },
            },
            { type: "content_block_stop", index: 1 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
            { type: "message_stop" },
          ]);
        });

        for (const scenario of scenarios) {
          if (scenario.keepOpen) {
            openSocketClosed = yield* Deferred.make<void>();
          }
          const events = yield* Effect.scoped(
            callUpstreamMessages(glmRoute.id, syntheticKey, firstRoundRequest).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(
            Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),
            Effect.provideService(GatewayUpstreamLimitsRef, {
              ...DEFAULT_GATEWAY_UPSTREAM_LIMITS,
              inactivityTimeoutMs: 100,
            }),
          );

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
          if (scenario.keepOpen && openSocketClosed !== undefined) {
            yield* Deferred.await(openSocketClosed);
          }
        }

        // Ordinary text is forwarded fragment for fragment unchanged; partial prefix releases on mismatch.
        const benign = yield* Effect.scoped(
          callUpstreamMessages(glmRoute.id, syntheticKey, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        expect(
          benign
            .filter((e) => e.type === "text-delta" && e.index === 0)
            .map((e) => (e.type === "text-delta" ? e.text : "")),
        ).toEqual(["Hello ", "world", "!"]);
        expect(
          benign
            .filter((e) => e.type === "text-delta" && e.index === 1)
            .map((e) => (e.type === "text-delta" ? e.text : ""))
            .join(""),
        ).toBe(`${syntheticSecret.slice(0, 6)}-safe`);
        expect(benign.at(-1)).toMatchObject({ type: "completed", stopReason: "end-turn" });
      }),
  );

  it.live(
    "blocks credentials split across separate text blocks while delivering prefix-ending blocks in full",
    () =>
      Effect.gen(function* () {
        const syntheticSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24)}`;
        const syntheticKey = Redacted.make(syntheticSecret);
        const msgStart = {
          type: "message_start",
          message: { id: "m_split", type: "message", role: "assistant", content: [], usage: {} },
        };

        const blockedScenarios: readonly {
          readonly name: string;
          readonly payloads: readonly Readonly<Record<string, unknown>>[];
          readonly expectedBlock0Text: string;
        }[] = [
          {
            name: "two-text-blocks",
            expectedBlock0Text: syntheticSecret.slice(0, 12),
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: syntheticSecret.slice(0, 12) },
              },
              { type: "content_block_stop", index: 0 },
              { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 1,
                delta: { type: "text_delta", text: syntheticSecret.slice(12) },
              },
              { type: "content_block_stop", index: 1 },
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "text-to-next-block-first-delta-final-char",
            expectedBlock0Text: `before:${syntheticSecret.slice(0, -1)}`,
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: `before:${syntheticSecret.slice(0, -1)}` },
              },
              { type: "content_block_stop", index: 0 },
              { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 1,
                delta: { type: "text_delta", text: `${syntheticSecret.slice(-1)}:after` },
              },
              { type: "content_block_stop", index: 1 },
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "text-to-next-block-start-text",
            expectedBlock0Text: syntheticSecret.slice(0, 12),
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: syntheticSecret.slice(0, 12) },
              },
              { type: "content_block_stop", index: 0 },
              {
                type: "content_block_start",
                index: 1,
                content_block: { type: "text", text: syntheticSecret.slice(12) },
              },
              { type: "content_block_stop", index: 1 },
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
              { type: "message_stop" },
            ],
          },
        ];

        let idx = 0;
        const origin = yield* startHttpStub((_req, res) => {
          const current = blockedScenarios[idx++];
          if (current !== undefined) {
            writeSsePayloads(res, current.payloads);
            return;
          }
          // Ordinary text whose blocks end with credential prefixes without completing it.
          writeSsePayloads(res, [
            msgStart,
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: `hello ${syntheticSecret.slice(0, 8)}` },
            },
            { type: "content_block_stop", index: 0 },
            { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 1,
              delta: { type: "text_delta", text: "-safe" },
            },
            { type: "content_block_stop", index: 1 },
            { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 2,
              delta: { type: "text_delta", text: syntheticSecret.slice(0, 6) },
            },
            { type: "content_block_stop", index: 2 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
            { type: "message_stop" },
          ]);
        });

        for (const scenario of blockedScenarios) {
          const events = yield* Effect.scoped(
            callUpstreamMessages(glmRoute.id, syntheticKey, firstRoundRequest).pipe(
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
          const allText = events
            .filter((e) => e.type === "text-delta")
            .map((e) => (e.type === "text-delta" ? e.text : ""))
            .join("");
          expect(allText.includes(syntheticSecret), scenario.name).toBe(false);
          expect(
            events
              .filter((e) => e.type === "text-delta" && e.index === 0)
              .map((e) => (e.type === "text-delta" ? e.text : ""))
              .join(""),
            scenario.name,
          ).toBe(scenario.expectedBlock0Text);
          expect(
            events.some((e) => e.type === "text-delta" && e.index === 1),
            scenario.name,
          ).toBe(false);
        }

        const benign = yield* Effect.scoped(
          callUpstreamMessages(glmRoute.id, syntheticKey, firstRoundRequest).pipe(
            Effect.flatMap(Stream.runCollect),
          ),
        ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin));

        const textByBlock = (index: number) =>
          benign
            .filter((e) => e.type === "text-delta" && e.index === index)
            .map((e) => (e.type === "text-delta" ? e.text : ""))
            .join("");

        expect(textByBlock(0)).toBe(`hello ${syntheticSecret.slice(0, 8)}`);
        expect(textByBlock(1)).toBe("-safe");
        expect(textByBlock(2)).toBe(syntheticSecret.slice(0, 6));
        expect(benign.at(-1)).toMatchObject({ type: "completed", stopReason: "end-turn" });
      }),
  );

  it.live(
    "refuses concurrent Messages content blocks at the second start and deltas for non-open blocks while closing the upstream socket",
    () =>
      Effect.gen(function* () {
        const syntheticSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24)}`;
        const syntheticKey = Redacted.make(syntheticSecret);
        const msgStart = {
          type: "message_start",
          message: { id: "m_seq", type: "message", role: "assistant", content: [], usage: {} },
        };

        const scenarios: readonly {
          readonly name: string;
          readonly payloads: readonly Readonly<Record<string, unknown>>[];
          readonly forbiddenStartIndex?: number;
        }[] = [
          {
            name: "interleaved-text-blocks-with-split-credential",
            forbiddenStartIndex: 1,
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: syntheticSecret.slice(0, 12) },
              },
              { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 1,
                delta: { type: "text_delta", text: "ordinary interleaving text" },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: syntheticSecret.slice(12) },
              },
              { type: "content_block_stop", index: 1 },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "tool-block-started-while-text-block-open",
            forbiddenStartIndex: 1,
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_start",
                index: 1,
                content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
              },
            ],
          },
          {
            name: "delta-for-closed-block-while-next-block-open",
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "first" },
              },
              { type: "content_block_stop", index: 0 },
              { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "stale" },
              },
            ],
          },
          {
            name: "delta-for-different-index-while-block-open",
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 1,
                delta: { type: "text_delta", text: "wrong-index" },
              },
            ],
          },
        ];

        let idx = 0;
        let socketClosed: Deferred.Deferred<void> | undefined;
        const origin = yield* startHttpStub((req, res) => {
          const current = scenarios[idx++];
          if (current === undefined) {
            res.writeHead(500).end();
            return;
          }
          req.socket.once("close", () => {
            if (socketClosed !== undefined) {
              Deferred.doneUnsafe(socketClosed, Exit.void);
            }
          });
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          for (const payload of current.payloads) {
            const eventName = typeof payload.type === "string" ? payload.type : "message";
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
          }
          // Leave response open to verify refusal destroys the upstream socket immediately.
        });

        for (const scenario of scenarios) {
          socketClosed = yield* Deferred.make<void>();
          const events = yield* Effect.scoped(
            callUpstreamMessages(glmRoute.id, syntheticKey, firstRoundRequest).pipe(
              Effect.flatMap(Stream.runCollect),
            ),
          ).pipe(
            Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),
            Effect.provideService(GatewayUpstreamLimitsRef, {
              ...DEFAULT_GATEWAY_UPSTREAM_LIMITS,
              inactivityTimeoutMs: 100,
            }),
          );

          expect(events.at(-1), scenario.name).toEqual({
            type: "failed",
            failure: { code: "invalid-upstream-response" },
          });
          expect(
            events.some((e) => e.type === "completed"),
            scenario.name,
          ).toBe(false);
          if (scenario.forbiddenStartIndex !== undefined) {
            expect(
              events.some(
                (e) =>
                  (e.type === "text-start" || e.type === "tool-call-start") &&
                  e.index === scenario.forbiddenStartIndex,
              ),
              scenario.name,
            ).toBe(false);
          }
          const serialized = JSON.stringify(events);
          expect(serialized.includes(syntheticSecret), scenario.name).toBe(false);
          expect(serialized.includes(syntheticSecret.slice(0, 12)), scenario.name).toBe(false);
          yield* Deferred.await(socketClosed);
        }
      }),
  );

  it.live(
    "fails without block-end or completion on malformed tool JSON or tool_use stop without valid calls",
    () =>
      Effect.gen(function* () {
        const msgStart = {
          type: "message_start",
          message: { id: "m_tool_bad", type: "message", role: "assistant", content: [], usage: {} },
        };
        const scenarios: readonly {
          readonly name: string;
          readonly payloads: readonly Readonly<Record<string, unknown>>[];
        }[] = [
          {
            name: "truncated-json",
            payloads: [
              msgStart,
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
            ],
          },
          {
            name: "non-object-json",
            payloads: [
              msgStart,
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: '["not","an","object"]' },
              },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "tool-stop-with-no-calls",
            payloads: [
              msgStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "no tool here" },
              },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ],
          },
          {
            name: "whitespace-only-arguments",
            payloads: [
              msgStart,
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: "   " },
              },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
              { type: "message_stop" },
            ],
          },
        ];

        let idx = 0;
        const origin = yield* startHttpStub((_req, res) => {
          const current = scenarios[idx++];
          if (current !== undefined) {
            writeSsePayloads(res, current.payloads);
            return;
          }
          res.writeHead(500).end();
        });

        for (const scenario of scenarios) {
          const events = yield* Effect.scoped(
            callUpstreamMessages(glmRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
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
          if (scenario.name !== "tool-stop-with-no-calls") {
            expect(
              events.some((e) => e.type === "block-end"),
              scenario.name,
            ).toBe(false);
          }
        }
      }),
  );

  it.live("treats absent or empty Messages tool arguments as an empty object exactly once", () =>
    Effect.gen(function* () {
      const msgStart = {
        type: "message_start",
        message: { id: "m_tool_empty", type: "message", role: "assistant", content: [], usage: {} },
      };

      const scenarios: readonly {
        readonly name: string;
        readonly payloads: readonly Readonly<Record<string, unknown>>[];
      }[] = [
        {
          name: "absent-arguments",
          payloads: [
            msgStart,
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
            },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
            { type: "message_stop" },
          ],
        },
        {
          name: "empty-arguments",
          payloads: [
            msgStart,
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: "" },
            },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
            { type: "message_stop" },
          ],
        },
        {
          name: "explicit-empty-object",
          payloads: [
            msgStart,
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "call_1", name: "fixture_echo", input: {} },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: "{}" },
            },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
            { type: "message_stop" },
          ],
        },
      ];

      let idx = 0;
      const origin = yield* startHttpStub((_req, res) => {
        const current = scenarios[idx++];
        if (current !== undefined) {
          writeSsePayloads(res, current.payloads);
          return;
        }
        res.writeHead(500).end();
      });

      for (const scenario of scenarios) {
        const events = yield* Effect.scoped(
          callUpstreamMessages(glmRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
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

  it.live("rejects sparse or reused block indices and output after message_delta stop_reason", () =>
    Effect.gen(function* () {
      const msgStart = {
        type: "message_start",
        message: { id: "m_idx", type: "message", role: "assistant", content: [], usage: {} },
      };
      const scenarios: readonly {
        readonly name: string;
        readonly payloads: readonly Readonly<Record<string, unknown>>[];
      }[] = [
        {
          name: "sparse-index",
          payloads: [
            msgStart,
            { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "hi" } },
            { type: "content_block_stop", index: 3 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
            { type: "message_stop" },
          ],
        },
        {
          name: "reused-index",
          payloads: [
            msgStart,
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "a" } },
            { type: "content_block_stop", index: 0 },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "b" } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
            { type: "message_stop" },
          ],
        },
        {
          name: "second-stop-reason",
          payloads: [
            msgStart,
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
            { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: {} },
            { type: "message_stop" },
          ],
        },
        {
          name: "block-after-stop-reason",
          payloads: [
            msgStart,
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
            { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
            { type: "content_block_stop", index: 1 },
            { type: "message_stop" },
          ],
        },
      ];

      let idx = 0;
      const origin = yield* startHttpStub((_req, res) => {
        const current = scenarios[idx++];
        if (current !== undefined) {
          writeSsePayloads(res, current.payloads);
          return;
        }
        res.writeHead(500).end();
      });

      for (const scenario of scenarios) {
        const events = yield* Effect.scoped(
          callUpstreamMessages(glmRoute.id, FIXTURE_KEY, firstRoundRequest).pipe(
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
      }
    }),
  );

  it.live("does not emit the vendor credential to stderr under NODE_DEBUG=http,https,net,tls", () =>
    Effect.gen(function* () {
      const syntheticSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`;
      let httpSawAuth = false;
      const httpOrigin = yield* startHttpStub((req, res) => {
        httpSawAuth = req.headers.authorization === `Bearer ${syntheticSecret}`;
        writeSsePayloads(res, [
          {
            type: "message_start",
            message: { id: "m_dbg", type: "message", role: "assistant", content: [], usage: {} },
          },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
          { type: "message_stop" },
        ]);
      });
      const httpsOrigin = yield* startHttpsStub((_req, res) => {
        res.writeHead(200).end();
      });

      const childScript = [
        'import { text } from "node:stream/consumers";',
        'import * as Effect from "effect/Effect";',
        'import * as Redacted from "effect/Redacted";',
        'import * as Result from "effect/Result";',
        'import * as Stream from "effect/Stream";',
        'import { GatewayUpstreamTestLoopbackOrigin } from "./src/gateway/upstreamHttp.ts";',
        'import { callUpstreamMessages } from "./src/gateway/upstreamMessages.ts";',
        "const { origin, secret } = JSON.parse(await text(process.stdin));",
        'const req = { input: [{ role: "user", content: [{ type: "text", text: "Hello" }] }], tools: [] };',
        'const res = await Effect.runPromise(callUpstreamMessages("glm-5.3", Redacted.make(secret), req).pipe(',
        "  Effect.flatMap(Stream.runCollect),",
        "  Effect.scoped,",
        "  Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin),",
        "  Effect.result,",
        "));",
        "console.log(JSON.stringify({ ok: Result.isSuccess(res), code: Result.isFailure(res) ? res.failure.code : undefined }));",
      ].join("\n");

      for (const [label, origin] of [
        ["http", httpOrigin],
        ["https", httpsOrigin],
      ] as const) {
        const child = spawnTestNodeChild(childScript, [], {
          NODE_DEBUG: "http,https,net,tls",
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.stdin.end(JSON.stringify({ origin, secret: syntheticSecret }));

        const exitCode = yield* Effect.promise(() => waitForChildClose(child));
        const stderrContainsCredential = stderr.includes(syntheticSecret);
        expect(exitCode, label).toBe(0);
        expect(stderrContainsCredential, label).toBe(false);
        const parsed = decodeJsonValue(stdout.trim());
        if (label === "http") {
          expect(parsed).toEqual({ ok: true });
        } else {
          expect(parsed).toEqual({ ok: false, code: "upstream-unavailable" });
        }
      }
      expect(httpSawAuth).toBe(true);
    }),
  );

  it.live(
    "encodes large same-role block arrays without RangeError and classifies malformed credentials without defects",
    () =>
      Effect.gen(function* () {
        const manyBlocks = Array.from({ length: 140_000 }, () => ({
          type: "text" as const,
          text: "x",
        }));
        const encoded = encodeUpstreamMessagesBody(glmRoute.id, {
          input: [
            { role: "user", content: [{ type: "text", text: "first" }] },
            { role: "user", content: manyBlocks },
          ],
          tools: [],
        });
        expect(Result.isSuccess(encoded)).toBe(true);
        if (Result.isSuccess(encoded)) {
          expect(encoded.success.messages[0]?.content).toHaveLength(140_001);
        }

        let stubReached = false;
        const origin = yield* startHttpStub((_req, res) => {
          stubReached = true;
          res.writeHead(200, { "content-type": "text/event-stream" }).end();
        });

        const baseSecret = `gw_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 16)}`;
        for (const badSecret of [
          `${baseSecret}\ninjected`,
          `${baseSecret}\rinjected`,
          `${baseSecret}\0null`,
          `${baseSecret}\u0100nonlatin`,
        ]) {
          const exit = yield* Effect.exit(
            Effect.scoped(
              callUpstreamMessages(glmRoute.id, Redacted.make(badSecret), firstRoundRequest),
            ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin)),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(exit.cause.reasons.some((r) => r._tag === "Die")).toBe(false);
            const failReason = exit.cause.reasons.find((r) => r._tag === "Fail");
            expect(failReason?._tag === "Fail" && failReason.error).toEqual({
              code: "authentication",
            });
            expect(JSON.stringify(exit.cause).includes(baseSecret)).toBe(false);
          }
        }

        const badHeaderExit = yield* Effect.exit(
          Effect.scoped(
            openUpstreamSseStream({
              routeId: glmRoute.id,
              wire: "messages",
              apiKey: FIXTURE_KEY,
              body: makeUpstreamRequestBody(Buffer.from("{}")),
              extraHeaders: { "anthropic-version": "2023-06-01\r\nX-Injected: 1" },
              decoder: { onEvent: () => ({ events: [], done: true }), onEof: () => [] },
            }),
          ).pipe(Effect.provideService(GatewayUpstreamTestLoopbackOrigin, origin)),
        );
        expect(Exit.isFailure(badHeaderExit)).toBe(true);
        if (Exit.isFailure(badHeaderExit)) {
          expect(badHeaderExit.cause.reasons.some((r) => r._tag === "Die")).toBe(false);
          const failReason = badHeaderExit.cause.reasons.find((r) => r._tag === "Fail");
          expect(failReason?._tag === "Fail" && failReason.error).toEqual({
            code: "invalid-input",
          });
        }

        expect(stubReached).toBe(false);
      }),
  );
});
