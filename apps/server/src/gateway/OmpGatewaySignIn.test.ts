// @effect-diagnostics nodeBuiltinImport:off -- Scripted child tests use node:crypto for fixture digests, node:child_process for owner-crash recovery proof, and node:net for loopback rendezvous sockets.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as NodeCryptoService from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import {
  OMP_GATEWAY_PROTOCOL,
  makePosixProcessInspector,
  wsOmpRuntimePaths,
  type WsOmpActivationReceipt,
} from "@t3tools/provider-omp/server";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ModelGateway from "./ModelGateway.ts";
import { previewPortRefusal } from "./ModelGatewayPreviewPort.ts";
import * as OmpGatewaySignIn from "./OmpGatewaySignIn.ts";

const SCRIPTED_CHILD_SOURCE = String.raw`
import * as fs from "node:fs";
import * as net from "node:net";

const mode = process.env.SCRIPTED_MODE ?? "normal";
const runtimeVersion = process.env.SCRIPTED_VERSION ?? "19.1.0-ws.900012.1";
const ompCommit = process.env.SCRIPTED_OMP_COMMIT ?? "1".repeat(40);
const t3Commit = process.env.SCRIPTED_T3_COMMIT ?? "2".repeat(40);
const rendezvousPort = process.env.RENDEZVOUS_PORT ? Number(process.env.RENDEZVOUS_PORT) : 0;
const spawnLogPath = process.env.SPAWN_LOG_PATH ?? "";
const signOutLogPath = process.env.SIGN_OUT_LOG_PATH ?? "";
if (spawnLogPath) {
  fs.appendFileSync(spawnLogPath, String(process.pid) + "\n");
}

let childGeneration = 1;
let profileId = "preset-1";
let accountState = process.env.SCRIPTED_INITIAL_STATE ?? "signed-in";
let credentialGeneration = accountState === "signed-out" ? 0 : 2;
let activeFlowId = null;
let activeFlowMode = null;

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

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const nl = buffer.indexOf("\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    handleFrame(JSON.parse(line));
  }
});

function handleFrame(frame) {
  if (frame.type === "hello") {
    childGeneration = frame.childGeneration;
    profileId = frame.profileId;
    const sendReady = () =>
      writeFrame({
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion,
        ompCommit,
        t3Commit,
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: accountSnapshot(),
      });
    if (mode === "hold-hello") {
      connectRendezvous("hello-held", sendReady);
      return;
    }
    if (mode === "ready-then-invalidate") {
      const ready = {
        type: "ready",
        protocolVersion: 1,
        profileFormatVersion: 1,
        capability: "managed-responses-gateway-v1",
        childGeneration,
        profileId,
        runtimeVersion,
        ompCommit,
        t3Commit,
        allowedModels: ["anthropic/claude-opus-5-5"],
        account: accountSnapshot(),
      };
      credentialGeneration += 1;
      accountState = "invalidated";
      const invalidated = {
        type: "account.updated",
        childGeneration,
        account: accountSnapshot({ invalidatedReason: "denied", refresherActive: false }),
      };
      process.stdout.write(JSON.stringify(ready) + "\n" + JSON.stringify(invalidated) + "\n");
      return;
    }
    sendReady();
    return;
  }

  if (frame.type === "status.get") {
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
    activeFlowMode = frame.mode;
    const sendAuthorize = () =>
      writeFrame({
        type: "auth.authorize",
        childGeneration,
        requestId: frame.requestId,
        flowId: frame.flowId,
        authorizationUrl:
          "https://claude.ai/oauth/authorize?response_type=code&client_id=synthetic-client&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge=synthetic-challenge-0123456789&code_challenge_method=S256&state=state-" +
          frame.flowId,
        redirectUri: "http://localhost:54545/callback",
        listenerBound: frame.mode === "local-callback",
        expiresAt: "2026-11-24T19:00:00.000Z",
      });
    if (mode === "hold-auth-start") {
      connectRendezvous("auth-start-held:" + frame.flowId, sendAuthorize);
      return;
    }
    sendAuthorize();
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
    if (!ok) return;
    if (mode === "hold-callback-close") {
      connectRendezvous("auth-received:" + frame.code + ":" + String(frame.state), () => {
        if (activeFlowMode === "local-callback") {
          writeFrame({
            type: "auth.callback_closed",
            childGeneration,
            flowId: frame.flowId,
            port: 54545,
          });
        }
        writeFrame({ type: "auth.verifying", childGeneration, flowId: frame.flowId });
        credentialGeneration += 1;
        accountState = "signed-in";
        activeFlowId = null;
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: accountSnapshot({ accountLabel: "code:" + frame.code + ":state:" + String(frame.state) }),
        });
      });
      return;
    }
    if (activeFlowMode === "local-callback") {
      writeFrame({
        type: "auth.callback_closed",
        childGeneration,
        flowId: frame.flowId,
        port: 54545,
      });
    }
    writeFrame({ type: "auth.verifying", childGeneration, flowId: frame.flowId });
    credentialGeneration += 1;
    accountState = "signed-in";
    activeFlowId = null;
    writeFrame({
      type: "auth.completed",
      childGeneration,
      flowId: frame.flowId,
      account: accountSnapshot({ accountLabel: "code:" + frame.code + ":state:" + String(frame.state) }),
    });
    return;
  }

  if (frame.type === "auth.cancel") {
    const flowId = frame.flowId;
    activeFlowId = null;
    if (
      mode === "cancel-after-commit-signout-ok" ||
      mode === "cancel-after-commit-signout-timeout" ||
      mode === "cancel-after-commit-signout-lies" ||
      mode === "cancel-after-commit-hold-signout"
    ) {
      credentialGeneration += 1;
      accountState = "signed-in";
      const committed = accountSnapshot({
        accountLabel: "committed-before-cancel@example.invalid",
      });
      if (mode !== "cancel-after-commit-signout-timeout") {
        writeFrame({
          type: "account.updated",
          childGeneration,
          account: committed,
        });
      }
      writeFrame({
        type: "auth.completed",
        childGeneration,
        flowId,
        account: committed,
      });
      writeFrame({
        type: "auth.cancel_result",
        childGeneration,
        requestId: frame.requestId,
        flowId,
        cancelled: false,
        listenerClosed: true,
      });
      return;
    }
    const cancelled = true;
    writeFrame({
      type: "auth.cancel_result",
      childGeneration,
      requestId: frame.requestId,
      flowId,
      cancelled,
      listenerClosed: true,
    });
    if (mode === "late-complete-after-cancel") {
      credentialGeneration += 1;
      accountState = "signed-in";
      writeFrame({
        type: "auth.completed",
        childGeneration,
        flowId,
        account: accountSnapshot({ accountLabel: "should-be-ignored" }),
      });
    }
    return;
  }

  if (frame.type === "auth.sign_out") {
    if (signOutLogPath) {
      fs.appendFileSync(signOutLogPath, frame.requestId + "\n");
    }
    if (
      mode === "hold-sign-out" ||
      mode === "cancel-after-commit-signout-timeout" ||
      mode === "cancel-after-commit-hold-signout"
    ) {
      connectRendezvous("sign-out-held", () => {
        credentialGeneration += 1;
        accountState = "signed-out";
        writeFrame({
          type: "auth.sign_out_result",
          childGeneration,
          requestId: frame.requestId,
          account: accountSnapshot(),
        });
      });
      return;
    }
    if (mode === "sign-out-lies-signed-in" || mode === "cancel-after-commit-signout-lies") {
      credentialGeneration += 1;
      accountState = "signed-in";
      writeFrame({
        type: "auth.sign_out_result",
        childGeneration,
        requestId: frame.requestId,
        account: accountSnapshot(),
      });
      return;
    }
    credentialGeneration += 1;
    accountState = "signed-out";
    const signedOutSnap = accountSnapshot();
    writeFrame({
      type: "account.updated",
      childGeneration,
      account: signedOutSnap,
    });
    writeFrame({
      type: "auth.sign_out_result",
      childGeneration,
      requestId: frame.requestId,
      account: signedOutSnap,
    });
    return;
  }

  if (frame.type === "exchange.start") {
    if (frame.body.scenario === "push-invalidated") {
      credentialGeneration += 1;
      accountState = "invalidated";
      writeFrame({
        type: "account.updated",
        childGeneration,
        account: accountSnapshot({ invalidatedReason: "token-exchange-failed" }),
      });
      writeFrame({
        type: "exchange.error",
        childGeneration,
        exchangeId: frame.exchangeId,
        phase: "pre-headers",
        code: "sign-in-invalidated",
        status: 401,
      });
      return;
    }
    if (frame.body.scenario === "crash") {
      process.exit(42);
    }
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
      body: { id: "resp_ok", runtimeVersion, childGeneration },
      terminal: { status: "completed", stopReason: "end-turn" },
    });
    return;
  }

  if (frame.type === "drain") {
    if (mode === "drain-refresh-false-linger") {
      writeFrame({
        type: "drain.ack",
        childGeneration,
        requestId: frame.requestId,
        refreshPersisted: false,
        storeClosed: true,
        leaseReleased: true,
      });
      connectRendezvous("drain-failed-linger", () => {
        process.exit(0);
      });
      return;
    }
    if (mode === "drain-exit-7") {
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
    if (mode === "drain-ack-then-account") {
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
        account: accountSnapshot({
          credentialGeneration: credentialGeneration + 1,
          state: "invalidated",
          invalidatedReason: "denied",
          refresherActive: false,
        }),
      });
      process.stdout.write(ack + "\n" + postAck + "\n");
      process.stdout.end();
      process.stdin.once("end", () => process.exit(0));
      return;
    }
    if (mode === "drain-lost-ack") {
      process.exit(0);
    }
    if (mode === "never-drain") {
      connectRendezvous("stuck-drain", () => {
        process.exit(0);
      });
      return;
    }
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

const startRendezvous = Effect.fn("OmpGatewaySignInTest.startRendezvous")(function* () {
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
    throw new Error("Missing rendezvous address.");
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

const installReceiptFixture = Effect.fn("OmpGatewaySignInTest.installReceiptFixture")(
  function* (input: {
    readonly baseDir: string;
    readonly version: string;
    readonly ompCommit?: string;
    readonly t3Commit?: string;
    readonly previous?: WsOmpActivationReceipt | null;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const paths = wsOmpRuntimePaths(path, input.baseDir);
    const distDir = path.join(paths.root, "versions", input.version, "dist");
    yield* fs.makeDirectory(distDir, { recursive: true });
    const binaryPath = path.join(distDir, "omp");
    const content = `#!/bin/sh\necho ${input.version}\n`;
    yield* fs.writeFileString(binaryPath, content);
    const receipt: WsOmpActivationReceipt = {
      version: input.version,
      releaseTag: "0.1.12-nightly.20261124.ws-900012.1",
      ompCommit: input.ompCommit ?? "1".repeat(40),
      t3Commit: input.t3Commit ?? "2".repeat(40),
      sha256: "a".repeat(64),
      binarySha256: NodeCrypto.createHash("sha256").update(content).digest("hex"),
    };
    yield* fs.writeFileString(
      path.join(paths.root, "versions", input.version, "receipt.json"),
      JSON.stringify(receipt),
    );
    if (paths.channelMajor === "19") {
      yield* fs.writeFileString(
        path.join(paths.root, "active-bridge.json"),
        JSON.stringify({ active: receipt, previous: input.previous ?? null }),
      );
    } else {
      yield* fs.writeFileString(path.join(paths.root, "active.json"), JSON.stringify(receipt));
      if (input.previous) {
        yield* fs.writeFileString(
          path.join(paths.root, "previous.json"),
          JSON.stringify(input.previous),
        );
      }
    }
    return receipt;
  },
);

const makeHarness = (options: {
  readonly baseDir: string;
  readonly scriptPath: string;
  readonly enabled?: boolean;
  readonly verifyManagedReceipt?: (receipt: WsOmpActivationReceipt) => boolean;
  readonly extraEnv?: NodeJS.ProcessEnv;
  readonly drainTimeoutMs?: number;
  readonly deadlineFactory?: OmpGatewaySignIn.OmpGatewaySignInOptions["deadlineFactory"];
  readonly processInspector?: OmpGatewaySignIn.OmpGatewaySignInOptions["processInspector"];
  readonly profileStateStore?: OmpGatewaySignIn.OmpGatewaySignInOptions["profileStateStore"];
}) => {
  const baseLayer = Layer.mergeAll(
    NodeCryptoService.layer,
    ServerConfig.ServerConfig.layerTest(options.baseDir, options.baseDir),
    ProviderInstallationGate.layer,
    ModelGateway.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const defaultStateMap = new Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>();
  const defaultProfileStateStore: OmpGatewaySignIn.OmpGatewayProfileStateStore = {
    getState: (presetId) => Effect.sync(() => defaultStateMap.get(presetId) ?? null),
    setState: (presetId, state) =>
      Effect.sync(() => {
        if (state === null) defaultStateMap.delete(presetId);
        else defaultStateMap.set(presetId, state);
      }),
  };
  const signInLayer =
    options.enabled === false
      ? OmpGatewaySignIn.layer
      : OmpGatewaySignIn.layerWith({
          enabled: options.enabled ?? true,
          hostSupportedOverride: true,
          profileStateStore: options.profileStateStore ?? defaultProfileStateStore,
          ...(options.verifyManagedReceipt === undefined
            ? { verifyManagedReceipt: () => true }
            : { verifyManagedReceipt: options.verifyManagedReceipt }),
          ...(options.drainTimeoutMs === undefined
            ? {}
            : { drainTimeoutMs: options.drainTimeoutMs }),
          ...(options.deadlineFactory === undefined
            ? {}
            : { deadlineFactory: options.deadlineFactory }),
          ...(options.processInspector === undefined
            ? {}
            : { processInspector: options.processInspector }),
          resolveLaunchSpec: (inspection) => ({
            command: process.execPath,
            args: [options.scriptPath],
            extraEnv: {
              SCRIPTED_VERSION: inspection.active.version,
              SCRIPTED_OMP_COMMIT: inspection.active.ompCommit,
              SCRIPTED_T3_COMMIT: inspection.active.t3Commit,
              ...options.extraEnv,
            },
          }),
        });
  return signInLayer.pipe(Layer.provideMerge(baseLayer));
};

const writeScriptedChild = Effect.fn("OmpGatewaySignInTest.writeScriptedChild")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-signin-" });
  const scriptPath = path.join(baseDir, "scripted-child.mjs");
  yield* fs.writeFileString(scriptPath, SCRIPTED_CHILD_SOURCE);
  return { baseDir, scriptPath };
});

