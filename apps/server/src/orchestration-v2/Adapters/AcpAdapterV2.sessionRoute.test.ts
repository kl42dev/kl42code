import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2, makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";
import * as DocumentText from "../../provider/DocumentText.ts";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layer = Layer.mergeAll(
  node,
  DocumentText.layer.pipe(Layer.provide(node)),
  TestProviderHost.layer().pipe(Layer.provide(node)),
  McpProviderSessions.layer,
  IdAllocator.layer,
);

type Service = AcpSessionRuntime.AcpSessionRuntime["Service"];
type Permission = Parameters<Service["handleRequestPermission"]>[0];
type Update = Parameters<Service["handleSessionUpdate"]>[0];

const instanceId = ProviderInstanceId.make("route-acp");
const threadId = ThreadId.make("route-thread");
const modelSelection = { instanceId, model: "default" };
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: null,
});
const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

function setup(sessionId: string): AcpSessionRuntime.AcpSessionRuntimeStartResult {
  return {
    sessionId,
    initializeResult: {
      protocolVersion: 2,
      agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
    },
    sessionSetupResult: { sessionId },
    modelConfigId: undefined,
  };
}

const open = Effect.fnUntraced(function* (options?: {
  readonly refusePrompt?: () => boolean;
  readonly onLoad?: (sessionId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onSetMode?: () => Effect.Effect<void, EffectAcpErrors.AcpError>;
}) {
  let permission!: Permission;
  let update!: Update;
  const offers: ProviderContinuationRequest[] = [];
  const service: Service = {
    handleRequestPermission: (handler) =>
      Effect.sync(() => {
        permission = handler;
      }),
    handleSessionUpdate: (handler) =>
      Effect.sync(() => {
        update = handler;
      }),
    handleElicitation: () => Effect.void,
    handleElicitationComplete: () => Effect.void,
    handleMcpConnect: () => Effect.void,
    handleMcpMessage: () => Effect.void,
    handleMcpDisconnect: () => Effect.void,
    handleMcpNotification: () => Effect.void,
    handleReadTextFile: () => Effect.void,
    handleWriteTextFile: () => Effect.void,
    handleCreateTerminal: () => Effect.void,
    handleTerminalOutput: () => Effect.void,
    handleTerminalWaitForExit: () => Effect.void,
    handleTerminalKill: () => Effect.void,
    handleTerminalRelease: () => Effect.void,
    handleExtRequest: () => Effect.void,
    handleExtNotification: () => Effect.void,
    handleUnknownExtRequest: () => Effect.void,
    handleUnknownExtNotification: () => Effect.void,
    initialize: () => Effect.succeed(setup("sess-a").initializeResult),
    start: () => Effect.succeed(setup("sess-a")),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getConfigOptions: Effect.succeed([]),
    getModeState: Effect.undefined,
    configOptionChanges: Stream.empty,
    loadSession: (sid) => (options?.onLoad?.(sid) ?? Effect.void).pipe(Effect.as(setup(sid))),
    resumeSession: (sid) => Effect.succeed(setup(sid)),
    forkSession: (sid) => Effect.succeed(setup(sid + "-fork")),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: () => Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.succeed({ providers: [] }),
    setProvider: () => Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
    cancel: Effect.void,
    setMode: () => (options?.onSetMode?.() ?? Effect.void).pipe(Effect.as({})),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
    setModel: () => Effect.void,
    request: () => Effect.succeed({}),
    notify: () => Effect.void,
  };
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    continuationRequests: {
      offer: (offer) =>
        Effect.sync(() => {
          offers.push(offer);
        }),
    },
    flavor: {
      driver: ProviderDriverKind.make("acp-test"),
      capabilities: AcpProviderCapabilitiesV2,
      followAgentWorkState: true,
      rewriteUserText: (text) =>
        options?.refusePrompt?.()
          ? Effect.die("Fixture prompt preparation refused")
          : Effect.succeed(text),
      makeRuntime: () => Effect.succeed(service),
    },
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("route-acp"),
    modelSelection,
    runtimePolicy,
  });
  const thread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const turnInput = (providerThread: OrchestrationV2ProviderThread, ordinal: number) =>
    makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal });
  const settle = (sessionId: string) =>
    update({
      sessionId,
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "init" } },
    }).pipe(
      Effect.andThen(
        update({
          sessionId,
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        }),
      ),
      Effect.andThen(
        runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      ),
    );
  yield* runtime.startTurn(turnInput(thread, 1));
  yield* settle("sess-a");
  const otherThread: OrchestrationV2ProviderThread = {
    ...thread,
    id: ProviderThreadId.make("route-other-provider-thread"),
    nativeThreadRef: { ...thread.nativeThreadRef!, nativeId: "sess-b" },
  };
  const requestApproval = (sessionId: string) =>
    permission(
      {
        sessionId,
        toolCall: { toolCallId: "fixture-approval", kind: "edit", title: "Fixture approval" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
        ],
      },
      { requestId: "route-permission", method: "session/request_permission" },
    );
  return { runtime, thread, otherThread, turnInput, settle, offers, requestApproval };
});

it.effect("retains an established session's wake route after another session runs", () =>
  Effect.gen(function* () {
    const fixture = yield* open();
    yield* fixture.runtime.startTurn(fixture.turnInput(fixture.otherThread, 2));
    yield* fixture.settle("sess-b");
    yield* fixture.runtime.resumeThread({
      providerThread: fixture.thread,
      modelSelection,
      runtimePolicy,
    });

    const permission = yield* fixture
      .requestApproval("sess-a")
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const exit = permission.pollUnsafe();
    const outcome =
      exit === undefined ? "waiting" : Exit.isSuccess(exit) ? exit.value.outcome : "failed";
    const offered = fixture.offers.map((offer) => offer.providerThreadId);
    assert.deepEqual({ outcome, offered }, { outcome: "waiting", offered: [fixture.thread.id] });
    yield* Fiber.interrupt(permission);
  }).pipe(Effect.provide(layer)),
);

