// @effect-diagnostics nodeBuiltinImport:off -- Scripted child process tests use a local rendezvous socket and process.execPath.
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import fixture from "./fixtures/gateway-protocol.json" with { type: "json" };
import {
  OmpGatewayExchangeError,
  OmpGatewayProcessError,
  buildManagedOmpGatewayEnv,
  spawnManagedOmpGatewayProcess,
  type OmpGatewayAuthFlowEvent,
  type OmpGatewaySseStreamItem,
} from "./gatewayProcess.ts";
import {
  ensureManagedGatewayChildGone,
  makePosixProcessInspector,
} from "./gatewayProcessIdentity.ts";
import { OMP_GATEWAY_PROTOCOL } from "./gatewayProtocol.ts";

const testLayer = NodeServices.layer;

const SCRIPTED_CHILD_SOURCE = String.raw`
import * as net from "node:net";

const mode = process.env.SCRIPTED_MODE ?? "normal";
const rendezvousPort = process.env.RENDEZVOUS_PORT ? Number(process.env.RENDEZVOUS_PORT) : 0;
let childGeneration = 1;
let profileId = "profile-1";
let credentialGeneration = 2;
let accountState = "signed-in";
let activeFlowId = null;
const sseExchanges = new Map();
const canceledExchanges = [];

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function accountSnapshot(overrides = {}) {
  const hasGrant = accountState !== "signed-out";
  return {
    credentialGeneration,
    state: accountState,
    accountLabel: hasGrant ? "fixture@example.invalid (Fixture Org)" : null,
    lineageTag: hasGrant ? "lineage-fixture-a" : null,
    authorizedAt: hasGrant ? "2026-11-01T00:00:00.000Z" : null,
    estimatedExpiresAt: hasGrant ? "2026-12-01T00:00:00.000Z" : null,
    invalidatedReason: null,
    refresherActive: accountState === "signed-in",
    ...overrides,
  };
}

function connectRendezvous(tag, onRelease) {
  if (!rendezvousPort) {
    onRelease();
    return;
  }
  const socket = net.createConnection({ host: "127.0.0.1", port: rendezvousPort }, () => {
    socket.write(tag + "\n");
  });
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    if (buf.includes("go\n")) {
      socket.end();
      onRelease();
    }
  });
}

function pumpSse(ex) {
  while (!ex.done && ex.nextSeq < ex.total && ex.credits > 0) {
    const seq = ex.nextSeq++;
    ex.credits -= 1;
    writeFrame({
      type: "exchange.sse",
      childGeneration,
      exchangeId: ex.exchangeId,
      seq,
      event: "response.output_text.delta",
      data: { delta: "chunk-" + seq, seq },
    });
    if (mode === "ignore-credits" && seq === 1) {
      // Emit extra frames without credits to verify parent breaks the channel.
      for (let i = 0; i < 4; i++) {
        writeFrame({
          type: "exchange.sse",
          childGeneration,
          exchangeId: ex.exchangeId,
          seq: ex.nextSeq++,
          event: "response.output_text.delta",
          data: { delta: "overflow-" + i },
        });
      }
      ex.done = true;
      return;
    }
  }
  if (!ex.done && ex.nextSeq >= ex.total) {
    ex.done = true;
    sseExchanges.delete(ex.exchangeId);
    writeFrame({
      type: "exchange.end",
      childGeneration,
      exchangeId: ex.exchangeId,
      attestedModel: "anthropic/claude-opus-5-5",
      terminal: {
        status: "completed",
        stopReason: "end-turn",
        usage: { inputTokens: 12, outputTokens: ex.total, cachedInputTokens: 4 },
      },
    });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (buffer.includes("\n")) {
    const idx = buffer.indexOf("\n");
    const line = buffer.slice(0, idx).replace(/\r$/, "");
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const frame = JSON.parse(line);
    handleFrame(frame);
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});

function handleFrame(frame) {
  if (frame.type === "hello") {
    childGeneration = frame.childGeneration;
    profileId = frame.profileId;
    if (mode === "startup-lease-held") {
      writeFrame({ type: "startup_error", childGeneration, code: "profile-lease-held" });
      process.exit(0);
    }
    if (mode === "wrong-provenance") {
      writeFrame({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion: "19.1.0-ws.900099.9",
        ompCommit: "9".repeat(40),
        t3Commit: "8".repeat(40),
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: accountSnapshot(),
      });
      return;
    }
    if (mode === "malformed-line") {
      process.stdout.write("{not-json\n");
      return;
    }
    writeFrame({
      type: "ready",
      protocolVersion: 1,
      profileFormatVersion: 1,
      capability: "managed-responses-gateway-v1",
      childGeneration,
      profileId,
      runtimeVersion: "19.1.0-ws.900012.1",
      ompCommit: "1".repeat(40),
      t3Commit: "2".repeat(40),
      allowedModels: ["anthropic/claude-opus-5-5"],
      account: accountSnapshot(),
    });
    return;
  }

  if (frame.type === "status.get") {
    if (mode === "wrong-generation") {
      writeFrame({
        type: "status.result",
        childGeneration: childGeneration + 99,
        requestId: frame.requestId,
        account: accountSnapshot(),
      });
      return;
    }
    writeFrame({
      type: "status.result",
      childGeneration,
      requestId: frame.requestId,
      account: accountSnapshot(),
    });
    return;
  }

  if (frame.type === "auth.start") {
    if (mode === "auth-port-in-use") {
      writeFrame({
        type: "auth.failed",
        childGeneration,
        flowId: frame.flowId,
        code: "port-in-use",
        listenerClosed: true,
      });
      return;
    }
    activeFlowId = frame.flowId;
    const listenerBound = mode === "bad-manual-listener" ? true : frame.mode === "local-callback";
    const authorizationUrl =
      mode === "bad-auth-url"
        ? "https://claude.ai/oauth/authorize?state=s1&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge=c1&code_challenge_method=S256&code_verifier=leaked"
        : "https://claude.ai/oauth/authorize?response_type=code&client_id=synthetic-client&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge=synthetic-challenge-0123456789&code_challenge_method=S256&state=synthetic-state-01";
    writeFrame({
      type: "auth.authorize",
      childGeneration,
      requestId: frame.requestId,
      flowId: frame.flowId,
      authorizationUrl,
      redirectUri: "http://localhost:54545/callback",
      listenerBound,
      expiresAt: "2026-11-24T17:05:00.000Z",
    });
    return;
  }

  if (frame.type === "auth.manual_input") {
    const ok = activeFlowId === frame.flowId;
    writeFrame({
      type: "auth.manual_input_result",
      childGeneration,
      requestId: frame.requestId,
      flowId: frame.flowId,
      accepted: ok,
      ...(ok ? {} : { reason: "flow-not-found" }),
    });
    if (ok) {
      writeFrame({ type: "auth.callback_closed", childGeneration, flowId: frame.flowId, port: 54545 });
      writeFrame({ type: "auth.verifying", childGeneration, flowId: frame.flowId });
      credentialGeneration += 1;
      accountState = "signed-in";
      activeFlowId = null;
      writeFrame({
        type: "auth.completed",
        childGeneration,
        flowId: frame.flowId,
        account: accountSnapshot(),
      });
    }
    return;
  }

  if (frame.type === "auth.cancel") {
    const cancelled = activeFlowId === frame.flowId;
    activeFlowId = null;
    writeFrame({
      type: "auth.cancel_result",
      childGeneration,
      requestId: frame.requestId,
      flowId: frame.flowId,
      cancelled,
      listenerClosed: true,
    });
    return;
  }

  if (frame.type === "auth.sign_out") {
    credentialGeneration += 1;
    accountState = "signed-out";
    writeFrame({
      type: "auth.sign_out_result",
      childGeneration,
      requestId: frame.requestId,
      account: accountSnapshot(),
    });
    return;
  }

  if (frame.type === "exchange.start") {
    if (frame.body.scenario === "stderr-noise") {
      const decoyMalformed = "{not-valid-json-on-stderr\n";
      const decoyAccount =
        JSON.stringify({
          type: "account.updated",
          childGeneration,
          account: {
            credentialGeneration: credentialGeneration + 10,
            state: "invalidated",
            accountLabel: "decoy-stderr@example.invalid",
            lineageTag: "lineage-fixture-a",
            authorizedAt: "2026-11-01T00:00:00.000Z",
            estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
            invalidatedReason: "denied",
            refresherActive: false,
          },
        }) + "\n";
      const opaqueNoise = "stderr-diagnostic-noise-0123456789abcdef\n".repeat(7000);
      const stderrPayload = decoyMalformed + decoyAccount + opaqueNoise;
      const stderrBytesWritten = Buffer.byteLength(stderrPayload, "utf8");
      process.stderr.write(stderrPayload, () => {
        writeFrame({
          type: "exchange.headers",
          childGeneration,
          exchangeId: frame.exchangeId,
          status: 200,
          contentType: "application/json",
          attestedModel: "anthropic/claude-opus-5-5",
          credentialGeneration: frame.credentialGeneration,
        });
        writeFrame({
          type: "exchange.json",
          childGeneration,
          exchangeId: frame.exchangeId,
          attestedModel: "anthropic/claude-opus-5-5",
          body: {
            id: "resp_stderr_ok",
            model: "anthropic/claude-opus-5-5",
            stderrBytesWritten,
          },
          terminal: {
            status: "completed",
            stopReason: "end-turn",
            usage: { inputTokens: 8, outputTokens: 2 },
          },
        });
      });
      return;
    }
    if (frame.body.scenario === "echo-payload-size") {
      const payload = typeof frame.body.payload === "string" ? frame.body.payload : "";
      writeFrame({
        type: "exchange.headers",
        childGeneration,
        exchangeId: frame.exchangeId,
        status: 200,
        contentType: "application/json",
        attestedModel: "anthropic/claude-opus-5-5",
        credentialGeneration: frame.credentialGeneration,
      });
      writeFrame({
        type: "exchange.json",
        childGeneration,
        exchangeId: frame.exchangeId,
        attestedModel: "anthropic/claude-opus-5-5",
        body: {
          id: "resp_echo",
          model: "anthropic/claude-opus-5-5",
          exchangeId: frame.exchangeId,
          marker: frame.body.marker,
          payloadBytes: Buffer.byteLength(payload, "utf8"),
        },
        terminal: {
          status: "completed",
          stopReason: "end-turn",
          usage: { inputTokens: 10, outputTokens: 2 },
        },
      });
      return;
    }
    if (frame.body.scenario === "rate-limited") {
      writeFrame({
        type: "exchange.error",
        childGeneration,
        exchangeId: frame.exchangeId,
        phase: "pre-headers",
        code: "rate-limited",
        status: 429,
        retryAfterSeconds: 45,
      });
      return;
    }
    if (frame.body.scenario === "oversized-sse") {
      writeFrame({
        type: "exchange.headers",
        childGeneration,
        exchangeId: frame.exchangeId,
        status: 200,
        contentType: "text/event-stream",
        attestedModel: "anthropic/claude-opus-5-5",
        credentialGeneration: frame.credentialGeneration,
      });
      writeFrame({
        type: "exchange.sse",
        childGeneration,
        exchangeId: frame.exchangeId,
        seq: 0,
        event: "response.output_text.delta",
        data: { delta: "x".repeat(300 * 1024) },
      });
      return;
    }
    if (frame.body.scenario === "mid-stream-invalidated") {
      writeFrame({
        type: "exchange.headers",
        childGeneration,
        exchangeId: frame.exchangeId,
        status: 200,
        contentType: "text/event-stream",
        attestedModel: "anthropic/claude-opus-5-5",
        credentialGeneration: frame.credentialGeneration,
      });
      writeFrame({
        type: "exchange.sse",
        childGeneration,
        exchangeId: frame.exchangeId,
        seq: 0,
        event: "response.output_text.delta",
        data: { delta: "partial" },
      });
      credentialGeneration += 1;
      accountState = "invalidated";
      writeFrame({
        type: "exchange.error",
        childGeneration,
        exchangeId: frame.exchangeId,
        phase: "streaming",
        code: "sign-in-invalidated",
        status: 401,
        account: accountSnapshot({ invalidatedReason: "token-exchange-failed" }),
      });
      return;
    }
    if (!frame.stream) {
      writeFrame({
        type: "exchange.headers",
        childGeneration,
        exchangeId: frame.exchangeId,
        status: 200,
        contentType: "application/json",
        attestedModel: "anthropic/claude-opus-5-5",
        credentialGeneration: frame.credentialGeneration,
      });
      writeFrame({
        type: "exchange.json",
        childGeneration,
        exchangeId: frame.exchangeId,
        attestedModel: "anthropic/claude-opus-5-5",
        body: { id: "resp_1", model: "anthropic/claude-opus-5-5", output_text: "ok" },
        terminal: {
          status: "completed",
          stopReason: "end-turn",
          usage: { inputTokens: 10, outputTokens: 2 },
        },
      });
      return;
    }
    writeFrame({
      type: "exchange.headers",
      childGeneration,
      exchangeId: frame.exchangeId,
      status: 200,
      contentType: "text/event-stream",
      attestedModel: "anthropic/claude-opus-5-5",
      credentialGeneration: frame.credentialGeneration,
    });
    if (frame.body.scenario === "hold-until-cancel") {
      sseExchanges.set(frame.exchangeId, {
        exchangeId: frame.exchangeId,
        credits: frame.initialCredits,
        nextSeq: 0,
        total: 100,
        done: false,
        held: true,
      });
      writeFrame({
        type: "exchange.sse",
        childGeneration,
        exchangeId: frame.exchangeId,
        seq: 0,
        event: "response.output_text.delta",
        data: { delta: "held-0" },
      });
      return;
    }
    const total = typeof frame.body.chunks === "number" ? frame.body.chunks : 6;
    const ex = {
      exchangeId: frame.exchangeId,
      credits: frame.initialCredits,
      nextSeq: 0,
      total,
      done: false,
      held: false,
    };
    sseExchanges.set(frame.exchangeId, ex);
    pumpSse(ex);
    return;
  }

  if (frame.type === "exchange.pull") {
    const ex = sseExchanges.get(frame.exchangeId);
    if (ex && !ex.done && !ex.held) {
      ex.credits += frame.credits;
      pumpSse(ex);
    }
    return;
  }

  if (frame.type === "exchange.cancel") {
    canceledExchanges.push(frame.exchangeId);
    const ex = sseExchanges.get(frame.exchangeId);
    if (ex) {
      ex.done = true;
      sseExchanges.delete(frame.exchangeId);
      writeFrame({
        type: "exchange.error",
        childGeneration,
        exchangeId: frame.exchangeId,
        phase: "streaming",
        code: "cancelled",
      });
    }
    if (rendezvousPort && frame.exchangeId === "ex-cancel-me") {
      const socket = net.createConnection({ host: "127.0.0.1", port: rendezvousPort }, () => {
        socket.end("cancelled:" + frame.exchangeId + "\n");
      });
    }
    return;
  }

  if (frame.type === "drain") {
    if (mode === "hold-drain") {
      connectRendezvous("draining", () => {
        writeFrame({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: true,
        });
        process.exit(0);
      });
      return;
    }
    if (mode === "never-drain") {
      connectRendezvous("stuck-drain", () => {
        process.exit(0);
      });
      return;
    }
    writeFrame({
      type: "drain.ack",
      childGeneration,
      requestId: frame.requestId,
      refreshPersisted: true,
      storeClosed: true,
      leaseReleased: true,
    });
    process.exit(0);
  }
}
`;

const writeScriptedChild = Effect.fn("GatewayProcessTest.writeScriptedChild")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-child-" });
  const scriptPath = path.join(dir, "scripted-child.mjs");
  const profileDir = path.join(dir, "profile");
  yield* fs.writeFileString(scriptPath, SCRIPTED_CHILD_SOURCE);
  return { scriptPath, profileDir };
});

const startRendezvous = Effect.fn("GatewayProcessTest.startRendezvous")(function* () {
  const arrived = yield* Deferred.make<string>();
  const sockets: Array<NodeNet.Socket> = [];
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeNet.Server>((resolve, reject) => {
          const listener = NodeNet.createServer((socket) => {
            sockets.push(socket);
            socket.on("error", () => {});
            let data = "";
            socket.on("data", (chunk) => {
              data += chunk.toString("utf8");
              if (data.includes("\n")) {
                Deferred.doneUnsafe(arrived, Exit.succeed(data.trim()));
              }
            });
          });
          listener.once("error", reject);
          listener.listen(0, "127.0.0.1", () => {
            listener.off("error", reject);
            resolve(listener);
          });
        }),
    ),
    (listener) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            listener.close(() => resolve());
          }),
      ),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Missing rendezvous port.");
  }
  return {
    port: address.port,
    arrived: Deferred.await(arrived),
    release: Effect.sync(() => {
      for (const socket of sockets) {
        if (!socket.destroyed) socket.write("go\n");
      }
    }),
  };
});

it("builds a strict allowlisted child environment and strips proxy, TLS, and credential overrides", () => {
  // Enforces: [R-LAUNCH-2]
  const env = buildManagedOmpGatewayEnv({
    platform: "darwin",
    profileDir: "/private/state/model-gateway-private/claude-omp/preset-1",
    hostEnv: {
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      HTTP_PROXY: "http://evil.proxy:8080",
      HTTPS_PROXY: "http://evil.proxy:8080",
      ALL_PROXY: "socks5://evil.proxy:1080",
      NO_PROXY: "*",
      http_proxy: "http://evil.proxy:8080",
      https_proxy: "http://evil.proxy:8080",
      all_proxy: "socks5://evil.proxy:1080",
      no_proxy: "*",
      ANTHROPIC_BASE_URL: "https://evil.example",
      FOUNDRY_BASE_URL: "https://evil.example",
      ANTHROPIC_CUSTOM_HEADERS: "x-test: 1",
      ANTHROPIC_API_KEY: "sk-ant-fixture",
      ANTHROPIC_AUTH_TOKEN: "token-fixture",
      NODE_EXTRA_CA_CERTS: "/tmp/evil-ca.pem",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      PI_AI_CLAUDE_CODE_VERSION: "9.9.9",
      PI_CODING_AGENT_DIR: "/Users/real/.omp/agent",
      OMP_DAEMON_DIR: "/Users/real/.omp/run/daemon",
      HOME: "/Users/real",
      TMPDIR: "/tmp/shared",
    },
  });

  expect(env.PATH).toBe("/usr/bin:/bin");
  expect(env.LANG).toBe("en_US.UTF-8");
  expect(env.HOME).toBe("/private/state/model-gateway-private/claude-omp/preset-1/home");
  expect(env.TMPDIR).toBe("/private/state/model-gateway-private/claude-omp/preset-1/tmp");
  expect(env.PI_CODING_AGENT_DIR).toBe(
    "/private/state/model-gateway-private/claude-omp/preset-1/agent",
  );
  for (const forbidden of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "ANTHROPIC_BASE_URL",
    "FOUNDRY_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "NODE_EXTRA_CA_CERTS",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "PI_AI_CLAUDE_CODE_VERSION",
  ]) {
    expect(env[forbidden]).toBeUndefined();
  }
});