it.live(
  "keeps Part B disabled by default and refuses all mutations without spawning or writing",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { baseDir, scriptPath } = yield* writeScriptedChild();
        yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
        const harness = makeHarness({ baseDir, scriptPath, enabled: false });

        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const fs = yield* FileSystem.FileSystem;
          const gateway = yield* ModelGateway.ModelGateway;
          expect(owner.isEnabled).toBe(false);

          const startErr = yield* owner
            .startSignIn({ presetId: "preset-1", ownerSessionId: "s1", mode: "local-callback" })
            .pipe(Effect.flip);
          expect(startErr.reason).toBe("feature-disabled");

          const runErr = yield* owner
            .withManagedRun("preset-1", Effect.succeed("nope"))
            .pipe(Effect.flip);
          expect(runErr.reason).toBe("feature-disabled");

          const maintErr = yield* owner
            .withRuntimeMaintenance({
              operation: "install",
              run: Effect.succeed("nope"),
            })
            .pipe(Effect.flip);
          expect(maintErr.reason).toBe("feature-disabled");

          const controller = yield* owner.makeAuthController({
            presetId: "preset-1",
            instanceId: ProviderInstanceId.make("model-gateway-claude-omp-preset-1"),
          });
          const logoutErr = yield* controller.logout(Effect.void).pipe(Effect.flip);
          expect(logoutErr.detail).toContain("not enabled");

          expect(gateway.reservedCallbackPorts().size).toBe(0);
          const profileDir = yield* owner.profileDirFor("preset-1");
          expect(yield* fs.exists(profileDir)).toBe(false);
        }).pipe(Effect.provide(harness));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "seals private profiles on missing or incompatible receipts and supports owner-local sign-out and retryable removal",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { baseDir, scriptPath } = yield* writeScriptedChild();
        const harness = makeHarness({
          baseDir,
          scriptPath,
          verifyManagedReceipt: () => false,
        });

        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          // Missing runtime refuses sign-in and never creates profile dir.
          expect((yield* owner.getRuntimeStatus()).phase).toBe("missing");
          const missingErr = yield* owner
            .startSignIn({ presetId: "preset-1", ownerSessionId: "s1", mode: "manual-only" })
            .pipe(Effect.flip);
          expect(missingErr.reason).toBe("runtime-missing");

          // Pre-C1a / incompatible receipt keeps profile sealed with exact required message.
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const incompatibleStatus = yield* owner.getRuntimeStatus();
          expect(incompatibleStatus).toMatchObject({
            phase: "incompatible",
            reason: "incompatible-runtime",
            message: OMP_GATEWAY_PROTOCOL.incompatibleRuntimeMessage,
          });
          const sealedErr = yield* owner
            .startSignIn({ presetId: "preset-1", ownerSessionId: "s1", mode: "manual-only" })
            .pipe(Effect.flip);
          expect(sealedErr.reason).toBe("incompatible-runtime");
          expect(sealedErr.message).toBe(OMP_GATEWAY_PROTOCOL.incompatibleRuntimeMessage);

          // Simulate pre-existing private auth.sqlite + sidecars; owner-local sign-out cleans them without spawning.
          const profileDir = yield* owner.profileDirFor("preset-1");
          yield* fs.makeDirectory(path.join(profileDir, "agent"), { recursive: true });
          for (const rel of [
            "auth.sqlite",
            "auth.sqlite-wal",
            "auth.sqlite-shm",
            "agent/auth.sqlite",
            "agent/auth.sqlite-journal",
            "agent/auth.sqlite.lock",
          ]) {
            yield* fs.writeFileString(path.join(profileDir, rel), "synthetic");
          }
          const signedOut = yield* owner.signOutProfile("preset-1");
          expect(signedOut.state).toBe("signed-out");
          expect(yield* fs.exists(path.join(profileDir, "auth.sqlite"))).toBe(false);
          expect(yield* fs.exists(path.join(profileDir, "agent", "auth.sqlite"))).toBe(false);
          expect(yield* fs.exists(path.join(profileDir, "agent", "auth.sqlite.lock"))).toBe(false);

          // Remove profile deletes the whole private directory and succeeds on retry after partial state.
          yield* owner.removeProfile("preset-1");
          expect(yield* fs.exists(profileDir)).toBe(false);
          yield* owner.removeProfile("preset-1");
        }).pipe(Effect.provide(harness));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "reserves port 54545 before bind in local-callback mode, blocks preview, releases only on callback_closed, and reports port contention",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { baseDir, scriptPath } = yield* writeScriptedChild();
        yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
        const rendezvous = yield* startRendezvous();
        const harness = makeHarness({
          baseDir,
          scriptPath,
          extraEnv: {
            SCRIPTED_MODE: "hold-callback-close",
            RENDEZVOUS_PORT: String(rendezvous.port),
          },
        });

        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const gateway = yield* ModelGateway.ModelGateway;

          const started = yield* owner.startSignIn({
            presetId: "preset-1",
            ownerSessionId: "client-1",
            mode: "local-callback",
            flowId: "flow-local-1",
          });
          expect(started.authorize.listenerBound).toBe(true);
          expect(gateway.reservedCallbackPorts().has(54545)).toBe(true);
          const refusedPreview = previewPortRefusal(gateway, "http://127.0.0.1:54545/callback");
          expect(refusedPreview?.port).toBe(54545);

          // Submit manual callback; child holds auth.callback_closed until rendezvous releases.
          const submitted = yield* owner.submitManualCallback({
            flowId: started.flowId,
            ownerSessionId: "client-1",
            input: `http://localhost:54545/callback?code=code-local-1&state=${started.authorize.expectedState}`,
          });
          expect(submitted).toEqual({ accepted: true });
          expect(yield* rendezvous.arrived).toBe(
            `auth-received:code-local-1:${started.authorize.expectedState}`,
          );
          // Port MUST still be reserved before auth.callback_closed arrives!
          expect(gateway.reservedCallbackPorts().has(54545)).toBe(true);

          yield* rendezvous.release;
          const outcome = yield* started.outcome;
          expect(outcome.status).toBe("completed");
          if (outcome.status === "completed") {
            expect(outcome.account.accountLabel).toBe(
              `code:code-local-1:state:${started.authorize.expectedState}`,
            );
          }
          // After auth.callback_closed, port 54545 is released and preview is unblocked.
          expect(gateway.reservedCallbackPorts().has(54545)).toBe(false);
          expect(previewPortRefusal(gateway, "http://127.0.0.1:54545/callback")).toBeUndefined();

          // Concurrent external reservation on 54545 rejects local-callback with exact message.
          const holderScope = yield* Scope.make();
          yield* gateway.reserveCallbackPort(54545).pipe(Scope.provide(holderScope));
          const busyErr = yield* owner
            .startSignIn({
              presetId: "preset-1",
              ownerSessionId: "client-1",
              mode: "local-callback",
              flowId: "flow-busy-port",
            })
            .pipe(Effect.flip);
          expect(busyErr.reason).toBe("port-in-use");
          expect(busyErr.message).toBe(OMP_GATEWAY_PROTOCOL.portInUseMessage);
          // Stale failed start MUST NOT have cleared the holder's reservation!
          expect(gateway.reservedCallbackPorts().has(54545)).toBe(true);
          yield* Scope.close(holderScope, Exit.void);
          expect(gateway.reservedCallbackPorts().has(54545)).toBe(false);
        }).pipe(Effect.provide(harness));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "runs manual-only OAuth with zero port reservation, enforces P3-1 input validation, keeps flow open on invalid input, and ignores late completions after cancel",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-ACCT-4] [R-AUTH-5] [R-AUTH-6]
        const { baseDir, scriptPath } = yield* writeScriptedChild();
        yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
        const harness = makeHarness({
          baseDir,
          scriptPath,
          extraEnv: { SCRIPTED_MODE: "late-complete-after-cancel" },
        });

        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const gateway = yield* ModelGateway.ModelGateway;

          const flow1 = yield* owner.startSignIn({
            presetId: "preset-1",
            ownerSessionId: "mobile-1",
            mode: "manual-only",
            flowId: "flow-manual-1",
          });
          expect(flow1.authorize.listenerBound).toBe(false);
          expect(gateway.reservedCallbackPorts().size).toBe(0);

          // Wrong owner session rejected without disturbing flow.
          const wrongOwner = yield* owner
            .submitManualCallback({
              flowId: flow1.flowId,
              ownerSessionId: "other-client",
              input: "bare-code",
            })
            .pipe(Effect.flip);
          expect(wrongOwner.reason).toBe("stale-flow");

          // P3-1 malformed inputs rejected locally while flow remains open.
          for (const bad of [
            `https://evil.example/callback?code=abc&state=${flow1.authorize.expectedState}`,
            `http://localhost:54545/callback?code=abc&state=wrong-state`,
            `http://localhost:54545/callback?code=abc%23override&state=${flow1.authorize.expectedState}`,
            "abc#",
            "a#b#c",
          ]) {
            const rejected = yield* owner.submitManualCallback({
              flowId: flow1.flowId,
              ownerSessionId: "mobile-1",
              input: bad,
            });
            expect(rejected.accepted).toBe(false);
          }

          // Valid code#state still completes the SAME open flow!
          const accepted = yield* owner.submitManualCallback({
            flowId: flow1.flowId,
            ownerSessionId: "mobile-1",
            input: `code-hash-1#${flow1.authorize.expectedState}`,
          });
          expect(accepted).toEqual({ accepted: true });
          const outcome1 = yield* flow1.outcome;
          expect(outcome1.status).toBe("completed");
          if (outcome1.status === "completed") {
            expect(outcome1.account.accountLabel).toBe(
              `code:code-hash-1:state:${flow1.authorize.expectedState}`,
            );
          }

          // Bare code sends state=null and completes cleanly.
          const flow2 = yield* owner.startSignIn({
            presetId: "preset-1",
            ownerSessionId: "mobile-1",
            mode: "manual-only",
            flowId: "flow-manual-2",
          });
          expect(
            yield* owner.submitManualCallback({
              flowId: flow2.flowId,
              ownerSessionId: "mobile-1",
              input: "bare-code-only",
            }),
          ).toEqual({ accepted: true });
          const outcome2 = yield* flow2.outcome;
          expect(outcome2.status).toBe("completed");
          if (outcome2.status === "completed") {
            expect(outcome2.account.accountLabel).toBe("code:bare-code-only:state:null");
          }

          // Cancel invalidates a late auth.completed frame from the child (verified after an ordered exchange barrier).
          const observedLabels: Array<string | null> = [];
          yield* owner.accountUpdates.pipe(
            Stream.runForEach((status) =>
              Effect.sync(() => {
                observedLabels.push(status.account.accountLabel);
              }),
            ),
            Effect.forkScoped,
          );
          const flow3 = yield* owner.startSignIn({
            presetId: "preset-1",
            ownerSessionId: "mobile-1",
            mode: "manual-only",
            flowId: "flow-cancel-late",
          });
          yield* owner.cancelSignIn({ flowId: flow3.flowId, ownerSessionId: "mobile-1" });
          expect(yield* flow3.outcome).toEqual({ status: "cancelled" });
          // Ordered barrier on the same child ensures any stdout frames from cancel/late-complete were processed.
          const afterCancelReply = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-after-cancel-barrier",
              credentialGeneration: 4,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          );
          expect(afterCancelReply.kind).toBe("json");
          expect((yield* owner.getAccountStatus).account.accountLabel).not.toBe(
            "should-be-ignored",
          );
          expect(observedLabels).not.toContain("should-be-ignored");
        }).pipe(Effect.provide(harness));

        // Unauthenticated ready (wrong provenance) MUST NOT publish account state to owner.
        const badProvBaseDir = yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-omp-badprov-" })),
        );
        yield* installReceiptFixture({ baseDir: badProvBaseDir, version: "19.1.0-ws.900012.1" });
        const badProvHarness = makeHarness({
          baseDir: badProvBaseDir,
          scriptPath,
          extraEnv: { SCRIPTED_VERSION: "19.9.9-ws.999999.1" },
        });
        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const published: Array<string> = [];
          yield* owner.accountUpdates.pipe(
            Stream.runForEach((s) =>
              Effect.sync(() => {
                published.push(s.account.state);
              }),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          const err = yield* owner
            .startSignIn({ presetId: "preset-1", ownerSessionId: "s-bad", mode: "manual-only" })
            .pipe(Effect.flip);
          expect(err.reason).toBe("incompatible-runtime");
          expect((yield* owner.getAccountStatus).account.state).toBe("signed-out");
          expect(published).toEqual([]);
        }).pipe(Effect.provide(badProvHarness));

        // [R-AUTH-6] On auth.cancel_result { cancelled: false } (grant committed before cancel),
        // owner MUST send auth.sign_out and report cancelled ONLY when sign-out confirms signed-out;
        // if sign-out cannot be confirmed, owner reports the truth (signed-in) and NEVER "cancelled".
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // (a) Commit-before-cancel + auth.sign_out confirms signed-out -> flow cancelled, account signed-out.
        {
          const { baseDir: cBaseDir, scriptPath: cScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: cBaseDir, version: "19.1.0-ws.900012.1" });
          const signOutLogPath = path.join(cBaseDir, "cancel-undo-signout.log");
          const cHarness = makeHarness({
            baseDir: cBaseDir,
            scriptPath: cScriptPath,
            extraEnv: {
              SCRIPTED_INITIAL_STATE: "signed-out",
              SCRIPTED_MODE: "cancel-after-commit-signout-ok",
              SIGN_OUT_LOG_PATH: signOutLogPath,
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s-undo-ok",
              mode: "manual-only",
              flowId: "flow-undo-ok",
            });
            yield* owner.cancelSignIn({ flowId: started.flowId, ownerSessionId: "s-undo-ok" });
            expect(yield* fs.exists(signOutLogPath)).toBe(true);
            expect(yield* started.outcome).toEqual({ status: "cancelled" });
            const status = yield* owner.getAccountStatus;
            expect(status.account.state).toBe("signed-out");
            expect(status.account.credentialGeneration).toBe(2);
          }).pipe(Effect.provide(cHarness));
        }

        // (b) Commit-before-cancel + auth.sign_out times out -> owner reconciles live grant via status.get,
        // fails cancelSignIn with cleanup-failed, reports signed-in account state, and NEVER reports "cancelled".
        {
          const { baseDir: tBaseDir, scriptPath: tScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: tBaseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const signOutDeadline = yield* Deferred.make<void>();
          let controlCalls = 0;
          const tHarness = makeHarness({
            baseDir: tBaseDir,
            scriptPath: tScriptPath,
            extraEnv: {
              SCRIPTED_INITIAL_STATE: "signed-out",
              SCRIPTED_MODE: "cancel-after-commit-signout-timeout",
              RENDEZVOUS_PORT: String(rdv.port),
            },
            deadlineFactory: (kind) => {
              if (kind === "control") {
                controlCalls += 1;
                // 1 = auth.start, 2 = auth.cancel, 3 = auth.sign_out, 4 = status.get
                return controlCalls === 3 ? Deferred.await(signOutDeadline) : Effect.never;
              }
              return undefined;
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s-undo-timeout",
              mode: "manual-only",
              flowId: "flow-undo-timeout",
            });
            const cancelFiber = yield* owner
              .cancelSignIn({ flowId: started.flowId, ownerSessionId: "s-undo-timeout" })
              .pipe(Effect.flip, Effect.forkScoped);
            expect(yield* rdv.arrived).toBe("sign-out-held");
            yield* Deferred.succeed(signOutDeadline, undefined);
            const cancelErr = yield* Fiber.join(cancelFiber);
            expect(cancelErr.reason).toBe("cleanup-failed");
            const outcome = yield* started.outcome;
            expect(outcome.status).toBe("completed");
            if (outcome.status === "completed") {
              expect(outcome.account.state).toBe("signed-in");
              expect(outcome.account.credentialGeneration).toBe(1);
            }
            const status = yield* owner.getAccountStatus;
            expect(status.account.state).toBe("signed-in");
            expect(status.account.credentialGeneration).toBe(1);
          }).pipe(Effect.provide(tHarness));
        }

        // (c) Commit-before-cancel + auth.sign_out lies signed-in (breaks channel) -> owner reports
        // truth (signed-in) from account state, fails cancelSignIn, and NEVER reports "cancelled".
        {
          const { baseDir: lBaseDir, scriptPath: lScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: lBaseDir, version: "19.1.0-ws.900012.1" });
          const lHarness = makeHarness({
            baseDir: lBaseDir,
            scriptPath: lScriptPath,
            extraEnv: {
              SCRIPTED_INITIAL_STATE: "signed-out",
              SCRIPTED_MODE: "cancel-after-commit-signout-lies",
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s-undo-lies",
              mode: "manual-only",
              flowId: "flow-undo-lies",
            });
            const cancelErr = yield* owner
              .cancelSignIn({ flowId: started.flowId, ownerSessionId: "s-undo-lies" })
              .pipe(Effect.flip);
            expect(cancelErr.reason).toBe("cleanup-failed");
            const outcome = yield* started.outcome;
            expect(outcome.status).toBe("completed");
            const status = yield* owner.getAccountStatus;
            expect(status.account.state).toBe("signed-in");
            expect(status.account.credentialGeneration).toBe(1);
          }).pipe(Effect.provide(lHarness));
        }

        // (d) Lifecycle cancel (disableProfile) on commit-before-cancel also honours cancel with auth.sign_out.
        {
          const { baseDir: dBaseDir, scriptPath: dScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: dBaseDir, version: "19.1.0-ws.900012.1" });
          const signOutLogPath = path.join(dBaseDir, "disable-cancel-undo-signout.log");
          const dHarness = makeHarness({
            baseDir: dBaseDir,
            scriptPath: dScriptPath,
            extraEnv: {
              SCRIPTED_INITIAL_STATE: "signed-out",
              SCRIPTED_MODE: "cancel-after-commit-signout-ok",
              SIGN_OUT_LOG_PATH: signOutLogPath,
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s-disable-undo",
              mode: "manual-only",
              flowId: "flow-disable-undo",
            });
            yield* owner.disableProfile("preset-1");
            expect(yield* fs.exists(signOutLogPath)).toBe(true);
            expect(yield* started.outcome).toEqual({ status: "cancelled" });
            const status = yield* owner.getAccountStatus;
            expect(status.account.state).toBe("signed-out");
          }).pipe(Effect.provide(dHarness));
        }

        // (e) Concurrent removeProfile during held commit-before-cancel sign-out ends signed-out
        // at generation 2 with flow outcome failed (stale signed-in gen 1 fallback MUST NOT publish).
        {
          const { baseDir: rBaseDir, scriptPath: rScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: rBaseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const rHarness = makeHarness({
            baseDir: rBaseDir,
            scriptPath: rScriptPath,
            extraEnv: {
              SCRIPTED_INITIAL_STATE: "signed-out",
              SCRIPTED_MODE: "cancel-after-commit-hold-signout",
              RENDEZVOUS_PORT: String(rdv.port),
            },
            deadlineFactory: (kind) => (kind === "control" ? Effect.never : undefined),
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s-race-remove",
              mode: "manual-only",
              flowId: "flow-race-remove",
            });
            const cancelFiber = yield* owner
              .cancelSignIn({ flowId: started.flowId, ownerSessionId: "s-race-remove" })
              .pipe(Effect.flip, Effect.forkScoped);
            expect(yield* rdv.arrived).toBe("sign-out-held");
            yield* owner.removeProfile("preset-1");
            const afterRemove = yield* owner.getAccountStatus;
            expect(afterRemove.profileId).toBeNull();
            expect(afterRemove.account.state).toBe("signed-out");
            expect(afterRemove.account.credentialGeneration).toBe(2);
            const cancelErr = yield* Fiber.join(cancelFiber);
            expect(cancelErr.reason).toBe("cleanup-failed");
            expect(yield* started.outcome).toEqual({ status: "failed", code: "profile-error" });
            const final = yield* owner.getAccountStatus;
            expect(final.profileId).toBeNull();
            expect(final.account.state).toBe("signed-out");
            expect(final.account.credentialGeneration).toBe(2);
          }).pipe(Effect.provide(rHarness));
        }

        // (f) Concurrent signOutProfile fallback during held commit-before-cancel sign-out ends
        // signed-out at generation 2 with flow outcome failed (stale signed-in gen 1 MUST NOT publish).
        {
          const { baseDir: sBaseDir, scriptPath: sScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: sBaseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const signOutProfileTimeout = yield* Deferred.make<void>();
          const fourthControlArmed = yield* Deferred.make<void>();
          let controlCalls = 0;
          const sHarness = makeHarness({
            baseDir: sBaseDir,
            scriptPath: sScriptPath,
            extraEnv: {
              SCRIPTED_INITIAL_STATE: "signed-out",
              SCRIPTED_MODE: "cancel-after-commit-hold-signout",
              RENDEZVOUS_PORT: String(rdv.port),
            },
            deadlineFactory: (kind) => {
              if (kind === "control") {
                controlCalls += 1;
                // 1 = auth.start, 2 = auth.cancel, 3 = cancelSignIn auth.sign_out,
                // 4 = signOutProfile auth.sign_out (timed out to exercise fallback local cleanup).
                if (controlCalls === 4) {
                  Deferred.doneUnsafe(fourthControlArmed, Exit.void);
                  return Deferred.await(signOutProfileTimeout);
                }
                return Effect.never;
              }
              return undefined;
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s-race-signout",
              mode: "manual-only",
              flowId: "flow-race-signout",
            });
            const cancelFiber = yield* owner
              .cancelSignIn({ flowId: started.flowId, ownerSessionId: "s-race-signout" })
              .pipe(Effect.flip, Effect.forkScoped);
            expect(yield* rdv.arrived).toBe("sign-out-held");
            const signOutFiber = yield* owner.signOutProfile("preset-1").pipe(Effect.forkScoped);
            yield* Deferred.await(fourthControlArmed);
            yield* Deferred.succeed(signOutProfileTimeout, undefined);
            const signedOut = yield* Fiber.join(signOutFiber);
            expect(signedOut.state).toBe("signed-out");
            expect(signedOut.credentialGeneration).toBe(2);
            const cancelErr = yield* Fiber.join(cancelFiber);
            expect(cancelErr.reason).toBe("cleanup-failed");
            expect(yield* started.outcome).toEqual({ status: "failed", code: "profile-error" });
            const final = yield* owner.getAccountStatus;
            expect(final.account.state).toBe("signed-out");
            expect(final.account.credentialGeneration).toBe(2);
          }).pipe(Effect.provide(sHarness));
        }

        // (g) Concurrent disableProfile during held commit-before-cancel sign-out preserves the
        // grant, so the truthful signed-in status (gen 1, refresherActive false) and completed flow stand.
        {
          const { baseDir: disBaseDir, scriptPath: disScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: disBaseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const disHarness = makeHarness({
            baseDir: disBaseDir,
            scriptPath: disScriptPath,
            extraEnv: {
              SCRIPTED_INITIAL_STATE: "signed-out",
              SCRIPTED_MODE: "cancel-after-commit-hold-signout",
              RENDEZVOUS_PORT: String(rdv.port),
            },
            deadlineFactory: (kind) => (kind === "control" ? Effect.never : undefined),
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s-race-disable",
              mode: "manual-only",
              flowId: "flow-race-disable",
            });
            const cancelFiber = yield* owner
              .cancelSignIn({ flowId: started.flowId, ownerSessionId: "s-race-disable" })
              .pipe(Effect.flip, Effect.forkScoped);
            expect(yield* rdv.arrived).toBe("sign-out-held");
            yield* owner.disableProfile("preset-1");
            const cancelErr = yield* Fiber.join(cancelFiber);
            expect(cancelErr.reason).toBe("cleanup-failed");
            const outcome = yield* started.outcome;
            expect(outcome.status).toBe("completed");
            if (outcome.status === "completed") {
              expect(outcome.account.state).toBe("signed-in");
              expect(outcome.account.credentialGeneration).toBe(1);
            }
            const final = yield* owner.getAccountStatus;
            expect(final.profileId).toBe("preset-1");
            expect(final.account.state).toBe("signed-in");
            expect(final.account.credentialGeneration).toBe(1);
            expect(final.account.refresherActive).toBe(false);
          }).pipe(Effect.provide(disHarness));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "rejects maintenance as busy during turn tool-call gaps and sign-in, waits for held refresh save on drain, and defers activation on drain timeout",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { baseDir, scriptPath } = yield* writeScriptedChild();
        yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
        const drainRendezvous = yield* startRendezvous();
        const harness = makeHarness({
          baseDir,
          scriptPath,
          extraEnv: {
            SCRIPTED_MODE: "hold-drain",
            RENDEZVOUS_PORT: String(drainRendezvous.port),
          },
        });

        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;

          // Spawn child via an initial exchange.
          const first = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-warmup",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          );
          expect(first.childGeneration).toBe(1);

          // Busy during Codex turn tool-call gap (run lease held with 0 active exchanges).
          const gapBusy = yield* owner.withManagedRun(
            "preset-1",
            owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.succeed("should-not-run"),
              })
              .pipe(Effect.flip),
          );
          expect(gapBusy.reason).toBe("busy");

          // Busy during interactive sign-in.
          const signIn = yield* owner.startSignIn({
            presetId: "preset-1",
            ownerSessionId: "s1",
            mode: "manual-only",
            flowId: "flow-busy-maint",
          });
          const signInBusy = yield* owner
            .withRuntimeMaintenance({
              operation: "update",
              run: Effect.succeed("should-not-run"),
            })
            .pipe(Effect.flip);
          expect(signInBusy.reason).toBe("busy");
          yield* owner.cancelSignIn({ flowId: signIn.flowId, ownerSessionId: "s1" });

          // Once idle, maintenance drains child and waits for held refresh save BEFORE running activation.
          let activationRan = false;
          const maintFiber = yield* owner
            .withRuntimeMaintenance({
              operation: "update",
              run: Effect.sync(() => {
                activationRan = true;
                return "activated";
              }),
            })
            .pipe(Effect.forkScoped);
          expect(yield* drainRendezvous.arrived).toBe("draining");
          expect(activationRan).toBe(false);
          yield* drainRendezvous.release;
          const maintResult = yield* Fiber.join(maintFiber);
          expect(maintResult.value).toBe("activated");
          expect(activationRan).toBe(true);
        }).pipe(Effect.provide(harness));

        // Drain timeout defers activation, keeps admission fenced until child exits, then re-opens.
        const stuckRendezvous = yield* startRendezvous();
        const drainDeadline = yield* Deferred.make<void>();
        const stuckHarness = makeHarness({
          baseDir,
          scriptPath,
          deadlineFactory: (kind) => (kind === "drain" ? Deferred.await(drainDeadline) : undefined),
          extraEnv: {
            SCRIPTED_MODE: "never-drain",
            RENDEZVOUS_PORT: String(stuckRendezvous.port),
          },
        });
        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const statusUpdates = yield* Queue.unbounded<string>();
          yield* owner.runtimeStatusChanges.pipe(
            Stream.runForEach((status) => Queue.offer(statusUpdates, status.phase)),
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-stuck",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          );

          let deferredRan = false;
          const timeoutFiber = yield* owner
            .withRuntimeMaintenance({
              operation: "update",
              run: Effect.sync(() => {
                deferredRan = true;
              }),
            })
            .pipe(Effect.flip, Effect.forkScoped);
          expect(yield* stuckRendezvous.arrived).toBe("stuck-drain");
          expect(timeoutFiber.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(drainDeadline, undefined);
          const timeoutErr = yield* Fiber.join(timeoutFiber);
          expect(timeoutErr.reason).toBe("drain-timeout");
          expect(deferredRan).toBe(false);

          // Admission remains fenced with drain-deferred while stuck child is still alive.
          const fencedErr = yield* owner
            .withManagedRun("preset-1", Effect.succeed("nope"))
            .pipe(Effect.flip);
          expect(fencedErr.reason).toBe("drain-deferred");

          // Release stuck child so it exits; watcher re-verifies receipt and lifts fence.
          yield* stuckRendezvous.release;
          let phase = "";
          while (phase !== "ready") {
            phase = yield* Queue.take(statusUpdates);
          }
          expect(yield* owner.withManagedRun("preset-1", Effect.succeed("admitted"))).toBe(
            "admitted",
          );
        }).pipe(Effect.provide(stuckHarness));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "retires child on out-of-band receipt replacement, rejects stale generations, revokes grants on invalidation/exit, and preserves profile on disable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { baseDir, scriptPath } = yield* writeScriptedChild();
        const v1 = yield* installReceiptFixture({
          baseDir,
          version: "19.1.0-ws.900012.1",
          ompCommit: "1".repeat(40),
        });
        const harness = makeHarness({ baseDir, scriptPath });

        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const fs = yield* FileSystem.FileSystem;
          const revocations = yield* Queue.unbounded<OmpGatewaySignIn.OmpGatewayGrantRevocation>();
          yield* owner.grantRevocations.pipe(
            Stream.runForEach((event) => Queue.offer(revocations, event)),
            Effect.forkScoped({ startImmediately: true }),
          );

          const ex1 = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-v1",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          );
          expect(ex1.childGeneration).toBe(1);

          // Out-of-band receipt replacement retires child 1 and spawns child 2 with new provenance.
          yield* installReceiptFixture({
            baseDir,
            version: "19.1.0-ws.900012.2",
            ompCommit: "3".repeat(40),
            previous: v1,
          });
          const ex2 = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-v2",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          );
          expect(ex2.childGeneration).toBe(2);
          if (ex2.kind === "json") {
            expect(ex2.body.runtimeVersion).toBe("19.1.0-ws.900012.2");
          }
          expect((yield* Queue.take(revocations)).reason).toBe("runtime-replaced");

          // Passing stale expectedChildGeneration fails cleanly.
          const staleGenErr = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-stale-gen",
              expectedChildGeneration: 1,
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          ).pipe(Effect.flip);
          const isSignInError = Schema.is(OmpGatewaySignIn.OmpGatewaySignInError);
          expect(isSignInError(staleGenErr)).toBe(true);
          if (isSignInError(staleGenErr)) {
            expect(staleGenErr.reason).toBe("child-generation-mismatch");
          }

          // Unexpected child crash emits child-exited grant revocation and allows clean restart.
          yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-crash",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: {
                model: OMP_GATEWAY_PROTOCOL.targetModel,
                store: false,
                stream: false,
                scenario: "crash",
              },
            }),
          ).pipe(Effect.flip);
          expect((yield* Queue.take(revocations)).reason).toBe("child-exited");

          // Restart cleanly at generation 3, then push invalidation and verify local refusal follows.
          const ex3 = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-restart",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          );
          expect(ex3.childGeneration).toBe(3);

          // Account invalidation pushes immediate grant revocation.
          yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-invalidate",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: {
                model: OMP_GATEWAY_PROTOCOL.targetModel,
                store: false,
                stream: false,
                scenario: "push-invalidated",
              },
            }),
          ).pipe(Effect.flip);
          expect((yield* Queue.take(revocations)).reason).toBe("account-invalidated");

          // Subsequent exchanges on the invalidated child are refused locally before touching the pipe.
          const postInvErr = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-after-invalidate",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          ).pipe(Effect.flip);
          expect(postInvErr).toMatchObject({
            _tag: "OmpGatewayExchangeError",
            phase: "pre-headers",
            code: "sign-in-invalidated",
          });

          const profileDir = yield* owner.profileDirFor("preset-1");
          yield* owner.disableProfile("preset-1");
          expect((yield* Queue.take(revocations)).reason).toBe("disabled");
          expect(yield* fs.exists(profileDir)).toBe(true);

          // Disabled profile blocks admission until explicitly re-enabled.
          const disabledErr = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-while-disabled",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          ).pipe(Effect.flip);
          expect(disabledErr).toMatchObject({ reason: "profile-fenced" });

          yield* owner.enableProfile("preset-1");
          const ex4 = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-reenable",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          );
          expect(ex4.childGeneration).toBe(4);
        }).pipe(Effect.provide(harness));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "recovers an orphaned child across owner restart by exact recorded start identity before replacement or local cleanup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-LIFE-3] [R-LIFE-4]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, scriptPath } = yield* writeScriptedChild();
        yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });

        // Spawn an independent detached orphan process (simulating a child left behind after abrupt owner SIGKILL),
        // record its real OS start identity via a separate dead owner PID, and prove a restarted owner terminates
        // that exact orphan before launching a replacement child.
        const orphanScript = path.join(baseDir, "orphan-child.mjs");
        yield* fs.writeFileString(
          orphanScript,
          String.raw`
import * as net from "node:net";
const sock = net.createConnection({ host: "127.0.0.1", port: Number(process.env.OBS_PORT) }, () => {
  sock.write("ready:" + process.pid + "\n");
});
sock.on("error", () => {});
setInterval(() => {}, 60_000);
`,
        );

        const obsReady = yield* Deferred.make<number>();
        const obsClosed = yield* Deferred.make<void>();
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
                      const pid = Number(data.trim().replace("ready:", ""));
                      Deferred.doneUnsafe(obsReady, Exit.succeed(pid));
                    }
                  });
                  socket.on("close", () => {
                    Deferred.doneUnsafe(obsClosed, Exit.void);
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
                  for (const s of sockets) s.destroy();
                  listener.close(() => resolve());
                }),
            ),
        );
        const addr = server.address();
        if (addr === null || typeof addr === "string") {
          throw new Error("Missing observer port");
        }

        // Start a real short-lived dead owner to capture a real dead owner PID, and spawn a detached orphan child.
        const deadOwner = NodeChildProcess.spawnSync(process.execPath, ["-e", "process.exit(0)"]);
        const deadOwnerPid = deadOwner.pid ?? 2;
        const orphan = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.spawn(process.execPath, [orphanScript], {
              detached: true,
              stdio: "ignore",
              env: { ...process.env, OBS_PORT: String(addr.port) },
            }),
          ),
          (proc) =>
            Effect.sync(() => {
              if (proc.pid !== undefined && proc.exitCode === null) {
                try {
                  process.kill(-proc.pid, "SIGKILL");
                } catch {}
              }
            }),
        );
        const orphanPid = yield* Deferred.await(obsReady);
        expect(orphanPid).toBe(orphan.pid);

        // Observe the real OS startIdentity of the orphan using the shared inspector and write managed-child.pid.json.
        const harness = makeHarness({ baseDir, scriptPath });
        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const profileDir = yield* owner.profileDirFor("preset-1");
          yield* fs.makeDirectory(profileDir, { recursive: true, mode: 0o700 });
          const inspector = yield* makePosixProcessInspector();
          const observed = yield* inspector.observe(orphanPid);
          expect(observed.status).toBe("alive");
          if (observed.status !== "alive") {
            throw new Error("Expected live orphan observation");
          }
          const recordPath = path.join(profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);
          yield* fs.writeFileString(
            recordPath,
            JSON.stringify({
              version: 1,
              profileId: "preset-1",
              childGeneration: 1,
              pid: orphanPid,
              pgid: observed.observation.pgid,
              startIdentity: observed.observation.startIdentity,
              ownerPid: deadOwnerPid,
              ownerStartIdentity: "dead-owner-start",
              hostname: inspector.hostname,
            }),
          );
          yield* fs.chmod(recordPath, 0o600);

          // Opening an exchange on the restarted owner MUST confirm/terminate the exact orphan before replacing it.
          const reply = yield* Effect.scoped(
            owner.openExchange("preset-1", {
              exchangeId: "ex-after-orphan-recovery",
              credentialGeneration: 2,
              lineageTag: "lineage-fixture-a",
              stream: false,
              body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
            }),
          );
          expect(reply.childGeneration).toBe(1);
          yield* Deferred.await(obsClosed);
          const observedAfter = yield* inspector.observe(orphanPid);
          expect(observedAfter.status).toBe("not-found");
        }).pipe(Effect.provide(harness));

        // Unknown process observation MUST fail closed at the owner layer: keep managed-child.pid.json
        // and auth.sqlite intact, refuse replacement/cleanup/maintenance with an actionable blocker.
        {
          const { baseDir: uBaseDir, scriptPath: uScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: uBaseDir, version: "19.1.0-ws.900012.1" });
          const states = new Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>();
          const uSpawnLog = path.join(uBaseDir, "unknown-obs-spawns.log");
          const realInspector = yield* makePosixProcessInspector();
          const signaled: Array<number> = [];
          const unknownHarness = makeHarness({
            baseDir: uBaseDir,
            scriptPath: uScriptPath,
            extraEnv: { SPAWN_LOG_PATH: uSpawnLog },
            profileStateStore: {
              getState: (id) => Effect.sync(() => states.get(id) ?? null),
              setState: (id, s) =>
                Effect.sync(() => {
                  if (s === null) states.delete(id);
                  else states.set(id, s);
                }),
            },
            processInspector: {
              hostname: realInspector.hostname,
              currentOwnerPid: realInspector.currentOwnerPid,
              observe: () => Effect.succeed({ status: "unknown" as const }),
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
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const profileDir = yield* owner.profileDirFor("preset-1");
            yield* fs.makeDirectory(profileDir, { recursive: true, mode: 0o700 });
            const recordPath = path.join(profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);
            const authPath = path.join(profileDir, "auth.sqlite");
            yield* fs.writeFileString(authPath, "must-not-delete");
            yield* fs.writeFileString(
              recordPath,
              JSON.stringify({
                version: 1,
                profileId: "preset-1",
                childGeneration: 1,
                pid: 42424,
                pgid: 42424,
                startIdentity: "darwin:LIVE-UNKNOWN",
                ownerPid: realInspector.currentOwnerPid,
                ownerStartIdentity: "darwin:OWNER",
                hostname: realInspector.hostname,
              }),
            );
            yield* fs.chmod(recordPath, 0o600);

            const replaceErr = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-unknown-obs",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.flip);
            expect(replaceErr).toMatchObject({
              reason: "child-failed",
              recoveryReason: "identity-unavailable",
              recordPath,
            });
            expect(replaceErr.message).toContain(recordPath);
            expect(yield* fs.exists(uSpawnLog)).toBe(false);
            expect(yield* fs.exists(recordPath)).toBe(true);

            let maintRan = false;
            const maintErr = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.sync(() => {
                  maintRan = true;
                }),
              })
              .pipe(Effect.flip);
            expect(maintErr).toMatchObject({
              reason: "child-failed",
              recoveryReason: "identity-unavailable",
              recordPath,
            });
            expect(maintErr.message).toContain(recordPath);
            expect(maintRan).toBe(false);
            expect(yield* fs.exists(recordPath)).toBe(true);

            const signOutErr = yield* owner.signOutProfile("preset-1").pipe(Effect.flip);
            expect(signOutErr).toMatchObject({
              reason: "cleanup-failed",
              recoveryReason: "identity-unavailable",
              recordPath,
            });
            expect(signOutErr.message).toContain(recordPath);
            expect(states.get("preset-1")).toBe("sign-out-pending-cleanup");
            expect(yield* fs.exists(authPath)).toBe(true);
            expect(yield* fs.exists(recordPath)).toBe(true);

            const removeErr = yield* owner.removeProfile("preset-1").pipe(Effect.flip);
            expect(removeErr).toMatchObject({
              reason: "cleanup-failed",
              recoveryReason: "identity-unavailable",
              recordPath,
            });
            expect(removeErr.message).toContain(recordPath);
            expect(states.get("preset-1")).toBe("remove-pending-cleanup");
            expect(yield* fs.exists(authPath)).toBe(true);
            expect(yield* fs.exists(recordPath)).toBe(true);
            expect(signaled).toEqual([]);
          }).pipe(Effect.provide(unknownHarness));
        }

        // Corrupt / loose-mode record MUST also carry typed recoveryReason="corrupt-record" and
        // the full recordPath through OmpGatewaySignInError across replacement, maintenance,
        // sign-out, and removal so C3 can guide recovery.
        {
          const { baseDir: cBaseDir, scriptPath: cScriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: cBaseDir, version: "19.1.0-ws.900012.1" });
          const states = new Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>();
          const cSpawnLog = path.join(cBaseDir, "corrupt-rec-spawns.log");
          const corruptHarness = makeHarness({
            baseDir: cBaseDir,
            scriptPath: cScriptPath,
            extraEnv: { SPAWN_LOG_PATH: cSpawnLog },
            profileStateStore: {
              getState: (id) => Effect.sync(() => states.get(id) ?? null),
              setState: (id, s) =>
                Effect.sync(() => {
                  if (s === null) states.delete(id);
                  else states.set(id, s);
                }),
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const profileDir = yield* owner.profileDirFor("preset-1");
            yield* fs.makeDirectory(profileDir, { recursive: true, mode: 0o700 });
            const recordPath = path.join(profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);
            const authPath = path.join(profileDir, "auth.sqlite");
            yield* fs.writeFileString(authPath, "must-not-delete-corrupt");
            yield* fs.writeFileString(recordPath, "{corrupt-record");
            yield* fs.chmod(recordPath, 0o644);

            const replaceErr = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-corrupt-rec",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.flip);
            expect(replaceErr).toMatchObject({
              reason: "child-failed",
              recoveryReason: "corrupt-record",
              recordPath,
            });
            expect(replaceErr.message).toContain(recordPath);
            expect(yield* fs.exists(cSpawnLog)).toBe(false);

            const maintErr = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.succeed("should-not-run"),
              })
              .pipe(Effect.flip);
            expect(maintErr).toMatchObject({
              reason: "child-failed",
              recoveryReason: "corrupt-record",
              recordPath,
            });
            expect(maintErr.message).toContain(recordPath);

            const signOutErr = yield* owner.signOutProfile("preset-1").pipe(Effect.flip);
            expect(signOutErr).toMatchObject({
              reason: "cleanup-failed",
              recoveryReason: "corrupt-record",
              recordPath,
            });
            expect(signOutErr.message).toContain(recordPath);

            const removeErr = yield* owner.removeProfile("preset-1").pipe(Effect.flip);
            expect(removeErr).toMatchObject({
              reason: "cleanup-failed",
              recoveryReason: "corrupt-record",
              recordPath,
            });
            expect(removeErr.message).toContain(recordPath);
            expect(yield* fs.exists(authPath)).toBe(true);
            expect(yield* fs.exists(recordPath)).toBe(true);
          }).pipe(Effect.provide(corruptHarness));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "refuses activation and keeps fence closed on failed drain persistence, nonzero exit, or lost ack",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-DRAIN-1] [R-DRAIN-2]
        // 1. refreshPersisted=false while child lingers: activation uncalled, admission fenced until child exits.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              SCRIPTED_MODE: "drain-refresh-false-linger",
              RENDEZVOUS_PORT: String(rdv.port),
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const statusUpdates = yield* Queue.unbounded<string>();
            yield* owner.runtimeStatusChanges.pipe(
              Stream.runForEach((s) => Queue.offer(statusUpdates, s.phase)),
              Effect.forkScoped({ startImmediately: true }),
            );

            yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-unclean-1",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );

            let installCalled = false;
            const err = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.sync(() => {
                  installCalled = true;
                }),
              })
              .pipe(Effect.flip);
            expect(installCalled).toBe(false);
            expect(err.reason).toBe("drain-failed");
            expect(yield* rdv.arrived).toBe("drain-failed-linger");

            // Admission remains fenced while the failed-drain child is still alive.
            const fenced = yield* owner
              .withManagedRun("preset-1", Effect.succeed("nope"))
              .pipe(Effect.flip);
            expect(fenced.reason).toBe("drain-deferred");

            yield* rdv.release;
            let phase = "";
            while (phase !== "ready") {
              phase = yield* Queue.take(statusUpdates);
            }
            expect(yield* owner.withManagedRun("preset-1", Effect.succeed("ok"))).toBe("ok");
          }).pipe(Effect.provide(harness));
        }

        // 2. Nonzero exit (exit 7), lost drain.ack, and any frame after drain.ack refuse activation
        // and leave install uncalled.
        for (const mode of ["drain-exit-7", "drain-lost-ack", "drain-ack-then-account"] as const) {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: { SCRIPTED_MODE: mode },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: `ex-${mode}`,
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );
            let installCalled = false;
            const err = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.sync(() => {
                  installCalled = true;
                }),
              })
              .pipe(Effect.flip);
            expect(installCalled).toBe(false);
            expect(err.reason).toBe("drain-failed");
          }).pipe(Effect.provide(harness));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "serializes concurrent child startup and sign-in claims under owner lock and launches the verified binary directly",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-LAUNCH-1] [R-AUTH-1]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // 1. Barrier at hello: concurrent callers spawn ONE child and maintenance returns busy.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const spawnLogPath = path.join(baseDir, "spawns.log");
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              SCRIPTED_MODE: "hold-hello",
              RENDEZVOUS_PORT: String(rdv.port),
              SPAWN_LOG_PATH: spawnLogPath,
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const f1 = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-concurrent-1",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.forkScoped);
            const f2 = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-concurrent-2",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.forkScoped);

            expect(yield* rdv.arrived).toBe("hello-held");

            // While child startup is in flight at hello, maintenance MUST reject immediately as busy.
            let maintRan = false;
            const busyErr = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.sync(() => {
                  maintRan = true;
                }),
              })
              .pipe(Effect.flip);
            expect(busyErr.reason).toBe("busy");
            expect(maintRan).toBe(false);

            yield* rdv.release;
            const [r1, r2] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2)], {
              concurrency: "unbounded",
            });
            expect(r1.childGeneration).toBe(1);
            expect(r2.childGeneration).toBe(1);
            const spawns = (yield* fs.readFileString(spawnLogPath)).trim().split("\n");
            expect(spawns).toHaveLength(1);
          }).pipe(Effect.provide(harness));
        }

        // 2. Barrier at auth.start: concurrent sign-in gets sign-in-in-progress and maintenance returns busy.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              SCRIPTED_MODE: "hold-auth-start",
              RENDEZVOUS_PORT: String(rdv.port),
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const signInFiber = yield* owner
              .startSignIn({
                presetId: "preset-1",
                ownerSessionId: "s1",
                mode: "manual-only",
                flowId: "flow-held-start",
              })
              .pipe(Effect.forkScoped);

            expect(yield* rdv.arrived).toBe("auth-start-held:flow-held-start");

            const dupErr = yield* owner
              .startSignIn({
                presetId: "preset-1",
                ownerSessionId: "s2",
                mode: "manual-only",
                flowId: "flow-second-start",
              })
              .pipe(Effect.flip);
            expect(dupErr.reason).toBe("sign-in-in-progress");

            let maintRan = false;
            const maintBusy = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.sync(() => {
                  maintRan = true;
                }),
              })
              .pipe(Effect.flip);
            expect(maintBusy.reason).toBe("busy");
            expect(maintRan).toBe(false);

            yield* rdv.release;
            const started = yield* Fiber.join(signInFiber);
            expect(started.flowId).toBe("flow-held-start");
            yield* owner.cancelSignIn({ flowId: started.flowId, ownerSessionId: "s1" });
          }).pipe(Effect.provide(harness));
        }

        // 3. Barrier at receipt read + default launch executes verified binaryPath directly (NOT launcherPath).
        {
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-direct-bin-" });
          const paths = wsOmpRuntimePaths(path, baseDir);
          const version = "19.1.0-ws.900012.1";
          const distDir = path.join(paths.root, "versions", version, "dist");
          yield* fs.makeDirectory(distDir, { recursive: true });
          const argvLogPath = path.join(baseDir, "direct-argv.json");
          const directBinaryPath = path.join(distDir, "omp");
          const directBinaryScript = [
            `#!${process.execPath}`,
            `import * as fs from "node:fs";`,
            `fs.writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)));`,
            `let buf = "";`,
            `process.stdin.setEncoding("utf8");`,
            `process.stdin.on("data", (c) => {`,
            `  buf += c;`,
            `  while (buf.includes("\\n")) {`,
            `    const i = buf.indexOf("\\n");`,
            `    const f = JSON.parse(buf.slice(0, i));`,
            `    buf = buf.slice(i + 1);`,
            `    if (f.type === "hello") {`,
            `      process.stdout.write(JSON.stringify({`,
            `        type: "ready", protocolVersion: 1, profileFormatVersion: 1,`,
            `        capability: "managed-responses-gateway-v1", childGeneration: f.childGeneration,`,
            `        profileId: f.profileId, runtimeVersion: ${JSON.stringify(version)},`,
            `        ompCommit: "${"1".repeat(40)}", t3Commit: "${"2".repeat(40)}",`,
            `        allowedModels: ["anthropic/claude-opus-5-5"],`,
            `        account: { credentialGeneration: 2, state: "signed-in", accountLabel: "direct@example.invalid", lineageTag: "lineage-direct", authorizedAt: "2026-11-01T00:00:00.000Z", estimatedExpiresAt: "2026-12-01T00:00:00.000Z", invalidatedReason: null, refresherActive: true },`,
            `      }) + "\\n");`,
            `    } else if (f.type === "exchange.start") {`,
            `      process.stdout.write(JSON.stringify({ type: "exchange.headers", childGeneration: f.childGeneration, exchangeId: f.exchangeId, status: 200, contentType: "application/json", attestedModel: "anthropic/claude-opus-5-5", credentialGeneration: f.credentialGeneration }) + "\\n");`,
            `      process.stdout.write(JSON.stringify({ type: "exchange.json", childGeneration: f.childGeneration, exchangeId: f.exchangeId, attestedModel: "anthropic/claude-opus-5-5", body: { direct: true }, terminal: { status: "completed", stopReason: "end-turn" } }) + "\\n");`,
            `    } else if (f.type === "drain") {`,
            `      process.stdout.write(JSON.stringify({ type: "drain.ack", childGeneration: f.childGeneration, requestId: f.requestId, refreshPersisted: true, storeClosed: true, leaseReleased: true }) + "\\n");`,
            `      process.exit(0);`,
            `    }`,
            `  }`,
            `});`,
            `process.stdin.on("end", () => process.exit(0));`,
            ``,
          ].join("\n");
          yield* fs.writeFileString(directBinaryPath, directBinaryScript);
          yield* fs.chmod(directBinaryPath, 0o755);
          // Place a decoy failing script at launcherPath to prove launcherPath is NOT executed.
          yield* fs.writeFileString(paths.launcherPath, "#!/bin/sh\nexit 99\n");
          yield* fs.chmod(paths.launcherPath, 0o755);
          const directReceipt: WsOmpActivationReceipt = {
            version,
            releaseTag: "0.1.12-nightly.20261124.ws-900012.1",
            ompCommit: "1".repeat(40),
            t3Commit: "2".repeat(40),
            sha256: "a".repeat(64),
            binarySha256: NodeCrypto.createHash("sha256").update(directBinaryScript).digest("hex"),
          };
          yield* fs.writeFileString(
            path.join(paths.root, "versions", version, "receipt.json"),
            JSON.stringify(directReceipt),
          );
          if (paths.channelMajor === "19") {
            yield* fs.writeFileString(
              path.join(paths.root, "active-bridge.json"),
              JSON.stringify({ active: directReceipt, previous: null }),
            );
          } else {
            yield* fs.writeFileString(
              path.join(paths.root, "active.json"),
              JSON.stringify(directReceipt),
            );
          }

          const receiptEntered = yield* Deferred.make<void>();
          const releaseReceipt = yield* Deferred.make<void>();
          let blockedOnce = false;
          const baseDeps = Layer.mergeAll(
            NodeCryptoService.layer,
            ServerConfig.ServerConfig.layerTest(baseDir, baseDir),
            ModelGateway.layer,
          ).pipe(Layer.provideMerge(NodeServices.layer));

          // Build a clean wrapped installation gate layer via Layer.effect.
          const wrappedGateLayer = Layer.effect(
            ProviderInstallationGate.ProviderInstallationGate,
            Effect.gen(function* () {
              const realGate = yield* ProviderInstallationGate.ProviderInstallationGate;
              return ProviderInstallationGate.ProviderInstallationGate.of({
                ...realGate,
                executeSharedRoot: (rootKey, eff) =>
                  realGate.executeSharedRoot(
                    rootKey,
                    Effect.gen(function* () {
                      if (!blockedOnce) {
                        blockedOnce = true;
                        yield* Deferred.succeed(receiptEntered, undefined);
                        yield* Deferred.await(releaseReceipt);
                      }
                      return yield* eff;
                    }),
                  ),
              });
            }),
          ).pipe(Layer.provide(ProviderInstallationGate.layer));

          // Notice: NO resolveLaunchSpec override -> tests default verified binaryPath execution!
          const directLayer = OmpGatewaySignIn.layerWith({
            enabled: true,
            hostSupportedOverride: true,
            verifyManagedReceipt: () => true,
          }).pipe(Layer.provideMerge(wrappedGateLayer), Layer.provideMerge(baseDeps));

          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const openFiber = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-direct-bin",
                credentialGeneration: 2,
                lineageTag: "lineage-direct",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.forkScoped);

            yield* Deferred.await(receiptEntered);
            // Maintenance during receipt inspection MUST return busy (zero activations).
            let maintRan = false;
            const busyDuringInspect = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.sync(() => {
                  maintRan = true;
                }),
              })
              .pipe(Effect.flip);
            expect(busyDuringInspect.reason).toBe("busy");
            expect(maintRan).toBe(false);

            yield* Deferred.succeed(releaseReceipt, undefined);
            const reply = yield* Fiber.join(openFiber);
            expect(reply.kind).toBe("json");
            const profileDir = yield* owner.profileDirFor("preset-1");
            const observedArgv = JSON.parse(yield* fs.readFileString(argvLogPath));
            expect(observedArgv).toEqual([
              "auth-gateway",
              "managed",
              "--protocol-version",
              "1",
              "--profile-dir",
              profileDir,
            ]);
          }).pipe(Effect.provide(directLayer));
        }

        // 4. Live run leases prevent incompatible/replacement receipt branches from retiring runningChild.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          const v1 = yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const harness = makeHarness({ baseDir, scriptPath });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const first = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-lease-v1",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );
            expect(first.childGeneration).toBe(1);

            yield* owner.withManagedRun(
              "preset-1",
              Effect.gen(function* () {
                // Replace receipt out-of-band while a turn lease is live.
                yield* installReceiptFixture({
                  baseDir,
                  version: "19.1.0-ws.900012.2",
                  ompCommit: "3".repeat(40),
                  previous: v1,
                });
                // Unpinned caller cannot retire child 1 while live turn lease is held.
                const replaceBusy = yield* Effect.scoped(
                  owner.openExchange("preset-1", {
                    exchangeId: "ex-lease-new-caller",
                    credentialGeneration: 2,
                    lineageTag: "lineage-fixture-a",
                    stream: false,
                    body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
                  }),
                ).pipe(Effect.flip);
                expect(replaceBusy).toMatchObject({ reason: "busy" });

                // Existing pinned turn can still finish on child generation 1.
                const pinned = yield* Effect.scoped(
                  owner.openExchange("preset-1", {
                    exchangeId: "ex-lease-pinned",
                    expectedChildGeneration: 1,
                    credentialGeneration: 2,
                    lineageTag: "lineage-fixture-a",
                    stream: false,
                    body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
                  }),
                );
                expect(pinned.childGeneration).toBe(1);
              }),
            );

            // Once the live run lease ends, out-of-band replacement retires gen 1 and starts gen 2.
            const afterLease = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-after-lease",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );
            expect(afterLease.childGeneration).toBe(2);
          }).pipe(Effect.provide(harness));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "fences sign-out and removal, enforces OS profile lease and cleanup error reporting, and requires the C3 state store seam",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-LAUNCH-3] [R-AUTH-8]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // 1. Without the C3 profileStateStore seam, durable cleanup operations refuse with cleanup-store-unavailable.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const baseDeps = Layer.mergeAll(
            NodeCryptoService.layer,
            ServerConfig.ServerConfig.layerTest(baseDir, baseDir),
            ProviderInstallationGate.layer,
            ModelGateway.layer,
          ).pipe(Layer.provideMerge(NodeServices.layer));
          const noStoreLayer = OmpGatewaySignIn.layerWith({
            enabled: true,
            hostSupportedOverride: true,
            verifyManagedReceipt: () => true,
            resolveLaunchSpec: (inspection) => ({
              command: process.execPath,
              args: [scriptPath],
              extraEnv: {
                SCRIPTED_VERSION: inspection.active.version,
                SCRIPTED_OMP_COMMIT: inspection.active.ompCommit,
                SCRIPTED_T3_COMMIT: inspection.active.t3Commit,
              },
            }),
          }).pipe(Layer.provideMerge(baseDeps));

          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            expect((yield* owner.disableProfile("preset-1").pipe(Effect.flip)).reason).toBe(
              "cleanup-store-unavailable",
            );
            expect((yield* owner.signOutProfile("preset-1").pipe(Effect.flip)).reason).toBe(
              "cleanup-store-unavailable",
            );
            expect((yield* owner.removeProfile("preset-1").pipe(Effect.flip)).reason).toBe(
              "cleanup-store-unavailable",
            );
          }).pipe(Effect.provide(noStoreLayer));
        }

        // Helper for a shared persistent C3 profile state store across owner restarts.
        const makeTestProfileStateStore = () => {
          const states = new Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>();
          const store: OmpGatewaySignIn.OmpGatewayProfileStateStore = {
            getState: (presetId) => Effect.sync(() => states.get(presetId) ?? null),
            setState: (presetId, state) =>
              Effect.sync(() => {
                if (state === null) states.delete(presetId);
                else states.set(presetId, state);
              }),
          };
          return { store, states };
        };

        // 2. In-flight signOutProfile sets a profile admission fence before revocation and blocks new work.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const { store } = makeTestProfileStateStore();
          const baseDeps = Layer.mergeAll(
            NodeCryptoService.layer,
            ServerConfig.ServerConfig.layerTest(baseDir, baseDir),
            ProviderInstallationGate.layer,
            ModelGateway.layer,
          ).pipe(Layer.provideMerge(NodeServices.layer));
          const layer = OmpGatewaySignIn.layerWith({
            enabled: true,
            hostSupportedOverride: true,
            verifyManagedReceipt: () => true,
            profileStateStore: store,
            resolveLaunchSpec: (inspection) => ({
              command: process.execPath,
              args: [scriptPath],
              extraEnv: {
                SCRIPTED_VERSION: inspection.active.version,
                SCRIPTED_OMP_COMMIT: inspection.active.ompCommit,
                SCRIPTED_T3_COMMIT: inspection.active.t3Commit,
                SCRIPTED_MODE: "hold-sign-out",
                RENDEZVOUS_PORT: String(rdv.port),
              },
            }),
          }).pipe(Layer.provideMerge(baseDeps));

          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-before-signout",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );

            const signOutFiber = yield* owner.signOutProfile("preset-1").pipe(Effect.forkScoped);
            expect(yield* rdv.arrived).toBe("sign-out-held");

            // While sign-out is in flight, exchanges, sign-in, and runs MUST be fenced.
            const exFenced = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-during-signout",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.flip);
            expect(exFenced).toMatchObject({ reason: "profile-fenced" });

            const signInFenced = yield* owner
              .startSignIn({
                presetId: "preset-1",
                ownerSessionId: "s1",
                mode: "manual-only",
                flowId: "flow-during-signout",
              })
              .pipe(Effect.flip);
            expect(signInFenced.reason).toBe("profile-fenced");

            yield* rdv.release;
            const signedOut = yield* Fiber.join(signOutFiber);
            expect(signedOut.state).toBe("signed-out");
          }).pipe(Effect.provide(layer));
        }

        // 3. Fallback local cleanup enforces real kernel flock(2) on profile.lock, propagates unlink errors,
        // retains retryable persisted fenced states across owner restart, and refuses non-signed-out child replies.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          const { store, states } = makeTestProfileStateStore();
          let denyUnlink = false;

          const makeRestartableLayer = (extraEnv?: NodeJS.ProcessEnv, verifyManaged = false) => {
            const wrappedFs = Layer.effect(
              FileSystem.FileSystem,
              Effect.gen(function* () {
                const realFs = yield* FileSystem.FileSystem;
                return FileSystem.make({
                  ...realFs,
                  remove: (targetPath, opts) => {
                    if (
                      denyUnlink &&
                      (targetPath.endsWith("auth.sqlite") || targetPath.endsWith("preset-1"))
                    ) {
                      return Effect.fail(
                        PlatformError.systemError({
                          _tag: "PermissionDenied",
                          module: "FileSystem",
                          method: "remove",
                          pathOrDescriptor: targetPath,
                          description: "injected EACCES",
                        }),
                      );
                    }
                    return realFs.remove(targetPath, opts);
                  },
                });
              }),
            ).pipe(Layer.provide(NodeServices.layer));
            const servicesWithWrappedFs = wrappedFs.pipe(Layer.provideMerge(NodeServices.layer));
            const baseDeps = Layer.mergeAll(
              NodeCryptoService.layer,
              ServerConfig.ServerConfig.layerTest(baseDir, baseDir),
              ProviderInstallationGate.layer,
              ModelGateway.layer,
            ).pipe(Layer.provideMerge(servicesWithWrappedFs));
            return OmpGatewaySignIn.layerWith({
              enabled: true,
              hostSupportedOverride: true,
              verifyManagedReceipt: () => verifyManaged,
              profileStateStore: store,
              resolveLaunchSpec: (inspection) => ({
                command: process.execPath,
                args: [scriptPath],
                extraEnv: {
                  SCRIPTED_VERSION: inspection.active.version,
                  SCRIPTED_OMP_COMMIT: inspection.active.ompCommit,
                  SCRIPTED_T3_COMMIT: inspection.active.t3Commit,
                  ...extraEnv,
                },
              }),
            }).pipe(Layer.provideMerge(baseDeps));
          };

          // Create synthetic auth.sqlite inside the owner's exact profileDir.
          const profileDir = yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            return yield* owner.profileDirFor("preset-1");
          }).pipe(Effect.provide(makeRestartableLayer()));
          yield* fs.makeDirectory(path.join(profileDir, "agent"), { recursive: true, mode: 0o700 });
          const authFile = path.join(profileDir, "auth.sqlite");
          yield* fs.writeFileString(authFile, "synthetic-db");

          // 3a. Hold a real kernel flock(2) on <profileDir>/profile.lock via Python subprocess.
          const lockPath = path.join(profileDir, OMP_GATEWAY_PROTOCOL.profileLeaseFileName);
          const lockRdv = yield* startRendezvous();
          const lockHolder = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeChildProcess.spawn(
                "python3",
                [
                  "-c",
                  [
                    "import fcntl, os, socket, sys",
                    "fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)",
                    "fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
                    "s = socket.create_connection(('127.0.0.1', int(sys.argv[2])))",
                    "s.sendall(b'flock-held\\n')",
                    "buf = b''",
                    "while b'go\\n' not in buf:",
                    "    chunk = s.recv(64)",
                    "    if not chunk: break",
                    "    buf += chunk",
                    "s.close()",
                    "os.close(fd)",
                  ].join("\n"),
                  lockPath,
                  String(lockRdv.port),
                ],
                { stdio: "ignore" },
              ),
            ),
            (proc) =>
              Effect.sync(() => {
                if (proc.exitCode === null) {
                  try {
                    proc.kill("SIGKILL");
                  } catch {}
                }
              }),
          );
          expect(yield* lockRdv.arrived).toBe("flock-held");

          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const leaseErr = yield* owner.signOutProfile("preset-1").pipe(Effect.flip);
            expect(leaseErr.reason).toBe("cleanup-failed");
            expect(yield* fs.exists(authFile)).toBe(true);
            expect(states.get("preset-1")).toBe("sign-out-pending-cleanup");
          }).pipe(Effect.provide(makeRestartableLayer()));

          // Release kernel flock(2) and wait for lockHolder process to exit cleanly.
          yield* lockRdv.release;
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                if (lockHolder.exitCode !== null) resolve();
                else lockHolder.once("exit", () => resolve());
              }),
          );

          // 3b. Denied unlink on auth.sqlite MUST propagate cleanup-failed, keep sign-out-pending-cleanup,
          // and block admission even across an owner restart.
          denyUnlink = true;
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const err = yield* owner.signOutProfile("preset-1").pipe(Effect.flip);
            expect(err.reason).toBe("cleanup-failed");
            expect(yield* fs.exists(authFile)).toBe(true);
            expect(states.get("preset-1")).toBe("sign-out-pending-cleanup");
          }).pipe(Effect.provide(makeRestartableLayer()));

          // Restart owner with valid runtime: profile MUST stay fenced until cleanup retry succeeds!
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const blocked = yield* owner
              .startSignIn({
                presetId: "preset-1",
                ownerSessionId: "s-after-restart",
                mode: "manual-only",
              })
              .pipe(Effect.flip);
            expect(blocked.reason).toBe("profile-fenced");
          }).pipe(Effect.provide(makeRestartableLayer(undefined, true)));

          // Clear injected unlink error -> retry signOutProfile succeeds and removes auth.sqlite.
          denyUnlink = false;
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const signedOut = yield* owner.signOutProfile("preset-1");
            expect(signedOut.state).toBe("signed-out");
            expect(yield* fs.exists(authFile)).toBe(false);
            expect(states.get("preset-1")).toBeUndefined();
          }).pipe(Effect.provide(makeRestartableLayer()));

          // 3c. Failed removeProfile persists remove-pending-cleanup across restart and blocks admission until retried.
          denyUnlink = true;
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const remErr = yield* owner.removeProfile("preset-1").pipe(Effect.flip);
            expect(remErr.reason).toBe("cleanup-failed");
            expect(states.get("preset-1")).toBe("remove-pending-cleanup");
          }).pipe(Effect.provide(makeRestartableLayer()));

          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const blockedOpen = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-blocked-remove",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.flip);
            expect(blockedOpen).toMatchObject({ reason: "profile-fenced" });
            const blockedEnable = yield* owner.enableProfile("preset-1").pipe(Effect.flip);
            expect(blockedEnable.reason).toBe("profile-fenced");

            denyUnlink = false;
            yield* owner.removeProfile("preset-1");
            expect(yield* fs.exists(profileDir)).toBe(false);
            expect(states.get("preset-1")).toBeUndefined();
          }).pipe(Effect.provide(makeRestartableLayer(undefined, true)));

          // 3d. Child returning auth.sign_out_result with state=signed-in MUST NOT be accepted as sign-out success!
          yield* fs.makeDirectory(profileDir, { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(authFile, "synthetic-db-2");
          denyUnlink = true;
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-lies-signout",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );
            // Child lies with state=signed-in -> rejected -> falls back -> fallback unlink fails -> cleanup-failed!
            const err = yield* owner.signOutProfile("preset-1").pipe(Effect.flip);
            expect(err.reason).toBe("cleanup-failed");
            expect(states.get("preset-1")).toBe("sign-out-pending-cleanup");
            denyUnlink = false;
            const retried = yield* owner.signOutProfile("preset-1");
            expect(retried.state).toBe("signed-out");
          }).pipe(
            Effect.provide(
              makeRestartableLayer({ SCRIPTED_MODE: "sign-out-lies-signed-in" }, true),
            ),
          );
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

