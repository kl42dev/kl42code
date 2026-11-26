import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { T3_INSTRUCTION_DRIVERS } from "@t3tools/provider-core/server/orchestrationInstructions";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ProviderContinuationRequests,
  type ProviderContinuationRequest,
} from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderContinuationService from "../ProviderContinuationService.ts";
import * as ProviderSessionManager from "../ProviderSessionManager.ts";
import * as ThreadManagementService from "../ThreadManagementService.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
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
type Elicitation = Parameters<Service["handleElicitation"]>[0];
type Update = Parameters<Service["handleSessionUpdate"]>[0];

const ACP_TEST_DRIVER = T3_INSTRUCTION_DRIVERS.acpRegistry;
const instanceId = ProviderInstanceId.make("route-acp");
const threadId = ThreadId.make("route-thread");
const modelSelection = { instanceId, model: "default" };
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: null,
});
const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

function setup(
  sessionId: string,
  resumeOnly = false,
): AcpSessionRuntime.AcpSessionRuntimeStartResult {
  return {
    sessionId,
    initializeResult: {
      protocolVersion: 2,
      agentCapabilities: {
        loadSession: !resumeOnly,
        sessionCapabilities: { fork: {}, resume: {} },
      },
    },
    sessionSetupResult: { sessionId },
    modelConfigId: undefined,
  };
}

const open = Effect.fnUntraced(function* (options?: {
  readonly initialPolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly resumeOnly?: boolean;
  readonly refusePrompt?: () => boolean;
  readonly onLoad?: (sessionId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onFork?: (elicit: Elicitation) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onReadContext?: () => Effect.Effect<void>;
  readonly onSetMode?: (
    sessionId: string,
    permission: Permission,
    elicit: Elicitation,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onCommit?: () => void;
  readonly onOffer?: (offer: ProviderContinuationRequest) => Effect.Effect<void>;
  readonly onPrompt?: () => Effect.Effect<void>;
  readonly startReplacementId?: string;
  readonly wakesOnDetachedPermission?: boolean;
  readonly openInput?: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
}) {
  let permission!: Permission;
  let elicit!: Elicitation;
  let update!: Update;
  let activeSid = "sess-a";
  let starts = 0;
  let acknowledge!: NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>;
  const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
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
    handleElicitation: (handler) =>
      Effect.sync(() => {
        elicit = handler;
      }),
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
    initialize: () => Effect.succeed(setup("sess-a", options?.resumeOnly).initializeResult),
    start: () =>
      Effect.sync(() => {
        if (starts++ > 0 && options?.startReplacementId !== undefined) {
          activeSid = options.startReplacementId;
        }
        return setup(activeSid, options?.resumeOnly);
      }),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getConfigOptions: Effect.succeed([]),
    getModeState: Effect.undefined,
    configOptionChanges: Stream.empty,
    loadSession: (sid) =>
      (options?.onLoad?.(sid) ?? Effect.void).pipe(
        Effect.map(() => {
          activeSid = sid;
          return setup(sid, options?.resumeOnly);
        }),
      ),
    resumeSession: (sid) =>
      (options?.onLoad?.(sid) ?? Effect.void).pipe(
        Effect.map(() => {
          activeSid = sid;
          return setup(sid, options?.resumeOnly);
        }),
      ),
    forkSession: (sid) =>
      Effect.suspend(() => options?.onFork?.(elicit) ?? Effect.void).pipe(
        Effect.map(() => {
          activeSid = sid + "-fork";
          return setup(activeSid, options?.resumeOnly);
        }),
      ),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: () => Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.succeed({ providers: [] }),
    setProvider: () => Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    prompt: () =>
      Effect.suspend(() => options?.onPrompt?.() ?? Effect.void).pipe(
        Effect.as({ stopReason: "end_turn" as const }),
      ),
    cancel: Effect.void,
    setMode: () =>
      Effect.suspend(() => options?.onSetMode?.(activeSid, permission, elicit) ?? Effect.void).pipe(
        Effect.as({}),
      ),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
    setModel: () => Effect.void,
    request: () => Effect.succeed({}),
    notify: () => Effect.void,
  };
  const mcp = yield* McpProviderSessions.McpProviderSessions;
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    continuationRequests: {
      offer: (offer) =>
        Effect.sync(() => {
          offers.push(offer);
        }).pipe(Effect.andThen(Effect.suspend(() => options?.onOffer?.(offer) ?? Effect.void))),
    },
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      followAgentWorkState: !options?.wakesOnDetachedPermission,
      ...(options?.wakesOnDetachedPermission === true ? { wakeOnDetachedRequest: true } : {}),
      ...(options?.onSetMode === undefined ? {} : { sessionModeForPolicy: () => "fixture-mode" }),
      enablePostSettleContinuation: () => {
        options?.onCommit?.();
        return options?.wakesOnDetachedPermission === true;
      },
      rewriteUserText: (text) =>
        options?.refusePrompt?.()
          ? Effect.die("Fixture prompt preparation refused")
          : Effect.succeed(text),
      makeRuntime: (runtimeInput) =>
        Effect.sync(() => {
          assert.ok(runtimeInput.onOutgoingResponse);
          acknowledge = runtimeInput.onOutgoingResponse;
          runtimeInputs.push(runtimeInput);
          return service;
        }),
    },
  }).pipe(
    Effect.provideService(McpProviderSessions.McpProviderSessions, {
      ...mcp,
      read: (id, readerInstanceId) =>
        Effect.suspend(() => options?.onReadContext?.() ?? Effect.void).pipe(
          Effect.andThen(mcp.read(id, readerInstanceId)),
        ),
    }),
  );
  const initialPolicy = options?.initialPolicy ?? runtimePolicy;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("route-acp"),
    modelSelection,
    runtimePolicy: initialPolicy,
    ...options?.openInput,
  });
  const thread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy: initialPolicy,
  });
  const turnInput = (
    providerThread: OrchestrationV2ProviderThread,
    ordinal: number,
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = initialPolicy,
  ) =>
    makeTurnInput({
      threadId: providerThread.appThreadId ?? threadId,
      providerThread,
      instanceId,
      runtimePolicy: policy,
      now,
      ordinal,
    });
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
  if (options?.wakesOnDetachedPermission !== true) {
    yield* runtime.startTurn(turnInput(thread, 1));
    yield* settle("sess-a");
  }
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
  const askMcpForm = (
    key: string,
    requestedSchema: Extract<
      EffectAcpSchema.CreateElicitationRequest,
      { readonly mode: "form" }
    >["requestedSchema"] = { type: "object", properties: {} },
  ) =>
    elicit(
      {
        mode: "form",
        requestId: `route-mcp-${key}`,
        message: "Approve MCP tool?",
        requestedSchema,
        _meta: { codex_approval_kind: "mcp_tool_call" },
      },
      { requestId: key, method: "elicitation/create" },
    );
  return {
    runtime,
    thread,
    otherThread,
    turnInput,
    settle,
    offers,
    runtimeInputs,
    requestApproval,
    askMcpForm,
    update,
    acknowledge,
  };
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
      if (pendingEvent.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected runtime_request.updated");
      }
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