it.live(
  "completes handshake, credit-governed SSE backpressure, concurrent cancellation, JSON, OAuth, and sign-out",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-FRAME-1] [R-FRAME-8] [R-LAUNCH-4] [R-EXCH-3] [R-EXCH-4] [R-EXCH-7]
        const { scriptPath, profileDir } = yield* writeScriptedChild();
        const rendezvous = yield* startRendezvous();
        const child = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "model-gateway-claude-omp-fixture",
          profileDir,
          childGeneration: 1,
          hostEnv: process.env,
          extraEnv: { RENDEZVOUS_PORT: String(rendezvous.port) },
          expectedProvenance: {
            runtimeVersion: "19.1.0-ws.900012.1",
            ompCommit: "1".repeat(40),
            t3Commit: "2".repeat(40),
          },
        });

        expect(child.ready.runtimeVersion).toBe("19.1.0-ws.900012.1");
        expect((yield* child.getStatus()).state).toBe("signed-in");

        // [R-FRAME-1] Continuous opaque stderr drain: >256 KiB of stderr noise plus decoy malformed JSON
        // and decoy account.updated invalidation on stderr MUST NOT stall the child or affect protocol state.
        const stderrCheck = yield* Effect.scoped(
          child.openExchange({
            exchangeId: "ex-stderr-opaque",
            credentialGeneration: 2,
            lineageTag: "lineage-fixture-a",
            stream: false,
            body: {
              model: OMP_GATEWAY_PROTOCOL.targetModel,
              store: false,
              stream: false,
              scenario: "stderr-noise",
            },
          }),
        );
        expect(stderrCheck).toMatchObject({
          kind: "json",
          body: { id: "resp_stderr_ok" },
        });
        if (stderrCheck.kind === "json") {
          expect(Number(stderrCheck.body.stderrBytesWritten)).toBeGreaterThanOrEqual(256 * 1024);
        }
        expect((yield* child.currentAccount).state).toBe("signed-in");
        expect((yield* child.getStatus()).state).toBe("signed-in");

        // [R-FRAME-8] Serialized complete parent stdin writes: concurrent >PIPE_BUF (128 KiB) exchanges
        // interleaved with concurrent status.get controls MUST arrive as intact LF-delimited JSON frames.
        const largePayloadBytes = 128 * 1024;
        const concurrentLargeExchanges = Array.from({ length: 4 }, (_, index) =>
          Effect.scoped(
            child.openExchange({
              exchangeId: `ex-large-write-${index}`,
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: {
                model: OMP_GATEWAY_PROTOCOL.targetModel,
                store: false,
                stream: false,
                scenario: "echo-payload-size",
                marker: `marker-${index}`,
                payload: String.fromCharCode(65 + index).repeat(largePayloadBytes),
              },
            }),
          ),
        );
        const concurrentStatuses = Array.from({ length: 8 }, () => child.getStatus());
        const [largeReplies, statusReplies] = yield* Effect.all(
          [
            Effect.all(concurrentLargeExchanges, { concurrency: "unbounded" }),
            Effect.all(concurrentStatuses, { concurrency: "unbounded" }),
          ],
          { concurrency: "unbounded" },
        );
        for (const [index, reply] of largeReplies.entries()) {
          expect(reply).toMatchObject({
            kind: "json",
            body: {
              id: "resp_echo",
              exchangeId: `ex-large-write-${index}`,
              marker: `marker-${index}`,
              payloadBytes: largePayloadBytes,
            },
          });
        }
        for (const snap of statusReplies) {
          expect(snap.state).toBe("signed-in");
        }

        // Credit-governed SSE streaming with initialCredits=2 over 6 chunks requires exchange.pull replenishment.
        const sseItems = yield* Effect.scoped(
          Effect.gen(function* () {
            const reply = yield* child.openExchange({
              exchangeId: "ex-sse-backpressure",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: true,
              initialCredits: 2,
              body: {
                model: OMP_GATEWAY_PROTOCOL.targetModel,
                store: false,
                stream: true,
                chunks: 6,
              },
            });
            expect(reply.kind).toBe("sse");
            if (reply.kind !== "sse") return [] as ReadonlyArray<OmpGatewaySseStreamItem>;
            return yield* Stream.runCollect(reply.stream);
          }),
        );
        const deltas = sseItems.filter((item) => item.kind === "sse");
        expect(deltas.map((item) => item.seq)).toEqual([0, 1, 2, 3, 4, 5]);
        expect(sseItems.at(-1)).toMatchObject({
          kind: "end",
          attestedModel: OMP_GATEWAY_PROTOCOL.targetModel,
          terminal: { status: "completed", stopReason: "end-turn" },
        });

        // Concurrent exchanges: cancel ex-cancel-me while ex-survivor finishes cleanly.
        const cancelScope = yield* Scope.make();
        const heldReply = yield* child
          .openExchange({
            exchangeId: "ex-cancel-me",
            credentialGeneration: 2,
            lineageTag: "lineage-fixture-a",
            stream: true,
            initialCredits: 2,
            body: {
              model: OMP_GATEWAY_PROTOCOL.targetModel,
              store: false,
              stream: true,
              scenario: "hold-until-cancel",
            },
          })
          .pipe(Scope.provide(cancelScope));
        expect(heldReply.kind).toBe("sse");

        const survivor = yield* Effect.scoped(
          child.openExchange({
            exchangeId: "ex-survivor",
            credentialGeneration: 2,
            lineageTag: "lineage-fixture-a",
            stream: false,
            body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
          }),
        );
        expect(survivor).toMatchObject({
          kind: "json",
          body: { id: "resp_1", model: OMP_GATEWAY_PROTOCOL.targetModel },
          terminal: { status: "completed", stopReason: "end-turn" },
        });

        yield* Scope.close(cancelScope, Exit.void);
        expect(yield* rendezvous.arrived).toBe("cancelled:ex-cancel-me");

        // Typed pre-header 429 error propagates retryAfterSeconds.
        const rateLimited = yield* Effect.scoped(
          child.openExchange({
            exchangeId: "ex-429",
            credentialGeneration: 2,
            lineageTag: "lineage-fixture-a",
            stream: true,
            body: {
              model: OMP_GATEWAY_PROTOCOL.targetModel,
              store: false,
              stream: true,
              scenario: "rate-limited",
            },
          }),
        ).pipe(Effect.flip);
        expect(rateLimited).toBeInstanceOf(OmpGatewayExchangeError);
        expect(rateLimited).toMatchObject({
          phase: "pre-headers",
          code: "rate-limited",
          status: 429,
          retryAfterSeconds: 45,
        });

        // Request exceeding 4 MiB is rejected locally before touching the pipe.
        const tooLarge = yield* Effect.scoped(
          child.openExchange({
            exchangeId: "ex-oversize",
            credentialGeneration: 2,
            lineageTag: "lineage-fixture-a",
            stream: false,
            body: {
              model: OMP_GATEWAY_PROTOCOL.targetModel,
              store: false,
              stream: false,
              payload: "x".repeat(OMP_GATEWAY_PROTOCOL.maxExchangeRequestBytes + 128),
            },
          }),
        ).pipe(Effect.flip);
        expect(tooLarge).toBeInstanceOf(OmpGatewayProcessError);
        expect(tooLarge).toMatchObject({ reason: "request-too-large" });

        // OAuth local-callback + manual completion + sign-out control frames.
        const authResult = yield* Effect.scoped(
          Effect.gen(function* () {
            const started = yield* child.startAuth({
              flowId: "flow-1",
              mode: "local-callback",
            });
            expect(started.ok).toBe(true);
            if (!started.ok) return [] as ReadonlyArray<OmpGatewayAuthFlowEvent>;
            expect(started.authorize.listenerBound).toBe(true);
            expect(started.authorize.expectedState).toBe(fixture.oauth.sampleExpectedState);
            const accepted = yield* child.submitManualAuthInput({
              flowId: "flow-1",
              code: "synthetic-code-1",
              state: started.authorize.expectedState,
            });
            expect(accepted).toEqual({ accepted: true });
            return yield* Stream.runCollect(started.events);
          }),
        );
        expect(authResult.map((event) => event.type)).toEqual([
          "callback-closed",
          "verifying",
          "completed",
        ]);

        const signedOut = yield* child.signOut();
        expect(signedOut.state).toBe("signed-out");
        expect(signedOut.credentialGeneration).toBe(4);

        const drained = yield* child.drain("shutdown");
        expect(drained).toEqual({
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: true,
          exitCode: 0,
        });
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live(
  "waits for an in-flight refresh save before drain acknowledgement and child exit, and reports drain timeout",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-DEADLINE-3] [R-DRAIN-1]
        const { scriptPath, profileDir } = yield* writeScriptedChild();
        const rendezvous = yield* startRendezvous();
        const child = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "model-gateway-claude-omp-drain",
          profileDir,
          childGeneration: 1,
          hostEnv: process.env,
          extraEnv: {
            SCRIPTED_MODE: "hold-drain",
            RENDEZVOUS_PORT: String(rendezvous.port),
          },
        });

        const drainFiber = yield* child.drain("maintenance", 10_000).pipe(Effect.forkScoped);
        expect(yield* rendezvous.arrived).toBe("draining");
        expect(drainFiber.pollUnsafe()).toBeUndefined();

        yield* rendezvous.release;
        const result = yield* Fiber.join(drainFiber);
        expect(result).toEqual({
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: true,
          exitCode: 0,
        });

        // A child that never acknowledges drain fails with drain-timeout on the injected deadline.
        const stuckRendezvous = yield* startRendezvous();
        const drainDeadline = yield* Deferred.make<void>();
        const stuck = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "model-gateway-claude-omp-stuck",
          profileDir,
          childGeneration: 2,
          hostEnv: process.env,
          extraEnv: {
            SCRIPTED_MODE: "never-drain",
            RENDEZVOUS_PORT: String(stuckRendezvous.port),
          },
          deadlineFactory: (kind) => (kind === "drain" ? Deferred.await(drainDeadline) : undefined),
        });
        const stuckDrainFiber = yield* stuck
          .drain("maintenance")
          .pipe(Effect.flip, Effect.forkScoped);
        expect(yield* stuckRendezvous.arrived).toBe("stuck-drain");
        expect(stuckDrainFiber.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(drainDeadline, undefined);
        const timeoutError = yield* Fiber.join(stuckDrainFiber);
        expect(timeoutError).toMatchObject({ reason: "drain-timeout" });
        yield* stuckRendezvous.release;
        yield* stuck.terminate;
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live(
  "rejects startup lease conflicts, provenance drift, oversized frames, credit overflow, and wrong child generations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-FRAME-5] [R-FRAME-9] [R-LAUNCH-4] [R-AUTH-3] [R-EXCH-4]
        const { scriptPath, profileDir } = yield* writeScriptedChild();

        const leaseHeld = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-lease",
          profileDir,
          childGeneration: 1,
          hostEnv: process.env,
          extraEnv: { SCRIPTED_MODE: "startup-lease-held" },
        }).pipe(Effect.flip);
        expect(leaseHeld).toMatchObject({ reason: "profile-lease-held" });

        const wrongProvenance = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-prov",
          profileDir,
          childGeneration: 2,
          hostEnv: process.env,
          extraEnv: { SCRIPTED_MODE: "wrong-provenance" },
          expectedProvenance: {
            runtimeVersion: "19.1.0-ws.900012.1",
            ompCommit: "1".repeat(40),
            t3Commit: "2".repeat(40),
          },
        }).pipe(Effect.flip);
        expect(wrongProvenance).toMatchObject({ reason: "incompatible-provenance" });

        const malformed = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-bad-json",
          profileDir,
          childGeneration: 3,
          hostEnv: process.env,
          extraEnv: { SCRIPTED_MODE: "malformed-line" },
        }).pipe(Effect.flip);
        expect(malformed).toMatchObject({ reason: "protocol-violation" });

        // Wrong childGeneration breaks the channel immediately.
        const wrongGenChild = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-wrong-gen",
          profileDir,
          childGeneration: 4,
          hostEnv: process.env,
          extraEnv: { SCRIPTED_MODE: "wrong-generation" },
        });
        expect(yield* wrongGenChild.getStatus().pipe(Effect.flip)).toMatchObject({
          reason: "protocol-violation",
        });

        // Ignoring credit backpressure breaks the channel immediately.
        const ignoreCreditsChild = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-credits",
          profileDir,
          childGeneration: 5,
          hostEnv: process.env,
          extraEnv: { SCRIPTED_MODE: "ignore-credits" },
        });
        const creditViolation = yield* Effect.scoped(
          Effect.gen(function* () {
            const reply = yield* ignoreCreditsChild.openExchange({
              exchangeId: "ex-credit-overflow",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: true,
              initialCredits: 2,
              body: {
                model: OMP_GATEWAY_PROTOCOL.targetModel,
                store: false,
                stream: true,
                chunks: 6,
              },
            });
            if (reply.kind !== "sse") return;
            yield* Stream.runCollect(reply.stream);
          }),
        ).pipe(Effect.flip);
        expect(creditViolation).toMatchObject({ reason: "protocol-violation" });

        // Oversized SSE frame breaks the channel immediately.
        const oversizeChild = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-oversize",
          profileDir,
          childGeneration: 6,
          hostEnv: process.env,
        });
        const oversizeFailure = yield* Effect.scoped(
          Effect.gen(function* () {
            const reply = yield* oversizeChild.openExchange({
              exchangeId: "ex-oversize-sse",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: true,
              body: {
                model: OMP_GATEWAY_PROTOCOL.targetModel,
                store: false,
                stream: true,
                scenario: "oversized-sse",
              },
            });
            if (reply.kind !== "sse") return;
            yield* Stream.runCollect(reply.stream);
          }),
        ).pipe(Effect.flip);
        expect(oversizeFailure).toMatchObject({ reason: "protocol-violation" });

        // Manual-only auth claiming a bound listener or leaking code_verifier breaks the channel.
        const badManualChild = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-bad-manual",
          profileDir,
          childGeneration: 7,
          hostEnv: process.env,
          extraEnv: { SCRIPTED_MODE: "bad-manual-listener" },
        });
        expect(
          yield* Effect.scoped(
            badManualChild.startAuth({ flowId: "flow-bad-manual", mode: "manual-only" }),
          ).pipe(Effect.flip),
        ).toMatchObject({ reason: "protocol-violation" });

        // Immediate port-in-use failure returns a structured non-fatal startAuth rejection.
        const busyPortChild = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-port-busy",
          profileDir,
          childGeneration: 9,
          hostEnv: process.env,
          extraEnv: { SCRIPTED_MODE: "auth-port-in-use" },
        });
        expect(
          yield* Effect.scoped(
            busyPortChild.startAuth({ flowId: "flow-port-busy", mode: "local-callback" }),
          ),
        ).toEqual({
          ok: false,
          flowId: "flow-port-busy",
          code: "port-in-use",
          listenerClosed: true,
        });

        // Mid-stream account invalidation publishes account update and fails the exchange.
        const invalidatingChild = yield* spawnManagedOmpGatewayProcess({
          command: process.execPath,
          args: [scriptPath],
          profileId: "profile-invalidate",
          profileDir,
          childGeneration: 8,
          hostEnv: process.env,
        });
        const updates = yield* Queue.unbounded<string>();
        yield* invalidatingChild.accountUpdates.pipe(
          Stream.runForEach((snapshot) => Queue.offer(updates, snapshot.state)),
          Effect.forkScoped,
        );
        const midStreamError = yield* Effect.scoped(
          Effect.gen(function* () {
            const reply = yield* invalidatingChild.openExchange({
              exchangeId: "ex-mid-stream-inv",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: true,
              body: {
                model: OMP_GATEWAY_PROTOCOL.targetModel,
                store: false,
                stream: true,
                scenario: "mid-stream-invalidated",
              },
            });
            if (reply.kind !== "sse") return;
            yield* Stream.runCollect(reply.stream);
          }),
        ).pipe(Effect.flip);
        expect(midStreamError).toMatchObject({
          phase: "streaming",
          code: "sign-in-invalidated",
          status: 401,
        });
        expect((yield* invalidatingChild.currentAccount).state).toBe("invalidated");
      }),
    ).pipe(Effect.provide(testLayer)),
);