const REAL_PORT_54545_CHILD_SOURCE = String.raw`
import * as net from "node:net";

const mode = process.env.PORT_MODE ?? "complete-before-close";
const rendezvousPort = process.env.RENDEZVOUS_PORT ? Number(process.env.RENDEZVOUS_PORT) : 0;
const donePort = process.env.DONE_PORT ? Number(process.env.DONE_PORT) : 0;
let childGeneration = 1;
let profileId = "preset-1";
let credentialGeneration = 2;
let callbackServer = null;

function writeFrame(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function account(overrides = {}) {
  return {
    credentialGeneration,
    state: "signed-in",
    accountLabel: "port-test@example.invalid",
    lineageTag: "lineage-port",
    authorizedAt: "2026-11-01T00:00:00.000Z",
    estimatedExpiresAt: "2026-12-01T00:00:00.000Z",
    invalidatedReason: null,
    refresherActive: true,
    ...overrides,
  };
}

function rendezvous(port, tag, onGo) {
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

function closeCallbackServer(cb) {
  if (!callbackServer) {
    cb();
    return;
  }
  const srv = callbackServer;
  callbackServer = null;
  srv.close(() => cb());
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
        account: account(),
      });
      continue;
    }
    if (frame.type === "auth.start") {
      if (frame.mode === "manual-only") {
        writeFrame({
          type: "auth.authorize",
          childGeneration,
          requestId: frame.requestId,
          flowId: frame.flowId,
          authorizationUrl:
            "https://claude.ai/oauth/authorize?response_type=code&client_id=synthetic&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge=synthetic-challenge-0123456789&code_challenge_method=S256&state=state-" +
            frame.flowId,
          redirectUri: "http://localhost:54545/callback",
          listenerBound: false,
          expiresAt: "2026-11-24T19:00:00.000Z",
        });
        continue;
      }
      // Bind REAL loopback socket at 127.0.0.1:54545 without fallback.
      const srv = net.createServer();
      srv.once("error", () => {
        writeFrame({
          type: "auth.failed",
          childGeneration,
          flowId: frame.flowId,
          code: "port-in-use",
          listenerClosed: true,
        });
      });
      srv.listen(54545, "127.0.0.1", () => {
        callbackServer = srv;
        if (mode === "bind-then-hang-auth-start") {
          rendezvous(rendezvousPort, "bound-holding-auth-start");
          return;
        }
        writeFrame({
          type: "auth.authorize",
          childGeneration,
          requestId: frame.requestId,
          flowId: frame.flowId,
          authorizationUrl:
            "https://claude.ai/oauth/authorize?response_type=code&client_id=synthetic&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&code_challenge=synthetic-challenge-0123456789&code_challenge_method=S256&state=state-" +
            frame.flowId,
          redirectUri: "http://localhost:54545/callback",
          listenerBound: true,
          expiresAt: "2026-11-24T19:00:00.000Z",
        });
        if (mode === "failed-listener-open-then-exit") {
          writeFrame({
            type: "auth.failed",
            childGeneration,
            flowId: frame.flowId,
            code: "denied",
            listenerClosed: false,
          });
          rendezvous(rendezvousPort, "failed-still-bound", () => {
            closeCallbackServer(() => process.exit(0));
          });
        }
      });
      continue;
    }
    if (frame.type === "auth.manual_input") {
      writeFrame({
        type: "auth.manual_input_result",
        childGeneration,
        requestId: frame.requestId,
        flowId: frame.flowId,
        accepted: true,
      });
      if (mode === "complete-before-close") {
        // Emit auth.completed BEFORE closing 127.0.0.1:54545 or sending auth.callback_closed.
        credentialGeneration += 1;
        writeFrame({
          type: "auth.completed",
          childGeneration,
          flowId: frame.flowId,
          account: account({ accountLabel: "after-complete@" + frame.flowId }),
        });
        rendezvous(rendezvousPort, "completed-still-bound:" + frame.flowId, () => {
          closeCallbackServer(() => {
            writeFrame({
              type: "auth.callback_closed",
              childGeneration,
              flowId: frame.flowId,
              port: 54545,
            });
            rendezvous(donePort, "callback-closed-sent:" + frame.flowId);
          });
        });
      }
      continue;
    }
    if (frame.type === "auth.cancel") {
      closeCallbackServer(() => {
        writeFrame({
          type: "auth.cancel_result",
          childGeneration,
          requestId: frame.requestId,
          flowId: frame.flowId,
          cancelled: true,
          listenerClosed: true,
        });
      });
      continue;
    }
    if (frame.type === "exchange.start") {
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
        body: { ok: true },
        terminal: { status: "completed", stopReason: "end-turn" },
      });
      continue;
    }
    if (frame.type === "drain") {
      closeCallbackServer(() => {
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
      continue;
    }
  }
});
process.stdin.on("end", () => closeCallbackServer(() => process.exit(0)));
`;