it.effect(
  "admits a same-owner request after reload reply to an accepted continuation while cancelling before reload reply (case 1)",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let holdPostLoadRead = false;
      const hold = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const fixture = yield* open({
        onLoad: (sid) =>
          sid === "sess-a"
            ? Effect.sync(() => {
                holdPostLoadRead = true;
              })
            : Effect.void,
        onReadContext: () => {
          if (!holdPostLoadRead) return Effect.void;
          holdPostLoadRead = false;
          return hold;
        },
      });

      // 1. After reload reply: native loadSession has returned and adapter is in post-load readMcpContext.
      yield* fixture.update({
        sessionId: "sess-a",
        update: { sessionUpdate: "state_update", state: "running" },
      });
      assert.equal(fixture.offers.length, 1);
      const accepted = yield* fixture.offers[0]!.dispatchIfCurrent!(Effect.void);
      assert.ok(Option.isSome(accepted));

      yield* fixture.runtime.resumeThread({
        providerThread: fixture.otherThread,
        modelSelection,
        runtimePolicy,
      });
      const wakeFiber = yield* fixture.runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread: fixture.thread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);

      const permission = yield* fixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(wakeFiber);

      const observed = yield* Effect.raceFirst(
        Fiber.join(permission).pipe(Effect.map(({ outcome }) => ({ outcome }))),
        fixture.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
          Effect.map((event) => ({ event })),
        ),
      );
      assert.ok("event" in observed, "request after reload reply must attach to accepted wake");
      if (!("event" in observed)) return yield* Effect.die("Expected pending approval card");
      const event = Option.getOrThrow(observed.event);
      assert.equal(event.type, "runtime_request.updated");
      if (event.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected runtime_request.updated");
      }
      assert.equal(event.threadId, threadId);

      const respond = yield* fixture.runtime
        .respondToRuntimeRequest({
          requestId: event.runtimeRequest.id,
          decision: "accept",
        })
        .pipe(Effect.forkScoped);
      const reply = yield* Fiber.join(permission);
      assert.deepEqual(reply.outcome, { outcome: "selected", optionId: "allow-once" });
      yield* fixture.acknowledge("route-permission");
      yield* Fiber.join(respond);
      assert.equal(fixture.offers.length, 1);
      yield* fixture.settle("sess-a");

      // 2. Before reload reply: a request arriving while native loadSession is still in flight cancels cleanly.
      const beforeEntered = yield* Deferred.make<void>();
      const beforeRelease = yield* Deferred.make<void>();
      const fixture2 = yield* open({
        onLoad: (sid) =>
          sid === "sess-a"
            ? Deferred.succeed(beforeEntered, undefined).pipe(
                Effect.andThen(Deferred.await(beforeRelease)),
              )
            : Effect.void,
      });
      yield* fixture2.update({
        sessionId: "sess-a",
        update: { sessionUpdate: "state_update", state: "running" },
      });
      assert.equal(fixture2.offers.length, 1);
      assert.ok(Option.isSome(yield* fixture2.offers[0]!.dispatchIfCurrent!(Effect.void)));
      yield* fixture2.runtime.resumeThread({
        providerThread: fixture2.otherThread,
        modelSelection,
        runtimePolicy,
      });
      const beforeWake = yield* fixture2.runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread: fixture2.thread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(beforeEntered);
      const beforePerm = yield* fixture2.requestApproval("sess-a");
      assert.deepEqual(beforePerm.outcome, { outcome: "cancelled" });
      yield* Deferred.succeed(beforeRelease, undefined);
      yield* Fiber.join(beforeWake);
      yield* fixture2.settle("sess-a");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "cancels reverse approvals during native configuration before provisional route publication (P1-2)",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<Effect.Success<ReturnType<Permission>>>();
      const fixture = yield* open({
        wakesOnDetachedPermission: true,
        onSetMode: (sid, permission) =>
          sid !== "sess-b"
            ? Effect.void
            : Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(
                  permission(
                    {
                      sessionId: sid,
                      toolCall: {
                        toolCallId: "mode-change",
                        kind: "edit",
                        title: "Fixture approval",
                      },
                      options: [
                        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
                        { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
                      ],
                    },
                    { requestId: "mode-change", method: "session/request_permission" },
                  ),
                ),
                Effect.tap((reply) => Deferred.succeed(answered, reply)),
                Effect.asVoid,
              ),
      });
      const activation = yield* fixture.runtime
        .resumeThread({
          providerThread: fixture.otherThread,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(entered);
      const reply = yield* Deferred.poll(answered);
      const observed = Option.isSome(reply) ? (yield* reply.value).outcome : "waiting";
      assert.deepEqual(
        { observed, offers: fixture.offers.length },
        { observed: { outcome: "cancelled" }, offers: 0 },
      );
      yield* Fiber.join(activation);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "does not publish a provisional route or wake before activation commits (P2-1 bullet 1)",
  () =>
    Effect.gen(function* () {
      // 1. Pre-load readMcpContext pause before loadSession starts.
      const beforeLoadEntered = yield* Deferred.make<void>();
      const beforeLoadRelease = yield* Deferred.make<void>();
      let pauseBeforeLoad = false;
      const fixture1 = yield* open({
        onReadContext: () => {
          if (!pauseBeforeLoad) return Effect.void;
          pauseBeforeLoad = false;
          return Deferred.succeed(beforeLoadEntered, undefined).pipe(
            Effect.andThen(Deferred.await(beforeLoadRelease)),
          );
        },
      });
      pauseBeforeLoad = true;
      const act1 = yield* fixture1.runtime
        .resumeThread({
          providerThread: fixture1.otherThread,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(beforeLoadEntered);
      const preLoadReq = yield* fixture1
        .requestApproval("sess-b")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const preLoadExit = preLoadReq.pollUnsafe();
      yield* Fiber.interrupt(act1);
      assert.deepEqual(
        {
          outcome:
            preLoadExit === undefined
              ? "waiting"
              : Exit.isSuccess(preLoadExit)
                ? preLoadExit.value.outcome
                : "error",
          offers: fixture1.offers.length,
        },
        { outcome: { outcome: "cancelled" }, offers: 0 },
      );

      // 2. Post-load readMcpContext pause with no accepted wake.
      const afterLoadEntered = yield* Deferred.make<void>();
      const afterLoadRelease = yield* Deferred.make<void>();
      let pauseAfterLoad = false;
      const fixture2 = yield* open({
        onLoad: (sid) =>
          Effect.sync(() => {
            pauseAfterLoad = sid === "sess-b";
          }),
        onReadContext: () => {
          if (!pauseAfterLoad) return Effect.void;
          pauseAfterLoad = false;
          return Deferred.succeed(afterLoadEntered, undefined).pipe(
            Effect.andThen(Deferred.await(afterLoadRelease)),
          );
        },
      });
      const act2 = yield* fixture2.runtime
        .resumeThread({
          providerThread: fixture2.otherThread,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(afterLoadEntered);
      const postLoadReq = yield* fixture2
        .requestApproval("sess-b")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const postLoadExit = postLoadReq.pollUnsafe();
      yield* Fiber.interrupt(act2);
      assert.deepEqual(
        {
          outcome:
            postLoadExit === undefined
              ? "waiting"
              : Exit.isSuccess(postLoadExit)
                ? postLoadExit.value.outcome
                : "error",
          offers: fixture2.offers.length,
        },
        { outcome: { outcome: "cancelled" }, offers: 0 },
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["resume", "snapshot", "fork"] as const)(
  "does not publish a provisional route after an interrupt at %s commit (P2-1 bullet 3)",
  (operation) =>
    Effect.gen(function* () {
      let activation: Fiber.Fiber<unknown, unknown> | undefined;
      const fixture = yield* open({
        onCommit: () => activation?.interruptUnsafe(),
      });
      const targetThreadId = ThreadId.make("route-commit-interrupt-fork");
      activation = yield* (
        operation === "resume"
          ? fixture.runtime.resumeThread({
              providerThread: fixture.otherThread,
              modelSelection,
              runtimePolicy,
            })
          : operation === "snapshot"
            ? fixture.runtime.readThreadSnapshot!({ providerThread: fixture.otherThread })
            : fixture.runtime.forkThread!({
                sourceProviderThread: fixture.thread,
                targetThreadId,
                runtimePolicy,
              })
      ).pipe(Effect.forkScoped);
      const exit = yield* Fiber.await(activation);
      assert.ok(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause));
      const targetSid = operation === "fork" ? "sess-a-fork" : "sess-b";
      const permission = yield* fixture
        .requestApproval(targetSid)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const poll = permission.pollUnsafe();
      assert.deepEqual(
        {
          outcome:
            poll === undefined ? "waiting" : Exit.isSuccess(poll) ? poll.value.outcome : "error",
          offers: fixture.offers.length,
        },
        { outcome: { outcome: "cancelled" }, offers: 0 },
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "cancels id-less MCP approval forms with no live attached turn instead of inferring wake policy (P1-1, P2-2)",
  () =>
    Effect.gen(function* () {
      const fullPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      });

      // 1. P1-1: During a fork while the old root has a dispatched full-access wake, cancel.
      const forkReply = yield* Deferred.make<EffectAcpSchema.CreateElicitationResponse>();
      const fixture1 = yield* open({
        initialPolicy: fullPolicy,
        onFork: (elicit) =>
          elicit(
            {
              mode: "form",
              requestId: "route-fork-idless",
              message: "Approve MCP tool?",
              requestedSchema: { type: "object", properties: {} },
              _meta: { codex_approval_kind: "mcp_tool_call" },
            },
            { requestId: "during-fork", method: "elicitation/create" },
          ).pipe(
            Effect.tap((reply) => Deferred.succeed(forkReply, reply)),
            Effect.asVoid,
          ),
      });
      yield* fixture1.update({
        sessionId: "sess-a",
        update: { sessionUpdate: "state_update", state: "running" },
      });
      assert.ok(Option.isSome(yield* fixture1.offers[0]!.dispatchIfCurrent!(Effect.void)));
      yield* fixture1.runtime.forkThread!({
        sourceProviderThread: fixture1.thread,
        targetThreadId: ThreadId.make("route-fork-p1-1"),
        runtimePolicy,
      });
      assert.deepEqual(yield* Deferred.await(forkReply), { action: "cancel" });

      // 2. P1-1: Offered-only wake with no active turn also cancels.
      const fixture2 = yield* open({ initialPolicy: fullPolicy });
      yield* fixture2.update({
        sessionId: "sess-a",
        update: { sessionUpdate: "state_update", state: "running" },
      });
      assert.deepEqual(yield* fixture2.askMcpForm("offered-only"), { action: "cancel" });

      // 3. P2-2: Detached approval-required wake cancels instead of parking and landing on sess-b.
      const fixture3 = yield* open();
      yield* fixture3.update({
        sessionId: "sess-a",
        update: { sessionUpdate: "state_update", state: "running" },
      });
      assert.ok(Option.isSome(yield* fixture3.offers[0]!.dispatchIfCurrent!(Effect.void)));
      const detachedForm = yield* fixture3
        .askMcpForm("detached-ask")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const detachedPoll = detachedForm.pollUnsafe();
      assert.ok(detachedPoll !== undefined && Exit.isSuccess(detachedPoll));
      assert.deepEqual(detachedPoll.value, { action: "cancel" });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "ignores historical roots from a replaced runtime when checking sole live owner of an id-less MCP form (P3-1)",
  () =>
    Effect.gen(function* () {
      const fullPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      });
      const fixture = yield* open({ initialPolicy: fullPolicy, startReplacementId: "sess-c" });
      const replacement = yield* fixture.runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: fullPolicy,
        forceNewNativeThread: true,
        existingProviderThread: fixture.thread,
      });
      assert.equal(replacement.nativeThreadRef?.nativeId, "sess-c");
      yield* fixture.runtime.startTurn(fixture.turnInput(replacement, 2, fullPolicy));
      const request = yield* fixture
        .askMcpForm("replacement-only")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const observed = yield* Effect.raceFirst(
        Fiber.join(request),
        fixture.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
          ),
          Stream.runHead,
          Effect.as("card" as const),
        ),
      );
      assert.deepEqual(observed, { action: "accept", content: {} });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "maps Decline to native decline on every recognized MCP approval form while keeping typed field validation (P2-3)",
  () =>
    Effect.gen(function* () {
      const fullPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      });
      const fixture = yield* open({ initialPolicy: fullPolicy });
      yield* fixture.runtime.startTurn(fixture.turnInput(fixture.otherThread, 2, runtimePolicy));
      yield* fixture.settle("sess-b");
      yield* fixture.runtime.startTurn(fixture.turnInput(fixture.thread, 3, fullPolicy));

      const submitForm = (
        key: string,
        schema: Extract<
          EffectAcpSchema.CreateElicitationRequest,
          { readonly mode: "form" }
        >["requestedSchema"],
        answers: Record<string, string | ReadonlyArray<string>>,
      ) =>
        Effect.gen(function* () {
          const cardFiber = yield* fixture.runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "user_input_request" &&
                event.turnItem.status === "waiting",
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const reqFiber = yield* fixture
            .askMcpForm(key, schema)
            .pipe(Effect.forkScoped({ startImmediately: true }));
          const event = Option.getOrThrow(yield* Fiber.join(cardFiber));
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
            return yield* Effect.die("Expected user_input_request turn item");
          }
          const respFiber = yield* fixture.runtime
            .respondToRuntimeRequest({ requestId: event.turnItem.requestId, answers })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          const reply = yield* Fiber.join(reqFiber);
          yield* fixture.acknowledge(key);
          yield* Fiber.join(respFiber);
          return { card: event.turnItem, reply };
        });

      // 1. Populated approval form with Approve/Decline choice: Decline maps to native decline.
      const decisionSchema = {
        type: "object" as const,
        properties: {
          decision: {
            type: "string" as const,
            enum: ["Approve", "Decline"],
            title: "Approve the MCP call?",
          },
        },
        required: ["decision"],
      };
      const populatedDecline = yield* submitForm("p2-3-populated-decline", decisionSchema, {
        decision: "Decline",
      });
      assert.deepEqual(populatedDecline.reply, { action: "decline" });
      const populatedApprove = yield* submitForm("p2-3-populated-approve", decisionSchema, {
        decision: "Approve",
      });
      assert.deepEqual(populatedApprove.reply, {
        action: "accept",
        content: { decision: "Approve" },
      });

      // 2. Populated approval form with typed fields and no Decline enum: offers explicit decline
      //    distinct from the requested fields and preserves typed validation on accept.
      const typedSchema = {
        type: "object" as const,
        properties: {
          active: { type: "boolean" as const },
          level: { type: "integer" as const },
        },
        required: ["active", "level"],
      };
      const typedAccept = yield* submitForm("p2-3-typed-accept", typedSchema, {
        active: "true",
        level: "3",
      });
      assert.deepEqual(typedAccept.reply, {
        action: "accept",
        content: { active: true, level: 3 },
      });
      const declineQuestion = typedAccept.card.questions.find((q) =>
        q.options.some((opt) => opt.value === "decline"),
      );
      assert.ok(declineQuestion !== undefined, "populated approval form must expose Decline");
      if (declineQuestion === undefined) return yield* Effect.die("Missing decline question");
      const typedDecline = yield* submitForm("p2-3-typed-decline", typedSchema, {
        [declineQuestion.id]: "decline",
      });
      assert.deepEqual(typedDecline.reply, { action: "decline" });

      // 3. Empty schema rejects label aliases ("Approve" / "Decline") and accepts only declared values.
      const emptyAlias = yield* submitForm(
        "p2-3-empty-alias",
        { type: "object", properties: {} },
        { decision: "Approve" },
      );
      assert.deepEqual(emptyAlias.reply, { action: "cancel" });
    }).pipe(Effect.provide(layer)),
);

it.effect.each([false, true] as const)(
  "cancels parked requests when a post-reply wake activation is interrupted or its offer is cleared (P2-1 bullet 2, resumeOnly=%s)",
  (resumeOnly) =>
    Effect.gen(function* () {
      const afterReplyEntered = yield* Deferred.make<void>();
      const afterReplyRelease = yield* Deferred.make<void>();
      let waitAfterReply = false;
      const fixture = yield* open({
        resumeOnly,
        onLoad: (sid) =>
          Effect.sync(() => {
            waitAfterReply = sid === "sess-a";
          }),
        onReadContext: () => {
          if (!waitAfterReply) return Effect.void;
          waitAfterReply = false;
          return Deferred.succeed(afterReplyEntered, undefined).pipe(
            Effect.andThen(Deferred.await(afterReplyRelease)),
          );
        },
      });
      yield* fixture.update({
        sessionId: "sess-a",
        update: { sessionUpdate: "state_update", state: "running" },
      });
      const offer = fixture.offers[0]!;
      assert.ok(Option.isSome(yield* offer.dispatchIfCurrent!(Effect.void)));
      yield* fixture.runtime.resumeThread({
        providerThread: fixture.otherThread,
        modelSelection,
        runtimePolicy,
      });
      const wake = yield* fixture.runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread: fixture.thread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(afterReplyEntered);
      const parked = yield* fixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.equal(parked.pollUnsafe(), undefined);

      yield* Fiber.interrupt(wake);
      yield* offer.clearIfCurrent!();
      const poll = parked.pollUnsafe();
      assert.ok(poll !== undefined && Exit.isSuccess(poll));
      assert.deepEqual(poll.value.outcome, { outcome: "cancelled" });

      // Also verify clearing an ordinary detached offer resolves its parked waiter with cancel.
      const fixture2 = yield* open({ resumeOnly });
      const detached = yield* fixture2
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.equal(fixture2.offers.length, 1);
      assert.equal(detached.pollUnsafe(), undefined);
      yield* fixture2.offers[0]!.clearIfCurrent!();
      const detachedReply = yield* Fiber.join(detached);
      assert.deepEqual(detachedReply.outcome, { outcome: "cancelled" });
      assert.equal(yield* fixture2.runtime.hasPendingBackgroundWork!, false);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps fork transition active until destination commits and cleans up on interruption (R6 P1-1)",
  () =>
    Effect.gen(function* () {
      const fullPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      });
      const beforeCommitEntered = yield* Deferred.make<void>();
      const beforeCommitRelease = yield* Deferred.make<void>();
      let atForkCommit = false;
      const fixture = yield* open({
        initialPolicy: fullPolicy,
        onFork: () =>
          Effect.sync(() => {
            atForkCommit = true;
          }),
        onReadContext: () => {
          if (!atForkCommit) return Effect.void;
          atForkCommit = false;
          return Deferred.succeed(beforeCommitEntered, undefined).pipe(
            Effect.andThen(Deferred.await(beforeCommitRelease)),
          );
        },
      });
      yield* fixture.runtime.startTurn(fixture.turnInput(fixture.thread, 2, fullPolicy));
      const fork = yield* fixture.runtime
        .forkThread({
          sourceProviderThread: fixture.thread,
          targetThreadId: ThreadId.make("r6-p1-1-fork-target"),
          runtimePolicy,
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(beforeCommitEntered);

      const waitingCard = fixture.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_input_request" &&
            event.turnItem.status === "waiting",
        ),
        Stream.runHead,
      );
      const request = yield* fixture
        .askMcpForm("r6-p1-1-fork-before-commit")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const observed = yield* Effect.raceFirst(
        Fiber.join(request).pipe(Effect.map((reply) => ({ reply }))),
        waitingCard.pipe(Effect.map((card) => ({ card: Option.getOrThrow(card) }))),
      );
      assert.ok(
        "card" in observed,
        "id-less approval during fork commit must ask on attached turn",
      );
      if ("card" in observed && observed.card.type === "turn_item.updated") {
        assert.equal(observed.card.turnItem.threadId, threadId);
      }

      // Interrupting the fork before commit clears the transition marker so A regains sole ownership.
      yield* Fiber.interrupt(fork);
      yield* Fiber.interrupt(request);
      const afterInterrupt = yield* fixture
        .askMcpForm("r6-p1-1-after-interrupt")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.deepEqual(yield* Fiber.join(afterInterrupt), { action: "accept", content: {} });
      yield* fixture.acknowledge("r6-p1-1-after-interrupt");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "cancels reverse approval during blocking native configuration on an established route while retaining the route (R6 P1-2)",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<EffectAcpSchema.RequestPermissionResponse>();
      let arm = false;
      const fixture = yield* open({
        onSetMode: (sid, ask) =>
          !arm || sid !== "sess-a"
            ? Effect.void
            : Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(
                  ask(
                    {
                      sessionId: sid,
                      toolCall: {
                        toolCallId: "r6-p1-2-mode",
                        kind: "edit",
                        title: "Mode approval",
                      },
                      options: [
                        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
                        { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
                      ],
                    },
                    { requestId: "r6-p1-2-mode", method: "session/request_permission" },
                  ),
                ),
                Effect.tap((reply) => Deferred.succeed(answered, reply)),
                Effect.asVoid,
              ),
      });
      yield* fixture.runtime.resumeThread({
        providerThread: fixture.otherThread,
        modelSelection,
        runtimePolicy,
      });
      arm = true;
      const activation = yield* fixture.runtime
        .resumeThread({
          providerThread: fixture.thread,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(entered);
      const replyOption = yield* Deferred.poll(answered);
      assert.ok(
        Option.isSome(replyOption),
        "reverse approval during native configuration must cancel instead of waiting on permit",
      );
      if (Option.isSome(replyOption)) {
        assert.deepEqual((yield* replyOption.value).outcome, { outcome: "cancelled" });
      }
      assert.equal(fixture.offers.length, 0);
      yield* Fiber.join(activation);

      // The established route for sess-a is retained after resume finishes.
      const detached = yield* fixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.equal(fixture.offers.length, 1);
      assert.equal(fixture.offers[0]?.threadId, threadId);
      yield* fixture.offers[0]!.clearIfCurrent!();
      assert.deepEqual((yield* Fiber.join(detached)).outcome, { outcome: "cancelled" });
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps a parked approval for A when native activation for B fails (R6 P2-1)", () =>
  Effect.gen(function* () {
    const fixture = yield* open({
      onLoad: (sid) =>
        sid === "sess-b"
          ? Effect.fail(EffectAcpErrors.AcpRequestError.invalidParams("Fixture B load failed"))
          : Effect.void,
    });
    yield* fixture.update({
      sessionId: "sess-a",
      update: { sessionUpdate: "state_update", state: "running" },
    });
    assert.equal(fixture.offers.length, 1);
    assert.ok(Option.isSome(yield* fixture.offers[0]!.dispatchIfCurrent!(Effect.void)));

    const parked = yield* fixture
      .requestApproval("sess-a")
      .pipe(Effect.forkScoped({ startImmediately: true }));
    assert.equal(parked.pollUnsafe(), undefined);

    const failed = yield* Effect.exit(
      fixture.runtime.resumeThread({
        providerThread: fixture.otherThread,
        modelSelection,
        runtimePolicy,
      }),
    );
    assert.ok(Exit.isFailure(failed));

    yield* fixture.runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread: fixture.thread,
        instanceId,
        runtimePolicy,
        now,
        ordinal: 2,
        messageCreatedBy: "agent",
        messageCreationSource: "provider",
      }),
    );
    const pendingApproval = fixture.runtime.events.pipe(
      Stream.filter(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      ),
      Stream.runHead,
    );
    const observed = yield* Effect.raceFirst(
      Fiber.join(parked).pipe(Effect.map((reply) => ({ reply }))),
      pendingApproval.pipe(Effect.map((card) => ({ card: Option.getOrThrow(card) }))),
    );
    assert.ok(
      "card" in observed,
      "unrelated B activation failure must not cancel A's parked approval",
    );
    if ("card" in observed && observed.card.type === "runtime_request.updated") {
      assert.equal(observed.card.threadId, threadId);
      const response = yield* fixture.runtime
        .respondToRuntimeRequest({
          requestId: observed.card.runtimeRequest.id,
          decision: "decline",
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.deepEqual((yield* Fiber.join(parked)).outcome, {
        outcome: "selected",
        optionId: "reject-once",
      });
      yield* fixture.acknowledge("route-permission");
      yield* Fiber.join(response);
    }
    assert.equal(fixture.offers.length, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "cancels matching wake and releases parked request when turn start is interrupted during masked commit while keeping committed session (R6 P2-2 bullet 1)",
  () =>
    Effect.gen(function* () {
      const afterReplyEntered = yield* Deferred.make<void>();
      const afterReplyRelease = yield* Deferred.make<void>();
      let parkAfterReply = false;
      const loads: string[] = [];
      let wake: Fiber.Fiber<unknown, unknown> | undefined;
      const fixture = yield* open({
        onLoad: (sid) =>
          Effect.sync(() => {
            loads.push(sid);
            parkAfterReply = sid === "sess-a";
          }),
        onReadContext: () => {
          if (!parkAfterReply) return Effect.void;
          parkAfterReply = false;
          return Deferred.succeed(afterReplyEntered, undefined).pipe(
            Effect.andThen(Deferred.await(afterReplyRelease)),
          );
        },
        onCommit: () => wake?.interruptUnsafe(),
      });
      yield* fixture.update({
        sessionId: "sess-a",
        update: { sessionUpdate: "state_update", state: "running" },
      });
      assert.equal(fixture.offers.length, 1);
      assert.ok(Option.isSome(yield* fixture.offers[0]!.dispatchIfCurrent!(Effect.void)));
      yield* fixture.runtime.resumeThread({
        providerThread: fixture.otherThread,
        modelSelection,
        runtimePolicy,
      });

      wake = yield* fixture.runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread: fixture.thread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
          }),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(afterReplyEntered);
      const parked = yield* fixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.equal(parked.pollUnsafe(), undefined);

      yield* Deferred.succeed(afterReplyRelease, undefined);
      const interrupted = yield* Fiber.await(wake);
      assert.ok(Exit.isFailure(interrupted) && Cause.hasInterrupts(interrupted.cause));

      assert.deepEqual((yield* fixture.requestApproval("unmatched")).outcome, {
        outcome: "cancelled",
      });
      const result = parked.pollUnsafe();
      assert.ok(result !== undefined && Exit.isSuccess(result));
      assert.deepEqual(result.value.outcome, { outcome: "cancelled" });
      assert.ok(Option.isNone(yield* fixture.offers[0]!.dispatchIfCurrent!(Effect.void)));

      // The committed activation of sess-a stays active (no second load needed for snapshot).
      const loadsBeforeSnapshot = loads.length;
      yield* fixture.runtime.readThreadSnapshot({ providerThread: fixture.thread });
      assert.equal(loads.length, loadsBeforeSnapshot);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "cancels request when the worker clears the offer before admission takes turnAttached (R6 P2-2 bullet 2)",
  () =>
    Effect.gen(function* () {
      const offerEntered = yield* Deferred.make<void>();
      const offerRelease = yield* Deferred.make<void>();
      const fixture = yield* open({
        onOffer: () =>
          Deferred.succeed(offerEntered, undefined).pipe(
            Effect.andThen(Deferred.await(offerRelease)),
          ),
      });
      const request = yield* fixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(offerEntered);
      assert.equal(fixture.offers.length, 1);
      yield* fixture.offers[0]!.clearIfCurrent!();
      yield* Deferred.succeed(offerRelease, undefined);

      assert.deepEqual((yield* fixture.requestApproval("unmatched")).outcome, {
        outcome: "cancelled",
      });
      const result = request.pollUnsafe();
      assert.ok(result !== undefined && Exit.isSuccess(result));
      assert.deepEqual(result.value.outcome, { outcome: "cancelled" });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "clears live routes on runtime restart after native transport termination while keeping historical records (R6 P3-2)",
  () =>
    Effect.gen(function* () {
      const fullPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      });
      const fixture = yield* open({ initialPolicy: fullPolicy });
      const onTermination = fixture.runtimeInputs[0]?.onTermination;
      assert.ok(onTermination !== undefined);
      yield* onTermination(
        new EffectAcpErrors.AcpTransportError({
          detail: "Fixture runtime terminated",
          cause: "Fixture transport closed",
        }),
      );
      yield* fixture.runtime.startTurn(fixture.turnInput(fixture.otherThread, 2, fullPolicy));
      assert.equal(fixture.runtimeInputs.length, 2);

      const waitingCard = fixture.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_input_request" &&
            event.turnItem.status === "waiting",
        ),
        Stream.runHead,
      );
      const request = yield* fixture
        .askMcpForm("r6-p3-2-restart-only")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const observed = yield* Effect.raceFirst(
        Fiber.join(request).pipe(Effect.map((reply) => ({ reply }))),
        waitingCard.pipe(Effect.map((card) => ({ card: Option.getOrThrow(card) }))),
      );
      if ("reply" in observed) yield* fixture.acknowledge("r6-p3-2-restart-only");
      assert.deepEqual(observed, { reply: { action: "accept", content: {} } });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "cancels a request-scoped form arriving during blocking native configuration on same-root resume (R7 P1-1)",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<EffectAcpSchema.CreateElicitationResponse>();
      let armed = false;
      const fixture = yield* open({
        wakesOnDetachedPermission: true,
        onSetMode: (_sessionId, _permission, form) =>
          !armed
            ? Effect.void
            : Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(
                  form(
                    {
                      mode: "form",
                      requestId: "r7-p1-1-config",
                      message: "Choose a display label",
                      requestedSchema: {
                        type: "object",
                        properties: { label: { type: "string" } },
                      },
                    },
                    { requestId: "r7-p1-1-config-form", method: "elicitation/create" },
                  ),
                ),
                Effect.tap((reply) => Deferred.succeed(answered, reply)),
                Effect.asVoid,
              ),
      });
      yield* fixture.runtime.startTurn(fixture.turnInput(fixture.thread, 1));
      assert.ok(
        Option.isSome(
          yield* fixture.runtime.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        ),
      );
      const onTermination = fixture.runtimeInputs[0]?.onTermination;
      assert.ok(onTermination !== undefined);
      yield* onTermination(
        new EffectAcpErrors.AcpTransportError({
          detail: "Fixture connection ended",
          cause: undefined,
        }),
      );

      armed = true;
      const resume = yield* fixture.runtime
        .resumeThread({
          providerThread: fixture.thread,
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(entered);
      const replyOption = yield* Deferred.poll(answered);
      assert.ok(
        Option.isSome(replyOption),
        "request-scoped form during blocking native configuration must cancel instead of waiting",
      );
      if (Option.isSome(replyOption)) {
        assert.deepEqual(yield* replyOption.value, { action: "cancel" });
      }
      assert.equal(fixture.offers.length, 0);
      yield* Fiber.join(resume);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "releases a parked approval when Stop cancels its queued wake before provider start and guards stale hooks by generation (R7 P2-1)",
  () => {
    let fixture!: Effect.Success<ReturnType<typeof open>>;
    let openFixture:
      | ((
          openInput: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
        ) => Effect.Effect<
          ProviderAdapter.ProviderAdapterV2SessionRuntime,
          ProviderAdapter.ProviderAdapterV2Error,
          Scope.Scope
        >)
      | undefined;
    const adapter = {
      instanceId,
      driver: ACP_TEST_DRIVER,
      getCapabilities: () => Effect.succeed(AcpProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: (openInput) =>
        openFixture === undefined
          ? Effect.die("This replay keeps provider starts pending in the outbox")
          : openFixture(openInput),
    } as ProviderAdapter.ProviderAdapterV2["Service"];
    const server = ProviderReplayHarness.layerWithRegistry(
      { name: "acp-queued-wake-stop-r7" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        runEffectWorker: false,
        serverSettingsLayer: ServerSettings.layerTest({
          providerInstances: {
            [instanceId]: { driver: ACP_TEST_DRIVER, enabled: true },
          },
        }).pipe(Layer.orDie),
      },
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const testServices = yield* Layer.build(layer);
      const queue = yield* Queue.unbounded<ProviderContinuationRequest>();
      const dispatched = yield* Deferred.make<void>();
      const watchStarted = yield* Deferred.make<void>();
      let terminalWatchCount = 0;
      yield* Layer.build(
        ProviderContinuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              Layer.succeed(ProviderContinuationRequests, {
                offer: (request) => Queue.offer(queue, request).pipe(Effect.asVoid),
                take: Queue.take(queue),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                dispatch: orchestrator.dispatch,
                streamStoredEventsFrom: (input) => {
                  terminalWatchCount += 1;
                  return Stream.unwrap(
                    Deferred.succeed(watchStarted, undefined).pipe(
                      Effect.as(orchestrator.streamStoredEventsFrom(input)),
                    ),
                  );
                },
              }),
            ),
          ),
        ),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("r7-p2-1-create"),
        threadId,
        projectId: ProjectId.make("r7-p2-1-project"),
        title: "ACP queue fixture",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      let forwardToQueue = true;
      const secondOffer = yield* Deferred.make<void>();
      openFixture = (openInput) =>
        open({
          wakesOnDetachedPermission: true,
          openInput,
          onOffer: (request) =>
            !forwardToQueue
              ? Deferred.succeed(secondOffer, undefined).pipe(Effect.asVoid)
              : Queue.offer(queue, {
                  ...request,
                  dispatchIfCurrent: (dispatch) =>
                    request.dispatchIfCurrent!(dispatch).pipe(
                      Effect.tap(() => Deferred.succeed(dispatched, undefined)),
                    ),
                }).pipe(Effect.asVoid),
        }).pipe(
          Effect.provide(testServices),
          Effect.orDie,
          Effect.map((opened) => {
            fixture = opened;
            return opened.runtime;
          }),
        );
      const managedRuntime = yield* providerSessions.open({
        threadId,
        providerSessionId: ProviderSessionId.make("route-acp"),
        modelSelection,
        runtimePolicy,
      });
      openFixture = undefined;
      const subscription = yield* managedRuntime.subscribeEvents!;
      yield* managedRuntime.startTurn(fixture.turnInput(fixture.thread, 1));
      assert.ok(
        Option.isSome(
          yield* subscription.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        ),
      );
      yield* subscription.close;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("r7-p2-1-provider-thread"),
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: fixture.thread,
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("r7-p2-1-foreground"),
        threadId,
        messageId: MessageId.make("r7-p2-1-foreground"),
        text: "Next turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const request = yield* fixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(dispatched);
      yield* Deferred.await(watchStarted);
      const before = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        before.runs.map(({ status }) => status),
        ["starting", "queued"],
      );
      assert.equal(terminalWatchCount, 1);
      assert.equal(request.pollUnsafe(), undefined);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("r7-p2-1-stop"),
        threadId,
      });
      assert.deepEqual((yield* Fiber.join(request)).outcome, { outcome: "cancelled" });
      assert.equal(yield* fixture.runtime.hasPendingBackgroundWork!, false);

      // A stale offer's onRunEndedWithoutStarting hook must not cancel a newer offer.
      forwardToQueue = false;
      const nextRequest = yield* fixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(secondOffer);
      assert.equal(fixture.offers.length, 2);
      yield* fixture.offers[0]!.onRunEndedWithoutStarting!();
      assert.equal(nextRequest.pollUnsafe(), undefined);
      yield* fixture.offers[1]!.onRunEndedWithoutStarting!();
      assert.deepEqual((yield* Fiber.join(nextRequest)).outcome, { outcome: "cancelled" });
    }).pipe(Effect.provide(Layer.merge(server, layer)));
  },
);

it.effect(
  "cancels an approval whose offer was cleared before an overtaking user turn attaches while keeping the fast path for valid offers (R7 P2-2)",
  () =>
    Effect.gen(function* () {
      const waitForTerminal = (runtime: Effect.Success<ReturnType<typeof open>>["runtime"]) =>
        runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );

      // Case 1: offer is cleared before an overtaking user turn starts on the same root.
      const offerEntered = yield* Deferred.make<void>();
      const offerReleased = yield* Deferred.make<void>();
      let holdUserPrompt = false;
      const clearedFixture = yield* open({
        wakesOnDetachedPermission: true,
        onPrompt: () => (holdUserPrompt ? Effect.never : Effect.void),
        onOffer: () =>
          Deferred.succeed(offerEntered, undefined).pipe(
            Effect.andThen(Deferred.await(offerReleased)),
          ),
      });
      yield* clearedFixture.runtime.startTurn(clearedFixture.turnInput(clearedFixture.thread, 1));
      assert.ok(Option.isSome(yield* waitForTerminal(clearedFixture.runtime)));
      const parkedCleared = yield* clearedFixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(offerEntered);
      assert.equal(clearedFixture.offers.length, 1);
      yield* clearedFixture.offers[0]!.clearIfCurrent!();

      holdUserPrompt = true;
      yield* clearedFixture.runtime.startTurn(clearedFixture.turnInput(clearedFixture.thread, 2));
      yield* Deferred.succeed(offerReleased, undefined);
      const observedCleared = yield* Effect.raceFirst(
        Fiber.join(parkedCleared).pipe(Effect.map((reply) => ({ reply: reply.outcome }))),
        clearedFixture.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "approval_request" &&
              event.turnItem.status === "waiting",
          ),
          Stream.runHead,
          Effect.map((event) => {
            const update = Option.getOrThrow(event);
            return update.type === "turn_item.updated"
              ? { card: { threadId: update.turnItem.threadId, runId: update.turnItem.runId } }
              : { card: update };
          }),
        ),
      );
      assert.deepEqual(observedCleared, { reply: { outcome: "cancelled" } });

      // Case 2: a turn attaches while the original offer is still valid -> fast path still attaches.
      const validOfferEntered = yield* Deferred.make<void>();
      const validOfferReleased = yield* Deferred.make<void>();
      let holdValidPrompt = false;
      const validFixture = yield* open({
        wakesOnDetachedPermission: true,
        onPrompt: () => (holdValidPrompt ? Effect.never : Effect.void),
        onOffer: () =>
          Deferred.succeed(validOfferEntered, undefined).pipe(
            Effect.andThen(Deferred.await(validOfferReleased)),
          ),
      });
      yield* validFixture.runtime.startTurn(validFixture.turnInput(validFixture.thread, 1));
      assert.ok(Option.isSome(yield* waitForTerminal(validFixture.runtime)));
      const parkedValid = yield* validFixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(validOfferEntered);
      assert.equal(validFixture.offers.length, 1);

      holdValidPrompt = true;
      yield* validFixture.runtime.startTurn(validFixture.turnInput(validFixture.thread, 2));
      yield* Deferred.succeed(validOfferReleased, undefined);
      const observedValid = yield* Effect.raceFirst(
        Fiber.join(parkedValid).pipe(Effect.map((reply) => ({ reply: reply.outcome }))),
        validFixture.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
          Effect.map((event) => ({ card: Option.getOrThrow(event) })),
        ),
      );
      assert.ok("card" in observedValid, "valid offer must still attach to the newly active turn");
      if ("card" in observedValid && observedValid.card.type === "runtime_request.updated") {
        const response = yield* validFixture.runtime
          .respondToRuntimeRequest({
            requestId: observedValid.card.runtimeRequest.id,
            decision: "decline",
          })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        assert.deepEqual((yield* Fiber.join(parkedValid)).outcome, {
          outcome: "selected",
          optionId: "reject-once",
        });
        yield* validFixture.acknowledge("route-permission");
        yield* Fiber.join(response);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps a parked approval and its offer when a user turn on the same root is refused for its image",
  () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<ProviderContinuationRequest>();
      const fixture = yield* open({
        wakesOnDetachedPermission: true,
        onOffer: (offer) => Deferred.succeed(offered, offer).pipe(Effect.asVoid),
      });
      yield* fixture.runtime.startTurn(fixture.turnInput(fixture.thread, 1));
      assert.ok(
        Option.isSome(
          yield* fixture.runtime.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          ),
        ),
      );
      const request = yield* fixture
        .requestApproval("sess-a")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const offer = yield* Deferred.await(offered);
      assert.equal(request.pollUnsafe(), undefined);
      assert.ok(Option.isSome(yield* offer.dispatchIfCurrent!(Effect.void)));

      const next = fixture.turnInput(fixture.thread, 2);
      const refused = yield* Effect.exit(
        fixture.runtime.startTurn({
          ...next,
          message: {
            ...next.message,
            attachments: [
              {
                type: "image",
                id: ChatAttachmentId.make("refused-acp-image"),
                name: "refused.png",
                mimeType: "image/png",
                sizeBytes: 1,
              },
            ],
          },
        }),
      );
      assert.ok(Exit.isFailure(refused));
      assert.match(
        knownProviderFailureMessage(Cause.squash(refused.cause)) ?? "",
        /image attachments.*not supported/i,
      );

      assert.ok(Option.isSome(yield* offer.dispatchIfCurrent!(Effect.void)));
      assert.equal(request.pollUnsafe(), undefined);
      yield* Fiber.interrupt(request);
    }).pipe(Effect.provide(layer)),
);