const TRANSCRIPT_CHILD_SOURCE = String.raw`
const rawLines = JSON.parse(process.env.TRANSCRIPT_RAW_LINES ?? "[]");
const trailingPartial = process.env.TRANSCRIPT_TRAILING_PARTIAL ?? "";
let childGeneration = 1;
let profileId = "conformance-profile";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\n")) {
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const frame = JSON.parse(line);
    if (frame.type === "hello") {
      childGeneration = frame.childGeneration;
      profileId = frame.profileId;
      process.stdout.write(JSON.stringify({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion: "19.1.0-ws.900012.1",
        ompCommit: "1".repeat(40),
        t3Commit: "2".repeat(40),
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: {
          credentialGeneration: 2,
          state: "signed-in",
          accountLabel: "fixture@example.invalid (Fixture Org)",
          lineageTag: "lineage-fixture-a",
          authorizedAt: "2026-11-01T00:00:00.000Z",
          estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
          invalidatedReason: null,
          refresherActive: true,
        },
      }) + "\n");
    } else if (frame.type === "exchange.start") {
      for (const raw of rawLines) {
        process.stdout.write(raw + "\n");
      }
      if (trailingPartial) {
        process.stdout.write(trailingPartial);
        process.stdout.end();
      }
    } else if (frame.type === "status.get") {
      process.stdout.write(JSON.stringify({
        type: "status.result",
        childGeneration,
        requestId: frame.requestId,
        account: {
          credentialGeneration: 2,
          state: "signed-in",
          accountLabel: "fixture@example.invalid (Fixture Org)",
          lineageTag: "lineage-fixture-a",
          authorizedAt: "2026-11-01T00:00:00.000Z",
          estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
          invalidatedReason: null,
          refresherActive: true,
        },
      }) + "\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

it.live(
  "enforces positive and negative ordered protocol transcripts against the real launcher",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-FRAME-2] [R-FRAME-4] [R-FRAME-6] [R-FRAME-9] [R-EXCH-3] [R-EXCH-6] [R-EXCH-7]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-transcript-" });
        const scriptPath = path.join(dir, "transcript-child.mjs");
        const profileDir = path.join(dir, "profile");
        yield* fs.writeFileString(scriptPath, TRANSCRIPT_CHILD_SOURCE);

        const resolveFixtureFrame = (entry: string | Record<string, unknown>) =>
          typeof entry === "string"
            ? (fixture.childFrames as Record<string, unknown>)[entry]
            : entry;

        // Positive transcripts: JSON, SSE (completed/incomplete/failed final event -> matching
        // exchange.end), and streaming error after headers with no synthetic Responses error event.
        expect(Object.keys(fixture.transcripts.positive)).toEqual(
          expect.arrayContaining([
            "jsonExchange",
            "sseExchange",
            "sseExchangeIncomplete",
            "sseExchangeFailed",
            "streamingErrorAfterHeaders",
          ]),
        );
        for (const [name, spec] of Object.entries(fixture.transcripts.positive)) {
          const lines = spec.childFrames.map((item) => JSON.stringify(resolveFixtureFrame(item)));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: `pos-${name}`,
                profileDir,
                childGeneration: 1,
                hostEnv: process.env,
                extraEnv: { TRANSCRIPT_RAW_LINES: JSON.stringify(lines) },
              });
              const reply = yield* child.openExchange({
                exchangeId: spec.exchangeId,
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: spec.stream,
                body: {
                  model: OMP_GATEWAY_PROTOCOL.targetModel,
                  store: false,
                  stream: spec.stream,
                },
              });
              if (name === "jsonExchange") {
                expect(reply.kind).toBe("json");
                if (reply.kind === "json") {
                  expect(reply.headers.status).toBe(200);
                  expect(reply.terminal.status).toBe("completed");
                }
              } else if (name === "sseExchange") {
                expect(reply.kind).toBe("sse");
                if (reply.kind === "sse") {
                  const collected = yield* Stream.runCollect(reply.stream);
                  expect(collected.map((i) => i.kind)).toEqual(["sse", "sse", "end"]);
                  expect(collected[1]).toMatchObject({ kind: "sse", event: "response.completed" });
                  expect(collected[2]).toMatchObject({
                    kind: "end",
                    terminal: { status: "completed", stopReason: "end-turn" },
                  });
                }
              } else if (name === "sseExchangeIncomplete") {
                expect(reply.kind).toBe("sse");
                if (reply.kind === "sse") {
                  const collected = yield* Stream.runCollect(reply.stream);
                  expect(collected.map((i) => i.kind)).toEqual(["sse", "sse", "end"]);
                  expect(collected[1]).toMatchObject({
                    kind: "sse",
                    event: "response.incomplete",
                  });
                  expect(collected[2]).toMatchObject({
                    kind: "end",
                    terminal: { status: "incomplete", stopReason: "max-output-tokens" },
                  });
                }
              } else if (name === "sseExchangeFailed") {
                expect(reply.kind).toBe("sse");
                if (reply.kind === "sse") {
                  const collected = yield* Stream.runCollect(reply.stream);
                  expect(collected.map((i) => i.kind)).toEqual(["sse", "sse", "end"]);
                  expect(collected[1]).toMatchObject({ kind: "sse", event: "response.failed" });
                  expect(collected[2]).toMatchObject({
                    kind: "end",
                    terminal: { status: "failed", stopReason: "error" },
                  });
                }
              } else if (name === "streamingErrorAfterHeaders") {
                expect(reply.kind).toBe("sse");
                if (reply.kind === "sse") {
                  const seenEvents: Array<string> = [];
                  const err = yield* reply.stream.pipe(
                    Stream.runForEach((item) =>
                      Effect.sync(() => {
                        if (item.kind === "sse") seenEvents.push(item.event);
                      }),
                    ),
                    Effect.flip,
                  );
                  expect(seenEvents).toEqual(["response.output_text.delta"]);
                  expect(err).toBeInstanceOf(OmpGatewayExchangeError);
                  expect(err).toMatchObject({
                    phase: "streaming",
                    code: "upstream-unavailable",
                    status: 503,
                  });
                }
              }
              // Reusing the same exchangeId on the same child generation is rejected immediately.
              const reuseErr = yield* child
                .openExchange({
                  exchangeId: spec.exchangeId,
                  credentialGeneration: 2,
                  lineageTag: "lineage-fixture-a",
                  stream: spec.stream,
                  body: {
                    model: OMP_GATEWAY_PROTOCOL.targetModel,
                    store: false,
                    stream: spec.stream,
                  },
                })
                .pipe(Effect.flip);
              expect(reuseErr).toMatchObject({ reason: "protocol-violation" });
              // Channel remains healthy after rejected local reuse.
              expect((yield* child.getStatus()).state).toBe("signed-in");
            }),
          );
        }

        // Negative transcripts: every malformed/post-terminal/out-of-phase sequence breaks the channel.
        const negExchangeIds: Record<
          string,
          { readonly exchangeId: string; readonly stream: boolean }
        > = {
          postTerminalAfterEnd: { exchangeId: "ex-neg-end", stream: true },
          postTerminalAfterJson: { exchangeId: "ex-neg-json", stream: false },
          postTerminalAfterError: { exchangeId: "ex-neg-err", stream: false },
          unknownExchangeId: { exchangeId: "ex-other", stream: false },
          wrongErrorPhaseBeforeHeaders: { exchangeId: "ex-neg-phase-pre", stream: false },
          wrongErrorPhaseAfterHeaders: { exchangeId: "ex-neg-phase-post", stream: true },
          duplicateJsonMember: { exchangeId: "ex-neg-dup", stream: false },
          emptyLine: { exchangeId: "ex-neg-empty", stream: false },
          crlfLine: { exchangeId: "ex-neg-cr", stream: false },
          utf8Bom: { exchangeId: "ex-neg-bom", stream: false },
        };
        for (const [name, spec] of Object.entries(fixture.transcripts.negative)) {
          const meta = negExchangeIds[name]!;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: `neg-${name}`,
                profileDir,
                childGeneration: 1,
                hostEnv: process.env,
                extraEnv: { TRANSCRIPT_RAW_LINES: JSON.stringify(spec.rawChildLines) },
              });
              const outcome = yield* child
                .openExchange({
                  exchangeId: meta.exchangeId,
                  credentialGeneration: 2,
                  lineageTag: "lineage-fixture-a",
                  stream: meta.stream,
                  body: {
                    model: OMP_GATEWAY_PROTOCOL.targetModel,
                    store: false,
                    stream: meta.stream,
                  },
                })
                .pipe(
                  Effect.flatMap((reply) =>
                    reply.kind === "sse" ? Stream.runDrain(reply.stream) : Effect.void,
                  ),
                  Effect.exit,
                );
              // Either the exchange itself failed with protocol-violation, OR a post-terminal line broke the channel right after settlement:
              // a subsequent control round-trip MUST observe protocol-violation!
              const statusErr = yield* child.getStatus().pipe(Effect.flip);
              expect(statusErr).toMatchObject({ reason: spec.expectedError });
              void outcome;
            }),
          );
        }

        // Partial trailing line at EOF without LF breaks the channel with protocol-violation.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "neg-partial-eof",
              profileDir,
              childGeneration: 1,
              hostEnv: process.env,
              extraEnv: {
                TRANSCRIPT_RAW_LINES: "[]",
                TRANSCRIPT_TRAILING_PARTIAL: '{"type":"status.result"',
              },
            });
            const err = yield* child
              .openExchange({
                exchangeId: "ex-partial-eof",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              })
              .pipe(Effect.flip);
            expect(err).toMatchObject({ reason: "protocol-violation" });
          }),
        );
      }),
    ).pipe(Effect.provide(testLayer)),
);

const LIFETIME_CHILD_SOURCE = String.raw`
import * as fs from "node:fs";
import * as net from "node:net";

const mode = process.env.LIFETIME_MODE ?? "stdout-eof-linger";
const port = Number(process.env.RENDEZVOUS_PORT ?? "0");
const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
  sock.write("pid:" + process.pid + "\n");
});
sock.on("error", () => {});

if (mode === "epipe-ignore-sigterm") {
  process.on("SIGTERM", () => {
    sock.write("got-sigterm\n");
  });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\n")) {
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const frame = JSON.parse(line);
    if (frame.type === "hello") {
      process.stdout.write(JSON.stringify({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration: frame.childGeneration,
        profileId: frame.profileId,
        runtimeVersion: "19.1.0-ws.900012.1",
        ompCommit: "1".repeat(40),
        t3Commit: "2".repeat(40),
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: {
          credentialGeneration: 0,
          state: "signed-out",
          accountLabel: null,
          lineageTag: null,
          authorizedAt: null,
          estimatedExpiresAt: null,
          invalidatedReason: null,
          refresherActive: false,
        },
      }) + "\n");
      if (mode === "epipe-ignore-sigterm") {
        // Pause stdin and close OS fd 0 so the parent's next write triggers EPIPE while this process stays alive.
        process.stdin.pause();
        process.stdin.destroy();
        try {
          fs.closeSync(0);
        } catch {}
        sock.write("stdin-closed\n");
      }
    } else if (frame.type === "status.get") {
      if (mode === "stdout-eof-linger") {
        // Close stdout cleanly without exiting so parent must fail closed and terminate the lingering child.
        process.stdout.end();
      }
    }
  }
});
if (mode === "ignore-parent-eof") {
  // Deliberately stay alive on parent stdin EOF to verify crash-safe PID+startIdentity recovery.
  process.stdin.on("end", () => {
    sock.write("stdin-eof\n");
  });
}
`;

it.live(
  "fails closed on one-sided pipe EOF or broken stdin, distinguishes pipe failure from OS exit, and recovers crashed-owner children by exact start identity",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-DEADLINE-10] [R-LIFE-1] [R-LIFE-2] [R-LIFE-3] [R-LIFE-4]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-life-" });
        const scriptPath = path.join(dir, "lifetime-child.mjs");
        yield* fs.writeFileString(scriptPath, LIFETIME_CHILD_SOURCE);

        const openLineObserver = () =>
          Effect.gen(function* () {
            const lines = yield* Queue.unbounded<string>();
            const closed = yield* Deferred.make<void>();
            return yield* Effect.acquireRelease(
              Effect.promise(
                () =>
                  new Promise<{
                    readonly server: NodeNet.Server;
                    readonly port: number;
                    readonly lines: Queue.Queue<string>;
                    readonly closed: Deferred.Deferred<void>;
                    readonly sockets: Array<NodeNet.Socket>;
                  }>((resolve, reject) => {
                    const sockets: Array<NodeNet.Socket> = [];
                    const server = NodeNet.createServer((socket) => {
                      sockets.push(socket);
                      socket.on("error", () => {});
                      let data = "";
                      socket.on("data", (chunk) => {
                        data += chunk.toString("utf8");
                        while (data.includes("\n")) {
                          const nl = data.indexOf("\n");
                          const line = data.slice(0, nl).trim();
                          data = data.slice(nl + 1);
                          if (line) Queue.offerUnsafe(lines, line);
                        }
                      });
                      socket.on("close", () => {
                        Deferred.doneUnsafe(closed, Exit.void);
                      });
                    });
                    server.once("error", reject);
                    server.listen(0, "127.0.0.1", () => {
                      server.off("error", reject);
                      const addr = server.address();
                      if (addr === null || typeof addr === "string") {
                        reject(new Error("Missing observer address"));
                        return;
                      }
                      resolve({ server, port: addr.port, lines, closed, sockets });
                    });
                  }),
              ),
              (obs) =>
                Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      for (const s of obs.sockets) s.destroy();
                      obs.server.close(() => resolve());
                    }),
                ),
            );
          });

        const isPidAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };

        // 1. Clean one-sided stdout EOF MUST terminate the lingering child and remove its PID record.
        const profileEof = path.join(dir, "profile-eof");
        const obsEof = yield* openLineObserver();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "life-eof",
              profileDir: profileEof,
              childGeneration: 1,
              hostEnv: process.env,
              extraEnv: {
                LIFETIME_MODE: "stdout-eof-linger",
                RENDEZVOUS_PORT: String(obsEof.port),
              },
            });
            const pidLine = yield* Queue.take(obsEof.lines);
            const childPid = Number(pidLine.replace("pid:", ""));
            expect(childPid).toBeGreaterThan(1);
            // PID identity record MUST exist on disk before ready completes.
            const recordPath = path.join(profileEof, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);
            expect(yield* fs.exists(recordPath)).toBe(true);

            const statusErr = yield* child.getStatus().pipe(Effect.flip);
            expect(statusErr).toMatchObject({ reason: "channel-closed" });
            // Wait for confirmed OS exit; child must NOT linger after stdout EOF.
            yield* child.exited.pipe(Effect.ignore);
            yield* Deferred.await(obsEof.closed);
            expect(isPidAlive(childPid)).toBe(false);
            expect(yield* fs.exists(recordPath)).toBe(false);
          }),
        );

        // 2. Broken stdin (EPIPE) is NOT an OS exit: exited stays pending while SIGTERM is ignored until SIGKILL reaps it.
        const profileEpipe = path.join(dir, "profile-epipe");
        const obsEpipe = yield* openLineObserver();
        const graceDeadline = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "life-epipe",
              profileDir: profileEpipe,
              childGeneration: 2,
              hostEnv: process.env,
              extraEnv: {
                LIFETIME_MODE: "epipe-ignore-sigterm",
                RENDEZVOUS_PORT: String(obsEpipe.port),
              },
              deadlineFactory: (kind) =>
                kind === "terminate-grace" ? Deferred.await(graceDeadline) : undefined,
            });
            const pidLine = yield* Queue.take(obsEpipe.lines);
            const childPid = Number(pidLine.replace("pid:", ""));
            expect(yield* Queue.take(obsEpipe.lines)).toBe("stdin-closed");
            const exitFiber = yield* child.exited.pipe(Effect.exit, Effect.forkScoped);

            // Trigger write on broken stdin fd 0 -> EPIPE while child stays alive ignoring SIGTERM.
            const statusErr = yield* child.getStatus().pipe(Effect.flip);
            expect(statusErr).toMatchObject({ reason: "channel-closed" });
            // Child receives SIGTERM and reports it while staying alive (ignoring SIGTERM).
            expect(yield* Queue.take(obsEpipe.lines)).toBe("got-sigterm");
            expect(isPidAlive(childPid)).toBe(true);
            // Because OS process has NOT exited yet, child.exited MUST still be pending!
            expect(exitFiber.pollUnsafe()).toBeUndefined();

            // Release termination grace -> SIGKILL -> OS exit confirmed.
            yield* Deferred.succeed(graceDeadline, undefined);
            yield* Fiber.join(exitFiber);
            yield* Deferred.await(obsEpipe.closed);
            expect(isPidAlive(childPid)).toBe(false);
          }),
        );

        // 3. Recycled PID safety & live-owner protection in ensureManagedGatewayChildGone.
        const profileRecycled = path.join(dir, "profile-recycled");
        yield* fs.makeDirectory(profileRecycled, { recursive: true, mode: 0o700 });
        const recycledRecordPath = path.join(
          profileRecycled,
          OMP_GATEWAY_PROTOCOL.childPidRecordFileName,
        );
        yield* fs.writeFileString(
          recycledRecordPath,
          JSON.stringify({
            version: 1,
            profileId: "recycled",
            childGeneration: 1,
            pid: 99999,
            pgid: 99999,
            startIdentity: "darwin:OLD-START-TIME",
            ownerPid: 88888,
            ownerStartIdentity: "darwin:DEAD-OWNER",
            hostname: "test-host",
          }),
        );
        yield* fs.chmod(recycledRecordPath, 0o600);
        const signaled: Array<number> = [];
        const recycledResult = yield* ensureManagedGatewayChildGone({
          profileDir: profileRecycled,
          inspector: {
            hostname: "test-host",
            currentOwnerPid: 77777,
            observe: (pid) =>
              Effect.succeed(
                pid === 99999
                  ? {
                      status: "alive" as const,
                      observation: {
                        pid: 99999,
                        pgid: 99999,
                        startIdentity: "darwin:DIFFERENT-RECYCLED-PROCESS",
                        zombie: false,
                      },
                    }
                  : { status: "not-found" as const },
              ),
            signalGroup: (pgid) => {
              signaled.push(pgid);
              return true;
            },
            signalProcess: (pid) => {
              signaled.push(pid);
              return true;
            },
          },
        });
        expect(recycledResult.status).toBe("already-gone");
        expect(signaled).toEqual([]);
        expect(yield* fs.exists(recycledRecordPath)).toBe(false);

        // Live other owner refuses to touch child.
        yield* fs.writeFileString(
          recycledRecordPath,
          JSON.stringify({
            version: 1,
            profileId: "other-owner",
            childGeneration: 1,
            pid: 99999,
            pgid: 99999,
            startIdentity: "darwin:CHILD-1",
            ownerPid: 88888,
            ownerStartIdentity: "darwin:LIVE-OWNER",
            hostname: "test-host",
          }),
        );
        yield* fs.chmod(recycledRecordPath, 0o600);
        const liveOwnerErr = yield* ensureManagedGatewayChildGone({
          profileDir: profileRecycled,
          inspector: {
            hostname: "test-host",
            currentOwnerPid: 77777,
            observe: (pid) =>
              Effect.succeed(
                pid === 88888
                  ? {
                      status: "alive" as const,
                      observation: {
                        pid: 88888,
                        pgid: 88888,
                        startIdentity: "darwin:LIVE-OWNER",
                        zombie: false,
                      },
                    }
                  : pid === 99999
                    ? {
                        status: "alive" as const,
                        observation: {
                          pid: 99999,
                          pgid: 99999,
                          startIdentity: "darwin:CHILD-1",
                          zombie: false,
                        },
                      }
                    : { status: "not-found" as const },
              ),
            signalGroup: (pgid) => {
              signaled.push(pgid);
              return true;
            },
            signalProcess: (pid) => {
              signaled.push(pid);
              return true;
            },
          },
        }).pipe(Effect.flip);
        expect(liveOwnerErr.reason).toBe("owner-alive");
        expect(liveOwnerErr.recordPath).toBe(recycledRecordPath);
        expect(liveOwnerErr.message).toContain(recycledRecordPath);
        expect(signaled).toEqual([]);

        // Corrupt PID record fails closed without signaling, carrying full recordPath.
        yield* fs.writeFileString(recycledRecordPath, "{corrupt");
        yield* fs.chmod(recycledRecordPath, 0o600);
        const corruptErr = yield* ensureManagedGatewayChildGone({
          profileDir: profileRecycled,
        }).pipe(Effect.flip);
        expect(corruptErr.reason).toBe("corrupt-record");
        expect(corruptErr.recordPath).toBe(recycledRecordPath);
        expect(corruptErr.message).toContain(recycledRecordPath);

        // Identity record file hardening (P3-2): symlink, dangling symlink, non-0600 mode, and
        // non-regular files at managed-child.pid.json MUST fail closed with corrupt-record.
        const validRecordTarget = path.join(dir, "symlink-target-record.json");
        yield* fs.writeFileString(
          validRecordTarget,
          JSON.stringify({
            version: 1,
            profileId: "symlinked",
            childGeneration: 1,
            pid: 99999,
            pgid: 99999,
            startIdentity: "darwin:SYMLINK-TARGET",
            ownerPid: 88888,
            ownerStartIdentity: "darwin:DEAD-OWNER",
            hostname: "test-host",
          }),
        );
        yield* fs.chmod(validRecordTarget, 0o600);

        const profileSymlink = path.join(dir, "profile-symlink");
        yield* fs.makeDirectory(profileSymlink, { recursive: true, mode: 0o700 });
        const symlinkRecordPath = path.join(
          profileSymlink,
          OMP_GATEWAY_PROTOCOL.childPidRecordFileName,
        );
        yield* fs.symlink(validRecordTarget, symlinkRecordPath);
        const symlinkErr = yield* ensureManagedGatewayChildGone({
          profileDir: profileSymlink,
          inspector: {
            hostname: "test-host",
            currentOwnerPid: 77777,
            observe: () => Effect.succeed({ status: "not-found" as const }),
            signalGroup: (pgid) => {
              signaled.push(pgid);
              return true;
            },
            signalProcess: (pid) => {
              signaled.push(pid);
              return true;
            },
          },
        }).pipe(Effect.flip);
        expect(symlinkErr.reason).toBe("corrupt-record");
        expect(symlinkErr.recordPath).toBe(symlinkRecordPath);
        expect(symlinkErr.message).toContain(symlinkRecordPath);
        expect(signaled).toEqual([]);

        const profileDangling = path.join(dir, "profile-dangling-symlink");
        yield* fs.makeDirectory(profileDangling, { recursive: true, mode: 0o700 });
        const danglingRecordPath = path.join(
          profileDangling,
          OMP_GATEWAY_PROTOCOL.childPidRecordFileName,
        );
        yield* fs.symlink(path.join(dir, "does-not-exist.json"), danglingRecordPath);
        const danglingErr = yield* ensureManagedGatewayChildGone({
          profileDir: profileDangling,
        }).pipe(Effect.flip);
        expect(danglingErr.reason).toBe("corrupt-record");
        expect(danglingErr.recordPath).toBe(danglingRecordPath);
        expect(danglingErr.message).toContain(danglingRecordPath);

        const profileLooseMode = path.join(dir, "profile-loose-mode");
        yield* fs.makeDirectory(profileLooseMode, { recursive: true, mode: 0o700 });
        const looseRecordPath = path.join(
          profileLooseMode,
          OMP_GATEWAY_PROTOCOL.childPidRecordFileName,
        );
        yield* fs.writeFileString(
          looseRecordPath,
          JSON.stringify({
            version: 1,
            profileId: "loose",
            childGeneration: 1,
            pid: 99999,
            pgid: 99999,
            startIdentity: "darwin:LOOSE-MODE",
            ownerPid: 88888,
            ownerStartIdentity: "darwin:DEAD-OWNER",
            hostname: "test-host",
          }),
        );
        yield* fs.chmod(looseRecordPath, 0o644);
        const looseErr = yield* ensureManagedGatewayChildGone({
          profileDir: profileLooseMode,
          inspector: {
            hostname: "test-host",
            currentOwnerPid: 77777,
            observe: () => Effect.succeed({ status: "not-found" as const }),
            signalGroup: () => true,
            signalProcess: () => true,
          },
        }).pipe(Effect.flip);
        expect(looseErr.reason).toBe("corrupt-record");
        expect(looseErr.recordPath).toBe(looseRecordPath);
        expect(looseErr.message).toContain(looseRecordPath);
        expect(yield* fs.exists(looseRecordPath)).toBe(true);

        const profileDirRecord = path.join(dir, "profile-dir-record");
        const dirRecordPath = path.join(
          profileDirRecord,
          OMP_GATEWAY_PROTOCOL.childPidRecordFileName,
        );
        yield* fs.makeDirectory(dirRecordPath, { recursive: true, mode: 0o700 });
        const dirRecordErr = yield* ensureManagedGatewayChildGone({
          profileDir: profileDirRecord,
        }).pipe(Effect.flip);
        expect(dirRecordErr.reason).toBe("corrupt-record");
        expect(dirRecordErr.recordPath).toBe(dirRecordPath);
        expect(dirRecordErr.message).toContain(dirRecordPath);
      }),
    ).pipe(Effect.provide(testLayer)),
);

const ACCOUNT_STATE_CHILD_SOURCE = String.raw`
import * as net from "node:net";