it.live(
  "tracks port 54545 reservation across closure orderings, real bind conflicts, timeouts, manual-only quiescence, and listener mode checks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-AUTH-2] [R-AUTH-7]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const bindLoopback54545 = () =>
          Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<NodeNet.Server>((resolve, reject) => {
                  const srv = NodeNet.createServer();
                  srv.once("error", reject);
                  srv.listen(54545, "127.0.0.1", () => {
                    srv.off("error", reject);
                    resolve(srv);
                  });
                }),
            ),
            (srv) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    srv.close(() => resolve());
                  }),
              ),
          );

        const makePortScript = () =>
          Effect.gen(function* () {
            const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-port54545-" });
            const scriptPath = path.join(baseDir, "port-child.mjs");
            yield* fs.writeFileString(scriptPath, REAL_PORT_54545_CHILD_SOURCE);
            yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
            return { baseDir, scriptPath };
          });

        // 1. Real EADDRINUSE bind conflict on 127.0.0.1:54545 returns port-in-use and releases reservation.
        {
          const { baseDir, scriptPath } = yield* makePortScript();
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: { PORT_MODE: "complete-before-close" },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const gateway = yield* ModelGateway.ModelGateway;
            yield* Effect.scoped(
              Effect.gen(function* () {
                // External listener occupies real 127.0.0.1:54545 outside ModelGateway.
                yield* bindLoopback54545();
                const conflictErr = yield* owner
                  .startSignIn({
                    presetId: "preset-1",
                    ownerSessionId: "s1",
                    mode: "local-callback",
                    flowId: "flow-real-eaddrinuse",
                  })
                  .pipe(Effect.flip);
                expect(conflictErr.reason).toBe("port-in-use");
                expect(gateway.reservedCallbackPorts().has(54545)).toBe(false);
              }),
            );
          }).pipe(Effect.provide(harness));
        }

        // 2. auth.completed BEFORE auth.callback_closed keeps port 54545 reserved until callback_closed arrives.
        {
          const { baseDir, scriptPath } = yield* makePortScript();
          const rdv = yield* startRendezvous();
          const rdvClosed = yield* startRendezvous();
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              PORT_MODE: "complete-before-close",
              RENDEZVOUS_PORT: String(rdv.port),
              DONE_PORT: String(rdvClosed.port),
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const gateway = yield* ModelGateway.ModelGateway;
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s1",
              mode: "local-callback",
              flowId: "flow-complete-first",
            });
            expect(gateway.reservedCallbackPorts().has(54545)).toBe(true);
            expect(
              yield* owner.submitManualCallback({
                flowId: started.flowId,
                ownerSessionId: "s1",
                input: "code-ok",
              }),
            ).toEqual({ accepted: true });
            expect(yield* rdv.arrived).toBe("completed-still-bound:flow-complete-first");
            const outcome = yield* started.outcome;
            expect(outcome.status).toBe("completed");
            // Auth flow settled, YET real 127.0.0.1:54545 is still bound -> reservation MUST STAY HELD!
            expect(gateway.reservedCallbackPorts().has(54545)).toBe(true);
            const secondBlocked = yield* owner
              .startSignIn({
                presetId: "preset-1",
                ownerSessionId: "s2",
                mode: "local-callback",
                flowId: "flow-second-while-held",
              })
              .pipe(Effect.flip);
            expect(secondBlocked.reason).toBe("port-in-use");

            // Release child to close 127.0.0.1:54545 and send auth.callback_closed, wait for confirmation, then run ordered barrier.
            yield* rdv.release;
            expect(yield* rdvClosed.arrived).toBe("callback-closed-sent:flow-complete-first");
            yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-after-post-close",
                credentialGeneration: 3,
                lineageTag: "lineage-port",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );
            expect(gateway.reservedCallbackPorts().has(54545)).toBe(false);
            // Next local-callback sign-in can now bind real 127.0.0.1:54545 cleanly.
            const nextFlow = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s2",
              mode: "local-callback",
              flowId: "flow-after-release",
            });
            expect(nextFlow.authorize.listenerBound).toBe(true);
            yield* owner.cancelSignIn({ flowId: nextFlow.flowId, ownerSessionId: "s2" });
            expect(gateway.reservedCallbackPorts().has(54545)).toBe(false);
          }).pipe(Effect.provide(harness));
        }

        // 3. auth.failed { listenerClosed: false } keeps port 54545 held until confirmed OS exit.
        {
          const { baseDir, scriptPath } = yield* makePortScript();
          const rdv = yield* startRendezvous();
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              PORT_MODE: "failed-listener-open-then-exit",
              RENDEZVOUS_PORT: String(rdv.port),
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const gateway = yield* ModelGateway.ModelGateway;
            const revocations = yield* Queue.unbounded<string>();
            yield* owner.grantRevocations.pipe(
              Stream.runForEach((ev) => Queue.offer(revocations, ev.reason)),
              Effect.forkScoped,
            );
            const started = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s1",
              mode: "local-callback",
              flowId: "flow-failed-open",
            });
            expect(yield* rdv.arrived).toBe("failed-still-bound");
            const outcome = yield* started.outcome;
            expect(outcome).toEqual({ status: "failed", code: "denied" });
            expect(gateway.reservedCallbackPorts().has(54545)).toBe(true);

            // Release child to exit -> exitWatcher releases port 54545 after confirmed OS exit.
            yield* rdv.release;
            expect(yield* Queue.take(revocations)).toBe("child-exited");
            expect(gateway.reservedCallbackPorts().has(54545)).toBe(false);
          }).pipe(Effect.provide(harness));
        }

        // 4. auth.start control timeout after real bind terminates child & confirms OS exit before releasing 54545.
        {
          const { baseDir, scriptPath } = yield* makePortScript();
          const rdv = yield* startRendezvous();
          const controlDeadline = yield* Deferred.make<void>();
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              PORT_MODE: "bind-then-hang-auth-start",
              RENDEZVOUS_PORT: String(rdv.port),
            },
            deadlineFactory: (kind) =>
              kind === "control" ? Deferred.await(controlDeadline) : undefined,
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const gateway = yield* ModelGateway.ModelGateway;
            const startFiber = yield* owner
              .startSignIn({
                presetId: "preset-1",
                ownerSessionId: "s1",
                mode: "local-callback",
                flowId: "flow-hang-start",
              })
              .pipe(Effect.flip, Effect.forkScoped);

            expect(yield* rdv.arrived).toBe("bound-holding-auth-start");
            expect(gateway.reservedCallbackPorts().has(54545)).toBe(true);
            yield* Deferred.succeed(controlDeadline, undefined);
            const err = yield* Fiber.join(startFiber);
            expect(err.reason).toBe("child-failed");
            expect(gateway.reservedCallbackPorts().has(54545)).toBe(false);
            // Prove the OS socket on 127.0.0.1:54545 was truly released by child exit.
            yield* Effect.scoped(bindLoopback54545());
          }).pipe(Effect.provide(harness));
        }

        // 5. manual-only binds nothing on 127.0.0.1:54545 and keeps ModelGateway reservation empty.
        {
          const { baseDir, scriptPath } = yield* makePortScript();
          const harness = makeHarness({ baseDir, scriptPath });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const gateway = yield* ModelGateway.ModelGateway;
            const manual = yield* owner.startSignIn({
              presetId: "preset-1",
              ownerSessionId: "s-manual",
              mode: "manual-only",
              flowId: "flow-manual-quiet",
            });
            expect(manual.authorize.listenerBound).toBe(false);
            expect(gateway.reservedCallbackPorts().size).toBe(0);
            // Prove port 54545 is completely free while manual-only flow is active.
            yield* Effect.scoped(bindLoopback54545());
            yield* owner.cancelSignIn({ flowId: manual.flowId, ownerSessionId: "s-manual" });
          }).pipe(Effect.provide(harness));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "cleans up interrupted child startup and restores maintenance fence on interrupted maintenance",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-DRAIN-2]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const isPidAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };

        // 1. Interrupting child startup mid-hello terminates & reaps the child, clears PID record and startingChild.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const spawnLogPath = path.join(baseDir, "interrupt-spawns.log");
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              SCRIPTED_MODE: "hold-hello",
              RENDEZVOUS_PORT: String(rdv.port),
              SPAWN_LOG_PATH: spawnLogPath,
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const openFiber = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-interrupt-startup",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.forkScoped);

            expect(yield* rdv.arrived).toBe("hello-held");
            const spawnedPid = Number((yield* fs.readFileString(spawnLogPath)).trim());
            expect(spawnedPid).toBeGreaterThan(1);
            expect(isPidAlive(spawnedPid)).toBe(true);

            yield* Fiber.interrupt(openFiber);
            expect(isPidAlive(spawnedPid)).toBe(false);
            const profileDir = yield* owner.profileDirFor("preset-1");
            expect(
              yield* fs.exists(path.join(profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName)),
            ).toBe(false);

            // Maintenance is NOT stuck in busy after interrupted startup!
            let ran = false;
            yield* owner.withRuntimeMaintenance({
              operation: "update",
              run: Effect.sync(() => {
                ran = true;
              }),
            });
            expect(ran).toBe(true);
          }).pipe(Effect.provide(harness));
        }

        // 2. Interrupting maintenance mid-drain reconciles fence to drain-deferred (not stuck in changing)
        // and re-opens once the child exits!
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const rdv = yield* startRendezvous();
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              SCRIPTED_MODE: "hold-drain",
              RENDEZVOUS_PORT: String(rdv.port),
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const statusUpdates = yield* Queue.unbounded<string>();
            yield* owner.runtimeStatusChanges.pipe(
              Stream.runForEach((status) => Queue.offer(statusUpdates, status.phase)),
              Effect.forkScoped,
            );

            yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-before-int-drain",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );

            let maintRunCalled = false;
            const maintFiber = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Effect.sync(() => {
                  maintRunCalled = true;
                }),
              })
              .pipe(Effect.forkScoped);

            expect(yield* rdv.arrived).toBe("draining");
            yield* Fiber.interrupt(maintFiber);
            expect(maintRunCalled).toBe(false);

            // While child is still alive, fence MUST be drain-deferred (not stuck in runtime-changing!).
            const deferredErr = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-while-int-deferred",
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.flip);
            expect(deferredErr).toMatchObject({ reason: "drain-deferred" });

            // Release child to finish exiting -> exitWatcher MUST lift drain-deferred back to ready!
            yield* rdv.release;
            let phase = "";
            while (phase !== "ready") {
              phase = yield* Queue.take(statusUpdates);
            }
            expect((yield* owner.getRuntimeStatus()).phase).toBe("ready");
          }).pipe(Effect.provide(harness));
        }

        // 3. Interrupting maintenance during input.run (no running child) restores fence to open immediately.
        {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const harness = makeHarness({ baseDir, scriptPath });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const entered = yield* Deferred.make<void>();
            const maintFiber = yield* owner
              .withRuntimeMaintenance({
                operation: "update",
                run: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(entered);
            expect((yield* owner.getRuntimeStatus()).phase).toBe("changing");
            yield* Fiber.interrupt(maintFiber);
            expect((yield* owner.getRuntimeStatus()).phase).toBe("ready");
          }).pipe(Effect.provide(harness));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "reconciles owner account state and emits revocation when invalidation arrives between ready and subscription",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-ACCT-2]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, scriptPath } = yield* writeScriptedChild();
        yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });

        const realInspector = yield* makePosixProcessInspector();
        const FAKE_OWNER_PID = 99990;
        const FAKE_CHILD_PID = 99991;
        const childHeld = yield* Deferred.make<void>();
        const childGo = yield* Deferred.make<void>();
        const lockHeld = yield* Deferred.make<void>();
        const lockGo = yield* Deferred.make<void>();
        const invalidatedProcessed = yield* Deferred.make<void>();
        let childBlocked = false;

        // Seed a valid 0600 PID record for an unrelated preset-2 so removeProfile("preset-2")
        // parks under stateLock at the inspector barrier while preset-1 completes ready+invalidated.
        const preset2Dir = path.join(
          baseDir,
          "userdata",
          OMP_GATEWAY_PROTOCOL.privateProfileSubpath,
          "preset-2",
        );
        yield* fs.makeDirectory(preset2Dir, { recursive: true, mode: 0o700 });
        const preset2Record = path.join(preset2Dir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);
        yield* fs.writeFileString(
          preset2Record,
          JSON.stringify({
            version: 1,
            profileId: "preset-2",
            childGeneration: 1,
            pid: FAKE_CHILD_PID,
            pgid: FAKE_CHILD_PID,
            startIdentity: "darwin:FAKE-PRESET-2",
            ownerPid: FAKE_OWNER_PID,
            ownerStartIdentity: "darwin:FAKE-OWNER-2",
            hostname: realInspector.hostname,
          }),
        );
        yield* fs.chmod(preset2Record, 0o600);

        const states = new Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>();
        const wrappedSpawnerLayer = Layer.effect(
          ChildProcessSpawner.ChildProcessSpawner,
          Effect.gen(function* () {
            const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            return ChildProcessSpawner.ChildProcessSpawner.of({
              ...realSpawner,
              spawn: (command) =>
                realSpawner.spawn(command).pipe(
                  Effect.map((handle) => {
                    const decoder = new TextDecoder();
                    let seenText = "";
                    return {
                      ...handle,
                      stdout: handle.stdout.pipe(
                        Stream.flatMap((chunk) =>
                          Stream.concat(
                            Stream.succeed(chunk),
                            Stream.fromEffect(
                              Effect.sync(() => {
                                seenText += decoder.decode(chunk, { stream: true });
                                if (seenText.includes('"invalidated"')) {
                                  Deferred.doneUnsafe(invalidatedProcessed, Exit.void);
                                }
                              }),
                            ).pipe(Stream.drain),
                          ),
                        ),
                      ),
                    };
                  }),
                ),
            });
          }),
        ).pipe(Layer.provide(NodeServices.layer));

        const baseDeps = Layer.mergeAll(
          NodeCryptoService.layer,
          ServerConfig.ServerConfig.layerTest(baseDir, baseDir),
          ProviderInstallationGate.layer,
          ModelGateway.layer,
          wrappedSpawnerLayer,
        ).pipe(Layer.provideMerge(NodeServices.layer));

        const ownerLayer = OmpGatewaySignIn.layerWith({
          enabled: true,
          hostSupportedOverride: true,
          verifyManagedReceipt: () => true,
          profileStateStore: {
            getState: (id) => Effect.sync(() => states.get(id) ?? null),
            setState: (id, s) =>
              Effect.sync(() => {
                if (s === null) states.delete(id);
                else states.set(id, s);
              }),
          },
          processInspector: {
            ...realInspector,
            observe: (pid) =>
              Effect.gen(function* () {
                if (pid === FAKE_OWNER_PID) {
                  yield* Deferred.succeed(lockHeld, undefined);
                  yield* Deferred.await(lockGo);
                  return { status: "not-found" as const };
                }
                if (pid === FAKE_CHILD_PID) {
                  return { status: "not-found" as const };
                }
                if (pid !== realInspector.currentOwnerPid && !childBlocked) {
                  childBlocked = true;
                  yield* Deferred.succeed(childHeld, undefined);
                  yield* Deferred.await(childGo);
                }
                return yield* realInspector.observe(pid);
              }),
          },
          resolveLaunchSpec: (inspection) => ({
            command: process.execPath,
            args: [scriptPath],
            extraEnv: {
              SCRIPTED_MODE: "ready-then-invalidate",
              SCRIPTED_VERSION: inspection.active.version,
              SCRIPTED_OMP_COMMIT: inspection.active.ompCommit,
              SCRIPTED_T3_COMMIT: inspection.active.t3Commit,
            },
          }),
        }).pipe(Layer.provideMerge(baseDeps));

        yield* Effect.gen(function* () {
          const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
          const revocations = yield* Queue.unbounded<string>();
          yield* owner.grantRevocations.pipe(
            Stream.runForEach((ev) => Queue.offer(revocations, ev.reason)),
            Effect.forkScoped({ startImmediately: true }),
          );

          const exFiber = yield* Effect.scoped(
            Effect.gen(function* () {
              const reply = yield* owner
                .openExchange("preset-1", {
                  exchangeId: "ex-p1-2-lock-barrier",
                  credentialGeneration: 2,
                  lineageTag: "lineage-fixture-a",
                  stream: false,
                  body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
                })
                .pipe(Effect.exit);
              // Read owner account status immediately when openExchange returns (before any other
              // wait) to enforce the "before returning from startup" half of R-ACCT-2.
              const immediateStatus = yield* owner.getAccountStatus;
              return { reply, immediateStatus };
            }),
          ).pipe(Effect.forkScoped);

          yield* Deferred.await(childHeld);
          const removeFiber = yield* owner
            .removeProfile("preset-2")
            .pipe(Effect.exit, Effect.forkScoped);
          yield* Deferred.await(lockHeld);

          // Release child to send ready(signed-in, gen 2) + account.updated(invalidated, gen 3)
          // while stateLock is still held by removeProfile("preset-2").
          yield* Deferred.succeed(childGo, undefined);
          // Wait until the pipe stdout reader has finished processing BOTH frames while stateLock is held.
          yield* Deferred.await(invalidatedProcessed);
          // Now release stateLock so attachChildWatchers runs AFTER account.updated was already published.
          yield* Deferred.succeed(lockGo, undefined);

          const { reply, immediateStatus } = yield* Fiber.join(exFiber);
          expect(Exit.isFailure(reply)).toBe(true);
          if (Exit.isFailure(reply)) {
            expect(Cause.squash(reply.cause)).toMatchObject({
              _tag: "OmpGatewayExchangeError",
              exchangeId: "ex-p1-2-lock-barrier",
              phase: "pre-headers",
              code: "sign-in-invalidated",
            });
          }
          expect(immediateStatus.account.state).toBe("invalidated");
          expect(immediateStatus.account.credentialGeneration).toBe(3);
          expect(immediateStatus.account.invalidatedReason).toBe("denied");

          const removed = yield* Fiber.join(removeFiber);
          expect(Exit.isSuccess(removed)).toBe(true);
          expect(yield* Queue.take(revocations)).toBe("account-invalidated");
        }).pipe(Effect.provide(ownerLayer));

        // Defense-in-depth local refusal on a signed-in child: stale credentialGeneration or
        // mismatched lineageTag MUST be refused locally by openExchange before touching the pipe.
        {
          const { baseDir: localDir, scriptPath: localScript } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir: localDir, version: "19.1.0-ws.900012.1" });
          const localHarness = makeHarness({ baseDir: localDir, scriptPath: localScript });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const badGen = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-local-bad-gen",
                credentialGeneration: 99,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.flip);
            expect(badGen).toMatchObject({
              _tag: "OmpGatewayExchangeError",
              exchangeId: "ex-local-bad-gen",
              phase: "pre-headers",
              code: "credential-generation-mismatch",
            });

            const badLineage = yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: "ex-local-bad-lineage",
                credentialGeneration: 2,
                lineageTag: "lineage-wrong",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            ).pipe(Effect.flip);
            expect(badLineage).toMatchObject({
              _tag: "OmpGatewayExchangeError",
              exchangeId: "ex-local-bad-lineage",
              phase: "pre-headers",
              code: "lineage-mismatch",
            });
          }).pipe(Effect.provide(localHarness));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "fences in-flight child and sign-in starts across disable, sign-out, and removal at claim, hello, and auth.start barriers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Enforces: [R-AUTH-8]
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const isPidAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };

        const makeClaimBarrierHarness = (input: {
          readonly baseDir: string;
          readonly scriptPath: string;
          readonly spawnLogPath: string;
          readonly states: Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>;
          readonly gateEntered: Deferred.Deferred<void>;
          readonly releaseGate: Deferred.Deferred<void>;
        }) => {
          let blockedOnce = false;
          const baseDeps = Layer.mergeAll(
            NodeCryptoService.layer,
            ServerConfig.ServerConfig.layerTest(input.baseDir, input.baseDir),
            ModelGateway.layer,
          ).pipe(Layer.provideMerge(NodeServices.layer));
          const wrappedGateLayer = Layer.effect(
            ProviderInstallationGate.ProviderInstallationGate,
            Effect.gen(function* () {
              const realGate = yield* ProviderInstallationGate.ProviderInstallationGate;
              return ProviderInstallationGate.ProviderInstallationGate.of({
                ...realGate,
                executeSharedRoot: (rootKey, eff) =>
                  realGate.executeSharedRoot(
                    rootKey,
                    Effect.gen(function* () {
                      if (!blockedOnce) {
                        blockedOnce = true;
                        yield* Deferred.succeed(input.gateEntered, undefined);
                        yield* Deferred.await(input.releaseGate);
                      }
                      return yield* eff;
                    }),
                  ),
              });
            }),
          ).pipe(Layer.provide(ProviderInstallationGate.layer));
          return OmpGatewaySignIn.layerWith({
            enabled: true,
            hostSupportedOverride: true,
            verifyManagedReceipt: () => true,
            profileStateStore: {
              getState: (id) => Effect.sync(() => input.states.get(id) ?? null),
              setState: (id, s) =>
                Effect.sync(() => {
                  if (s === null) input.states.delete(id);
                  else input.states.set(id, s);
                }),
            },
            resolveLaunchSpec: (inspection) => ({
              command: process.execPath,
              args: [input.scriptPath],
              extraEnv: {
                SCRIPTED_VERSION: inspection.active.version,
                SCRIPTED_OMP_COMMIT: inspection.active.ompCommit,
                SCRIPTED_T3_COMMIT: inspection.active.t3Commit,
                SPAWN_LOG_PATH: input.spawnLogPath,
              },
            }),
          }).pipe(Layer.provideMerge(Layer.mergeAll(baseDeps, wrappedGateLayer)));
        };

        // 1. Barrier at the claim (held under shared-root gate BEFORE spawn):
        // disable, signOut, and remove MUST prevent spawn and refuse the claimed start.
        for (const op of ["disable", "sign-out", "remove"] as const) {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const states = new Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>();
          const spawnLogPath = path.join(baseDir, `claim-${op}-spawns.log`);
          const gateEntered = yield* Deferred.make<void>();
          const releaseGate = yield* Deferred.make<void>();
          const harness = makeClaimBarrierHarness({
            baseDir,
            scriptPath,
            spawnLogPath,
            states,
            gateEntered,
            releaseGate,
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const profileDir = yield* owner.profileDirFor("preset-1");
            yield* fs.makeDirectory(profileDir, { recursive: true, mode: 0o700 });
            const authPath = path.join(profileDir, "auth.sqlite");
            yield* fs.writeFileString(authPath, "claim-test-db");

            const joinedStartFiber = yield* Effect.suspend(() =>
              op === "sign-out"
                ? owner
                    .startSignIn({
                      presetId: "preset-1",
                      ownerSessionId: "s-claim",
                      mode: "manual-only",
                      flowId: "flow-claim-signout",
                    })
                    .pipe(Effect.asVoid)
                : Effect.scoped(
                    owner.openExchange("preset-1", {
                      exchangeId: `ex-claim-${op}`,
                      credentialGeneration: 2,
                      lineageTag: "lineage-fixture-a",
                      stream: false,
                      body: {
                        model: OMP_GATEWAY_PROTOCOL.targetModel,
                        store: false,
                        stream: false,
                      },
                    }),
                  ).pipe(Effect.asVoid),
            ).pipe(Effect.exit, Effect.forkScoped);

            yield* Deferred.await(gateEntered);
            if (op === "disable") {
              yield* owner.disableProfile("preset-1");
              expect(states.get("preset-1")).toBe("disabled");
            } else if (op === "sign-out") {
              const pendingErr = yield* owner.signOutProfile("preset-1").pipe(Effect.flip);
              expect(pendingErr.reason).toBe("cleanup-pending");
              expect(states.get("preset-1")).toBe("sign-out-pending-cleanup");
              const enableErr = yield* owner.enableProfile("preset-1").pipe(Effect.flip);
              expect(enableErr.reason).toBe("profile-fenced");
            } else {
              const pendingErr = yield* owner.removeProfile("preset-1").pipe(Effect.flip);
              expect(pendingErr.reason).toBe("cleanup-pending");
              expect(states.get("preset-1")).toBe("remove-pending-cleanup");
              const enableErr = yield* owner.enableProfile("preset-1").pipe(Effect.flip);
              expect(enableErr.reason).toBe("profile-fenced");
            }

            yield* Deferred.succeed(releaseGate, undefined);
            const startOutcome = yield* Fiber.join(joinedStartFiber);
            expect(Exit.isFailure(startOutcome)).toBe(true);
            if (Exit.isFailure(startOutcome)) {
              expect(startOutcome.cause).toBeDefined();
            }
            // No child was spawned after the claim was fenced, and owner is not signed in.
            expect(yield* fs.exists(spawnLogPath)).toBe(false);
            const status = yield* owner.getAccountStatus;
            expect(status.account.state).toBe("signed-out");
            expect(status.childGeneration).toBeNull();

            if (op === "sign-out") {
              const signedOut = yield* owner.signOutProfile("preset-1");
              expect(signedOut.state).toBe("signed-out");
              expect(yield* fs.exists(authPath)).toBe(false);
            } else if (op === "remove") {
              yield* owner.removeProfile("preset-1");
              expect(yield* fs.exists(profileDir)).toBe(false);
            }
          }).pipe(Effect.provide(harness));
        }

        // 2. Barrier at hello (child spawned, PID record written, waiting before ready):
        // disable (child start & sign-in start), signOut, and remove MUST refuse at commit,
        // drain/stop the spawned child (clearing its PID record), and never leave owner signed in.
        for (const scenario of [
          "disable-exchange",
          "disable-signin",
          "signout-exchange",
          "remove-exchange",
        ] as const) {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const states = new Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>();
          const rdv = yield* startRendezvous();
          const spawnLogPath = path.join(baseDir, `hello-${scenario}-spawns.log`);
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              SCRIPTED_MODE: "hold-hello",
              RENDEZVOUS_PORT: String(rdv.port),
              SPAWN_LOG_PATH: spawnLogPath,
            },
            profileStateStore: {
              getState: (id) => Effect.sync(() => states.get(id) ?? null),
              setState: (id, s) =>
                Effect.sync(() => {
                  if (s === null) states.delete(id);
                  else states.set(id, s);
                }),
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const profileDir = yield* owner.profileDirFor("preset-1");
            yield* fs.makeDirectory(profileDir, { recursive: true, mode: 0o700 });
            const authPath = path.join(profileDir, "auth.sqlite");
            yield* fs.writeFileString(authPath, "hello-test-db");

            const inFlight = yield* Effect.suspend(() =>
              scenario === "disable-signin"
                ? owner
                    .startSignIn({
                      presetId: "preset-1",
                      ownerSessionId: "s-hello",
                      mode: "manual-only",
                      flowId: "flow-hello-disable",
                    })
                    .pipe(Effect.asVoid)
                : Effect.scoped(
                    owner.openExchange("preset-1", {
                      exchangeId: `ex-hello-${scenario}`,
                      credentialGeneration: 2,
                      lineageTag: "lineage-fixture-a",
                      stream: false,
                      body: {
                        model: OMP_GATEWAY_PROTOCOL.targetModel,
                        store: false,
                        stream: false,
                      },
                    }),
                  ).pipe(Effect.asVoid),
            ).pipe(Effect.flip, Effect.forkScoped);

            expect(yield* rdv.arrived).toBe("hello-held");
            const spawnedPid = Number((yield* fs.readFileString(spawnLogPath)).trim());
            expect(spawnedPid).toBeGreaterThan(1);
            expect(isPidAlive(spawnedPid)).toBe(true);

            if (scenario === "disable-exchange" || scenario === "disable-signin") {
              yield* owner.disableProfile("preset-1");
              expect(states.get("preset-1")).toBe("disabled");
            } else if (scenario === "signout-exchange") {
              const pendingErr = yield* owner.signOutProfile("preset-1").pipe(Effect.flip);
              expect(pendingErr.reason).toBe("cleanup-pending");
              expect(states.get("preset-1")).toBe("sign-out-pending-cleanup");
              const enableErr = yield* owner.enableProfile("preset-1").pipe(Effect.flip);
              expect(enableErr.reason).toBe("profile-fenced");
            } else {
              const pendingErr = yield* owner.removeProfile("preset-1").pipe(Effect.flip);
              expect(pendingErr.reason).toBe("cleanup-pending");
              expect(states.get("preset-1")).toBe("remove-pending-cleanup");
              const enableErr = yield* owner.enableProfile("preset-1").pipe(Effect.flip);
              expect(enableErr.reason).toBe("profile-fenced");
            }

            yield* rdv.release;
            const inFlightErr = yield* Fiber.join(inFlight);
            expect(inFlightErr).toMatchObject({ reason: "profile-fenced" });
            // The child that came up MUST be drained/stopped and its PID record removed.
            expect(isPidAlive(spawnedPid)).toBe(false);
            expect(
              yield* fs.exists(path.join(profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName)),
            ).toBe(false);
            const status = yield* owner.getAccountStatus;
            expect(status.account.state).toBe("signed-out");
            expect(status.childGeneration).toBeNull();

            if (scenario === "signout-exchange") {
              const signedOut = yield* owner.signOutProfile("preset-1");
              expect(signedOut.state).toBe("signed-out");
              expect(yield* fs.exists(authPath)).toBe(false);
              expect(states.get("preset-1")).toBeUndefined();
            } else if (scenario === "remove-exchange") {
              yield* owner.removeProfile("preset-1");
              expect(yield* fs.exists(profileDir)).toBe(false);
              expect(states.get("preset-1")).toBeUndefined();
            }
          }).pipe(Effect.provide(harness));
        }

        // 3. Barrier at auth.start (child already running, startSignIn parked before auth.authorize):
        // disable, signOut, and remove MUST prevent the pre-fence sign-in from installing.
        for (const op of ["disable", "sign-out", "remove"] as const) {
          const { baseDir, scriptPath } = yield* writeScriptedChild();
          yield* installReceiptFixture({ baseDir, version: "19.1.0-ws.900012.1" });
          const states = new Map<string, OmpGatewaySignIn.OmpGatewayProfileAdmissionState>();
          const rdv = yield* startRendezvous();
          const harness = makeHarness({
            baseDir,
            scriptPath,
            extraEnv: {
              SCRIPTED_MODE: "hold-auth-start",
              RENDEZVOUS_PORT: String(rdv.port),
            },
            profileStateStore: {
              getState: (id) => Effect.sync(() => states.get(id) ?? null),
              setState: (id, s) =>
                Effect.sync(() => {
                  if (s === null) states.delete(id);
                  else states.set(id, s);
                }),
            },
          });
          yield* Effect.gen(function* () {
            const owner = yield* OmpGatewaySignIn.OmpGatewaySignIn;
            const gateway = yield* ModelGateway.ModelGateway;
            const profileDir = yield* owner.profileDirFor("preset-1");

            // Start the child first so the barrier is specifically at auth.start.
            yield* Effect.scoped(
              owner.openExchange("preset-1", {
                exchangeId: `ex-warm-${op}`,
                credentialGeneration: 2,
                lineageTag: "lineage-fixture-a",
                stream: false,
                body: { model: OMP_GATEWAY_PROTOCOL.targetModel, store: false, stream: false },
              }),
            );

            const flowId = `flow-auth-start-${op}`;
            const signInFiber = yield* owner
              .startSignIn({
                presetId: "preset-1",
                ownerSessionId: "s-auth-start",
                mode: op === "disable" ? "local-callback" : "manual-only",
                flowId,
              })
              .pipe(Effect.flip, Effect.forkScoped);

            expect(yield* rdv.arrived).toBe(`auth-start-held:${flowId}`);

            if (op === "disable") {
              yield* owner.disableProfile("preset-1");
              expect(states.get("preset-1")).toBe("disabled");
            } else if (op === "sign-out") {
              const signedOut = yield* owner.signOutProfile("preset-1");
              expect(signedOut.state).toBe("signed-out");
              // Even though signOutProfile cleared the fence back to null, releasing auth.start
              // MUST NOT install the pre-sign-out sign-in flow!
              yield* rdv.release;
            } else {
              yield* owner.removeProfile("preset-1");
              expect(yield* fs.exists(profileDir)).toBe(false);
            }

            const signInErr = yield* Fiber.join(signInFiber);
            expect(signInErr.reason).toBe("profile-fenced");
            expect(gateway.reservedCallbackPorts().size).toBe(0);
            const staleErr = yield* owner
              .submitManualCallback({
                flowId,
                ownerSessionId: "s-auth-start",
                input: "late-code",
              })
              .pipe(Effect.flip);
            expect(staleErr.reason).toBe("stale-flow");
            if (op === "sign-out" || op === "remove") {
              expect((yield* owner.getAccountStatus).account.state).toBe("signed-out");
            } else {
              expect((yield* owner.getAccountStatus).childGeneration).toBeNull();
            }
          }).pipe(Effect.provide(harness));
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