it.effect("cancels a detached request when the session's first turn failed before attachment", () =>
  Effect.gen(function* () {
    let refusePrompt = false;
    const fixture = yield* open({ refusePrompt: () => refusePrompt });
    refusePrompt = true;
    const attempt = yield* Effect.exit(
      fixture.runtime.startTurn(fixture.turnInput(fixture.otherThread, 2)),
    );
    assert.ok(Exit.isFailure(attempt));

    const permission = yield* fixture
      .requestApproval("sess-b")
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const exit = permission.pollUnsafe();
    const outcome =
      exit === undefined ? "waiting" : Exit.isSuccess(exit) ? exit.value.outcome : "failed";
    const offered = fixture.offers.map((offer) => offer.providerThreadId);
    assert.deepEqual({ outcome, offered }, { outcome: { outcome: "cancelled" }, offered: [] });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "records a provisional wake route for a fresh fork and removes provisional routes on failed activation (case 4)",
  () =>
    Effect.gen(function* () {
      let failLoadSession: string | null = null;
      const fixture = yield* open({
        onLoad: (sid) =>
          failLoadSession === sid
            ? Effect.fail(EffectAcpErrors.AcpRequestError.internalError("load failed"))
            : Effect.void,
      });

      // 1. Fresh fork of an inactive source (sess-a while sess-b ran last) gets a provisional route.
      const forkThreadId = ThreadId.make("route-fork-thread");
      yield* fixture.runtime.startTurn(fixture.turnInput(fixture.otherThread, 2));
      yield* fixture.settle("sess-b");
      const forked = yield* fixture.runtime.forkThread!({
        sourceProviderThread: fixture.thread,
        targetThreadId: forkThreadId,
      });
      const forkSessionId = forked.nativeThreadRef?.nativeId;
      assert.equal(forkSessionId, "sess-a-fork");
      if (typeof forkSessionId !== "string") return yield* Effect.die("Expected forked session id");

      const forkPermission = yield* fixture
        .requestApproval(forkSessionId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.equal(forkPermission.pollUnsafe(), undefined);
      assert.deepEqual(
        fixture.offers.map((offer) => ({
          threadId: offer.threadId,
          providerThreadId: offer.providerThreadId,
        })),
        [{ threadId: forkThreadId, providerThreadId: forked.id }],
      );

      yield* fixture.runtime.startTurn(
        makeTurnInput({
          threadId: forkThreadId,
          providerThread: forked,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 3,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
        }),
      );
      const pendingEvent = Option.getOrThrow(
        yield* fixture.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      assert.equal(pendingEvent.type, "runtime_request.updated");
      assert.equal(pendingEvent.threadId, forkThreadId);
      yield* Fiber.interrupt(forkPermission);
      yield* fixture.settle(forkSessionId);

      // 2. Failed resumeThread activation must never leave a provisional route behind.
      const failedThreadId = ThreadId.make("route-failed-thread");
      const failedProviderThread: OrchestrationV2ProviderThread = {
        ...fixture.thread,
        id: ProviderThreadId.make("route-failed-provider-thread"),
        appThreadId: failedThreadId,
        nativeThreadRef: { ...fixture.thread.nativeThreadRef!, nativeId: "sess-fail" },
      };
      failLoadSession = "sess-fail";
      const failedExit = yield* Effect.exit(
        fixture.runtime.resumeThread({
          providerThread: failedProviderThread,
          modelSelection,
          runtimePolicy,
        }),
      );
      failLoadSession = null;
      assert.ok(Exit.isFailure(failedExit));

      const offersBeforeFailedProbe = fixture.offers.length;
      const failedProbe = yield* fixture
        .requestApproval("sess-fail")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const failedProbeExit = failedProbe.pollUnsafe();
      assert.deepEqual(
        {
          outcome:
            failedProbeExit === undefined
              ? "waiting"
              : Exit.isSuccess(failedProbeExit)
                ? failedProbeExit.value.outcome
                : "failed",
          newOffers: fixture.offers.length - offersBeforeFailedProbe,
        },
        { outcome: { outcome: "cancelled" }, newOffers: 0 },
      );

      // 3. Successful resumeThread for a never-turned session records a provisional route on its own thread.
      const resumedThreadId = ThreadId.make("route-resumed-thread");
      const resumedProviderThread: OrchestrationV2ProviderThread = {
        ...fixture.thread,
        id: ProviderThreadId.make("route-resumed-provider-thread"),
        appThreadId: resumedThreadId,
        nativeThreadRef: { ...fixture.thread.nativeThreadRef!, nativeId: "sess-resumed" },
      };
      yield* fixture.runtime.resumeThread({
        providerThread: resumedProviderThread,
        modelSelection,
        runtimePolicy,
      });
      const offersBeforeResumedProbe = fixture.offers.length;
      const resumedProbe = yield* fixture
        .requestApproval("sess-resumed")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.equal(resumedProbe.pollUnsafe(), undefined);
      assert.deepEqual(
        fixture.offers.slice(offersBeforeResumedProbe).map((offer) => ({
          threadId: offer.threadId,
          providerThreadId: offer.providerThreadId,
        })),
        [{ threadId: resumedThreadId, providerThreadId: resumedProviderThread.id }],
      );
      yield* Fiber.interrupt(resumedProbe);
    }).pipe(Effect.provide(layer)),
);