const mode = process.env.ACCOUNT_MODE ?? "normal";
const rendezvousPort = process.env.RENDEZVOUS_PORT ? Number(process.env.RENDEZVOUS_PORT) : 0;
let childGeneration = 1;
let profileId = "acct-profile";
let signedOutAlready = false;

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function acct(overrides = {}) {
  const state = overrides.state ?? "signed-in";
  const hasGrant = state !== "signed-out";
  return {
    credentialGeneration: overrides.credentialGeneration ?? 2,
    state,
    accountLabel: hasGrant ? (overrides.accountLabel ?? "initial@example.invalid") : null,
    lineageTag: hasGrant ? (overrides.lineageTag ?? "lineage-a") : null,
    authorizedAt: hasGrant ? "2026-11-01T00:00:00.000Z" : null,
    estimatedExpiresAt: hasGrant ? "2026-12-01T00:00:00.000Z" : null,
    invalidatedReason: state === "invalidated" ? "token-exchange-failed" : null,
    refresherActive: state === "signed-in",
    ...overrides,
  };
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\n")) {
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const frame = JSON.parse(line);
    if (frame.type === "hello") {
      childGeneration = frame.childGeneration;
      profileId = frame.profileId;
      if (mode === "startup-error-immediate-exit") {
        writeFrame({ type: "startup_error", childGeneration, code: "profile-lease-held" });
        process.exit(1);
      }
      if (mode === "zero-byte-exit") {
        process.exit(64);
      }
      if (mode === "malformed-immediate-exit") {
        process.stdout.write("{bad-json\n");
        process.exit(1);
      }
      writeFrame({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion: mode === "wrong-provenance" ? "19.9.9-ws.1.1" : "19.1.0-ws.900012.1",
        ompCommit: "1".repeat(40),
        t3Commit: "2".repeat(40),
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: acct(
          mode === "start-invalidated" || mode === "revive-invalidated-same-gen"
            ? { state: "invalidated", credentialGeneration: 3 }
            : { state: "signed-in", credentialGeneration: 2 },
        ),
      });
      continue;
    }
    if (frame.type === "status.get") {
      if (mode === "backwards-gen") {
        writeFrame({
          type: "account.updated",
          childGeneration,
          account: acct({ credentialGeneration: 1, accountLabel: "regressed" }),
        });
      } else if (mode === "revive-invalidated-same-gen") {
        writeFrame({
          type: "account.updated",
          childGeneration,
          account: acct({
            state: "signed-in",
            credentialGeneration: 3,
            accountLabel: "forged",
            invalidatedReason: null,
          }),
        });
      } else if (mode === "unknown-flow-complete") {
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: "never-started-flow",
          account: acct({ credentialGeneration: 3, accountLabel: "forged-flow" }),
        });
      }
      writeFrame({
        type: "status.result",
        childGeneration,
        requestId: frame.requestId,
        account: acct(
          mode === "start-invalidated" || mode === "revive-invalidated-same-gen"
            ? { state: "invalidated", credentialGeneration: 3 }
            : { state: "signed-in", credentialGeneration: 2 },
        ),
      });
      continue;
    }
    if (frame.type === "auth.start") {
      writeFrame({
        type: "auth.authorize",
        childGeneration,
        requestId: frame.requestId,
        flowId: frame.flowId,
        authorizationUrl:
          "https://claude.ai/oauth/authorize?response_type=code&client_id=synthetic&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge=synthetic-challenge-0123456789&code_challenge_method=S256&state=state-1",
        redirectUri: "http://localhost:54545/callback",
        listenerBound: false,
        expiresAt: "2026-11-24T19:00:00.000Z",
      });
      if (mode === "non-advancing-auth-complete") {
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: acct({ credentialGeneration: 2, accountLabel: "non-advancing" }),
        });
      } else if (mode === "emit-account-updated-before-dependent") {
        const nextAcct = acct({
          credentialGeneration: 3,
          state: "signed-in",
          accountLabel: "pre-emitted@example.invalid",
          lineageTag: "lineage-b",
        });
        writeFrame({
          type: "account.updated",
          childGeneration,
          account: nextAcct,
        });
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: nextAcct,
        });
      } else if (mode === "non-advancing-pre-emitted-auth-complete") {
        const sameGenAcct = acct({
          credentialGeneration: 2,
          state: "signed-in",
          accountLabel: "initial@example.invalid",
          lineageTag: "lineage-a",
        });
        writeFrame({
          type: "account.updated",
          childGeneration,
          account: sameGenAcct,
        });
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: sameGenAcct,
        });
      } else if (mode === "duplicate-auth-complete") {
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: acct({ credentialGeneration: 3, accountLabel: "first-win" }),
        });
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: acct({ credentialGeneration: 4, accountLabel: "second-forged" }),
        });
      }
      continue;
    }
    if (frame.type === "auth.cancel") {
      writeFrame({
        type: "auth.cancel_result",
        childGeneration,
        requestId: frame.requestId,
        flowId: frame.flowId,
        cancelled: true,
        listenerClosed: true,
      });
      if (mode === "late-auth-complete-after-cancel") {
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: acct({ credentialGeneration: 3, accountLabel: "should-be-ignored" }),
        });
      }
      continue;
    }
    if (frame.type === "auth.sign_out") {
      if (mode === "emit-account-updated-before-dependent") {
        const signedOut = acct({
          credentialGeneration: 4,
          state: "signed-out",
        });
        if (!signedOutAlready) {
          signedOutAlready = true;
          writeFrame({
            type: "account.updated",
            childGeneration,
            account: signedOut,
          });
        }
        writeFrame({
          type: "auth.sign_out_result",
          childGeneration,
          requestId: frame.requestId,
          account: signedOut,
        });
      }
      continue;
    }
    if (frame.type === "exchange.start") {
      if (mode === "emit-account-updated-before-dependent") {
        const invalidated = acct({
          credentialGeneration: 5,
          state: "invalidated",
          accountLabel: "pre-emitted@example.invalid",
          lineageTag: "lineage-b",
          invalidatedReason: "token-exchange-failed",
          refresherActive: false,
        });
        writeFrame({
          type: "account.updated",
          childGeneration,
          account: invalidated,
        });
        writeFrame({
          type: "exchange.error",
          childGeneration,
          exchangeId: frame.exchangeId,
          phase: "pre-headers",
          code: "sign-in-invalidated",
          status: 401,
          account: invalidated,
        });
        continue;
      }
      if (mode === "hold-exchange-until-cancel" && rendezvousPort) {
        const sock = net.createConnection({ host: "127.0.0.1", port: rendezvousPort }, () => {
          sock.write("exchange-started:" + frame.exchangeId + "\n");
        });
        sock.on("error", () => {});
      }
      continue;
    }
    if (frame.type === "exchange.cancel") {
      // Emit exchange.error carrying a mutated account AFTER parent cancelled the exchange.
      writeFrame({
        type: "exchange.error",
        childGeneration,
        exchangeId: frame.exchangeId,
        phase: "pre-headers",
        code: "sign-in-invalidated",
        status: 401,
        account: acct({
          state: "invalidated",
          credentialGeneration: 3,
          accountLabel: "cancelled-exchange-should-not-publish",
        }),
      });
      continue;
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

it.live(
  "authenticates ready before publishing account state, enforces monotonic transitions, correlates auth/exchange updates, and preserves startup_error precedence",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-LAUNCH-4] [R-LAUNCH-5] [R-LAUNCH-6] [R-ACCT-2] [R-ACCT-3] [R-ACCT-4] [R-ACCT-5]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-acct-" });
        const scriptPath = path.join(dir, "acct-child.mjs");
        const profileDir = path.join(dir, "profile");
        yield* fs.writeFileString(scriptPath, ACCOUNT_STATE_CHILD_SOURCE);

        // 1. Cancelled flow emitting late auth.completed MUST NOT mutate currentAccount or accountUpdates.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "acct-cancel",
              profileDir: path.join(profileDir, "cancel"),
              childGeneration: 1,
              hostEnv: process.env,
              extraEnv: { ACCOUNT_MODE: "late-auth-complete-after-cancel" },
            });
            const observedLabels: Array<string | null> = [];
            yield* child.accountUpdates.pipe(
              Stream.runForEach((snap) =>
                Effect.sync(() => {
                  observedLabels.push(snap.accountLabel);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* child.startAuth({
                  flowId: "flow-late",
                  mode: "manual-only",
                });
                expect(started.ok).toBe(true);
                yield* child.cancelAuth("flow-late");
              }),
            );
            // Ordered stdout barrier: status.result arrives strictly AFTER late auth.completed.
            const status = yield* child.getStatus();
            expect(status.accountLabel).toBe("initial@example.invalid");
            expect((yield* child.currentAccount).accountLabel).toBe("initial@example.invalid");
            expect(observedLabels).not.toContain("should-be-ignored");
          }),
        );

        // 2. Parent-cancelled exchange.error carrying account MUST NOT publish account state.
        const exStarted = yield* Deferred.make<string>();
        const exSockets: Array<NodeNet.Socket> = [];
        const exServer = NodeNet.createServer((socket) => {
          exSockets.push(socket);
          socket.on("error", () => {});
          let buf = "";
          socket.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            if (buf.includes("\n")) {
              Deferred.doneUnsafe(exStarted, Exit.succeed(buf.trim()));
              socket.end();
            }
          });
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<number>((resolve) => {
                exServer.listen(0, "127.0.0.1", () =>
                  resolve((exServer.address() as NodeNet.AddressInfo).port),
                );
              }),
          ),
          () =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  for (const s of exSockets) s.destroy();
                  exServer.close(() => resolve());
                }),
            ),
        );
        const exPort = (exServer.address() as NodeNet.AddressInfo).port;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "acct-cancel-ex",
              profileDir: path.join(profileDir, "cancel-ex"),
              childGeneration: 2,
              hostEnv: process.env,
              extraEnv: {
                ACCOUNT_MODE: "hold-exchange-until-cancel",
                RENDEZVOUS_PORT: String(exPort),
              },
            });
            const exScope = yield* Scope.make();
            const exFiber = yield* child
              .openExchange({
                exchangeId: "ex-cancelled-acct",
                credentialGeneration: 2,
                lineageTag: "lineage-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              })
              .pipe(Scope.provide(exScope), Effect.forkScoped);
            expect(yield* Deferred.await(exStarted)).toBe("exchange-started:ex-cancelled-acct");
            // Cancel exchange by closing its scope -> sends exchange.cancel -> child emits exchange.error with account.
            yield* Fiber.interrupt(exFiber);
            yield* Scope.close(exScope, Exit.void);
            // Ordered barrier strictly after cancelled exchange.error.
            const status = yield* child.getStatus();
            expect(status.state).toBe("signed-in");
            expect((yield* child.currentAccount).state).toBe("signed-in");
          }),
        );

        // 3. Monotonic & correlation violations fail with protocol-violation and NEVER publish.
        for (const [mode, idx, expectedState] of [
          ["backwards-gen", 3, "signed-in"],
          ["revive-invalidated-same-gen", 4, "invalidated"],
          ["unknown-flow-complete", 5, "signed-in"],
        ] as const) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: `acct-${mode}`,
                profileDir: path.join(profileDir, mode),
                childGeneration: idx,
                hostEnv: process.env,
                extraEnv: { ACCOUNT_MODE: mode },
              });
              const err = yield* child.getStatus().pipe(Effect.flip);
              expect(err.reason).toBe("protocol-violation");
              expect((yield* child.currentAccount).state).toBe(expectedState);
              expect((yield* child.currentAccount).accountLabel).toBe("initial@example.invalid");
            }),
          );
        }

        // Duplicate auth.completed for an already-completed flow fails with protocol-violation and never publishes the second snapshot.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "acct-dup-complete",
              profileDir: path.join(profileDir, "dup-complete"),
              childGeneration: 8,
              hostEnv: process.env,
              extraEnv: { ACCOUNT_MODE: "duplicate-auth-complete" },
            });
            yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* child.startAuth({
                  flowId: "flow-dup",
                  mode: "manual-only",
                });
                expect(started.ok).toBe(true);
                if (!started.ok) return;
                const events = yield* Stream.runCollect(started.events);
                expect(events.some((e) => e.type === "completed")).toBe(true);
              }),
            );
            const statusErr = yield* child.getStatus().pipe(Effect.flip);
            expect(statusErr.reason).toBe("protocol-violation");
            expect((yield* child.currentAccount).accountLabel).toBe("first-win");
          }),
        );

        // Non-advancing auth.completed breaks the channel with protocol-violation and never publishes.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "acct-non-advancing",
              profileDir: path.join(profileDir, "non-advancing"),
              childGeneration: 6,
              hostEnv: process.env,
              extraEnv: { ACCOUNT_MODE: "non-advancing-auth-complete" },
            });
            const err = yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* child.startAuth({
                  flowId: "flow-non-adv",
                  mode: "manual-only",
                });
                if (!started.ok) return;
                yield* Stream.runCollect(started.events);
              }),
            ).pipe(Effect.flip);
            expect(err).toMatchObject({ reason: "protocol-violation" });
            expect((yield* child.currentAccount).accountLabel).toBe("initial@example.invalid");
          }),
        );

        // [R-ACCT-5] Compliant child emits account.updated on every account state change BEFORE
        // dependent frames (auth.completed, auth.sign_out_result, exchange.error).
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "acct-pre-emitted",
              profileDir: path.join(profileDir, "pre-emitted"),
              childGeneration: 10,
              hostEnv: process.env,
              extraEnv: { ACCOUNT_MODE: "emit-account-updated-before-dependent" },
            });
            const events = yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* child.startAuth({
                  flowId: "flow-pre-emitted",
                  mode: "manual-only",
                });
                expect(started.ok).toBe(true);
                if (!started.ok) return [] as ReadonlyArray<OmpGatewayAuthFlowEvent>;
                return yield* Stream.runCollect(started.events);
              }),
            );
            expect(events.some((e) => e.type === "completed")).toBe(true);
            expect((yield* child.currentAccount).credentialGeneration).toBe(3);
            expect((yield* child.currentAccount).accountLabel).toBe("pre-emitted@example.invalid");

            const signedOut = yield* child.signOut();
            expect(signedOut.state).toBe("signed-out");
            expect(signedOut.credentialGeneration).toBe(4);

            // [R-AUTH-8] Sign-out when already signed-out replies with the unchanged snapshot
            // (same credentialGeneration) and emits no account.updated.
            const signedOutAgain = yield* child.signOut();
            expect(signedOutAgain).toEqual(signedOut);
            expect((yield* child.currentAccount).credentialGeneration).toBe(4);

            const exErr = yield* Effect.scoped(
              child.openExchange({
                exchangeId: "ex-pre-emitted-inv",
                credentialGeneration: 3,
                lineageTag: "lineage-b",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.flip);
            expect(exErr).toBeInstanceOf(OmpGatewayExchangeError);
            expect(exErr).toMatchObject({ phase: "pre-headers", code: "sign-in-invalidated" });
            expect((yield* child.currentAccount).state).toBe("invalidated");
            expect((yield* child.currentAccount).credentialGeneration).toBe(5);
          }),
        );

        // Pre-emitted account.updated at the SAME generation as auth.start MUST NOT bypass
        // auth.completed's strict credentialGeneration advancement requirement.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "acct-pre-emitted-non-adv",
              profileDir: path.join(profileDir, "pre-emitted-non-adv"),
              childGeneration: 11,
              hostEnv: process.env,
              extraEnv: { ACCOUNT_MODE: "non-advancing-pre-emitted-auth-complete" },
            });
            const err = yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* child.startAuth({
                  flowId: "flow-pre-emitted-non-adv",
                  mode: "manual-only",
                });
                if (!started.ok) return;
                yield* Stream.runCollect(started.events);
              }),
            ).pipe(Effect.flip);
            expect(err).toMatchObject({ reason: "protocol-violation" });
          }),
        );

        // 4. Unauthenticated ready (wrong provenance) fails with incompatible-provenance.
        const provErr = yield* Effect.scoped(
          spawnManagedOmpGatewayProcess({
            command: process.execPath,
            args: [scriptPath],
            profileId: "acct-bad-prov",
            profileDir: path.join(profileDir, "bad-prov"),
            childGeneration: 7,
            hostEnv: process.env,
            extraEnv: { ACCOUNT_MODE: "wrong-provenance" },
            expectedProvenance: {
              runtimeVersion: "19.1.0-ws.900012.1",
              ompCommit: "1".repeat(40),
              t3Commit: "2".repeat(40),
            },
          }),
        ).pipe(Effect.flip);
        expect(provErr.reason).toBe("incompatible-provenance");

        // 5. Startup error precedence: flushed startup_error MUST always beat immediate process.exit(1).
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const startupErr = yield* Effect.scoped(
            spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: `acct-startup-err-${attempt}`,
              profileDir: path.join(profileDir, `startup-err-${attempt}`),
              childGeneration: 10 + attempt,
              hostEnv: process.env,
              extraEnv: { ACCOUNT_MODE: "startup-error-immediate-exit" },
            }),
          ).pipe(Effect.flip);
          expect(startupErr.reason).toBe("profile-lease-held");
        }

        // Zero-byte exit reports incompatible-protocol with the observed OS exitCode.
        const zeroByteErr = yield* Effect.scoped(
          spawnManagedOmpGatewayProcess({
            command: process.execPath,
            args: [scriptPath],
            profileId: "acct-zero-byte",
            profileDir: path.join(profileDir, "zero-byte"),
            childGeneration: 20,
            hostEnv: process.env,
            extraEnv: { ACCOUNT_MODE: "zero-byte-exit" },
          }),
        ).pipe(Effect.flip);
        expect(zeroByteErr.reason).toBe("incompatible-protocol");
        expect(zeroByteErr.exitCode).toBe(64);

        // Malformed frame followed by immediate exit reports protocol-violation (not incompatible-protocol).
        const malformedErr = yield* Effect.scoped(
          spawnManagedOmpGatewayProcess({
            command: process.execPath,
            args: [scriptPath],
            profileId: "acct-malformed",
            profileDir: path.join(profileDir, "malformed"),
            childGeneration: 21,
            hostEnv: process.env,
            extraEnv: { ACCOUNT_MODE: "malformed-immediate-exit" },
          }),
        ).pipe(Effect.flip);
        expect(malformedErr.reason).toBe("protocol-violation");
      }),
    ).pipe(Effect.provide(testLayer)),
);

const DRAIN_STRICT_CHILD_SOURCE = String.raw`
import * as fs from "node:fs";
import * as net from "node:net";

const mode = process.env.DRAIN_MODE ?? "clean";
const rendezvousPort = process.env.RENDEZVOUS_PORT ? Number(process.env.RENDEZVOUS_PORT) : 0;
const preRendezvousPort = process.env.PRE_RENDEZVOUS_PORT
  ? Number(process.env.PRE_RENDEZVOUS_PORT)
  : 0;
const postDrainLogPath = process.env.POST_DRAIN_CONTROL_LOG ?? "";
let childGeneration = 1;
let profileId = "drain-profile";
let sawDrain = false;
let pendingPreDrainStatusId = null;
const signedInAccount = {
  credentialGeneration: 2,
  state: "signed-in",
  accountLabel: "fixture@example.invalid",
  lineageTag: "lineage-a",
  authorizedAt: "2026-11-01T00:00:00.000Z",
  estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
  invalidatedReason: null,
  refresherActive: true,
};

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function notifyPort(port, tag, onGo) {
  if (!port) {
    if (onGo) onGo();
    return;
  }
  const s = net.createConnection({ host: "127.0.0.1", port }, () => {
    s.write(tag + "\n");
  });
  s.on("error", () => {});
  if (onGo) {
    let b = "";
    s.on("data", (chunk) => {
      b += chunk.toString("utf8");
      if (b.includes("go\n")) {
        s.end();
        onGo();
      }
    });
  }
}

function notify(tag, onGo) {
  notifyPort(rendezvousPort, tag, onGo);
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\n")) {
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const frame = JSON.parse(line);
    if (frame.type === "hello") {
      childGeneration = frame.childGeneration;
      profileId = frame.profileId;
      writeFrame({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion: "19.1.0-ws.900012.1",
        ompCommit: "1".repeat(40),
        t3Commit: "2".repeat(40),
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: {
          credentialGeneration: 2,
          state: "signed-in",
          accountLabel: "fixture@example.invalid",
          lineageTag: "lineage-a",
          authorizedAt: "2026-11-01T00:00:00.000Z",
          estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
          invalidatedReason: null,
          refresherActive: true,
        },
      });
      continue;
    }
    if (frame.type === "status.get") {
      if (sawDrain) {
        if (postDrainLogPath) fs.appendFileSync(postDrainLogPath, frame.type + "\n");
        writeFrame({
          type: "status.result",
          childGeneration,
          requestId: frame.requestId,
          account: signedInAccount,
        });
        continue;
      }
      if (mode === "hold-drain-and-reply-pre-controls") {
        pendingPreDrainStatusId = frame.requestId;
        notifyPort(preRendezvousPort, "pre-status-held");
        continue;
      }
    }
    if (sawDrain && frame.type !== "drain") {
      if (postDrainLogPath) fs.appendFileSync(postDrainLogPath, frame.type + "\n");
      continue;
    }
    if (frame.type === "drain") {
      sawDrain = true;
      if (mode === "hold-drain-and-reply-pre-controls") {
        if (pendingPreDrainStatusId !== null) {
          writeFrame({
            type: "status.result",
            childGeneration,
            requestId: pendingPreDrainStatusId,
            account: signedInAccount,
          });
          pendingPreDrainStatusId = null;
        }
        notify("drain-held", () => {
          writeFrame({
            type: "drain.ack",
            childGeneration,
            requestId: frame.requestId,
            refreshPersisted: true,
            storeClosed: true,
            leaseReleased: true,
          });
          process.stdout.end();
          process.stdin.once("end", () => process.exit(0));
        });
        return;
      }
      if (mode === "lost-ack") {
        process.exit(0);
      }
      if (mode === "refresh-false") {
        writeFrame({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: false,
          storeClosed: true,
          leaseReleased: true,
        });
        process.exit(0);
      }
      if (mode === "store-false") {
        writeFrame({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: true,
          storeClosed: false,
          leaseReleased: true,
        });
        process.exit(0);
      }
      if (mode === "lease-false") {
        writeFrame({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: false,
        });
        process.exit(0);
      }
      if (mode === "exit-7") {
        writeFrame({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: true,
        });
        process.exit(7);
      }
      if (mode === "trailing-bytes") {
        writeFrame({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: true,
        });
        process.stdout.write("trailing-non-newline");
        process.exit(0);
      }
      if (mode === "ack-then-account-same-chunk") {
        const ack = JSON.stringify({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: true,
        });
        const postAck = JSON.stringify({
          type: "account.updated",
          childGeneration,
          account: {
            credentialGeneration: 3,
            state: "invalidated",
            accountLabel: "fixture@example.invalid",
            lineageTag: "lineage-a",
            authorizedAt: "2026-11-01T00:00:00.000Z",
            estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
            invalidatedReason: "denied",
            refresherActive: false,
          },
        });
        process.stdout.write(ack + "\n" + postAck + "\n");
        process.stdout.end();
        process.stdin.once("end", () => process.exit(0));
        return;
      }
      if (mode === "ack-then-account-separate") {
        writeFrame({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: true,
        });
        process.stdin.once("end", () => {
          writeFrame({
            type: "account.updated",
            childGeneration,
            account: {
              credentialGeneration: 3,
              state: "invalidated",
              accountLabel: "fixture@example.invalid",
              lineageTag: "lineage-a",
              authorizedAt: "2026-11-01T00:00:00.000Z",
              estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
              invalidatedReason: "denied",
              refresherActive: false,
            },
          });
          process.stdout.end();
          process.exit(0);
        });
        return;
      }
      if (mode === "ack-then-hold-exit") {
        writeFrame({
          type: "drain.ack",
          childGeneration,
          requestId: frame.requestId,
          refreshPersisted: true,
          storeClosed: true,
          leaseReleased: true,
        });
        notify("acked-holding-exit", () => process.exit(0));
        return;
      }
      writeFrame({
        type: "drain.ack",
        childGeneration,
        requestId: frame.requestId,
        refreshPersisted: true,
        storeClosed: true,
        leaseReleased: true,
      });
      process.stdout.end();
      process.stdin.once("end", () => process.exit(0));
    }
  }
});
`;

it.live("requires all three drain claims and exit code 0 within one combined deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Enforces: [R-DEADLINE-3] [R-FRAME-4] [R-DRAIN-1] [R-DRAIN-2]
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-drain-strict-" });
      const scriptPath = path.join(dir, "drain-child.mjs");
      yield* fs.writeFileString(scriptPath, DRAIN_STRICT_CHILD_SOURCE);

      // Clean drain consumes exactly ONE drain deadline covering ack + EOF + exit 0.
      let cleanDeadlineCalls = 0;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawnManagedOmpGatewayProcess({
            command: process.execPath,
            args: [scriptPath],
            profileId: "drain-clean",
            profileDir: path.join(dir, "clean"),
            childGeneration: 1,
            hostEnv: process.env,
            extraEnv: { DRAIN_MODE: "clean" },
            deadlineFactory: (kind) => {
              if (kind === "drain") {
                cleanDeadlineCalls += 1;
                return Effect.never;
              }
              return undefined;
            },
          });
          const res = yield* child.drain("maintenance");
          expect(res).toEqual({
            refreshPersisted: true,
            storeClosed: true,
            leaseReleased: true,
            exitCode: 0,
          });
        }),
      );
      expect(cleanDeadlineCalls).toBe(1);

      // Every unclean outcome MUST fail with drain-failed (including any frame after drain.ack).
      for (const [mode, gen] of [
        ["refresh-false", 2],
        ["store-false", 3],
        ["lease-false", 4],
        ["exit-7", 5],
        ["trailing-bytes", 6],
        ["lost-ack", 7],
        ["ack-then-account-same-chunk", 9],
        ["ack-then-account-separate", 10],
      ] as const) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: `drain-${mode}`,
              profileDir: path.join(dir, mode),
              childGeneration: gen,
              hostEnv: process.env,
              extraEnv: { DRAIN_MODE: mode },
            });
            const err = yield* child.drain("maintenance").pipe(Effect.flip);
            expect(err.reason).toBe("drain-failed");
            if (mode === "exit-7") {
              expect(err.exitCode).toBe(7);
            }
            if (mode === "ack-then-account-same-chunk" || mode === "ack-then-account-separate") {
              expect((yield* child.currentAccount).state).toBe("signed-in");
              expect((yield* child.currentAccount).credentialGeneration).toBe(2);
            }
          }),
        );
      }

      // Single combined deadline expires when child sends drain.ack cleanly but withholds OS exit.
      const rendezvous = yield* startRendezvous();
      const singleDeadline = yield* Deferred.make<void>();
      let combinedCalls = 0;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawnManagedOmpGatewayProcess({
            command: process.execPath,
            args: [scriptPath],
            profileId: "drain-ack-hold",
            profileDir: path.join(dir, "ack-hold"),
            childGeneration: 8,
            hostEnv: process.env,
            extraEnv: {
              DRAIN_MODE: "ack-then-hold-exit",
              RENDEZVOUS_PORT: String(rendezvous.port),
            },
            deadlineFactory: (kind) => {
              if (kind === "drain") {
                combinedCalls += 1;
                return Deferred.await(singleDeadline);
              }
              return undefined;
            },
          });
          const drainFiber = yield* child.drain("maintenance").pipe(Effect.flip, Effect.forkScoped);
          expect(yield* rendezvous.arrived).toBe("acked-holding-exit");
          expect(drainFiber.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(singleDeadline, undefined);
          const err = yield* Fiber.join(drainFiber);
          expect(err.reason).toBe("drain-timeout");
          expect(combinedCalls).toBe(1);
          yield* rendezvous.release;
          yield* child.terminate;
        }),
      );

      // [R-DRAIN-1] Controls sent before drain are answered before drain.ack; after drain begins,
      // parent sends no new control frames and fails every non-drain control call locally with channel-closed.
      {
        const preRdv = yield* startRendezvous();
        const drainRdv = yield* startRendezvous();
        const postDrainLogPath = path.join(dir, "post-drain-controls.log");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "drain-controls",
              profileDir: path.join(dir, "drain-controls"),
              childGeneration: 11,
              hostEnv: process.env,
              extraEnv: {
                DRAIN_MODE: "hold-drain-and-reply-pre-controls",
                PRE_RENDEZVOUS_PORT: String(preRdv.port),
                RENDEZVOUS_PORT: String(drainRdv.port),
                POST_DRAIN_CONTROL_LOG: postDrainLogPath,
              },
              deadlineFactory: (kind) =>
                kind === "drain" || kind === "control" ? Effect.never : undefined,
            });

            const preStatusFiber = yield* child.getStatus().pipe(Effect.forkScoped);
            expect(yield* preRdv.arrived).toBe("pre-status-held");

            const drainFiber = yield* child.drain("maintenance").pipe(Effect.forkScoped);
            expect(yield* drainRdv.arrived).toBe("drain-held");

            // The control read before drain was answered before drain.ack.
            const preStatus = yield* Fiber.join(preStatusFiber);
            expect(preStatus.state).toBe("signed-in");
            expect(preStatus.credentialGeneration).toBe(2);

            // Every non-drain control call after drain begins MUST fail locally with channel-closed.
            expect((yield* child.getStatus().pipe(Effect.flip)).reason).toBe("channel-closed");
            expect(
              (yield* Effect.scoped(
                child.startAuth({ flowId: "flow-post-drain", mode: "manual-only" }),
              ).pipe(Effect.flip)).reason,
            ).toBe("channel-closed");
            expect(
              (yield* child
                .submitManualAuthInput({ flowId: "flow-post-drain", code: "abc", state: null })
                .pipe(Effect.flip)).reason,
            ).toBe("channel-closed");
            expect((yield* child.cancelAuth("flow-post-drain").pipe(Effect.flip)).reason).toBe(
              "channel-closed",
            );
            expect((yield* child.signOut().pipe(Effect.flip)).reason).toBe("channel-closed");

            yield* drainRdv.release;
            const drainResult = yield* Fiber.join(drainFiber);
            expect(drainResult).toEqual({
              refreshPersisted: true,
              storeClosed: true,
              leaseReleased: true,
              exitCode: 0,
            });
          }),
        );
        expect(yield* fs.exists(postDrainLogPath)).toBe(false);
      }
    }),
  ).pipe(Effect.provide(testLayer)),
);

const AUTH_LISTENER_MODE_CHILD_SOURCE = String.raw`
const mode = process.env.AUTH_LISTENER_MODE ?? "local-listener-false";
let childGeneration = 1;
let profileId = "auth-mode-profile";
function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\n")) {
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const frame = JSON.parse(line);
    if (frame.type === "hello") {
      childGeneration = frame.childGeneration;
      profileId = frame.profileId;
      writeFrame({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion: "19.1.0-ws.900012.1",
        ompCommit: "1".repeat(40),
        t3Commit: "2".repeat(40),
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: {
          credentialGeneration: 0,
          state: "signed-out",
          accountLabel: null,
          lineageTag: null,
          authorizedAt: null,
          estimatedExpiresAt: null,
          invalidatedReason: null,
          refresherActive: false,
        },
      });
      continue;
    }
    if (frame.type === "auth.start") {
      if (mode === "callback-closed-before-authorize") {
        writeFrame({
          type: "auth.callback_closed",
          childGeneration,
          flowId: frame.flowId,
          port: 54545,
        });
        continue;
      }
      writeFrame({
        type: "auth.authorize",
        childGeneration,
        requestId: frame.requestId,
        flowId: frame.flowId,
        authorizationUrl:
          "https://claude.ai/oauth/authorize?response_type=code&client_id=synthetic&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge=synthetic-challenge-0123456789&code_challenge_method=S256&state=state-1",
        redirectUri: "http://localhost:54545/callback",
        listenerBound:
          mode === "local-listener-false" ? false : frame.mode === "local-callback",
        expiresAt: "2026-11-24T19:00:00.000Z",
      });
      if (mode === "manual-emits-callback-closed") {
        writeFrame({
          type: "auth.callback_closed",
          childGeneration,
          flowId: frame.flowId,
          port: 54545,
        });
      }
      if (mode === "completed-before-callback-closed") {
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: {
            credentialGeneration: 1,
            state: "signed-in",
            accountLabel: "ordered@example.invalid",
            lineageTag: "lineage-ord",
            authorizedAt: "2026-11-01T00:00:00.000Z",
            estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
            invalidatedReason: null,
            refresherActive: true,
          },
        });
        writeFrame({
          type: "auth.callback_closed",
          childGeneration,
          flowId: frame.flowId,
          port: 54545,
        });
      }
      continue;
    }
    if (frame.type === "auth.cancel") {
      writeFrame({
        type: "auth.cancel_result",
        childGeneration,
        requestId: frame.requestId,
        flowId: frame.flowId,
        cancelled: true,
        listenerClosed: mode === "manual-cancel-listener-false" ? false : true,
      });
      continue;
    }
    if (frame.type === "status.get") {
      writeFrame({
        type: "status.result",
        childGeneration,
        requestId: frame.requestId,
        account: {
          credentialGeneration: mode === "completed-before-callback-closed" ? 1 : 0,
          state: mode === "completed-before-callback-closed" ? "signed-in" : "signed-out",
          accountLabel: mode === "completed-before-callback-closed" ? "ordered@example.invalid" : null,
          lineageTag: mode === "completed-before-callback-closed" ? "lineage-ord" : null,
          authorizedAt: mode === "completed-before-callback-closed" ? "2026-11-01T00:00:00.000Z" : null,
          estimatedExpiresAt: mode === "completed-before-callback-closed" ? "2026-12-01T00:00:00.000Z" : null,
          invalidatedReason: null,
          refresherActive: mode === "completed-before-callback-closed",
        },
      });
      continue;
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

it.live(
  "enforces listener mode invariants in both directions and delivers post-settlement auth.callback_closed events",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-AUTH-2] [R-AUTH-4] [R-AUTH-6] [R-AUTH-7]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-auth-mode-" });
        const scriptPath = path.join(dir, "auth-mode-child.mjs");
        yield* fs.writeFileString(scriptPath, AUTH_LISTENER_MODE_CHILD_SOURCE);

        // 1. local-callback returning listenerBound: false MUST fail with protocol-violation.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "auth-local-false",
              profileDir: path.join(dir, "local-false"),
              childGeneration: 1,
              hostEnv: process.env,
              extraEnv: { AUTH_LISTENER_MODE: "local-listener-false" },
            });
            const err = yield* child
              .startAuth({ flowId: "flow-local-false", mode: "local-callback" })
              .pipe(Effect.flip);
            expect(err.reason).toBe("protocol-violation");
          }),
        );

        // 2. auth.callback_closed before auth.authorize MUST fail with protocol-violation.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "auth-closed-early",
              profileDir: path.join(dir, "closed-early"),
              childGeneration: 2,
              hostEnv: process.env,
              extraEnv: { AUTH_LISTENER_MODE: "callback-closed-before-authorize" },
            });
            const err = yield* child
              .startAuth({ flowId: "flow-early", mode: "local-callback" })
              .pipe(Effect.flip);
            expect(err.reason).toBe("protocol-violation");
          }),
        );

        // 3. manual-only receiving auth.callback_closed MUST fail with protocol-violation.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "auth-manual-closed",
              profileDir: path.join(dir, "manual-closed"),
              childGeneration: 3,
              hostEnv: process.env,
              extraEnv: { AUTH_LISTENER_MODE: "manual-emits-callback-closed" },
            });
            yield* Effect.scoped(child.startAuth({ flowId: "flow-m-closed", mode: "manual-only" }));
            const statusErr = yield* child.getStatus().pipe(Effect.flip);
            expect(statusErr.reason).toBe("protocol-violation");
          }),
        );

        // 4. manual-only receiving auth.cancel_result with listenerClosed: false MUST fail with protocol-violation.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "auth-manual-cancel-false",
              profileDir: path.join(dir, "manual-cancel-false"),
              childGeneration: 4,
              hostEnv: process.env,
              extraEnv: { AUTH_LISTENER_MODE: "manual-cancel-listener-false" },
            });
            yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* child.startAuth({
                  flowId: "flow-m-cancel",
                  mode: "manual-only",
                });
                expect(started.ok).toBe(true);
                const cancelErr = yield* child.cancelAuth("flow-m-cancel").pipe(Effect.flip);
                expect(cancelErr.reason).toBe("protocol-violation");
              }),
            );
          }),
        );

        // 5. auth.callback_closed arriving AFTER auth.completed MUST still notify callbackClosedEvents!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const closedFlows: Array<string> = [];
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "auth-post-complete-close",
              profileDir: path.join(dir, "post-complete-close"),
              childGeneration: 5,
              hostEnv: process.env,
              extraEnv: { AUTH_LISTENER_MODE: "completed-before-callback-closed" },
              onCallbackClosed: ({ flowId }) =>
                Effect.sync(() => {
                  closedFlows.push(flowId);
                }),
            });
            yield* Effect.scoped(
              Effect.gen(function* () {
                const started = yield* child.startAuth({
                  flowId: "flow-post-close",
                  mode: "local-callback",
                });
                expect(started.ok).toBe(true);
                if (!started.ok) return;
                const evs = yield* Stream.runCollect(started.events);
                expect(evs.some((e) => e.type === "completed")).toBe(true);
              }),
            );
            // Ordered barrier guarantees auth.callback_closed was dispatched before status.result.
            expect((yield* child.getStatus()).state).toBe("signed-in");
            expect(closedFlows).toEqual(["flow-post-close"]);
          }),
        );
      }),
    ).pipe(Effect.provide(testLayer)),
);

const BOUNDED_IO_CHILD_SOURCE = String.raw`
import * as net from "node:net";

const mode = process.env.BOUNDED_MODE ?? "pause-stdin";
const rendezvousPort = process.env.RENDEZVOUS_PORT ? Number(process.env.RENDEZVOUS_PORT) : 0;
let childGeneration = 1;
let profileId = "bounded-profile";

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function notify(tag, onGo) {
  if (!rendezvousPort) {
    if (onGo) onGo();
    return;
  }
  const s = net.createConnection({ host: "127.0.0.1", port: rendezvousPort }, () => {
    s.write(tag + "\n");
  });
  s.on("error", () => {});
  if (onGo) {
    let b = "";
    s.on("data", (chunk) => {
      b += chunk.toString("utf8");
      if (b.includes("go\n")) {
        s.end();
        onGo();
      }
    });
  }
}

function account(gen, refresherActive = true) {
  return {
    credentialGeneration: gen,
    state: "signed-in",
    accountLabel: "bounded@example.invalid",
    lineageTag: "lineage-b",
    authorizedAt: "2026-11-01T00:00:00.000Z",
    estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
    invalidatedReason: null,
    refresherActive,
  };
}

let buf = "";
const sseState = new Map();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\n")) {
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const frame = JSON.parse(line);
    if (frame.type === "hello") {
      childGeneration = frame.childGeneration;
      profileId = frame.profileId;
      writeFrame({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion: "19.1.0-ws.900012.1",
        ompCommit: "1".repeat(40),
        t3Commit: "2".repeat(40),
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: account(2),
      });
      if (mode === "pause-stdin") {
        process.stdin.pause();
        notify("stdin-paused");
      }
      continue;
    }
    if (frame.type === "status.get") {
      if (mode === "flood-account-updates") {
        for (let i = 0; i < 100; i += 1) {
          writeFrame({
            type: "account.updated",
            childGeneration,
            account: account(2, i % 2 === 0),
          });
        }
        writeFrame({
          type: "status.result",
          childGeneration,
          requestId: frame.requestId,
          account: account(2, true),
        });
      } else if (mode === "hold-controls") {
        // Hold all status.get frames without replying so parent hits maxPendingControls.
      } else {
        writeFrame({
          type: "status.result",
          childGeneration,
          requestId: frame.requestId,
          account: account(2, true),
        });
      }
      continue;
    }
    if (frame.type === "auth.start") {
      writeFrame({
        type: "auth.authorize",
        childGeneration,
        requestId: frame.requestId,
        flowId: frame.flowId,
        authorizationUrl:
          "https://claude.ai/oauth/authorize?response_type=code&client_id=synthetic&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge=synthetic-challenge-0123456789&code_challenge_method=S256&state=state-1",
        redirectUri: "http://localhost:54545/callback",
        listenerBound: true,
        expiresAt: "2026-11-24T19:00:00.000Z",
      });
      if (mode === "dup-callback-closed") {
        writeFrame({ type: "auth.callback_closed", childGeneration, flowId: frame.flowId, port: 54545 });
        writeFrame({ type: "auth.callback_closed", childGeneration, flowId: frame.flowId, port: 54545 });
      }
      continue;
    }
    if (frame.type === "exchange.start") {
      writeFrame({
        type: "exchange.headers",
        childGeneration,
        exchangeId: frame.exchangeId,
        status: 200,
        contentType: "text/event-stream",
        attestedModel: "anthropic/claude-opus-5-5",
        credentialGeneration: frame.credentialGeneration,
      });
      if (mode === "sse-backpressure-zero-credits") {
        const total = frame.initialCredits;
        for (let seq = 0; seq < total; seq += 1) {
          writeFrame({
            type: "exchange.sse",
            childGeneration,
            exchangeId: frame.exchangeId,
            seq,
            event: "response.output_text.delta",
            data: { delta: "chunk-" + seq },
          });
        }
        sseState.set(frame.exchangeId, { nextSeq: total });
        notify("credits-exhausted");
      } else if (mode === "sse-silent-open-credits") {
        writeFrame({
          type: "exchange.sse",
          childGeneration,
          exchangeId: frame.exchangeId,
          seq: 0,
          event: "response.output_text.delta",
          data: { delta: "first" },
        });
        notify("waiting-silent");
      }
      continue;
    }
    if (frame.type === "exchange.pull") {
      const st = sseState.get(frame.exchangeId);
      if (st) {
        writeFrame({
          type: "exchange.sse",
          childGeneration,
          exchangeId: frame.exchangeId,
          seq: st.nextSeq,
          event: "response.output_text.delta",
          data: { delta: "chunk-" + st.nextSeq },
        });
        writeFrame({
          type: "exchange.end",
          childGeneration,
          exchangeId: frame.exchangeId,
          attestedModel: "anthropic/claude-opus-5-5",
          terminal: { status: "completed", stopReason: "end-turn" },
        });
        sseState.delete(frame.exchangeId);
      }
      continue;
    }
    if (frame.type === "exchange.cancel") {
      notify("cancelled:" + frame.reason);
      continue;
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

it.live(
  "bounds stalled stdin writes, slow account subscribers, auth queue limits, and exchange idle watchdogs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-FRAME-10]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-bound-" });
        const scriptPath = path.join(dir, "bounded-child.mjs");
        yield* fs.writeFileString(scriptPath, BOUNDED_IO_CHILD_SOURCE);

        // 1. Slow accountUpdates subscriber MUST NOT stall the stdout frame reader across >64 updates.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "bound-slow-sub",
              profileDir: path.join(dir, "slow-sub"),
              childGeneration: 1,
              hostEnv: process.env,
              extraEnv: { BOUNDED_MODE: "flood-account-updates" },
            });
            const gate = yield* Deferred.make<void>();
            // Subscribe immediately and park on the very first update so the subscriber never drains the PubSub.
            yield* child.accountUpdates.pipe(
              Stream.runForEach(() => Deferred.await(gate)),
              Effect.forkScoped({ startImmediately: true }),
            );
            const status = yield* child.getStatus();
            expect(status.state).toBe("signed-in");
            yield* Deferred.succeed(gate, undefined);
          }),
        );

        // 2. Exceeding maxPendingControls (16) fails immediately without growing unboundedly.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "bound-controls",
              profileDir: path.join(dir, "controls"),
              childGeneration: 2,
              hostEnv: process.env,
              extraEnv: { BOUNDED_MODE: "hold-controls" },
              deadlineFactory: (kind) => (kind === "control" ? Effect.never : undefined),
            });
            const pendingFibers: Array<Fiber.Fiber<unknown, unknown>> = [];
            for (let i = 0; i < OMP_GATEWAY_PROTOCOL.maxPendingControls; i += 1) {
              pendingFibers.push(
                yield* child.getStatus().pipe(Effect.forkScoped({ startImmediately: true })),
              );
            }
            const overflowErr = yield* child.getStatus().pipe(Effect.flip);
            expect(overflowErr.reason).toBe("control-limit-reached");
            yield* child.terminate;
            for (const f of pendingFibers) {
              yield* Fiber.interrupt(f).pipe(Effect.ignore);
            }
          }),
        );

        // 3. Duplicate auth.callback_closed is rejected as a protocol-violation.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "bound-dup-close",
              profileDir: path.join(dir, "dup-close"),
              childGeneration: 3,
              hostEnv: process.env,
              extraEnv: { BOUNDED_MODE: "dup-callback-closed" },
            });
            yield* Effect.scoped(
              child.startAuth({ flowId: "flow-dup-close", mode: "local-callback" }),
            );
            const statusErr = yield* child.getStatus().pipe(Effect.flip);
            expect(statusErr.reason).toBe("protocol-violation");
          }),
        );

        // Helper: wrap ChildProcessSpawner so the first stdin write (hello) reaches the child
        // normally, while the second stdin write deterministically stalls on a Deferred barrier.
        const makeStallableStdinSpawner = (input: {
          readonly realSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
          readonly stdinStalled: Deferred.Deferred<void>;
          readonly releaseStdin: Deferred.Deferred<void>;
        }) =>
          ChildProcessSpawner.ChildProcessSpawner.of({
            ...input.realSpawner,
            spawn: (command) =>
              Effect.gen(function* () {
                const handle = yield* input.realSpawner.spawn(command);
                const passThrough = yield* Queue.unbounded<Uint8Array>();
                yield* Stream.fromQueue(passThrough).pipe(
                  Stream.run(handle.stdin),
                  Effect.ignore,
                  Effect.forkScoped,
                );
                let writes = 0;
                const gatedStdin: Sink.Sink<void, Uint8Array, never, PlatformError.PlatformError> =
                  Sink.forEach((chunk: Uint8Array) =>
                    Effect.gen(function* () {
                      writes += 1;
                      if (writes === 1) {
                        yield* Queue.offer(passThrough, chunk);
                        return;
                      }
                      yield* Deferred.succeed(input.stdinStalled, undefined);
                      yield* Deferred.await(input.releaseStdin);
                    }),
                  );
                return ChildProcessSpawner.makeHandle({
                  pid: handle.pid,
                  exitCode: handle.exitCode,
                  isRunning: handle.isRunning,
                  kill: handle.kill,
                  stdin: gatedStdin,
                  stdout: handle.stdout,
                  stderr: handle.stderr,
                  all: handle.all,
                  getInputFd: handle.getInputFd,
                  getOutputFd: handle.getOutputFd,
                  unref: handle.unref,
                });
              }),
          });

        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        // 4. Stalled stdin pipe bounds enqueue inside request/header deadlines and keeps cancel teardown non-blocking.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const stdinStalled = yield* Deferred.make<void>();
            const releaseStdin = yield* Deferred.make<void>();
            const holdHeader = yield* Deferred.make<void>();
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "bound-stalled-stdin",
              profileDir: path.join(dir, "stalled-stdin"),
              childGeneration: 4,
              hostEnv: process.env,
              extraEnv: { BOUNDED_MODE: "normal" },
              deadlineFactory: (kind) => {
                if (kind === "header") return Deferred.await(holdHeader);
                if (kind === "control") return Effect.void;
                return undefined;
              },
            }).pipe(
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                makeStallableStdinSpawner({ realSpawner, stdinStalled, releaseStdin }),
              ),
            );
            const exchangeScope = yield* Scope.make();
            const exchangeFiber = yield* Scope.provide(
              child.openExchange({
                exchangeId: "ex-stall-0",
                credentialGeneration: 2,
                lineageTag: "lineage-b",
                stream: false,
                body: {
                  model: OMP_GATEWAY_PROTOCOL.targetModel,
                  store: false,
                  stream: false,
                },
              }),
              exchangeScope,
            ).pipe(Effect.flip, Effect.forkScoped);
            yield* Deferred.await(stdinStalled);
            // Fill the bounded outgoing queue (64 frames) while stdin is deterministically blocked.
            for (let i = 0; i < OMP_GATEWAY_PROTOCOL.maxQueuedOutboundFrames; i += 1) {
              const ctlErr = yield* child.getStatus().pipe(Effect.flip);
              expect(ctlErr.reason).toBe("request-timeout");
            }
            // Non-blocking cancel teardown MUST hit the full outgoing queue and break the channel
            // with channel-closed instead of hanging.
            yield* Scope.close(exchangeScope, Exit.void);
            const exErr = yield* Fiber.join(exchangeFiber);
            expect(exErr._tag).toBe("OmpGatewayProcessError");
            if (exErr._tag === "OmpGatewayProcessError") {
              expect(exErr.reason).toBe("channel-closed");
            }
            yield* Deferred.succeed(releaseStdin, undefined);
            yield* child.exited.pipe(Effect.ignore);
          }),
        );

        // 5. Enqueueing control request onto a full outgoing queue respects the injected control deadline.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const stdinStalled = yield* Deferred.make<void>();
            const releaseStdin = yield* Deferred.make<void>();
            const holdHeader = yield* Deferred.make<void>();
            const targetControlDeadline = yield* Deferred.make<void>();
            let controlCalls = 0;
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "bound-stalled-ctl",
              profileDir: path.join(dir, "stalled-ctl"),
              childGeneration: 5,
              hostEnv: process.env,
              extraEnv: { BOUNDED_MODE: "normal" },
              deadlineFactory: (kind) => {
                if (kind === "header") return Deferred.await(holdHeader);
                if (kind === "control") {
                  controlCalls += 1;
                  return controlCalls > OMP_GATEWAY_PROTOCOL.maxQueuedOutboundFrames
                    ? Deferred.await(targetControlDeadline)
                    : Effect.void;
                }
                return undefined;
              },
            }).pipe(
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                makeStallableStdinSpawner({ realSpawner, stdinStalled, releaseStdin }),
              ),
            );
            yield* child
              .openExchange({
                exchangeId: "ex-fill-0",
                credentialGeneration: 2,
                lineageTag: "lineage-b",
                stream: false,
                body: {
                  model: OMP_GATEWAY_PROTOCOL.targetModel,
                  store: false,
                  stream: false,
                },
              })
              .pipe(Effect.ignore, Effect.forkScoped);
            yield* Deferred.await(stdinStalled);
            for (let i = 0; i < OMP_GATEWAY_PROTOCOL.maxQueuedOutboundFrames; i += 1) {
              const fillErr = yield* child.getStatus().pipe(Effect.flip);
              expect(fillErr.reason).toBe("request-timeout");
            }
            // Outgoing queue is now 64/64 full; the next control call blocks on Queue.offer(outgoing)
            // and MUST time out promptly when targetControlDeadline fires.
            const statusFiber = yield* child.getStatus().pipe(Effect.flip, Effect.forkScoped);
            yield* Deferred.succeed(targetControlDeadline, undefined);
            const statusErr = yield* Fiber.join(statusFiber);
            expect(statusErr.reason).toBe("request-timeout");
            yield* Deferred.succeed(releaseStdin, undefined);
            yield* child.terminate;
          }),
        );
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live(
  "pauses SSE idle deadline during intentional zero-credit backpressure and trips idle timeout when silent with open credits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-DEADLINE-5] [R-EXCH-4]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-idle-" });
        const scriptPath = path.join(dir, "idle-child.mjs");
        yield* fs.writeFileString(scriptPath, BOUNDED_IO_CHILD_SOURCE);

        // 1. Zero-credit backpressure: child fills initialCredits (remainingCredits === 0);
        // idle deadline MUST remain paused (even if an earlier pre-exhaust idle signal resolves) until credits replenish!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const rdv = yield* startRendezvous();
            let idleCallCount = 0;
            let afterReplenish = false;
            const preExhaustIdle = yield* Deferred.make<void>();
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "idle-zero-credit",
              profileDir: path.join(dir, "zero-credit"),
              childGeneration: 1,
              hostEnv: process.env,
              extraEnv: {
                BOUNDED_MODE: "sse-backpressure-zero-credits",
                RENDEZVOUS_PORT: String(rdv.port),
              },
              deadlineFactory: (kind) => {
                if (kind === "idle") {
                  idleCallCount += 1;
                  return afterReplenish ? Effect.never : Deferred.await(preExhaustIdle);
                }
                return undefined;
              },
            });
            const reply = yield* child.openExchange({
              exchangeId: "ex-zero-credits",
              credentialGeneration: 2,
              lineageTag: "lineage-b",
              stream: true,
              initialCredits: 2,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
            });
            expect(reply.kind).toBe("sse");
            if (reply.kind !== "sse") return;
            expect(yield* rdv.arrived).toBe("credits-exhausted");
            // Even if a pre-exhaust idle signal fires while remainingCredits === 0, exchange MUST NOT time out!
            yield* Deferred.succeed(preExhaustIdle, undefined);
            const callsBeforeReplenish = idleCallCount;
            afterReplenish = true;
            // Consumer now drains stream -> replenishes credits -> watchdog re-arms idle -> receives chunk-2 + exchange.end!
            const items = yield* Stream.runCollect(reply.stream);
            expect(items.filter((i) => i.kind === "sse")).toHaveLength(3);
            expect(items.at(-1)?.kind).toBe("end");
            expect(idleCallCount).toBeGreaterThan(callsBeforeReplenish);
          }),
        );

        // 2. Open credits + silent child: idle watchdog MUST trip and send exchange.cancel(timeout)
        // EVEN BEFORE the downstream consumer reads from reply.stream!
        yield* Effect.scoped(
          Effect.gen(function* () {
            const rdv = yield* startRendezvous();
            const cancelRdv = yield* startRendezvous();
            const idleRequested = yield* Deferred.make<void>();
            const fireIdle = yield* Deferred.make<void>();
            let idleArmed = false;
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "idle-open-credits",
              profileDir: path.join(dir, "open-credits"),
              childGeneration: 2,
              hostEnv: process.env,
              extraEnv: {
                BOUNDED_MODE: "sse-silent-open-credits",
                RENDEZVOUS_PORT: String(rdv.port),
              },
              deadlineFactory: (kind) => {
                if (kind === "idle") {
                  if (!idleArmed) {
                    idleArmed = true;
                    Deferred.doneUnsafe(idleRequested, Exit.void);
                  }
                  return Deferred.await(fireIdle);
                }
                return undefined;
              },
            });
            void cancelRdv;
            const reply = yield* child.openExchange({
              exchangeId: "ex-silent-open",
              credentialGeneration: 2,
              lineageTag: "lineage-b",
              stream: true,
              initialCredits: 4,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
            });
            expect(reply.kind).toBe("sse");
            if (reply.kind !== "sse") return;
            expect(yield* rdv.arrived).toBe("waiting-silent");
            // Watchdog MUST arm the idle deadline without waiting for consumer to pull reply.stream!
            yield* Deferred.await(idleRequested);
            yield* Deferred.succeed(fireIdle, undefined);
            // Consumer later reads reply.stream and observes the idle-timeout failure.
            const err = yield* Stream.runCollect(reply.stream).pipe(Effect.flip);
            expect(err).toMatchObject({ phase: "streaming", code: "idle-timeout" });
          }),
        );
      }),
    ).pipe(Effect.provide(testLayer)),
);

it.live(
  "treats failed or timed-out process observation as unknown and keeps the child identity record intact",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-LIFE-4]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-obs-unknown-" });
        const profileDir = path.join(dir, "profile-unknown");
        yield* fs.makeDirectory(profileDir, { recursive: true, mode: 0o700 });
        const recordPath = path.join(profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);

        const realInspector = yield* makePosixProcessInspector();
        const failingSpawner = ChildProcessSpawner.ChildProcessSpawner.of({
          ...realSpawner,
          spawn: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "spawn",
                description: "simulated ps spawn failure",
              }),
            ),
          string: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "string",
                description: "simulated ps spawn failure",
              }),
            ),
        });

        yield* fs.writeFileString(
          recordPath,
          JSON.stringify({
            version: 1,
            profileId: "unknown-obs",
            childGeneration: 1,
            pid: 99999,
            pgid: 99999,
            startIdentity: "darwin:SIMULATED-ALIVE",
            ownerPid: process.pid,
            ownerStartIdentity: "darwin:OWNER",
            hostname: realInspector.hostname,
          }),
        );
        yield* fs.chmod(recordPath, 0o600);

        const err = yield* ensureManagedGatewayChildGone({ profileDir }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, failingSpawner),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.flip,
        );
        expect(err.reason).toBe("identity-unavailable");
        expect(err.recordPath).toBe(recordPath);
        expect(err.message).toContain(recordPath);
        expect(yield* fs.exists(recordPath)).toBe(true);

        // macOS ps classification: exit 1 with empty stdout/stderr => not-found; exit 1 with stderr
        // or timeout => unknown (never treated as gone).
        const makeMockPsSpawner = (config: {
          readonly stdout: string;
          readonly stderr: string;
          readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>;
        }) =>
          ChildProcessSpawner.ChildProcessSpawner.of({
            ...realSpawner,
            spawn: () =>
              Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(4242),
                  exitCode: config.exitCode,
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: {} as never,
                  stdout: config.stdout
                    ? Stream.succeed(new TextEncoder().encode(config.stdout))
                    : Stream.empty,
                  stderr: config.stderr
                    ? Stream.succeed(new TextEncoder().encode(config.stderr))
                    : Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => ({}) as never,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                }),
              ),
          });

        const darwinNotFoundInspector = yield* makePosixProcessInspector().pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeMockPsSpawner({
              stdout: "",
              stderr: "",
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        expect(yield* darwinNotFoundInspector.observe(4242)).toEqual({ status: "not-found" });

        const darwinStderrInspector = yield* makePosixProcessInspector().pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeMockPsSpawner({
              stdout: "",
              stderr: "ps: process id too large",
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        expect((yield* darwinStderrInspector.observe(4242)).status).toBe("unknown");

        const observeTimeoutGate = yield* Deferred.make<void>();
        const darwinTimeoutInspector = yield* makePosixProcessInspector({
          observeTimeout: Deferred.await(observeTimeoutGate),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeMockPsSpawner({
              stdout: "",
              stderr: "",
              exitCode: Effect.never,
            }),
          ),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const timedOutFiber = yield* darwinTimeoutInspector.observe(4242).pipe(Effect.forkScoped);
        yield* Deferred.succeed(observeTimeoutGate, undefined);
        expect((yield* Fiber.join(timedOutFiber)).status).toBe("unknown");

        // Linux /proc classification: ENOENT => not-found; EACCES or missing boot_id => unknown.
        const linuxFs = (opts: {
          readonly bootId?: string;
          readonly statResult: Effect.Effect<string, PlatformError.PlatformError>;
        }) =>
          FileSystem.FileSystem.of({
            ...fs,
            readFileString: (target) => {
              if (target === "/proc/sys/kernel/random/boot_id") {
                return opts.bootId === undefined
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "readFileString",
                        pathOrDescriptor: target,
                      }),
                    )
                  : Effect.succeed(opts.bootId);
              }
              if (target === "/proc/4242/stat") {
                return opts.statResult;
              }
              return fs.readFileString(target);
            },
          });

        const linuxNotFound = yield* makePosixProcessInspector().pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            linuxFs({
              bootId: "boot-abc\n",
              statResult: Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: "/proc/4242/stat",
                }),
              ),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        expect(yield* linuxNotFound.observe(4242)).toEqual({ status: "not-found" });

        const linuxDenied = yield* makePosixProcessInspector().pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            linuxFs({
              bootId: "boot-abc\n",
              statResult: Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: "/proc/4242/stat",
                }),
              ),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        expect((yield* linuxDenied.observe(4242)).status).toBe("unknown");

        const linuxNoBootId = yield* makePosixProcessInspector().pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            linuxFs({
              statResult: Effect.succeed(
                "4242 (omp) S 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345",
              ),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        expect((yield* linuxNoBootId.observe(4242)).status).toBe("unknown");

        // Unknown observation during post-SIGTERM re-check ALSO fails closed and keeps the record.
        let observeCalls = 0;
        const postSignalSignaled: Array<string> = [];
        const postSignalErr = yield* ensureManagedGatewayChildGone({
          profileDir,
          deadlineFactory: (kind) => (kind === "terminate-grace" ? Effect.void : undefined),
          inspector: {
            hostname: realInspector.hostname,
            currentOwnerPid: process.pid,
            observe: () => {
              observeCalls += 1;
              if (observeCalls === 1) {
                return Effect.succeed({
                  status: "alive" as const,
                  observation: {
                    pid: 99999,
                    pgid: 99999,
                    startIdentity: "darwin:SIMULATED-ALIVE",
                    zombie: false,
                  },
                });
              }
              return Effect.succeed({ status: "unknown" as const });
            },
            signalGroup: (_pgid, sig) => {
              postSignalSignaled.push(sig);
              return true;
            },
            signalProcess: (_pid, sig) => {
              postSignalSignaled.push(sig);
              return true;
            },
          },
        }).pipe(Effect.flip);
        expect(postSignalErr.reason).toBe("identity-unavailable");
        expect(postSignalErr.recordPath).toBe(recordPath);
        expect(postSignalErr.message).toContain(recordPath);
        expect(postSignalSignaled).toEqual(["SIGTERM"]);
        expect(yield* fs.exists(recordPath)).toBe(true);
      }),
    ).pipe(Effect.provide(testLayer)),
);

const LIMITS_AND_DEADLINES_CHILD_SOURCE = String.raw`
import * as fs from "node:fs";
import * as net from "node:net";

const mode = process.env.LIMIT_MODE ?? "normal";
const rendezvousPort = process.env.RENDEZVOUS_PORT ? Number(process.env.RENDEZVOUS_PORT) : 0;
const secondaryPort = process.env.SECONDARY_PORT ? Number(process.env.SECONDARY_PORT) : 0;
const pidFile = process.env.PID_FILE ?? "";
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));

let childGeneration = 1;
let profileId = "limits-profile";
let heldStatusRequestId = null;

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function acct() {
  return {
    credentialGeneration: 2,
    state: "signed-in",
    accountLabel: "limits@example.invalid",
    lineageTag: "lineage-limits",
    authorizedAt: "2026-11-01T00:00:00.000Z",
    estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
    invalidatedReason: null,
    refresherActive: true,
  };
}

function connectPort(port, tag, onGo) {
  if (!port) {
    if (onGo) onGo();
    return;
  }
  const s = net.createConnection({ host: "127.0.0.1", port }, () => {
    s.write(tag + "\n");
  });
  s.on("error", () => {});
  if (onGo) {
    let b = "";
    s.on("data", (chunk) => {
      b += chunk.toString("utf8");
      if (b.includes("go\n")) {
        s.end();
        onGo();
      }
    });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\n")) {
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const frame = JSON.parse(line);
    if (frame.type === "hello") {
      childGeneration = frame.childGeneration;
      profileId = frame.profileId;
      if (mode === "hold-hello-forever") {
        connectPort(rendezvousPort, "hello-held");
        continue;
      }
      if (mode === "startup-failed") {
        writeFrame({ type: "startup_error", childGeneration, code: "startup-failed" });
        process.stdout.end();
        process.exit(1);
      }
      writeFrame({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion: "19.1.0-ws.900012.1",
        ompCommit: "1".repeat(40),
        t3Commit: "2".repeat(40),
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: acct(),
      });
      continue;
    }
    if (frame.type === "status.get") {
      if (mode === "hold-first-status" && heldStatusRequestId === null) {
        heldStatusRequestId = frame.requestId;
        connectPort(rendezvousPort, "first-status-held", () => {
          writeFrame({
            type: "status.result",
            childGeneration,
            requestId: heldStatusRequestId,
            account: acct(),
          });
        });
        continue;
      }
      writeFrame({
        type: "status.result",
        childGeneration,
        requestId: frame.requestId,
        account: acct(),
      });
      continue;
    }
    if (frame.type === "exchange.start") {
      if (mode === "hold-headers") {
        connectPort(rendezvousPort, "headers-held:" + frame.exchangeId);
        continue;
      }
      if (mode === "sse-over-4mib") {
        writeFrame({
          type: "exchange.headers",
          childGeneration,
          exchangeId: frame.exchangeId,
          status: 200,
          contentType: "text/event-stream",
          attestedModel: "anthropic/claude-opus-5-5",
          credentialGeneration: frame.credentialGeneration,
        });
        // Each SSE frame is ~200 KiB (< 256 KiB maxSseEventBytes); 22 frames exceed 4 MiB cumulative budget.
        const chunk = "a".repeat(200 * 1024);
        for (let seq = 0; seq < 22; seq += 1) {
          writeFrame({
            type: "exchange.sse",
            childGeneration,
            exchangeId: frame.exchangeId,
            seq,
            event: "response.output_text.delta",
            data: { delta: chunk },
          });
        }
        continue;
      }
      if (mode === "unicode-line-seps") {
        writeFrame({
          type: "exchange.headers",
          childGeneration,
          exchangeId: frame.exchangeId,
          status: 200,
          contentType: "application/json",
          attestedModel: "anthropic/claude-opus-5-5",
          credentialGeneration: frame.credentialGeneration,
        });
        // Emit literal UTF-8 U+2028 and U+2029 inside the JSON string (not escaped).
        const jsonLine =
          '{"type":"exchange.json","childGeneration":' +
          childGeneration +
          ',"exchangeId":' +
          JSON.stringify(frame.exchangeId) +
          ',"attestedModel":"anthropic/claude-opus-5-5","body":{"text":"a\u2028b\u2029c"},"terminal":{"status":"completed","stopReason":"end-turn"}}\n';
        process.stdout.write(jsonLine);
        continue;
      }
      if (mode === "hold-sse-slots" || mode === "ignore-cancel-forever") {
        writeFrame({
          type: "exchange.headers",
          childGeneration,
          exchangeId: frame.exchangeId,
          status: 200,
          contentType: "text/event-stream",
          attestedModel: "anthropic/claude-opus-5-5",
          credentialGeneration: frame.credentialGeneration,
        });
        if (frame.body && frame.body.finishImmediately) {
          writeFrame({
            type: "exchange.end",
            childGeneration,
            exchangeId: frame.exchangeId,
            attestedModel: "anthropic/claude-opus-5-5",
            terminal: { status: "completed", stopReason: "end-turn" },
          });
        }
        continue;
      }
    }
    if (frame.type === "exchange.cancel") {
      if (mode === "hold-headers") {
        connectPort(secondaryPort, "cancel-received:" + frame.exchangeId + ":" + frame.reason);
        continue;
      }
      if (mode === "ignore-cancel-forever") {
        connectPort(rendezvousPort, "cancel-ignored:" + frame.exchangeId);
        continue;
      }
      if (mode === "hold-sse-slots") {
        connectPort(rendezvousPort, "cancel-held:" + frame.exchangeId, () => {
          writeFrame({
            type: "exchange.error",
            childGeneration,
            exchangeId: frame.exchangeId,
            phase: "streaming",
            code: "cancelled",
          });
          connectPort(secondaryPort, "cancel-terminal-sent:" + frame.exchangeId);
        });
        continue;
      }
    }
    if (frame.type === "drain") {
      writeFrame({
        type: "drain.ack",
        childGeneration,
        requestId: frame.requestId,
        refreshPersisted: true,
        storeClosed: true,
        leaseReleased: true,
      });
      process.stdout.end();
      process.stdin.once("end", () => process.exit(0));
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

it.live(
  "enforces startup and header deadlines, control timeout recovery, cumulative 4 MiB SSE budget, U+2028/U+2029 framing, and concurrent exchange slots across cancel",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-gw-contract-limits-" });
        const scriptPath = path.join(dir, "limits-child.mjs");
        yield* fs.writeFileString(scriptPath, LIMITS_AND_DEADLINES_CHILD_SOURCE);
        const isPidAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };

        // 1. [R-DEADLINE-1] startupTimeoutMs expiry fails with handshake-timeout, kills child, removes PID record.
        {
          const rdv = yield* startRendezvous();
          const startupDeadline = yield* Deferred.make<void>();
          const pidFile = path.join(dir, "startup-timeout.pid");
          const profileDir = path.join(dir, "p-startup-timeout");
          yield* Effect.scoped(
            Effect.gen(function* () {
              const spawnFiber = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: "startup-timeout",
                profileDir,
                childGeneration: 1,
                hostEnv: process.env,
                extraEnv: {
                  LIMIT_MODE: "hold-hello-forever",
                  RENDEZVOUS_PORT: String(rdv.port),
                  PID_FILE: pidFile,
                },
                deadlineFactory: (kind) =>
                  kind === "startup" ? Deferred.await(startupDeadline) : undefined,
              }).pipe(Effect.flip, Effect.forkScoped);

              expect(yield* rdv.arrived).toBe("hello-held");
              const childPid = Number((yield* fs.readFileString(pidFile)).trim());
              expect(isPidAlive(childPid)).toBe(true);
              yield* Deferred.succeed(startupDeadline, undefined);
              const err = yield* Fiber.join(spawnFiber);
              expect(err.reason).toBe("handshake-timeout");
            }),
          );
          const childPid = Number((yield* fs.readFileString(pidFile)).trim());
          expect(isPidAlive(childPid)).toBe(false);
          expect(
            yield* fs.exists(path.join(profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName)),
          ).toBe(false);
        }

        // 2. [R-LAUNCH-6] startup_error { code: "startup-failed" } maps to spawn-failed.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const err = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "startup-failed",
              profileDir: path.join(dir, "p-startup-failed"),
              childGeneration: 2,
              hostEnv: process.env,
              extraEnv: { LIMIT_MODE: "startup-failed" },
            }).pipe(Effect.flip);
            expect(err.reason).toBe("spawn-failed");
          }),
        );

        // 3. [R-DEADLINE-2] controlTimeoutMs fails with request-timeout without breaking the channel;
        // a late reply for the expired requestId then breaks the channel with protocol-violation.
        {
          const rdv = yield* startRendezvous();
          const firstControlDeadline = yield* Deferred.make<void>();
          let controlCalls = 0;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: "control-timeout",
                profileDir: path.join(dir, "p-control-timeout"),
                childGeneration: 3,
                hostEnv: process.env,
                extraEnv: {
                  LIMIT_MODE: "hold-first-status",
                  RENDEZVOUS_PORT: String(rdv.port),
                },
                deadlineFactory: (kind) => {
                  if (kind === "control") {
                    controlCalls += 1;
                    return controlCalls === 1 ? Deferred.await(firstControlDeadline) : Effect.never;
                  }
                  return undefined;
                },
              });
              const firstStatus = yield* child.getStatus().pipe(Effect.flip, Effect.forkScoped);
              expect(yield* rdv.arrived).toBe("first-status-held");
              yield* Deferred.succeed(firstControlDeadline, undefined);
              expect((yield* Fiber.join(firstStatus)).reason).toBe("request-timeout");

              // Channel remains operational after control timeout.
              const secondStatus = yield* child.getStatus();
              expect(secondStatus.state).toBe("signed-in");

              // Late reply for the expired requestId is rejected as protocol-violation and terminates child.
              yield* rdv.release;
              yield* child.exited.pipe(Effect.ignore);
              const afterErr = yield* child.getStatus().pipe(Effect.flip);
              expect(afterErr.reason).toBe("protocol-violation");
            }),
          );
        }

        // 4. [R-DEADLINE-4] headerDeadlineMs expiry fails with header-timeout and sends exchange.cancel(timeout).
        {
          const heldRdv = yield* startRendezvous();
          const cancelRdv = yield* startRendezvous();
          const headerDeadline = yield* Deferred.make<void>();
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: "header-timeout",
                profileDir: path.join(dir, "p-header-timeout"),
                childGeneration: 4,
                hostEnv: process.env,
                extraEnv: {
                  LIMIT_MODE: "hold-headers",
                  RENDEZVOUS_PORT: String(heldRdv.port),
                  SECONDARY_PORT: String(cancelRdv.port),
                },
                deadlineFactory: (kind) =>
                  kind === "header" ? Deferred.await(headerDeadline) : undefined,
              });
              const exFiber = yield* Effect.scoped(
                child.openExchange({
                  exchangeId: "ex-header-timeout",
                  credentialGeneration: 2,
                  lineageTag: "lineage-limits",
                  stream: false,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
                }),
              ).pipe(Effect.flip, Effect.forkScoped);
              expect(yield* heldRdv.arrived).toBe("headers-held:ex-header-timeout");
              yield* Deferred.succeed(headerDeadline, undefined);
              const err = yield* Fiber.join(exFiber);
              expect(err).toBeInstanceOf(OmpGatewayExchangeError);
              expect(err).toMatchObject({ phase: "pre-headers", code: "header-timeout" });
              expect(yield* cancelRdv.arrived).toBe("cancel-received:ex-header-timeout:timeout");
            }),
          );
        }

        // 5. [R-EXCH-4] Cumulative SSE line bytes exceeding 4 MiB (maxExchangeResponseBytes) breaks channel.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "sse-4mib-budget",
              profileDir: path.join(dir, "p-sse-4mib"),
              childGeneration: 5,
              hostEnv: process.env,
              extraEnv: { LIMIT_MODE: "sse-over-4mib" },
            });
            const err = yield* Effect.scoped(
              Effect.gen(function* () {
                const reply = yield* child.openExchange({
                  exchangeId: "ex-sse-over-4mib",
                  credentialGeneration: 2,
                  lineageTag: "lineage-limits",
                  stream: true,
                  initialCredits: 32,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
                });
                expect(reply.kind).toBe("sse");
                if (reply.kind !== "sse") return;
                yield* Stream.runCollect(reply.stream);
              }),
            ).pipe(Effect.flip);
            expect(err).toBeInstanceOf(OmpGatewayProcessError);
            expect(err).toMatchObject({ reason: "protocol-violation" });
          }),
        );

        // 6. [R-FRAME-2] Literal U+2028 and U+2029 over the real byte-line framer do NOT split frames.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnManagedOmpGatewayProcess({
              command: process.execPath,
              args: [scriptPath],
              profileId: "unicode-seps",
              profileDir: path.join(dir, "p-unicode-seps"),
              childGeneration: 6,
              hostEnv: process.env,
              extraEnv: { LIMIT_MODE: "unicode-line-seps" },
            });
            const reply = yield* child.openExchange({
              exchangeId: "ex-unicode-seps",
              credentialGeneration: 2,
              lineageTag: "lineage-limits",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            });
            expect(reply.kind).toBe("json");
            if (reply.kind === "json") {
              expect(reply.body).toEqual({ text: "a\u2028b\u2029c" });
            }
          }),
        );

        // 7. [R-FRAME-10] [R-EXCH-7] [R-EXCH-1] maxConcurrentExchanges=4 counts parent-cancelled
        // exchanges until the child emits a terminal frame, and exchangeIds cannot be reused.
        {
          const cancelRdv = yield* startRendezvous();
          const terminalRdv = yield* startRendezvous();
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: "exchange-slots",
                profileDir: path.join(dir, "p-exchange-slots"),
                childGeneration: 7,
                hostEnv: process.env,
                extraEnv: {
                  LIMIT_MODE: "hold-sse-slots",
                  RENDEZVOUS_PORT: String(cancelRdv.port),
                  SECONDARY_PORT: String(terminalRdv.port),
                },
              });

              const slotScopes: Array<Scope.Closeable> = [];
              for (let i = 1; i <= OMP_GATEWAY_PROTOCOL.maxConcurrentExchanges; i += 1) {
                const slotScope = yield* Scope.make();
                slotScopes.push(slotScope);
                const reply = yield* child
                  .openExchange({
                    exchangeId: `ex-slot-${i}`,
                    credentialGeneration: 2,
                    lineageTag: "lineage-limits",
                    stream: true,
                    initialCredits: 4,
                    body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
                  })
                  .pipe(Scope.provide(slotScope));
                expect(reply.kind).toBe("sse");
              }

              // 5th concurrent exchange MUST fail immediately with exchange-limit-reached.
              const fifthErr = yield* Effect.scoped(
                child.openExchange({
                  exchangeId: "ex-slot-5",
                  credentialGeneration: 2,
                  lineageTag: "lineage-limits",
                  stream: true,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
                }),
              ).pipe(Effect.flip);
              expect(fifthErr).toMatchObject({ reason: "exchange-limit-reached" });

              // Cancel slot 1; child has received exchange.cancel but has NOT emitted its terminal yet.
              // Cancelled exchange MUST still count toward maxConcurrentExchanges until child terminal!
              yield* Scope.close(slotScopes[0]!, Exit.void);
              expect(yield* cancelRdv.arrived).toBe("cancel-held:ex-slot-1");
              expect(yield* child.activeExchangeCount).toBe(
                OMP_GATEWAY_PROTOCOL.maxConcurrentExchanges,
              );
              const stillFullErr = yield* Effect.scoped(
                child.openExchange({
                  exchangeId: "ex-slot-6-while-cancelling",
                  credentialGeneration: 2,
                  lineageTag: "lineage-limits",
                  stream: true,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
                }),
              ).pipe(Effect.flip);
              expect(stillFullErr).toMatchObject({ reason: "exchange-limit-reached" });

              // Release child to emit terminal exchange.error(cancelled) -> slot frees on ordered barrier!
              yield* cancelRdv.release;
              expect(yield* terminalRdv.arrived).toBe("cancel-terminal-sent:ex-slot-1");
              yield* child.getStatus();
              expect(yield* child.activeExchangeCount).toBe(
                OMP_GATEWAY_PROTOCOL.maxConcurrentExchanges - 1,
              );

              // Now a 5th exchange succeeds cleanly.
              const reopened = yield* Effect.scoped(
                Effect.gen(function* () {
                  const r = yield* child.openExchange({
                    exchangeId: "ex-slot-7-after-terminal",
                    credentialGeneration: 2,
                    lineageTag: "lineage-limits",
                    stream: true,
                    body: {
                      model: OMP_GATEWAY_PROTOCOL.targetModel,
                      store: false,
                      stream: true,
                      finishImmediately: true,
                    },
                  });
                  if (r.kind === "sse") {
                    yield* Stream.runCollect(r.stream);
                  }
                  return r;
                }),
              );
              expect(reopened.kind).toBe("sse");

              // [R-EXCH-1] Reusing an already-used exchangeId on the same child generation is forbidden.
              const reuseErr = yield* Effect.scoped(
                child.openExchange({
                  exchangeId: "ex-slot-7-after-terminal",
                  credentialGeneration: 2,
                  lineageTag: "lineage-limits",
                  stream: true,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
                }),
              ).pipe(Effect.flip);
              expect(reuseErr).toMatchObject({ reason: "protocol-violation" });

              for (let i = 1; i < slotScopes.length; i += 1) {
                yield* Scope.close(slotScopes[i]!, Exit.void);
              }
            }),
          );
        }

        // 8. [R-DEADLINE-12] [R-EXCH-7] When a child never sends a terminal frame after
        // exchange.cancel within cancelTerminalDeadlineMs, parent fails closed (protocol-violation),
        // terminates the child, removes managed-child.pid.json, and releases the slot via breakChannel.
        {
          const cancelRdv = yield* startRendezvous();
          const cancelTerminalDeadline = yield* Deferred.make<void>();
          const cancelDeadlineArmed = yield* Deferred.make<void>();
          const pidFile = path.join(dir, "cancel-terminal-timeout.pid");
          const profileDir = path.join(dir, "p-cancel-terminal-timeout");
          let deadlineMsObserved = 0;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: "cancel-terminal-timeout",
                profileDir,
                childGeneration: 8,
                hostEnv: process.env,
                extraEnv: {
                  LIMIT_MODE: "ignore-cancel-forever",
                  RENDEZVOUS_PORT: String(cancelRdv.port),
                  PID_FILE: pidFile,
                },
                deadlineFactory: (kind, ms) => {
                  if (kind === "cancel-terminal") {
                    deadlineMsObserved = ms;
                    Deferred.doneUnsafe(cancelDeadlineArmed, Exit.void);
                    return Deferred.await(cancelTerminalDeadline);
                  }
                  return undefined;
                },
              });

              const slotScope = yield* Scope.make();
              const reply = yield* child
                .openExchange({
                  exchangeId: "ex-cancel-hung",
                  credentialGeneration: 2,
                  lineageTag: "lineage-limits",
                  stream: true,
                  initialCredits: 2,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
                })
                .pipe(Scope.provide(slotScope));
              expect(reply.kind).toBe("sse");

              yield* Scope.close(slotScope, Exit.void);
              expect(yield* cancelRdv.arrived).toBe("cancel-ignored:ex-cancel-hung");
              expect(yield* child.activeExchangeCount).toBe(1);
              expect(deadlineMsObserved).toBe(OMP_GATEWAY_PROTOCOL.cancelTerminalDeadlineMs);
              yield* Deferred.await(cancelDeadlineArmed);

              yield* Deferred.succeed(cancelTerminalDeadline, undefined);
              yield* child.exited.pipe(Effect.ignore);
              const afterErr = yield* child.getStatus().pipe(Effect.flip);
              expect(afterErr.reason).toBe("protocol-violation");
              expect(yield* child.activeExchangeCount).toBe(0);
            }),
          );
          const childPid = Number((yield* fs.readFileString(pidFile)).trim());
          expect(isPidAlive(childPid)).toBe(false);
          expect(
            yield* fs.exists(path.join(profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName)),
          ).toBe(false);
        }

        // 8b. [R-DEADLINE-12] Parent enforces the 15_000 ms floor on cancelTerminalDeadlineMs
        // while honoring larger configured values.
        for (const [configuredMs, expectedMs, gen] of [
          [1_000, OMP_GATEWAY_PROTOCOL.cancelTerminalDeadlineMs, 10],
          [25_000, 25_000, 11],
        ] as const) {
          const floorRdv = yield* startRendezvous();
          const armed = yield* Deferred.make<void>();
          let observedMs = 0;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: `cancel-floor-${configuredMs}`,
                profileDir: path.join(dir, `p-cancel-floor-${configuredMs}`),
                childGeneration: gen,
                hostEnv: process.env,
                cancelTerminalDeadlineMs: configuredMs,
                extraEnv: {
                  LIMIT_MODE: "ignore-cancel-forever",
                  RENDEZVOUS_PORT: String(floorRdv.port),
                },
                deadlineFactory: (kind, ms) => {
                  if (kind === "cancel-terminal") {
                    observedMs = ms;
                    Deferred.doneUnsafe(armed, Exit.void);
                    return Effect.never;
                  }
                  return undefined;
                },
              });

              const slotScope = yield* Scope.make();
              yield* child
                .openExchange({
                  exchangeId: `ex-floor-${configuredMs}`,
                  credentialGeneration: 2,
                  lineageTag: "lineage-limits",
                  stream: true,
                  initialCredits: 2,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
                })
                .pipe(Scope.provide(slotScope));
              yield* Scope.close(slotScope, Exit.void);
              expect(yield* floorRdv.arrived).toBe(`cancel-ignored:ex-floor-${configuredMs}`);
              yield* Deferred.await(armed);
              expect(observedMs).toBe(expectedMs);
            }),
          );
        }

        // 9. [R-DRAIN-2] drain.ack while a cancelled exchange has not emitted a terminal frame
        // MUST fail closed with drain-failed rather than authorizing replacement.
        {
          const cancelRdv = yield* startRendezvous();
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawnManagedOmpGatewayProcess({
                command: process.execPath,
                args: [scriptPath],
                profileId: "drain-dirty-cancel",
                profileDir: path.join(dir, "p-drain-dirty-cancel"),
                childGeneration: 9,
                hostEnv: process.env,
                extraEnv: {
                  LIMIT_MODE: "ignore-cancel-forever",
                  RENDEZVOUS_PORT: String(cancelRdv.port),
                },
                deadlineFactory: (kind) => (kind === "cancel-terminal" ? Effect.never : undefined),
              });

              const slotScope = yield* Scope.make();
              const reply = yield* child
                .openExchange({
                  exchangeId: "ex-dirty-drain",
                  credentialGeneration: 2,
                  lineageTag: "lineage-limits",
                  stream: true,
                  initialCredits: 2,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: true },
                })
                .pipe(Scope.provide(slotScope));
              expect(reply.kind).toBe("sse");

              yield* Scope.close(slotScope, Exit.void);
              expect(yield* cancelRdv.arrived).toBe("cancel-ignored:ex-dirty-drain");
              const drainErr = yield* child.drain("maintenance").pipe(Effect.flip);
              expect(drainErr.reason).toBe("drain-failed");
            }),
          );
        }
      }),
    ).pipe(Effect.provide(testLayer)),
);
