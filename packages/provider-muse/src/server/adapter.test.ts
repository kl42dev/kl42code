import { observedTurnTokenFields } from "@t3tools/provider-testing/observedTurnTokenFields";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Mock native realpath to exercise macOS case correction on every platform.
import * as NodeFSP from "node:fs/promises";
import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MspError } from "@muse-code/sdk";
import {
  ChatAttachmentId,
  CommandId,
  type ContextPolicySnapshot,
  MUSE_DEFAULT_MODEL,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { MuseSettings } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { MuseItem, MuseSubscriptionUsage } from "./protocol.ts";
import type { MuseSdkHost, MuseSdkHostOptions } from "./sdk.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeMuseAdapterV2, museStaticCapabilities, type MuseAdapterV2Options } from "./adapter.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);
const MUSE_PROVIDER = ProviderDriverKind.make("muse");
const INSTANCE_ID = ProviderInstanceId.make("muse_work");
const THREAD_ID = ThreadId.make("thread-muse-test");
const MODEL = "muse-spark-1.3-contributor";
const museSettings = Schema.decodeSync(MuseSettings)({ enabled: true });
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});
const modelSelection = (instanceId = INSTANCE_ID) => ({
  instanceId,
  model: MODEL,
  options: [{ id: "reasoningEffort", value: "max" }],
});

interface NativeCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly commandId?: string;
}

function pendingPromise<A>() {
  let resolve!: (value: A) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<A>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// Match the SDK: handler registration returns void.
const makeFakeMuse = Effect.fnUntraced(function* (idPrefix = "native") {
  const requests = yield* Queue.unbounded<NativeCall>();
  const calls: NativeCall[] = [];
  const closed = pendingPromise<void>();
  const exited = pendingPromise<Awaited<MuseSdkHost["exited"]>>();
  let notify: Parameters<MuseSdkHost["connection"]["onNotification"]>[0] = () => {};
  let sequence = 0;
  let sessionId = "";
  const closing = pendingPromise<void>();
  let closeCount = 0;
  let closeGate: Promise<void> | undefined;
  let onProcessExit: MuseSdkHostOptions["onProcessExit"];
  let history: MuseItem[] = [];
  const responses = new Map<
    string,
    Array<Promise<Record<string, unknown>> | Record<string, unknown> | Error>
  >();
  const respond = async (call: NativeCall): Promise<Record<string, unknown>> => {
    calls.push(call);
    Queue.offerUnsafe(requests, call);
    if (["session/start", "session/resume", "session/read"].includes(call.method)) {
      sessionId = String(call.params.sessionId);
    }
    const queued = responses.get(call.method)?.shift();
    if (queued instanceof Error) throw queued;
    if (queued) return queued;
    switch (call.method) {
      case "session/start":
      case "session/resume":
      case "session/read":
        sessionId = String(call.params.sessionId);
        return {
          session: { sessionId, modelId: MODEL, activeTurnId: null },
          history: { items: history },
        };
      case "turn/start":
        return { turnId: call.commandId };
      case "turn/steer":
        return { turnId: call.params.expectedTurnId };
      case "session/compact":
        return { status: "accepted" };
      default:
        return {};
    }
  };
  const host: MuseSdkHost = {
    connection: {
      mintCommandId: () => `${idPrefix}-${++sequence}`,
      command: (method, params, options) =>
        respond({
          method,
          params,
          ...(options?.commandId ? { commandId: options.commandId } : {}),
        }),
      request: (method, params = {}) => respond({ method, params }),
      onNotification: (handler) => {
        notify = handler;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed: closed.promise,
    },
    initializeResult: { grantedCapabilities: [] },
    exited: exited.promise,
    close: async () => {
      closeCount += 1;
      closing.resolve();
      await closeGate;
      closed.resolve();
      exited.resolve({ code: 0, signal: null });
    },
  };
  return {
    host,
    calls,
    closeCount: () => closeCount,
    closing: closing.promise,
    observeProcessExit: (callback: MuseSdkHostOptions["onProcessExit"]) => {
      onProcessExit = callback;
    },
    exitProcess: () => Effect.sync(() => onProcessExit?.({ code: 1, signal: null })),
    holdClose: (gate: Promise<void>) => {
      closeGate = gate;
    },
    disconnect: () =>
      Effect.sync(() => {
        closed.resolve();
        exited.resolve({ code: 1, signal: null });
      }),
    setHistory: (items: MuseItem[]) => {
      history = items;
    },
    queueResponse: (
      method: string,
      result: Record<string, unknown> | Promise<Record<string, unknown>> | Error,
    ) => {
      responses.set(method, [...(responses.get(method) ?? []), result]);
    },
    emit: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => {
        notify({ jsonrpc: "2.0", method, params: { sessionId, ...params } });
      }),
    emitHostWide: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => {
        notify({ jsonrpc: "2.0", method, params });
      }),
    takeCall: Effect.fnUntraced(function* (method: string) {
      while (true) {
        const call = yield* Queue.take(requests);
        if (call.method === method) return call;
      }
    }),
  };
});

const makeHarness = Effect.fnUntraced(function* (
  fake: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  instanceId = INSTANCE_ID,
  initialNativeThreadId?: string,
  replacement?: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  existingProviderThread?: OrchestrationV2ProviderThread,
  policy = runtimePolicy,
  overrides: Pick<
    MuseAdapterV2Options,
    "createHost" | "nativeEventLogger" | "modelCatalog" | "continuationRequests" | "onUsageLimits"
  > = {},
) {
  let hostCount = 0;
  const adapter = yield* makeMuseAdapterV2({
    instanceId,
    settings: museSettings,
    environment: { PATH: "/fake/bin" },
    createHost: async (options) => {
      const selected = hostCount++ === 0 ? fake : (replacement ?? fake);
      selected.observeProcessExit(options.onProcessExit);
      return selected.host;
    },
    ...overrides,
  });
  const runtime = yield* adapter.openSession({
    threadId: THREAD_ID,
    providerSessionId: ProviderSessionId.make(`session-${instanceId}`),
    modelSelection: modelSelection(instanceId),
    runtimePolicy: policy,
    ...(initialNativeThreadId ? { initialNativeThreadId } : {}),
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const allEvents: ProviderAdapter.ProviderAdapterV2Event[] = [];
  const eventsEnded = yield* Deferred.make<Exit.Exit<void, Stream.Error<typeof runtime.events>>>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        allEvents.push(event);
        yield* Queue.offer(emitted, event);
      }),
    ),
    Effect.exit,
    Effect.flatMap((exit) => Deferred.succeed(eventsEnded, exit)),
    Effect.forkScoped,
  );
  const providerThread = yield* runtime.ensureThread({
    threadId: THREAD_ID,
    modelSelection: modelSelection(instanceId),
    runtimePolicy: policy,
    ...(existingProviderThread ? { existingProviderThread } : {}),
  });
  const takeEvent = Effect.fnUntraced(function* <
    T extends ProviderAdapter.ProviderAdapterV2Event["type"],
  >(
    type: T,
    predicate: (
      event: Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>,
    ) => boolean = () => true,
  ) {
    while (true) {
      const event = yield* Queue.take(emitted);
      if (
        event.type === type &&
        predicate(event as Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>)
      ) {
        return event as Extract<ProviderAdapter.ProviderAdapterV2Event, { type: T }>;
      }
    }
  });
  return { adapter, runtime, providerThread, takeEvent, allEvents, policy, eventsEnded };
});

const preallocatedProviderThread = Effect.fnUntraced(function* () {
  const now = yield* DateTime.now;
  return {
    id: ProviderThreadId.make("preallocated-muse-thread"),
    driver: MUSE_PROVIDER,
    providerInstanceId: INSTANCE_ID,
    providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
    appThreadId: THREAD_ID,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  } satisfies OrchestrationV2ProviderThread;
});

const turnInput = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
  runOrdinal = 1,
  policy = runtimePolicy,
): Effect.fn.Return<ProviderAdapter.ProviderAdapterV2TurnInput> {
  const now = yield* DateTime.now;
  const threadId = providerThread.appThreadId ?? THREAD_ID;
  const selection = modelSelection(providerThread.providerInstanceId);
  const appThread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("project-muse-test"),
    title: "Muse test",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: providerThread.providerInstanceId,
    modelSelection: selection,
    runtimeMode: policy.runtimeMode,
    interactionMode: policy.interactionMode,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    appThread,
    threadId,
    runId: RunId.make(`run-${runOrdinal}`),
    runOrdinal,
    providerTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`attempt-${runOrdinal}`),
    rootNodeId: NodeId.make(`root-${runOrdinal}`),
    providerThread,
    message: {
      messageId: MessageId.make(`message-${runOrdinal}`),
      text: "Hello Muse",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: selection,
    runtimePolicy: policy,
  };
});

const startConversation = Effect.fnUntraced(function* (
  harness: Effect.Success<ReturnType<typeof makeHarness>>,
  fake: Effect.Success<ReturnType<typeof makeFakeMuse>>,
  ordinal = 1,
) {
  yield* harness.runtime.startTurn(
    yield* turnInput(harness.providerThread, ordinal, harness.policy),
  );
  const call = yield* fake.takeCall("turn/start");
  const event = yield* harness.takeEvent(
    "provider_turn.updated",
    (event) => event.providerTurn.status === "running",
  );
  return { nativeId: call.commandId!, providerTurn: event.providerTurn };
});

const SUBSCRIPTION_USAGE = {
  window: { usedPercent: 0, windowDurationMins: 300, resetsAtMs: 1791465557000 },
  weekly: { usedPercent: 5, resetsAtMs: 1791763200000 },
  tier: "tier-1",
  observedAtMs: 1791447762610,
} satisfies MuseSubscriptionUsage;
const QUOTA_MESSAGE =
  "API error 429: Subscription quota exhausted. Your usage window resets soon. (rate_limit_error)";
const RELAYED_QUOTA_MESSAGE =
  "API error 429: All credentials for model muse-wonder-1.0-contributor are cooling down (last error: rate_limit_exceeded: Subscription quota exhausted. Your usage window resets at 2026-10-13T10:45:52Z.) (after 10 provider attempts)";

const approval = (turnId: string) => ({
  approvalId: "approval-1",
  turnId,
  currentRequirementId: { approvalId: "approval-1", sourceIndex: 0 },
  availableChoices: [
    { choiceId: "once", label: "Allow once", decision: "approved", scope: "once" },
    { choiceId: "deny", label: "Deny", decision: "denied", scope: "once" },
  ],
  subject: { kind: "shell", command: "touch result.txt" },
});

vi.mock("node:fs/promises", { spy: true });

describe("MuseAdapterV2", () => {
  it.effect("connects the thread's MCP credential on native start and resume", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test-environment"),
        threadId: THREAD_ID,
        providerSessionId: "test-session",
        providerInstanceId: INSTANCE_ID,
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer thread-scoped-test-token",
        browserToolsAvailable: true,
      });
      for (const nativeId of [undefined, "saved-native-session"]) {
        const fake = yield* makeFakeMuse();
        fake.host.initializeResult.grantedCapabilities.push("sessionMcp");
        yield* makeHarness(fake, INSTANCE_ID, nativeId);
        const call = yield* fake.takeCall(nativeId ? "session/resume" : "session/start");
        assert.deepStrictEqual(call.params.config, {
          mcpServers: {
            "t3-code": {
              transport: "streamableHttp",
              mode: "optional",
              url: "http://127.0.0.1:43210/mcp",
              headers: { Authorization: "Bearer thread-scoped-test-token" },
            },
          },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("selects the runtime mode's permission profile on native start and resume", () =>
    Effect.gen(function* () {
      for (const [runtimeMode, profile, approvalMode] of [
        ["approval-required", ":ask-me", "promptUnmatched"],
        ["full-access", ":unrestricted", "allowAll"],
      ] as const) {
        const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...runtimePolicy,
          runtimeMode,
        });
        const fresh = yield* makeFakeMuse();
        yield* makeHarness(fresh, INSTANCE_ID, undefined, undefined, undefined, policy);
        const started = yield* fresh.takeCall("session/start");
        assert.strictEqual(started.params.permissionProfile, profile);
        assert.strictEqual(started.params.approvalMode, approvalMode);

        const saved = yield* makeFakeMuse();
        yield* makeHarness(saved, INSTANCE_ID, "saved-session", undefined, undefined, policy);
        const resumed = yield* saved.takeCall("session/resume");
        assert.strictEqual(resumed.params.permissionProfile, profile);
        const mode = yield* saved.takeCall("session/setApprovalMode");
        assert.strictEqual(mode.params.mode, approvalMode);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rejects a host without session MCP support before opening a native session", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("test-environment"),
        threadId: THREAD_ID,
        providerSessionId: "test-session",
        providerInstanceId: INSTANCE_ID,
        endpoint: "http://127.0.0.1:43210/mcp",
        authorizationHeader: "Bearer thread-scoped-test-token",
        browserToolsAvailable: false,
      });
      const fake = yield* makeFakeMuse();
      const outcome = yield* makeHarness(fake).pipe(Effect.result);
      assert.strictEqual(outcome._tag, "Failure");
      assert.isFalse(fake.calls.some((call) => call.method === "session/start"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("retries a missing native session with a cleared ref on the same healthy host", () =>
    Effect.gen(function* () {
      for (const kind of ["sessionNotFound", "notFound"] as const) {
        const fake = yield* makeFakeMuse();
        const allocated = yield* preallocatedProviderThread();
        const adapter = yield* makeMuseAdapterV2({
          instanceId: INSTANCE_ID,
          settings: museSettings,
          environment: { PATH: "/fake/bin" },
          createHost: async () => fake.host,
        });
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make(`missing-${kind}`),
          modelSelection: modelSelection(),
          runtimePolicy,
          initialNativeThreadId: "missing-session",
        });
        fake.queueResponse(
          "session/resume",
          new MspError({ code: -32000, message: "Saved session is absent", data: { kind } }),
        );
        const failed = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection(),
            runtimePolicy,
            existingProviderThread: {
              ...allocated,
              nativeThreadRef: {
                driver: MUSE_PROVIDER,
                nativeId: "missing-session",
                strength: "strong",
              },
            },
          })
          .pipe(Effect.exit);
        assert.strictEqual(failed._tag, "Failure");
        assert.strictEqual(fake.closeCount(), 0);
        const fresh = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy,
          existingProviderThread: allocated,
        });
        assert.strictEqual(fresh.id, allocated.id);
        assert.notStrictEqual(fresh.nativeThreadRef?.nativeId, "missing-session");
        assert.strictEqual(fake.closeCount(), 0);
        yield* runtime.startTurn(yield* turnInput(fresh));
        const admitted = yield* fake.takeCall("turn/start");
        assert.strictEqual(admitted.params.reasoningEffort, "max");
        yield* fake.emit("turn/completed", { turnId: admitted.commandId, terminal: "completed" });
        yield* Stream.runDrain(
          runtime.events.pipe(Stream.takeUntil((event) => event.type === "turn.terminal")),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rejects cross-instance ensure requests without closing the current valid host", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const rejected = yield* harness.runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy,
          existingProviderThread: {
            ...harness.providerThread,
            providerInstanceId: ProviderInstanceId.make("other-account"),
          },
        })
        .pipe(Effect.exit);
      assert.strictEqual(rejected._tag, "Failure");
      assert.strictEqual(fake.closeCount(), 0);
      yield* startConversation(harness, fake);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("pins Windows turns to Muse's verbatim root and starts Muse in the plain path", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      let hostCwd: string | undefined;
      const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        cwd: "C:\\work\\repo",
        workspace: { folders: [], extraRoots: ["C:\\work\\api"] },
      });
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        policy,
        {
          createHost: async (options) => {
            hostCwd = options.cwd;
            return fake.host;
          },
        },
      );
      yield* startConversation(harness, fake);
      const turnStart = fake.calls.find((call) => call.method === "turn/start");
      // Muse 1.4.3 accepts only verbatim canonical roots.
      assert.deepStrictEqual(turnStart?.params.workspaceRoots, [
        "\\\\?\\C:\\work\\repo",
        "\\\\?\\C:\\work\\api",
      ]);
      // The muse.cmd launcher runs under cmd.exe, which cannot start in a verbatim directory.
      assert.strictEqual(hostCwd, "C:\\work\\repo");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.scoped,
      Effect.provide(testLayer),
    ),
  );

  it.effect("pins sessions and turns to native canonical case", () =>
    Effect.gen(function* () {
      using _realpath = vi.spyOn(NodeFSP, "realpath").mockResolvedValue("/workspace/eevee");
      const fake = yield* makeFakeMuse();
      const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        cwd: "/workspace/EEVEE",
      });
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        policy,
      );
      yield* startConversation(harness, fake);
      const sessionStart = fake.calls.find((call) => call.method === "session/start");
      const turnStart = fake.calls.find((call) => call.method === "turn/start");
      assert.strictEqual(sessionStart?.params.workspaceRoot, "/workspace/eevee");
      assert.deepStrictEqual(turnStart?.params.workspaceRoots, [
        sessionStart?.params.workspaceRoot,
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(testLayer),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect("stops at a Meta usage limit until every exhausted window resets", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const reports: Array<ProviderUsageLimitsReport> = [];
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { onUsageLimits: (report) => Effect.sync(() => void reports.push(report)) },
      );
      yield* fake.emitHostWide("usage/changed", {
        ...SUBSCRIPTION_USAGE,
        window: { ...SUBSCRIPTION_USAGE.window, usedPercent: 103 },
      });
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        reason: QUOTA_MESSAGE,
        error: { kind: "modelError", message: QUOTA_MESSAGE, retryable: false },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "reusable");
      assert.strictEqual(terminal.failure?.class, "usage_limit");
      assert.strictEqual(terminal.failure?.resetAt, "2026-10-08T13:19:17.000Z");
      assert.deepStrictEqual(
        reports.map((report) => [report.authLabel, report.windows[0]?.usedPercent]),
        [["tier-1", 100]],
      );
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.title === "Usage limit reached",
        ),
      );

      const next = yield* startConversation(harness, fake, 2);
      yield* fake.emit("turn/completed", {
        turnId: next.nativeId,
        terminal: "failed",
        error: { message: "API error 429: Rate limit exceeded. (rate_limit_error)" },
      });
      const throttled = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(throttled.failure?.class, "provider_error");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("resumes a quota stop at the reset the refusal names", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        reason: RELAYED_QUOTA_MESSAGE,
        error: { kind: "modelError", message: RELAYED_QUOTA_MESSAGE, retryable: true },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.failure?.class, "usage_limit");
      assert.strictEqual(terminal.failure?.resetAt, "2026-10-13T10:45:52.000Z");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("limits a stop Muse types as quota at the reset it reports", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        error: {
          kind: "modelError",
          message: "Model request refused.",
          quota: { limitKind: "tierLimit", resetsAtMs: SUBSCRIPTION_USAGE.window.resetsAtMs },
          retryable: true,
        },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.failure?.class, "usage_limit");
      assert.strictEqual(terminal.failure?.resetAt, "2026-10-08T13:19:17.000Z");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("skips an unreadable usage report without ending the session", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const reports: Array<ProviderUsageLimitsReport> = [];
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { onUsageLimits: (report) => Effect.sync(() => void reports.push(report)) },
      );
      yield* fake.emitHostWide("usage/changed", { window: "not usage" });
      yield* fake.emitHostWide("usage/changed", {
        ...SUBSCRIPTION_USAGE,
        window: { ...SUBSCRIPTION_USAGE.window, usedPercent: 103, resetsAtMs: 1e16 },
      });
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        error: { message: QUOTA_MESSAGE },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.failure?.class, "usage_limit");
      assert.isUndefined(terminal.failure?.resetAt);
      assert.deepStrictEqual(reports, []);
      assert.strictEqual(fake.closeCount(), 0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("moves a resumed session on another model back to the catalog default", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        "saved-session",
        undefined,
        undefined,
        runtimePolicy,
        {
          modelCatalog: Effect.succeed([
            {
              slug: "account-default",
              name: "Default",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
            { slug: MODEL, name: "Other", isCustom: false, isDefault: false, capabilities: null },
          ]),
        },
      );
      const input = yield* turnInput(harness.providerThread, 1);
      const selection = { ...input.modelSelection, model: MUSE_DEFAULT_MODEL };
      yield* harness.runtime.startTurn({
        ...input,
        modelSelection: selection,
        appThread: { ...input.appThread, modelSelection: selection },
      });
      const setModel = yield* fake.takeCall("session/setModel");
      assert.deepStrictEqual(setModel.params.model, {
        modelId: "account-default",
        providerId: "meta",
      });
      yield* fake.takeCall("turn/start");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles partial messages and pending approvals before a provider failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("session/contextUsage", { usedTokens: 1000, windowTokens: 100_000 });
      const context = yield* harness.takeEvent(
        "provider_thread.updated",
        (event) => event.providerThread.contextUsage?.usedTokens === 1000,
      );
      assert.equal(
        museStaticCapabilities.context?.usageReporting,
        context.providerThread.contextUsage ? "live" : undefined,
      );
      yield* fake.emit("session/tokenUsage", {
        turnId: nativeId,
        promptTokens: 10,
        usage: {
          inputTokens: 10,
          outputTokens: 3,
          cachedTokens: 1,
          cacheWriteTokens: 1,
          reasoningTokens: 1,
        },
      });
      const billed = yield* harness.takeEvent(
        "provider_turn.updated",
        (event) => event.providerTurn.turnTokenUsage !== undefined,
      );
      assert.deepEqual(
        museStaticCapabilities.usage?.tokens,
        observedTurnTokenFields(billed.providerTurn.turnTokenUsage),
      );
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "partial",
          turnId: nativeId,
          kind: "agentMessage",
          status: "inProgress",
          revision: 1,
          text: "Partial answer",
        },
      });
      yield* fake.emit("approval/requested", approval(nativeId));
      yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        error: { message: "Provider rejected this turn: api_key=abc123" },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "reusable");
      assert.strictEqual(
        terminal.failure?.message,
        "Provider rejected this turn: api_key=[REDACTED]",
      );
      assert.strictEqual(
        harness.allEvents.findLast((event) => event.type === "provider_session.updated")
          ?.providerSession.lastError,
        terminal.failure?.message,
      );
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "message.updated" &&
            !event.message.streaming &&
            event.message.text === "Partial answer",
        ),
      );
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "cancelled",
        ),
      );
      yield* startConversation(harness, fake, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["normal", "inherited pipe"] as const)(
    "closes its SDK host exactly once on session teardown with %s shutdown",
    (shutdown) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const pipeClosed = pendingPromise<void>();
        if (shutdown === "inherited pipe") fake.holdClose(pipeClosed.promise);
        let hostExited = false;
        void fake.host.exited.then(() => {
          hostExited = true;
        });
        const stopped: Array<{ unit: string; hostExited: boolean }> = [];
        const release = makeHarness(fake).pipe(
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) =>
              Effect.succeed({ command, args, unit: "t3code-muse-test.scope" }),
            stop: (unit) =>
              Effect.sync(() => {
                stopped.push({ unit, hostExited });
                pipeClosed.resolve();
              }),
          }),
        );
        if (shutdown === "inherited pipe") {
          yield* Effect.gen(function* () {
            const releasing = yield* release.pipe(Effect.forkChild({ startImmediately: true }));
            yield* Effect.promise(() => fake.closing);
            yield* TestClock.adjust("12999 millis");
            assert.strictEqual(fake.closeCount(), 1);
            assert.deepStrictEqual(stopped, []);
            yield* TestClock.adjust("1 millis");
            assert.deepStrictEqual(
              [...stopped],
              [{ unit: "t3code-muse-test.scope", hostExited: false }],
            );
            yield* Fiber.join(releasing);
          }).pipe(Effect.ensuring(Effect.sync(() => pipeClosed.resolve())));
        } else {
          yield* release;
        }
        assert.strictEqual(fake.closeCount(), 1);
        assert.deepStrictEqual(stopped, [
          { unit: "t3code-muse-test.scope", hostExited: shutdown === "normal" },
        ]);
        yield* Effect.promise(() => fake.host.exited);
        assert.isTrue(hostExited);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect.each([
    {
      reason: "another identity",
      method: "session/start",
      sessionId: "unexpected-session",
      initialNativeThreadId: undefined,
      history: { items: [] },
    },
    {
      reason: "an unavailable projection",
      method: "session/resume",
      sessionId: "saved-session",
      initialNativeThreadId: "saved-session",
      history: { items: null, mode: "none", noneReason: "projectionUnavailable" },
    },
  ])(
    "closes a newly opened host when native session registration returns $reason",
    ({ method, sessionId, initialNativeThreadId, history }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        fake.queueResponse(method, {
          session: { sessionId, modelId: MODEL, activeTurnId: null },
          history,
        });
        const result = yield* makeHarness(fake, INSTANCE_ID, initialNativeThreadId).pipe(
          Effect.exit,
        );
        assert.strictEqual(result._tag, "Failure");
        yield* Effect.promise(() => fake.host.exited);
        assert.strictEqual(fake.closeCount(), 1);
        assert.strictEqual(fake.calls.filter((call) => call.method === "turn/start").length, 0);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "settles an active turn and reaps its scope on raw exit before inherited stdio closes",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const pipeClosed = pendingPromise<void>();
        fake.holdClose(pipeClosed.promise);
        const stopped = yield* Deferred.make<void>();
        const units: string[] = [];
        let hostExited = false;
        let connectionClosed = false;
        void fake.host.exited.then(() => {
          hostExited = true;
        });
        void fake.host.connection.closed.then(() => {
          connectionClosed = true;
        });
        yield* Effect.gen(function* () {
          const harness = yield* makeHarness(fake);
          const { nativeId } = yield* startConversation(harness, fake);
          yield* fake.emit("approval/requested", approval(nativeId));
          yield* harness.takeEvent(
            "runtime_request.updated",
            (event) => event.runtimeRequest.status === "pending",
          );
          yield* fake.exitProcess();
          yield* Deferred.await(stopped);
          assert.deepStrictEqual(units, ["t3code-muse-exit.scope"]);
          const terminal = yield* harness.takeEvent("turn.terminal");
          assert.strictEqual(terminal.status, "failed");
          assert.strictEqual(terminal.threadDisposition, "broken");
          assert.isFalse(hostExited);
          assert.isFalse(connectionClosed);
          assert.isTrue(
            harness.allEvents.some(
              (event) =>
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "cancelled",
            ),
          );
          pipeClosed.resolve();
          yield* fake.disconnect();
          yield* Deferred.await(harness.eventsEnded);
          const result = yield* harness.runtime
            .startTurn(yield* turnInput(harness.providerThread, 2))
            .pipe(Effect.exit);
          assert.strictEqual(result._tag, "Failure");
          assert.strictEqual(
            harness.allEvents.filter((event) => event.type === "turn.terminal").length,
            1,
          );
          assert.strictEqual(fake.calls.filter((call) => call.method === "turn/start").length, 1);
        }).pipe(
          Effect.ensuring(Effect.sync(() => pipeClosed.resolve())),
          Effect.scoped,
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) =>
              Effect.succeed({ command, args, unit: "t3code-muse-exit.scope" }),
            stop: (unit) =>
              Effect.gen(function* () {
                units.push(unit);
                yield* Deferred.succeed(stopped, undefined);
              }),
          }),
        );
        assert.deepStrictEqual(units, ["t3code-muse-exit.scope"]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("settles an active turn once when both the connection and host exit unexpectedly", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const first = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: first.nativeId,
        item: {
          itemId: "background-child",
          kind: "subagent",
          revision: 1,
          status: "inProgress",
          turnId: first.nativeId,
          subagentId: "subagent-1",
          controlStatus: "running",
          childSessionId: "child-session-1",
          objective: "Finish in the background",
        },
      });
      const child = yield* harness.takeEvent("app_thread.created");
      yield* fake.emit("turn/completed", { turnId: first.nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      const { nativeId } = yield* startConversation(harness, fake, 2);
      yield* fake.emit("approval/requested", approval(nativeId));
      yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      yield* fake.disconnect();
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "broken");
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "cancelled",
        ),
      );
      const streamExit = yield* Deferred.await(harness.eventsEnded);
      assert.strictEqual(streamExit._tag, "Failure");
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.childThreadId === child.appThread.id &&
            event.subagent.status === "failed",
        ),
      );
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "node.updated" &&
            event.node.threadId === child.appThread.id &&
            event.node.kind === "root_turn" &&
            event.node.status === "failed",
        ),
      );
      const result = yield* harness.runtime
        .startTurn(yield* turnInput(harness.providerThread, 3))
        .pipe(Effect.exit);
      assert.strictEqual(result._tag, "Failure");
      assert.strictEqual(
        harness.allEvents.filter(
          (event) => event.type === "turn.terminal" && event.runOrdinal === 2,
        ).length,
        1,
      );
      assert.strictEqual(fake.calls.filter((call) => call.method === "turn/start").length, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("turns a delivery gap into a broken terminal and rejects subsequent work", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      yield* startConversation(harness, fake);
      yield* fake.emit("view/gap", {});
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "broken");
      yield* Effect.promise(() => fake.host.exited);
      assert.strictEqual(fake.closeCount(), 1);
      yield* Deferred.await(harness.eventsEnded);
      const result = yield* harness.runtime
        .startTurn(yield* turnInput(harness.providerThread, 2))
        .pipe(Effect.exit);
      assert.strictEqual(result._tag, "Failure");
      assert.strictEqual(fake.calls.filter((call) => call.method === "turn/start").length, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("uses the latest native approval requirement and waits for its resolution event", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("approval/requested", approval(nativeId));
      const first = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      yield* fake.emit("approval/updated", {
        ...approval(nativeId),
        currentRequirementId: { approvalId: "approval-1", sourceIndex: 1 },
      });
      const refreshed = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      assert.strictEqual(refreshed.runtimeRequest.id, first.runtimeRequest.id);
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: first.runtimeRequest.id,
        decision: "accept",
      });
      const decision = yield* fake.takeCall("approval/decide");
      assert.deepStrictEqual(decision.params.requirementId, {
        approvalId: "approval-1",
        sourceIndex: 1,
      });
      assert.strictEqual(decision.params.choiceId, "once");
      assert.isFalse(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "resolved",
        ),
      );
      yield* fake.emit("approval/resolved", { approvalId: "approval-1", turnId: nativeId });
      const resolved = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "resolved",
      );
      assert.strictEqual(resolved.runtimeRequest.id, first.runtimeRequest.id);
      const repeated = yield* harness.runtime
        .respondToRuntimeRequest({ requestId: first.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.exit);
      assert.strictEqual(repeated._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the user's decision when Muse settles before acknowledging it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("approval/requested", approval(nativeId));
      const pending = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      const acknowledgement = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("approval/decide", acknowledgement.promise);
      const responding = yield* harness.runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "decline" })
        .pipe(Effect.forkScoped);
      yield* fake.takeCall("approval/decide");
      yield* fake.emit("approval/resolved", {
        approvalId: "approval-1",
        turnId: nativeId,
        decision: "abort",
      });
      const resolved = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "resolved",
      );
      assert.strictEqual(resolved.runtimeRequest.decision, "decline");
      acknowledgement.resolve({});
      yield* Fiber.join(responding);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("lets a user turn take a held Muse report turn, approvals included", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { continuationRequests: { offer: (request) => Effect.sync(() => offers.push(request)) } },
      );
      yield* fake.emit("turn/started", { turnId: "report-1" });
      yield* Effect.yieldNow;
      assert.lengthOf(offers, 1);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("approval/requested", approval("report-1"));
      const asked = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "pending",
      );
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: asked.runtimeRequest.id,
        decision: "accept",
      });
      yield* fake.takeCall("approval/decide");
      yield* fake.emit("approval/resolved", { approvalId: "approval-1", turnId: "report-1" });
      yield* fake.emit("turn/completed", { turnId: "report-1", terminal: "completed" });
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "completed");
      const dispatched = yield* offers[0]!.dispatchIfCurrent!(Effect.succeed("run"));
      assert.isTrue(Option.isNone(dispatched));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { when: "after its turn ended", turnEnded: true },
    { when: "while its turn runs", turnEnded: false },
  ] as const)(
    "hides a workflow child's automatic approval $when and retains completed history",
    ({ turnEnded }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        const { nativeId } = yield* startConversation(harness, fake);
        if (turnEnded) {
          yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
          yield* harness.takeEvent("turn.terminal");
        }
        const acknowledgement = pendingPromise<Record<string, unknown>>();
        fake.queueResponse("approval/decide", acknowledgement.promise);
        const child = { ...approval("child-run-1"), subagentOrigin: { subagentId: "a7" } };
        const before = harness.allEvents.length;
        yield* fake.emit("approval/requested", child);
        const decision = yield* fake.takeCall("approval/decide");
        assert.strictEqual(decision.params.choiceId, "once");
        const snapshot = yield* harness.runtime.readThreadSnapshot!({
          providerThread: harness.providerThread,
        });
        assert.deepStrictEqual(snapshot.runtimeRequests, []);
        assert.deepStrictEqual(harness.allEvents.slice(before), []);
        if (!turnEnded) {
          const parent = {
            ...approval(nativeId),
            approvalId: "parent-approval",
            currentRequirementId: { approvalId: "parent-approval", sourceIndex: 0 },
          };
          yield* fake.emit("approval/requested", parent);
          const shown = yield* harness.takeEvent("runtime_request.updated");
          assert.strictEqual(shown.runtimeRequest.status, "pending");
          yield* harness.takeEvent("provider_session.updated");
          yield* fake.emit("approval/resolved", parent);
          // The child remains unacknowledged when the visible request stops blocking the turn.
          const session = yield* harness.takeEvent("provider_session.updated");
          assert.strictEqual(session.providerSession.status, "running");
        }
        yield* fake.emit("approval/resolved", child);
        const resolved = yield* harness.takeEvent("runtime_request.updated");
        assert.strictEqual(resolved.runtimeRequest.status, "resolved");
        assert.strictEqual(resolved.runtimeRequest.decision, "accept");
        assert.isNull(resolved.runtimeRequest.providerTurnId);
        const node = yield* harness.takeEvent("node.updated");
        const item = yield* harness.takeEvent("turn_item.updated");
        assert.strictEqual(node.node.status, "completed");
        assert.strictEqual(item.turnItem.status, "completed");
        acknowledgement.resolve({});
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reveals only the current failed child approval and sends the user's decline", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      yield* startConversation(harness, fake);
      const outdated = pendingPromise<Record<string, unknown>>();
      const current = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("approval/decide", outdated.promise);
      fake.queueResponse("approval/decide", current.promise);
      const child = {
        ...approval("child-run-1"),
        subagentOrigin: {
          subagentId: "a7",
          childRunId: "child-run-1",
          childSessionId: "child-session",
        },
      };
      yield* fake.emit("approval/requested", child);
      yield* fake.takeCall("approval/decide");
      yield* fake.emit("approval/updated", {
        approvalId: child.approvalId,
        availableChoices: child.availableChoices,
        subject: child.subject,
        subagentOrigin: child.subagentOrigin,
        currentRequirementId: { approvalId: "approval-1", sourceIndex: 1 },
      });
      const second = yield* fake.takeCall("approval/decide");
      assert.deepStrictEqual(second.params.requirementId, {
        approvalId: "approval-1",
        sourceIndex: 1,
      });
      outdated.reject(
        new MspError({
          code: -32053,
          message: "Stale requirement",
          data: { kind: "approvalRequirementStale" },
        }),
      );
      current.reject(
        new MspError({
          code: -32052,
          message: "Choice rejected",
          data: { kind: "approvalChoiceInvalid" },
        }),
      );
      const asked = yield* harness.takeEvent("runtime_request.updated");
      assert.strictEqual(asked.runtimeRequest.status, "pending");
      const waiting = yield* harness.takeEvent("provider_session.updated");
      assert.strictEqual(waiting.providerSession.status, "waiting");
      const snapshot = yield* harness.runtime.readThreadSnapshot!({
        providerThread: harness.providerThread,
      });
      assert.deepStrictEqual(snapshot.runtimeRequests, [asked.runtimeRequest]);
      assert.lengthOf(
        harness.allEvents.filter((event) => event.type === "runtime_request.updated"),
        1,
      );
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: asked.runtimeRequest.id,
        decision: "decline",
      });
      const decline = yield* fake.takeCall("approval/decide");
      assert.strictEqual(decline.params.choiceId, "deny");
      assert.deepStrictEqual(decline.params.requirementId, second.params.requirementId);
      yield* fake.emit("approval/resolved", child);
      const resolved = yield* harness.takeEvent("runtime_request.updated");
      assert.strictEqual(resolved.runtimeRequest.decision, "decline");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not resurrect a settled child approval when its automatic answer fails", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      yield* startConversation(harness, fake);
      const acknowledgement = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("approval/decide", acknowledgement.promise);
      const child = { ...approval("child-run-1"), subagentOrigin: { subagentId: "a7" } };
      yield* fake.emit("approval/requested", child);
      yield* fake.takeCall("approval/decide");
      yield* fake.emit("approval/resolved", child);
      const resolved = yield* harness.takeEvent("runtime_request.updated");
      assert.strictEqual(resolved.runtimeRequest.status, "resolved");
      acknowledgement.reject(
        new MspError({
          code: -32051,
          message: "Already resolved",
          data: { kind: "approvalAlreadyResolved" },
        }),
      );
      // A later rejected answer provides an observable milestone after the stale rejection.
      fake.queueResponse("approval/decide", new Error("Choice rejected"));
      yield* fake.emit("approval/requested", {
        ...child,
        approvalId: "approval-2",
        currentRequirementId: { approvalId: "approval-2", sourceIndex: 0 },
      });
      const asked = yield* harness.takeEvent("runtime_request.updated");
      assert.strictEqual(asked.runtimeRequest.nativeRequestRef?.nativeId, "approval-2");
      assert.deepStrictEqual(
        harness.allEvents.flatMap((event) =>
          event.type === "runtime_request.updated" ? [event.runtimeRequest.status] : [],
        ),
        ["resolved", "pending"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a workflow child's approval pending for the user past the turn's end", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        runtimeMode: "approval-required",
      });
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        policy,
      );
      const { nativeId } = yield* startConversation(harness, fake);
      const childApproval = { ...approval("child-run-1"), subagentOrigin: { subagentId: "a7" } };
      yield* fake.emit("approval/requested", childApproval);
      const asked = yield* harness.takeEvent("runtime_request.updated");
      assert.isNull(asked.runtimeRequest.providerTurnId);
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      assert.isFalse(
        harness.allEvents.some(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status !== "pending",
        ),
      );
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: asked.runtimeRequest.id,
        decision: "decline",
      });
      const decision = yield* fake.takeCall("approval/decide");
      assert.strictEqual(decision.params.choiceId, "deny");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("validates structured answers and preserves selected labels with a custom note", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("userInput/requested", {
        userInputId: "question-1",
        turnId: nativeId,
        questions: [
          {
            id: "approach",
            header: "Approach",
            question: "Which approach?",
            options: [{ label: "Small" }, { label: "Large" }],
            selection: { mode: "single" },
          },
        ],
      });
      const pending = yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.kind === "user_input",
      );
      const invalid = yield* harness.runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          answers: { approach: ["Small", "Large"] },
        })
        .pipe(Effect.exit);
      assert.strictEqual(invalid._tag, "Failure");
      assert.isFalse(fake.calls.some((call) => call.method === "userInput/answer"));
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        answers: { approach: ["Small", "Keep tests focused"] },
      });
      const response = yield* fake.takeCall("userInput/answer");
      assert.deepStrictEqual(response.params.answers, [
        { questionId: "approach", selectedLabel: "Small", note: "Keep tests focused" },
      ]);
      yield* fake.emit("userInput/settled", {
        userInputId: "question-1",
        turnId: nativeId,
        answers: response.params.answers,
      });
      yield* harness.takeEvent(
        "runtime_request.updated",
        (event) => event.runtimeRequest.status === "resolved",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["native", "start", "steer"] as const)(
    "prepares Muse image input before the native request (%s)",
    (delivery) =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fileSystem = yield* FileSystem.FileSystem;
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        const input = yield* turnInput(harness.providerThread);
        const png = {
          type: "file" as const,
          id: ChatAttachmentId.make("muse-image"),
          name: "diagram.png",
          mimeType: "IMAGE/PNG",
          sizeBytes: 3,
        };
        const unsupported = {
          ...png,
          type: "image" as const,
          id: ChatAttachmentId.make("muse-image-svg"),
          name: "diagram.svg",
          mimeType: "image/svg+xml",
        };
        const path = host.resolveAttachmentPath(png)!;
        yield* fileSystem.writeFile(path, Uint8Array.from([1, 2, 3]));
        const message = { ...input.message, attachments: [png] };
        const rejected = { ...message, attachments: [png, unsupported] };
        if (delivery === "start") {
          const refusal = yield* harness.runtime
            .startTurn({ ...input, message: rejected })
            .pipe(Effect.result);
          assert.isFalse(fake.calls.some((call) => call.method === "turn/start"));
          assert.match(
            knownProviderFailureMessage(refusal._tag === "Failure" ? refusal.failure : undefined) ??
              "",
            /image format/i,
          );
        }
        yield* harness.runtime.startTurn({ ...input, message });
        const sent = yield* fake.takeCall("turn/start");
        const active = yield* harness.takeEvent(
          "provider_turn.updated",
          (event) => event.providerTurn.status === "running",
        );
        const steer = { ...input, providerTurnId: active.providerTurn.id, message };
        if (delivery === "steer") {
          const refusal = yield* harness.runtime
            .steerTurn({ ...steer, message: rejected })
            .pipe(Effect.result);
          assert.isFalse(fake.calls.some((call) => call.method === "turn/steer"));
          assert.match(
            knownProviderFailureMessage(refusal._tag === "Failure" ? refusal.failure : undefined) ??
              "",
            /image format/i,
          );
        }
        yield* harness.runtime.steerTurn(steer);
        const steered = yield* fake.takeCall("turn/steer");
        const expected = [
          {
            type: "text",
            text: `Hello Muse\n\n[Attached file "diagram.png" is saved at: ${path}]`,
          },
          { type: "image", base64Data: "AQID", mediaType: "image/png" },
        ];
        assert.isArray(sent.params.input);
        if (Array.isArray(sent.params.input))
          assert.deepEqual(sent.params.input.slice(-2), expected);
        assert.deepEqual(steered.params.input, expected);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("steers only the active native turn and waits for confirmed interruption", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const turn = yield* startConversation(harness, fake);
      const input = yield* turnInput(harness.providerThread);
      const invalid = yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: ProviderTurnId.make("unrelated-turn"),
        message: input.message,
      }).pipe(Effect.exit);
      assert.strictEqual(invalid._tag, "Failure");
      assert.isFalse(fake.calls.some((call) => call.method === "turn/steer"));
      yield* harness.runtime.steerTurn!({
        threadId: THREAD_ID,
        runId: input.runId,
        providerThread: harness.providerThread,
        providerTurnId: turn.providerTurn.id,
        message: { ...input.message, text: "Focus on the parser" },
      });
      assert.strictEqual((yield* fake.takeCall("turn/steer")).params.expectedTurnId, turn.nativeId);
      const interrupt = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: turn.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, turn.nativeId);
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "cancelled" });
      yield* Fiber.join(interrupt);
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("resumes the requested native session and reads the same session snapshot", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const nativeItem: MuseItem = {
        itemId: "prior-message",
        turnId: "prior-turn",
        kind: "agentMessage",
        status: "completed",
        revision: 1,
        text: "Previous answer",
      };
      fake.setHistory([nativeItem]);
      fake.queueResponse("session/resume", {
        session: { sessionId: "saved-session", modelId: MODEL, activeTurnId: null },
        viewCursor: "",
        history: { items: null, mode: "none", noneReason: "excluded" },
      });
      const harness = yield* makeHarness(fake, INSTANCE_ID, "saved-session");
      const resumed = yield* fake.takeCall("session/resume");
      assert.strictEqual(resumed.params.sessionId, "saved-session");
      assert.strictEqual(resumed.params.excludeItems, true);
      assert.isFalse(fake.calls.some((call) => call.method === "session/start"));
      assert.strictEqual(harness.providerThread.nativeThreadRef?.nativeId, "saved-session");
      const snapshot = yield* harness.runtime.readThreadSnapshot!({
        providerThread: harness.providerThread,
      });
      assert.strictEqual(snapshot.providerThread.nativeThreadRef?.nativeId, "saved-session");
      assert.deepStrictEqual(snapshot.providerPayload, [nativeItem]);
      assert.strictEqual(snapshot.messages[0]?.text, "Previous answer");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { resume: true, label: "resumes the saved session" },
    { resume: false, label: "starts a fresh session" },
  ])("completes a turn after an idle host dies and $label", ({ resume }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("first");
      const recovery = yield* makeFakeMuse("second");
      const harness = yield* makeHarness(fake, INSTANCE_ID, "saved-session", recovery);
      yield* fake.disconnect();
      yield* harness.takeEvent(
        "provider_session.updated",
        (event) => event.providerSession.status === "error",
      );

      const reEnsured = yield* harness.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection(),
        runtimePolicy,
        existingProviderThread: resume
          ? harness.providerThread
          : { ...harness.providerThread, nativeThreadRef: null },
      });
      const registered = yield* recovery.takeCall(resume ? "session/resume" : "session/start");
      assert.strictEqual(registered.params.sessionId, reEnsured.nativeThreadRef?.nativeId);
      assert.strictEqual(reEnsured.id, harness.providerThread.id);
      assert.strictEqual(reEnsured.nativeThreadRef?.nativeId === "saved-session", resume);

      yield* harness.runtime.startTurn(yield* turnInput(reEnsured));
      const started = yield* recovery.takeCall("turn/start");
      yield* recovery.emit("turn/completed", {
        turnId: started.commandId,
        terminal: "completed",
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "completed");
      assert.strictEqual(terminal.providerThreadId, reEnsured.id);
      assert.strictEqual(terminal.threadDisposition, "reusable");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("discards a dead host's pending continuation before relaunching", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse("first");
      const recovery = yield* makeFakeMuse("second");
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        "saved-session",
        recovery,
        undefined,
        runtimePolicy,
        { continuationRequests: { offer: (request) => Deferred.succeed(offered, request) } },
      );
      yield* fake.emit("turn/started", { turnId: "dead-host-report" });
      const continuation = yield* Deferred.await(offered);
      assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
      yield* fake.disconnect();
      yield* harness.takeEvent(
        "provider_session.updated",
        (event) => event.providerSession.status === "error",
      );
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
      const dispatched = yield* continuation.dispatchIfCurrent!(
        Effect.die("Stale continuation dispatched"),
      );
      assert.isTrue(Option.isNone(dispatched));

      const reEnsured = yield* harness.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection(),
        runtimePolicy,
        existingProviderThread: harness.providerThread,
      });
      const input = yield* turnInput(reEnsured);
      yield* harness.runtime.startTurn({
        ...input,
        message: { ...input.message, createdBy: "agent", creationSource: "provider" },
      });
      const running = yield* harness.takeEvent("provider_turn.updated");
      assert.notStrictEqual(running.providerTurn.nativeTurnRef?.nativeId, "dead-host-report");
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("serializes interruption behind pending turn admission without losing the target", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const admission = pendingPromise<Record<string, unknown>>();
      fake.queueResponse("turn/start", admission.promise);
      const starting = yield* harness.runtime
        .startTurn(yield* turnInput(harness.providerThread))
        .pipe(Effect.forkScoped);
      const call = yield* fake.takeCall("turn/start");
      const running = yield* harness.takeEvent(
        "provider_turn.updated",
        (event) => event.providerTurn.status === "running",
      );
      const stopping = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: running.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      admission.resolve({ turnId: call.commandId });
      yield* Fiber.join(starting);
      assert.strictEqual((yield* fake.takeCall("turn/interrupt")).params.turnId, call.commandId);
      yield* fake.emit("turn/completed", { turnId: call.commandId, terminal: "cancelled" });
      yield* Fiber.join(stopping);
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps an intentionally interrupted compaction closed on ensureThread", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const recovery = yield* makeFakeMuse("replacement");
      const harness = yield* makeHarness(fake, INSTANCE_ID, undefined, recovery);
      assert.equal(
        museStaticCapabilities.context?.manualCompaction,
        harness.runtime.compactThread !== undefined,
      );
      assert.equal(
        museStaticCapabilities.tools?.introspection,
        harness.runtime.mcpApps?.listTools ? "mcp" : "none",
      );
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread));
      const running = yield* harness.takeEvent("provider_turn.updated");
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId: running.providerTurn.id,
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "interrupted");
      assert.strictEqual(terminal.threadDisposition, "broken");
      assert.strictEqual((yield* Deferred.await(harness.eventsEnded))._tag, "Success");

      const result = yield* harness.runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy,
          existingProviderThread: harness.providerThread,
        })
        .pipe(Effect.exit);
      assert.strictEqual(result._tag, "Failure");
      assert.deepStrictEqual(recovery.calls, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports a no-op compaction as a visible failure and permits another turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      fake.queueResponse("session/compact", { status: "noop", reason: "no_compactable_history" });
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread));
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "reusable");
      yield* startConversation(harness, fake, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports a compaction rejected at admission on its own terminal", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      fake.queueResponse("session/compact", new Error("command rejected: run_active"));
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread));
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.strictEqual(terminal.threadDisposition, "reusable");
      assert.include(terminal.failure?.message, "run_active");
      yield* startConversation(harness, fake, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("treats recovering an already ended turn as done", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const turn = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "completed" });
      assert.strictEqual((yield* harness.takeEvent("turn.terminal")).status, "completed");
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId: turn.providerTurn.id,
        requestRuntimeRestart: true,
      });
      yield* startConversation(harness, fake, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not acknowledge Stop on an ended turn while a background subagent runs", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const turn = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: turn.nativeId,
        item: {
          itemId: "background-child",
          kind: "subagent",
          revision: 1,
          status: "inProgress",
          turnId: turn.nativeId,
          subagentId: "subagent-1",
          controlStatus: "running",
          childSessionId: "child-session-1",
          objective: "Finish in the background",
        },
      });
      yield* harness.takeEvent("app_thread.created");
      yield* fake.emit("turn/completed", { turnId: turn.nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      const stopped = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: turn.providerTurn.id,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.exit);
      assert.strictEqual(stopped._tag, "Failure");
      assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends a compaction whose item names the held wake as its run", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { continuationRequests: { offer: (request) => Deferred.succeed(offered, request) } },
      );
      const previous = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", { turnId: previous.nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      yield* fake.emit("turn/started", { turnId: "background-wake" });
      yield* Deferred.await(offered);
      yield* fake.emit("turn/completed", { turnId: "background-wake", terminal: "completed" });
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread, 2));
      yield* fake.emit("item/completed", {
        item: {
          itemId: "manual-compact",
          kind: "compaction",
          revision: 1,
          status: "completed",
          turnId: "background-wake",
          outcome: "compacted",
        },
      });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.runOrdinal, 2);
      assert.strictEqual(terminal.status, "completed");
      assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("drops a held wake when Stop closes the compacting host", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { continuationRequests: { offer: (request) => Deferred.succeed(offered, request) } },
      );
      const previous = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", { turnId: previous.nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      yield* fake.emit("turn/started", { turnId: "background-wake" });
      const continuation = yield* Deferred.await(offered);
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread, 2));
      const running = yield* harness.takeEvent(
        "provider_turn.updated",
        (event) => event.providerTurn.status === "running",
      );
      yield* harness.runtime.interruptTurn({
        providerThread: harness.providerThread,
        providerTurnId: running.providerTurn.id,
        requestRuntimeRestart: true,
      });
      assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
      const dispatched = yield* continuation.dispatchIfCurrent!(Effect.void);
      assert.isTrue(Option.isNone(dispatched));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a running wake held when Muse declines compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const harness = yield* makeHarness(
        fake,
        INSTANCE_ID,
        undefined,
        undefined,
        undefined,
        runtimePolicy,
        { continuationRequests: { offer: (request) => Deferred.succeed(offered, request) } },
      );
      const previous = yield* startConversation(harness, fake);
      yield* fake.emit("turn/completed", { turnId: previous.nativeId, terminal: "completed" });
      yield* harness.takeEvent("turn.terminal");
      yield* fake.emit("turn/started", { turnId: "background-wake" });
      yield* Deferred.await(offered);
      fake.queueResponse("session/compact", new Error("command rejected: run_active"));
      yield* harness.runtime.compactThread!(yield* turnInput(harness.providerThread, 2));
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "failed");
      assert.isTrue(yield* harness.runtime.hasPendingBackgroundWork!);
      const stopped = yield* harness.runtime
        .interruptTurn({
          providerThread: harness.providerThread,
          providerTurnId: terminal.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.exit);
      assert.strictEqual(stopped._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("projects native todos with stable identity and removes cancelled steps", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/completed", {
        turnId: nativeId,
        item: {
          itemId: "todo-tool",
          turnId: nativeId,
          kind: "toolCall",
          tool: "write_todos",
          revision: 1,
          status: "completed",
        },
      });
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "reminder",
          turnId: nativeId,
          kind: "reminderChild",
          revision: 1,
          status: "inProgress",
          fallbackText: "Reminder child session",
        },
      });
      yield* fake.emit("session/todoListChanged", {
        items: [
          { text: " Investigate ", status: "completed" },
          { text: "Fix", status: "inProgress" },
          { text: "Discarded", status: "cancelled" },
          { text: "  ", status: "pending" },
        ],
      });
      const first = yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.type === "todo_list",
      );
      assert.strictEqual(first.turnItem.type, "todo_list");
      if (first.turnItem.type !== "todo_list") return;
      assert.deepStrictEqual(
        first.turnItem.steps.map(({ text, status }) => ({ text, status })),
        [
          { text: "Investigate", status: "completed" },
          { text: "Fix", status: "running" },
        ],
      );
      const planId = first.turnItem.planId;
      yield* fake.emit("session/todoListChanged", {
        items: [
          { text: "Investigate", status: "completed" },
          { text: "Fix", status: "completed" },
        ],
      });
      const next = yield* harness.takeEvent(
        "turn_item.updated",
        (event) => event.turnItem.type === "todo_list",
      );
      assert.strictEqual(next.turnItem.id, first.turnItem.id);
      assert.strictEqual(next.turnItem.nodeId, first.turnItem.nodeId);
      if (next.turnItem.type !== "todo_list") return;
      assert.strictEqual(next.turnItem.planId, first.turnItem.planId);
      assert.isTrue(
        harness.allEvents.some(
          (event) =>
            event.type === "plan.updated" &&
            event.plan.id === planId &&
            event.plan.status === "completed",
        ),
      );
      assert.isFalse(
        harness.allEvents.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
        ),
      );
      assert.isTrue((yield* harness.adapter.getCapabilities()).planning.emitsPlanUpdated);
      assert.isTrue((yield* harness.adapter.getCapabilities()).planning.emitsTodoList);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps each retry chain on one row that settles when the turn moves on", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const takeRetryRow = Effect.fnUntraced(function* () {
        const { turnItem } = yield* harness.takeEvent(
          "turn_item.updated",
          (event) => event.turnItem.type === "error",
        );
        return turnItem.type === "error" ? turnItem : undefined;
      });
      const retry = Effect.fnUntraced(function* (
        method: string,
        record: string,
        attempt: number,
        params: Record<string, unknown>,
      ) {
        yield* fake.emit(method, {
          turnId: nativeId,
          attempt,
          nextAttempt: attempt + 1,
          sourceRange: { first: { id: record }, last: { id: record } },
          ...params,
        });
        return yield* takeRetryRow();
      });
      const timeout = { maxAttempts: 2, retryDelayMs: 1_000, reason: "no first model event" };
      const turnRetry = yield* retry("turn/retryScheduled", "record-1", 1, timeout);
      assert.strictEqual(turnRetry?.status, "running");
      assert.strictEqual(turnRetry?.failure.message, "no first model event. Retrying in 1s.");
      assert.deepStrictEqual(turnRetry?.retry, { attempt: 1, maxAttempts: 1, retryDelayMs: 1_000 });
      const http = { maxAttempts: 10, errorKind: "server", httpStatus: 504, retryDelayMs: 1_000 };
      const modelRetry = yield* retry("turn/modelRetryScheduled", "record-2", 1, http);
      assert.strictEqual(
        modelRetry?.failure.message,
        "Model request failed (HTTP 504). Retrying in 1s.",
      );
      const nextChain = yield* retry("turn/retryScheduled", "record-3", 1, timeout);
      assert.strictEqual(new Set([turnRetry?.id, modelRetry?.id, nextChain?.id]).size, 3);
      const sameChain = yield* retry("turn/modelRetryScheduled", "record-4", 2, {
        ...http,
        httpStatus: 429,
        retryDelayMs: 60_000,
      });
      assert.strictEqual(sameChain?.id, modelRetry?.id);
      assert.deepStrictEqual(sameChain?.retry, {
        attempt: 2,
        maxAttempts: 9,
        retryDelayMs: 60_000,
      });

      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "answer",
          turnId: nativeId,
          kind: "agentMessage",
          revision: 1,
          status: "inProgress",
        },
      });
      const recovered = [yield* takeRetryRow(), yield* takeRetryRow(), yield* takeRetryRow()];
      assert.sameMembers(
        recovered.map((row) => `${row?.id} ${row?.status} ${row?.failure.message}`),
        [
          `${turnRetry?.id} completed no first model event`,
          `${nextChain?.id} completed no first model event`,
          `${sameChain?.id} completed Model request failed (HTTP 429)`,
        ],
      );

      const stalled = yield* retry("turn/modelRetryScheduled", "record-5", 1, http);
      yield* fake.emit("turn/completed", {
        turnId: nativeId,
        terminal: "failed",
        error: { message: "Muse gave up" },
      });
      const stopped = yield* takeRetryRow();
      assert.deepStrictEqual([stopped?.id, stopped?.status], [stalled?.id, "interrupted"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("opens a prompt-and-result child thread for a native subagent", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "sub-1",
          kind: "subagent",
          revision: 1,
          status: "inProgress",
          turnId: nativeId,
          subagentId: "subagent-1",
          controlStatus: "running",
          childSessionId: "child-session-1",
          objective: "Check the thing",
          role: "general-purpose",
        },
      });
      const created = yield* harness.takeEvent("app_thread.created");
      const childThreadId = created.appThread.id;
      yield* fake.emit("item/updated", {
        turnId: nativeId,
        item: {
          itemId: "sub-1",
          kind: "subagent",
          revision: 2,
          status: "inProgress",
          turnId: nativeId,
          subagentId: "subagent-1",
          controlStatus: "resultReady",
          childSessionId: "child-session-1",
          objective: "Check the thing",
          result: { summary: "All done" },
        },
      });
      const completed = yield* harness.takeEvent(
        "subagent.updated",
        (event) => event.subagent.status === "completed",
      );
      assert.strictEqual(completed.subagent.title, created.appThread.title);
      const result = yield* harness.takeEvent(
        "message.updated",
        (event) => event.message.threadId === childThreadId && event.message.role === "assistant",
      );
      assert.strictEqual(result.message.text, "All done");
      yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
      const terminal = yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("lists a running subagent under its turn item's native id as Muse reveals it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const revisions = [
        { revision: 1, status: "inProgress" },
        { revision: 2, status: "inProgress", subagentId: "" },
        { revision: 3, status: "inProgress", subagentId: "subagent-1" },
        {
          revision: 4,
          status: "inProgress",
          subagentId: "subagent-1",
          childSessionId: "child-session-1",
        },
        {
          revision: 5,
          status: "completed",
          subagentId: "subagent-1",
          childSessionId: "child-session-1",
        },
      ];
      const listed: Array<{ nativeId: string | null | undefined; roster: Array<string> }> = [];
      for (const fields of revisions) {
        yield* fake.emit(fields.revision === 1 ? "item/started" : "item/updated", {
          turnId: nativeId,
          item: { itemId: "sub-1", kind: "subagent", turnId: nativeId, ...fields },
        });
        const item = yield* harness.takeEvent(
          "turn_item.updated",
          (event) => event.turnItem.type === "subagent",
        );
        const roster = harness.allEvents.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        listed.push({
          nativeId: item.turnItem.nativeItemRef?.nativeId,
          roster:
            roster?.type === "provider_thread.updated"
              ? (roster.providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId)
              : [],
        });
      }
      assert.deepStrictEqual(listed, [
        { nativeId: "sub-1", roster: ["sub-1"] },
        { nativeId: "sub-1", roster: ["sub-1"] },
        { nativeId: "subagent-1", roster: ["subagent-1"] },
        { nativeId: "child-session-1", roster: ["child-session-1"] },
        { nativeId: "child-session-1", roster: [] },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a workflow child's first label after later revisions drop it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      const workflowItem = (revision: number, children: unknown) => ({
        itemId: "wf-1",
        kind: "workflow",
        revision,
        status: "inProgress",
        turnId: nativeId,
        entryId: "Probe workflow",
        children,
      });
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: workflowItem(1, [{ childId: "c1", attempt: 1, status: "scheduled", label: "ping" }]),
      });
      const scheduled = yield* harness.takeEvent("subagent.updated");
      assert.strictEqual(scheduled.subagent.title, "ping");
      yield* fake.emit("item/updated", {
        turnId: nativeId,
        item: workflowItem(2, [{ childId: "c1", attempt: 1, status: "started" }]),
      });
      const started = yield* harness.takeEvent(
        "subagent.updated",
        (event) => event.subagent.status === "running",
      );
      assert.strictEqual(started.subagent.title, "ping");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a workflow child that completed with a failure kind as failed", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const { nativeId } = yield* startConversation(harness, fake);
      yield* fake.emit("item/started", {
        turnId: nativeId,
        item: {
          itemId: "wf-1",
          kind: "workflow",
          revision: 1,
          status: "inProgress",
          turnId: nativeId,
          children: [
            {
              childId: "c1",
              attempt: 1,
              status: "finished",
              terminal: "completed",
              failureKind: "budget_exhausted",
            },
          ],
        },
      });
      const child = yield* harness.takeEvent("subagent.updated");
      assert.strictEqual(child.subagent.status, "failed");
      assert.strictEqual(child.subagent.result, "budget_exhausted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "qualifies durable Muse sourceRange usage, rejects stale or unmatchable sources, maps compaction counts, and separates ack from outcome",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        let providerThread = harness.providerThread;
        const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
        const attachment = {
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
          providerThreadId: providerThread.id,
          nativeThreadId: nativeSessionId,
          generation: "gen-muse-1",
        };
        const sourceRange = (
          streamKind: string,
          streamId: string,
          sequence: number,
          id = `evt-${streamId}-${sequence}`,
        ) => ({
          first: { id, sequence },
          last: { id, sequence },
          stream: { kind: streamKind, id: streamId },
        });
        const startAttached = Effect.fnUntraced(function* (ordinal: number, compact = false) {
          const base = yield* turnInput(providerThread, ordinal, harness.policy);
          const input = {
            ...base,
            contextPolicy: {
              key: { source: "thread", revision: CommandId.make("cmd-muse-policy") },
              policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
              basis: { modelSelection: base.modelSelection },
              resolution: { status: "pending", reason: "unknownWindow" },
            } satisfies ContextPolicySnapshot,
            contextPolicyAttachment: attachment,
          };
          yield* compact ? harness.runtime.compactThread!(input) : harness.runtime.startTurn(input);
          const call = yield* fake.takeCall(compact ? "session/compact" : "turn/start");
          return { nativeId: call.commandId!, input };
        });

        // 1. Live session/contextUsage during a running turn updates display only; terminal qualifies it.
        const turn1 = yield* startAttached(1);
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: turn1.input.modelSelection.model,
          promptTokens: 88_000,
          usage: { inputTokens: 88_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange("run", turn1.nativeId, 10),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 90_000,
          windowTokens: 200_000,
          viewCursor: "cur-1",
          sourceRange: sourceRange("run", turn1.nativeId, 10),
        });
        const liveUsage = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 90_000,
        );
        assert.isUndefined(liveUsage.providerThread.contextUsage?.policyMeasurement);
        yield* fake.emit("turn/completed", { turnId: turn1.nativeId, terminal: "completed" });
        const turn1Completed = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.completedAt !== null,
        );
        const turn1Thread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        providerThread = turn1Thread.providerThread;

        assert.deepStrictEqual(turn1Completed.providerTurn.tokenUsage?.policyMeasurement, {
          boundary: {
            runId: turn1.input.runId,
            attemptId: turn1.input.attemptId,
            providerTurnId: turn1Completed.providerTurn.id,
          },
          attachment,
          basis: { modelSelection: turn1.input.modelSelection, windowTokens: 200_000 },
          quality: "lowerBound",
          source: "session",
          nativeHeadId: turn1.nativeId,
          sampleOrdinal: 1,
        });
        assert.deepStrictEqual(
          turn1Thread.providerThread.contextUsage?.policyMeasurement,
          turn1Completed.providerTurn.tokenUsage?.policyMeasurement,
        );

        // 2. Late session/contextUsage matching completed root turn with advancing sequence qualifies as lowerBound at sampleOrdinal 2.
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: turn1.input.modelSelection.model,
          promptTokens: 93_000,
          usage: { inputTokens: 93_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange("run", turn1.nativeId, 11),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 95_000,
          windowTokens: 200_000,
          viewCursor: "cur-2",
          sourceRange: sourceRange("run", turn1.nativeId, 11),
        });
        const lateQualifiedThread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 95_000,
        );
        const lateQualifiedTurn = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.tokenUsage?.usedTokens === 95_000,
        );
        providerThread = lateQualifiedThread.providerThread;
        assert.isTrue(lateQualifiedThread.sessionScoped);
        assert.strictEqual(
          lateQualifiedThread.providerThread.contextUsage?.policyMeasurement?.quality,
          "lowerBound",
        );
        assert.strictEqual(
          lateQualifiedThread.providerThread.contextUsage?.policyMeasurement?.sampleOrdinal,
          2,
        );
        assert.deepStrictEqual(
          lateQualifiedTurn.providerTurn.tokenUsage?.policyMeasurement,
          lateQualifiedThread.providerThread.contextUsage?.policyMeasurement,
        );

        // 3. Stale sequence, missing sourceRange, foreign run stream, and session-only stream never qualify or copy old measurement.
        for (const [usedTokens, extra] of [
          [95_001, { sourceRange: sourceRange("run", turn1.nativeId, 11) }],
          [95_002, {}],
          [95_003, { sourceRange: sourceRange("run", "other-turn", 99) }],
          [95_004, { sourceRange: sourceRange("session", nativeSessionId, 99) }],
        ] as const) {
          yield* fake.emit("session/contextUsage", {
            usedTokens,
            windowTokens: 200_000,
            ...extra,
          });
          const updatedThread = yield* harness.takeEvent(
            "provider_thread.updated",
            (e) => e.providerThread.contextUsage?.usedTokens === usedTokens,
          );
          const updatedTurn = yield* harness.takeEvent(
            "provider_turn.updated",
            (e) => e.providerTurn.tokenUsage?.usedTokens === usedTokens,
          );
          providerThread = updatedThread.providerThread;
          assert.isUndefined(updatedThread.sessionScoped);
          assert.isUndefined(updatedThread.providerThread.contextUsage?.policyMeasurement);
          assert.isUndefined(updatedTurn.providerTurn.tokenUsage?.policyMeasurement);
        }

        // 4. Ack vs outcome: session/compact { status: "accepted" } emits no completed item; noop item fails turn.
        const turn2 = yield* startAttached(2, true);
        yield* fake.emit("item/started", {
          turnId: turn2.nativeId,
          item: {
            itemId: "cmp-noop",
            kind: "compaction",
            revision: 1,
            status: "inProgress",
            turnId: turn2.nativeId,
            trigger: "manual",
          },
        });
        const cmpRunning = yield* harness.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "compaction",
        );
        assert.strictEqual(cmpRunning.turnItem.status, "running");
        yield* fake.emit("item/completed", {
          turnId: turn2.nativeId,
          item: {
            itemId: "cmp-noop",
            kind: "compaction",
            revision: 2,
            status: "completed",
            outcome: "noop",
            reason: "below_minimum",
            turnId: turn2.nativeId,
            trigger: "manual",
          },
        });
        const cmpNoop = yield* harness.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "compaction" && e.turnItem.status !== "running",
        );
        assert.strictEqual(cmpNoop.turnItem.status, "failed");
        const turn2Terminal = yield* harness.takeEvent("turn.terminal");
        assert.strictEqual(turn2Terminal.status, "failed");

        // 5. Completed compaction maps tokensBefore/tokensAfter and invalidates pre-compaction context usage.
        const turn3 = yield* startAttached(3, true);
        yield* fake.emit("item/completed", {
          turnId: turn3.nativeId,
          item: {
            itemId: "cmp-ok",
            kind: "compaction",
            revision: 1,
            status: "completed",
            outcome: "compacted",
            tokensBefore: 140_000,
            tokensAfter: 22_000,
            text: "Compacted history",
            turnId: turn3.nativeId,
            trigger: "manual",
          },
        });
        const cmpDone = yield* harness.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "compaction",
        );
        assert(cmpDone.turnItem.type === "compaction");
        assert.strictEqual(cmpDone.turnItem.status, "completed");
        assert.strictEqual(cmpDone.turnItem.beforeTokenCount, 140_000);
        assert.strictEqual(cmpDone.turnItem.afterTokenCount, 22_000);
        const turn3Thread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        const turn3Terminal = yield* harness.takeEvent("turn.terminal");
        assert.strictEqual(turn3Terminal.status, "completed");
        assert.isNull(turn3Thread.providerThread.contextUsage);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "declines Muse policy qualification when tokenUsage modelId disagrees, is missing, or session/modelChanged shifts model",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        let providerThread = harness.providerThread;
        const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
        const attachment = {
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
          providerThreadId: providerThread.id,
          nativeThreadId: nativeSessionId,
          generation: "gen-muse-model",
        };
        const sourceRange = (streamKind: string, streamId: string, sequence: number) => ({
          first: { id: `evt-${streamId}-${sequence}`, sequence },
          last: { id: `evt-${streamId}-${sequence}`, sequence },
          stream: { kind: streamKind, id: streamId },
        });
        const startAttached = Effect.fnUntraced(function* (ordinal: number) {
          const base = yield* turnInput(providerThread, ordinal, harness.policy);
          const input = {
            ...base,
            contextPolicy: {
              key: { source: "thread", revision: CommandId.make("cmd-muse-policy") },
              policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
              basis: { modelSelection: base.modelSelection },
              resolution: { status: "pending", reason: "unknownWindow" },
            } satisfies ContextPolicySnapshot,
            contextPolicyAttachment: attachment,
          };
          yield* harness.runtime.startTurn(input);
          const call = yield* fake.takeCall("turn/start");
          return { nativeId: call.commandId!, input };
        });

        // 1. Mismatched modelId in session/tokenUsage for the same durable sourceRange declines qualification.
        const turn1 = yield* startAttached(1);
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: "different-model-b",
          promptTokens: 88_000,
          usage: { inputTokens: 88_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange("run", turn1.nativeId, 10),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 90_000,
          windowTokens: 200_000,
          sourceRange: sourceRange("run", turn1.nativeId, 10),
        });
        yield* fake.emit("turn/completed", { turnId: turn1.nativeId, terminal: "completed" });
        const turn1Done = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.completedAt !== null,
        );
        const thread1Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        providerThread = thread1Done.providerThread;
        assert.isUndefined(turn1Done.providerTurn.tokenUsage?.policyMeasurement);
        assert.isUndefined(thread1Done.providerThread.contextUsage?.policyMeasurement);

        // 2. Missing durable tokenUsage modelId declines qualification even when sourceRange matches.
        const turn2 = yield* startAttached(2);
        yield* fake.emit("session/contextUsage", {
          usedTokens: 91_000,
          windowTokens: 200_000,
          sourceRange: sourceRange("run", turn2.nativeId, 10),
        });
        yield* fake.emit("turn/completed", { turnId: turn2.nativeId, terminal: "completed" });
        const turn2Done = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.completedAt !== null,
        );
        const thread2Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        providerThread = thread2Done.providerThread;
        assert.isUndefined(turn2Done.providerTurn.tokenUsage?.policyMeasurement);
        assert.isUndefined(thread2Done.providerThread.contextUsage?.policyMeasurement);

        // 3. session/modelChanged shifting to another model while idle invalidates late qualification.
        const turn3 = yield* startAttached(3);
        yield* fake.emit("session/tokenUsage", {
          turnId: turn3.nativeId,
          modelId: turn3.input.modelSelection.model,
          promptTokens: 80_000,
          usage: { inputTokens: 80_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange("run", turn3.nativeId, 10),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 82_000,
          windowTokens: 200_000,
          sourceRange: sourceRange("run", turn3.nativeId, 10),
        });
        yield* fake.emit("turn/completed", { turnId: turn3.nativeId, terminal: "completed" });
        yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.completedAt !== null,
        );
        const thread3Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        providerThread = thread3Done.providerThread;
        assert.isDefined(thread3Done.providerThread.contextUsage?.policyMeasurement);

        yield* fake.emit("session/modelChanged", {
          modelId: "different-model-c",
          providerId: "meta",
          source: "user",
          sourceRange: sourceRange("session", nativeSessionId, 11),
        });
        yield* fake.emit("session/tokenUsage", {
          turnId: turn3.nativeId,
          modelId: turn3.input.modelSelection.model,
          promptTokens: 84_000,
          usage: { inputTokens: 84_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange("run", turn3.nativeId, 11),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 86_000,
          windowTokens: 200_000,
          sourceRange: sourceRange("run", turn3.nativeId, 11),
        });
        const lateAfterChange = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 86_000,
        );
        assert.isUndefined(lateAfterChange.providerThread.contextUsage?.policyMeasurement);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("excludes joined Muse runs from root policy qualification and sequence tracking", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      let providerThread = harness.providerThread;
      const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
      const attachment = {
        providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
        providerThreadId: providerThread.id,
        nativeThreadId: nativeSessionId,
        generation: "gen-muse-joined",
      };
      const sourceRange = (streamId: string, sequence: number) => ({
        first: { id: `evt-${streamId}-${sequence}`, sequence },
        last: { id: `evt-${streamId}-${sequence}`, sequence },
        stream: { kind: "run", id: streamId },
      });
      const startAttached = Effect.fnUntraced(function* (ordinal: number) {
        const base = yield* turnInput(providerThread, ordinal, harness.policy);
        const input = {
          ...base,
          contextPolicy: {
            key: { source: "thread", revision: CommandId.make("cmd-muse-policy") },
            policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
            basis: { modelSelection: base.modelSelection },
            resolution: { status: "pending", reason: "unknownWindow" },
          } satisfies ContextPolicySnapshot,
          contextPolicyAttachment: attachment,
        };
        yield* harness.runtime.startTurn(input);
        const call = yield* fake.takeCall("turn/start");
        return { nativeId: call.commandId!, input };
      });

      // 1. Joined native run B supplies only B's run-stream usage while root run A has none.
      //    Root run A must NOT qualify using B's stream.
      const turnA = yield* startAttached(1);
      const joinedRunId = "native-joined-run-b";
      yield* fake.emit("turn/started", { turnId: joinedRunId });
      yield* fake.emit("session/tokenUsage", {
        turnId: joinedRunId,
        modelId: turnA.input.modelSelection.model,
        promptTokens: 70_000,
        usage: { inputTokens: 70_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
        sourceRange: sourceRange(joinedRunId, 50),
      });
      yield* fake.emit("session/contextUsage", {
        usedTokens: 72_000,
        windowTokens: 200_000,
        sourceRange: sourceRange(joinedRunId, 50),
      });
      yield* fake.emit("turn/completed", { turnId: turnA.nativeId, terminal: "completed" });
      const turnADone = yield* harness.takeEvent(
        "provider_turn.updated",
        (e) => e.providerTurn.completedAt !== null,
      );
      const threadADone = yield* harness.takeEvent(
        "provider_thread.updated",
        (e) => e.providerThread.status === "idle",
      );
      yield* harness.takeEvent("turn.terminal");
      providerThread = threadADone.providerThread;
      assert.isUndefined(turnADone.providerTurn.tokenUsage?.policyMeasurement);
      assert.isUndefined(threadADone.providerThread.contextUsage?.policyMeasurement);

      // Late usage on joined run B must also never qualify for completed root run A.
      yield* fake.emit("session/tokenUsage", {
        turnId: joinedRunId,
        modelId: turnA.input.modelSelection.model,
        promptTokens: 74_000,
        usage: { inputTokens: 74_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
        sourceRange: sourceRange(joinedRunId, 51),
      });
      yield* fake.emit("session/contextUsage", {
        usedTokens: 76_000,
        windowTokens: 200_000,
        sourceRange: sourceRange(joinedRunId, 51),
      });
      const lateJoined = yield* harness.takeEvent(
        "provider_thread.updated",
        (e) => e.providerThread.contextUsage?.usedTokens === 76_000,
      );
      const lateJoinedTurn = yield* harness.takeEvent(
        "provider_turn.updated",
        (e) => e.providerTurn.tokenUsage?.usedTokens === 76_000,
      );
      assert.isUndefined(lateJoined.providerThread.contextUsage?.policyMeasurement);
      assert.isUndefined(lateJoinedTurn.providerTurn.tokenUsage?.policyMeasurement);

      // 2. Joined run B sequence 50 must not suppress root run C sequence 5.
      const turnC = yield* startAttached(2);
      const joinedRunC = "native-joined-run-c2";
      yield* fake.emit("turn/started", { turnId: joinedRunC });
      yield* fake.emit("session/tokenUsage", {
        turnId: joinedRunC,
        modelId: turnC.input.modelSelection.model,
        promptTokens: 50_000,
        usage: { inputTokens: 50_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
        sourceRange: sourceRange(joinedRunC, 50),
      });
      yield* fake.emit("session/contextUsage", {
        usedTokens: 51_000,
        windowTokens: 200_000,
        sourceRange: sourceRange(joinedRunC, 50),
      });
      yield* fake.emit("session/tokenUsage", {
        turnId: turnC.nativeId,
        modelId: turnC.input.modelSelection.model,
        promptTokens: 60_000,
        usage: { inputTokens: 60_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
        sourceRange: sourceRange(turnC.nativeId, 5),
      });
      yield* fake.emit("session/contextUsage", {
        usedTokens: 62_000,
        windowTokens: 200_000,
        sourceRange: sourceRange(turnC.nativeId, 5),
      });
      yield* fake.emit("turn/completed", { turnId: turnC.nativeId, terminal: "completed" });
      const turnCDone = yield* harness.takeEvent(
        "provider_turn.updated",
        (e) => e.providerTurn.completedAt !== null,
      );
      const threadCDone = yield* harness.takeEvent(
        "provider_thread.updated",
        (e) => e.providerThread.status === "idle",
      );
      yield* harness.takeEvent("turn.terminal");
      assert.strictEqual(turnCDone.providerTurn.tokenUsage?.usedTokens, 62_000);
      assert.strictEqual(
        turnCDone.providerTurn.tokenUsage?.policyMeasurement?.quality,
        "lowerBound",
      );
      assert.strictEqual(
        turnCDone.providerTurn.tokenUsage?.policyMeasurement?.nativeHeadId,
        turnC.nativeId,
      );
      assert.deepStrictEqual(
        threadCDone.providerThread.contextUsage?.policyMeasurement,
        turnCDone.providerTurn.tokenUsage?.policyMeasurement,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "preserves newer Muse usage on older compaction replay, parks unplaced compaction, and fences idle compaction",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        let providerThread = harness.providerThread;
        const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
        const attachment = {
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
          providerThreadId: providerThread.id,
          nativeThreadId: nativeSessionId,
          generation: "gen-muse-p1-4",
        };
        const sourceRange = (streamId: string, sequence: number) => ({
          first: { id: `evt-${streamId}-${sequence}`, sequence },
          last: { id: `evt-${streamId}-${sequence}`, sequence },
          stream: { kind: "run", id: streamId },
        });
        const startAttached = Effect.fnUntraced(function* (ordinal: number) {
          const base = yield* turnInput(providerThread, ordinal, harness.policy);
          const input = {
            ...base,
            contextPolicy: {
              key: { source: "thread", revision: CommandId.make("cmd-muse-policy") },
              policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
              basis: { modelSelection: base.modelSelection },
              resolution: { status: "pending", reason: "unknownWindow" },
            } satisfies ContextPolicySnapshot,
            contextPolicyAttachment: attachment,
          };
          yield* harness.runtime.startTurn(input);
          const call = yield* fake.takeCall("turn/start");
          return { nativeId: call.commandId!, input };
        });

        // 1. Sequence 20 sample then replayed older compaction at sequence 15 keeps sequence 20.
        const turn1 = yield* startAttached(1);
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: turn1.input.modelSelection.model,
          promptTokens: 22_000,
          usage: { inputTokens: 22_000, outputTokens: 2_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn1.nativeId, 20),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 24_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn1.nativeId, 20),
        });
        yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 24_000,
        );
        yield* fake.emit("item/completed", {
          turnId: turn1.nativeId,
          sourceRange: sourceRange(turn1.nativeId, 15),
          item: {
            itemId: "auto-cmp-old",
            kind: "compaction",
            revision: 1,
            status: "completed",
            outcome: "compacted",
            turnId: turn1.nativeId,
          },
        });
        yield* fake.emit("turn/completed", { turnId: turn1.nativeId, terminal: "completed" });
        const turn1Done = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.completedAt !== null,
        );
        const thread1Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        providerThread = thread1Done.providerThread;
        assert.strictEqual(turn1Done.providerTurn.tokenUsage?.usedTokens, 24_000);
        assert.isDefined(turn1Done.providerTurn.tokenUsage?.policyMeasurement);
        assert.strictEqual(thread1Done.providerThread.contextUsage?.usedTokens, 24_000);
        assert.isDefined(thread1Done.providerThread.contextUsage?.policyMeasurement);

        // 2. Idle compaction fences the previous late boundary so a late seq 21 cannot qualify.
        yield* fake.emit("item/completed", {
          turnId: turn1.nativeId,
          item: {
            itemId: "idle-cmp",
            kind: "compaction",
            revision: 1,
            status: "completed",
            outcome: "compacted",
            turnId: turn1.nativeId,
          },
        });
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: turn1.input.modelSelection.model,
          promptTokens: 25_000,
          usage: { inputTokens: 25_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn1.nativeId, 21),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 26_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn1.nativeId, 21),
        });
        const lateAfterIdleCmp = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 26_000,
        );
        yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.tokenUsage?.usedTokens === 26_000,
        );
        providerThread = lateAfterIdleCmp.providerThread;
        assert.isUndefined(lateAfterIdleCmp.providerThread.contextUsage?.policyMeasurement);

        // 3. Unplaced compaction (no sourceRange) parks qualification for delayed seq 11 on that turn.
        const turn2 = yield* startAttached(2);
        yield* fake.emit("session/tokenUsage", {
          turnId: turn2.nativeId,
          modelId: turn2.input.modelSelection.model,
          promptTokens: 80_000,
          usage: { inputTokens: 80_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn2.nativeId, 10),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 81_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn2.nativeId, 10),
        });
        yield* fake.emit("item/completed", {
          turnId: turn2.nativeId,
          item: {
            itemId: "cmp-unplaced",
            kind: "compaction",
            revision: 1,
            status: "completed",
            outcome: "compacted",
            turnId: turn2.nativeId,
          },
        });
        yield* fake.emit("session/tokenUsage", {
          turnId: turn2.nativeId,
          modelId: turn2.input.modelSelection.model,
          promptTokens: 85_000,
          usage: { inputTokens: 85_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn2.nativeId, 11),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 86_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn2.nativeId, 11),
        });
        yield* fake.emit("turn/completed", { turnId: turn2.nativeId, terminal: "completed" });
        const turn2Done = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.completedAt !== null,
        );
        const thread2Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        assert.isUndefined(turn2Done.providerTurn.tokenUsage?.policyMeasurement);
        assert.isUndefined(thread2Done.providerThread.contextUsage?.policyMeasurement);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["absent", "unsupportedThreshold"] as const)(
    "preserves Muse baseline behavior when contextPolicy is %s",
    (policyMode) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse();
        const harness = yield* makeHarness(fake);
        let providerThread = harness.providerThread;
        const attachment = {
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
          providerThreadId: providerThread.id,
          nativeThreadId: providerThread.nativeThreadRef!.nativeId!,
          generation: "gen-muse-policyless",
        };
        const sourceRange = (runId: string, sequence: number) => ({
          stream: { kind: "run" as const, id: runId },
          first: { id: `${runId}-ev-${sequence}`, sequence },
          last: { id: `${runId}-ev-${sequence}`, sequence },
        });
        const parkedPolicyFor = (selection: ModelSelection): ContextPolicySnapshot | undefined =>
          policyMode === "absent"
            ? undefined
            : {
                key: { source: "thread", revision: CommandId.make("cmd-muse-unsupported") },
                policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
                basis: { modelSelection: selection },
                resolution: { status: "parked", reason: "unsupportedThreshold" },
              };

        // 1. Ordinary turn without admitted policy does not emit policyMeasurement or sessionScoped late update.
        const base1 = yield* turnInput(providerThread, 1, harness.policy);
        const policy1 = parkedPolicyFor(base1.modelSelection);
        yield* harness.runtime.startTurn({
          ...base1,
          ...(policy1 === undefined ? {} : { contextPolicy: policy1 }),
          contextPolicyAttachment: attachment,
        });
        const started1 = yield* fake.takeCall("turn/start");
        const nativeId1 = started1.commandId!;
        yield* fake.emit("session/tokenUsage", {
          turnId: nativeId1,
          modelId: base1.modelSelection.model,
          promptTokens: 89_000,
          usage: { inputTokens: 89_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(nativeId1, 10),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 90_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(nativeId1, 10),
        });
        yield* fake.emit("turn/completed", { turnId: nativeId1, terminal: "completed" });
        const turn1Done = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.completedAt !== null,
        );
        const thread1Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        assert.equal(turn1Done.providerTurn.tokenUsage?.usedTokens, 90_000);
        assert.isUndefined(turn1Done.providerTurn.tokenUsage?.policyMeasurement);
        assert.isUndefined(thread1Done.providerThread.contextUsage?.policyMeasurement);

        // Idle session/modelChanged must NOT mutate session.model or trigger an extra session/setModel RPC.
        // Emit it before the late session/contextUsage so the contextUsage event deterministically orders it.
        yield* fake.emit("session/modelChanged", { modelId: "muse-other-model" });

        // Late idle usage without admitted policy must stay unqualified and non-sessionScoped.
        yield* fake.emit("session/tokenUsage", {
          turnId: nativeId1,
          modelId: base1.modelSelection.model,
          promptTokens: 95_000,
          usage: { inputTokens: 95_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(nativeId1, 11),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 96_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(nativeId1, 11),
        });
        const lateThread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 96_000,
        );
        assert.isUndefined(lateThread.providerThread.contextUsage?.policyMeasurement);
        assert.isUndefined(lateThread.sessionScoped);

        // 2. Compaction without admitted policy keeps tool_call node kind, omits counts, and preserves display contextUsage.
        providerThread = lateThread.providerThread;
        const base2 = yield* turnInput(providerThread, 2, harness.policy);
        const policy2 = parkedPolicyFor(base2.modelSelection);
        yield* harness.runtime.startTurn({
          ...base2,
          ...(policy2 === undefined ? {} : { contextPolicy: policy2 }),
          contextPolicyAttachment: attachment,
        });
        const started2 = yield* fake.takeCall("turn/start");
        const nativeId2 = started2.commandId!;
        assert.deepEqual(
          fake.calls.map((c) => c.method).filter((m) => m === "session/setModel"),
          [],
        );
        yield* fake.emit("item/completed", {
          item: {
            itemId: "cmp-pl-1",
            turnId: nativeId2,
            kind: "compaction",
            status: "completed",
            revision: 1,
            outcome: "compacted",
            summary: ["Compacted"],
            tokensBefore: 120_000,
            tokensAfter: 20_000,
          },
          sourceRange: sourceRange(nativeId2, 20),
        });
        const cmpNode = yield* harness.takeEvent(
          "node.updated",
          (e) => e.node.nativeItemRef?.nativeId?.includes("cmp-pl-1") === true,
        );
        const cmpItem = yield* harness.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "compaction",
        );
        assert.equal(cmpNode.node.kind, "tool_call");
        assert(cmpItem.turnItem.type === "compaction");
        assert.isUndefined(cmpItem.turnItem.beforeTokenCount);
        assert.isUndefined(cmpItem.turnItem.afterTokenCount);
        yield* fake.emit("turn/completed", { turnId: nativeId2, terminal: "completed" });
        const thread2Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        assert.equal(thread2Done.providerThread.contextUsage?.usedTokens, 96_000);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "retires Muse policy evidence across passive snapshots, host relaunch, and idle native wakes",
    () =>
      Effect.gen(function* () {
        const fake1 = yield* makeFakeMuse("p2-2-host-1");
        const fake2 = yield* makeFakeMuse("p2-2-host-2");
        const harness = yield* makeHarness(fake1, INSTANCE_ID, "saved-p2-2-session", fake2);
        const providerThread = harness.providerThread;
        const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
        const attachment = {
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
          providerThreadId: providerThread.id,
          nativeThreadId: nativeSessionId,
          generation: "gen-muse-p2-2",
        };
        const sourceRange = (streamId: string, sequence: number) => ({
          first: { id: `evt-${streamId}-${sequence}`, sequence },
          last: { id: `evt-${streamId}-${sequence}`, sequence },
          stream: { kind: "run", id: streamId },
        });
        const base1 = yield* turnInput(providerThread, 1, harness.policy);
        yield* harness.runtime.startTurn({
          ...base1,
          contextPolicy: {
            key: { source: "thread", revision: CommandId.make("cmd-muse-p2-2") },
            policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
            basis: { modelSelection: base1.modelSelection },
            resolution: { status: "pending", reason: "unknownWindow" },
          } satisfies ContextPolicySnapshot,
          contextPolicyAttachment: attachment,
        });
        const started1 = yield* fake1.takeCall("turn/start");
        const nativeId1 = started1.commandId!;
        yield* fake1.emit("session/tokenUsage", {
          turnId: nativeId1,
          modelId: base1.modelSelection.model,
          promptTokens: 80_000,
          usage: { inputTokens: 80_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(nativeId1, 10),
        });
        yield* fake1.emit("session/contextUsage", {
          usedTokens: 81_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(nativeId1, 10),
        });
        yield* fake1.emit("turn/completed", { turnId: nativeId1, terminal: "completed" });
        const settledThread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle" && e.providerThread.lastRunOrdinal === 1,
        );
        yield* harness.takeEvent("turn.terminal");
        assert.isDefined(settledThread.providerThread.contextUsage?.policyMeasurement);

        // 1. Passive readThreadSnapshot strips policyMeasurement while preserving display usage.
        const snap = yield* harness.runtime.readThreadSnapshot({
          providerThread: settledThread.providerThread,
        });
        assert.equal(snap.providerThread.contextUsage?.usedTokens, 81_000);
        assert.isUndefined(snap.providerThread.contextUsage?.policyMeasurement);

        // 2. Idle host failure + relaunch on same native session ID retires lastCompletedBoundary.
        yield* fake1.disconnect();
        yield* harness.takeEvent(
          "provider_session.updated",
          (e) => e.providerSession.status === "error",
        );
        const reEnsured = yield* harness.runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy: harness.policy,
          existingProviderThread: settledThread.providerThread,
        });
        assert.isUndefined(reEnsured.contextUsage?.policyMeasurement);
        yield* fake2.emit("session/tokenUsage", {
          turnId: nativeId1,
          modelId: base1.modelSelection.model,
          promptTokens: 90_000,
          usage: { inputTokens: 90_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(nativeId1, 11),
        });
        yield* fake2.emit("session/contextUsage", {
          usedTokens: 91_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(nativeId1, 11),
        });
        const replayedThread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 91_000,
        );
        assert.isUndefined(replayedThread.providerThread.contextUsage?.policyMeasurement);
        assert.isUndefined(replayedThread.sessionScoped);

        // 3. A new native wake starting while idle disarms the previous late boundary.
        const base2 = yield* turnInput(reEnsured, 2, harness.policy);
        yield* harness.runtime.startTurn({
          ...base2,
          contextPolicy: {
            key: { source: "thread", revision: CommandId.make("cmd-muse-p2-2-b") },
            policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
            basis: { modelSelection: base2.modelSelection },
            resolution: { status: "pending", reason: "unknownWindow" },
          } satisfies ContextPolicySnapshot,
          contextPolicyAttachment: attachment,
        });
        const started2 = yield* fake2.takeCall("turn/start");
        const nativeId2 = started2.commandId!;
        yield* fake2.emit("turn/completed", { turnId: nativeId2, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");

        yield* fake2.emit("turn/started", { turnId: "native-wake-turn-3" });
        yield* fake2.emit("session/tokenUsage", {
          turnId: nativeId2,
          modelId: base2.modelSelection.model,
          promptTokens: 95_000,
          usage: { inputTokens: 95_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(nativeId2, 20),
        });
        yield* fake2.emit("session/contextUsage", {
          usedTokens: 96_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(nativeId2, 20),
        });
        const wakeLateThread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 96_000,
        );
        assert.isUndefined(wakeLateThread.providerThread.contextUsage?.policyMeasurement);
        assert.isUndefined(wakeLateThread.sessionScoped);

        // 4. Same-binding ensureThread/resumeThread strips cached policyMeasurement and disarms late boundary.
        const runQualifiedOnFake2 = Effect.fnUntraced(function* (
          ordinal: number,
          baseThread: OrchestrationV2ProviderThread,
          seq: number,
          usedTokens: number,
        ) {
          const base = yield* turnInput(baseThread, ordinal, harness.policy);
          yield* harness.runtime.startTurn({
            ...base,
            contextPolicy: {
              key: { source: "thread", revision: CommandId.make(`cmd-muse-p2-2-${ordinal}`) },
              policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
              basis: { modelSelection: base.modelSelection },
              resolution: { status: "pending", reason: "unknownWindow" },
            } satisfies ContextPolicySnapshot,
            contextPolicyAttachment: attachment,
          });
          const started = yield* fake2.takeCall("turn/start");
          const nativeId = started.commandId!;
          yield* fake2.emit("session/tokenUsage", {
            turnId: nativeId,
            modelId: base.modelSelection.model,
            promptTokens: usedTokens - 1_000,
            usage: {
              inputTokens: usedTokens - 1_000,
              outputTokens: 1_000,
              cachedTokens: 0,
              reasoningTokens: 0,
            },
            sourceRange: sourceRange(nativeId, seq),
          });
          yield* fake2.emit("session/contextUsage", {
            usedTokens,
            windowTokens: 200_000,
            sourceRange: sourceRange(nativeId, seq),
          });
          yield* fake2.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
          const turnDone = yield* harness.takeEvent(
            "provider_turn.updated",
            (e) => e.providerTurn.completedAt !== null && e.providerTurn.ordinal === ordinal,
          );
          const threadDone = yield* harness.takeEvent(
            "provider_thread.updated",
            (e) =>
              e.providerThread.status === "idle" && e.providerThread.lastRunOrdinal === ordinal,
          );
          yield* harness.takeEvent("turn.terminal");
          assert.isDefined(threadDone.providerThread.contextUsage?.policyMeasurement);
          return {
            nativeId,
            model: base.modelSelection.model,
            turn: turnDone.providerTurn,
            thread: threadDone.providerThread,
          };
        });

        const t3 = yield* runQualifiedOnFake2(3, wakeLateThread.providerThread, 30, 70_000);
        const sameBinding = yield* harness.runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection(),
          runtimePolicy: harness.policy,
          existingProviderThread: t3.thread,
        });
        assert.equal(sameBinding.contextUsage?.usedTokens, 70_000);
        assert.isUndefined(sameBinding.contextUsage?.policyMeasurement);
        yield* fake2.emit("session/tokenUsage", {
          turnId: t3.nativeId,
          modelId: t3.model,
          promptTokens: 71_000,
          usage: { inputTokens: 71_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(t3.nativeId, 31),
        });
        yield* fake2.emit("session/contextUsage", {
          usedTokens: 72_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(t3.nativeId, 31),
        });
        const afterSameBinding = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 72_000,
        );
        assert.isUndefined(afterSameBinding.providerThread.contextUsage?.policyMeasurement);

        // 5. Idle recovery Stop retires lastCompletedBoundary and emits sessionScoped clear.
        const t4 = yield* runQualifiedOnFake2(4, afterSameBinding.providerThread, 40, 75_000);
        yield* harness.runtime.interruptTurn({
          providerThread: t4.thread,
          providerTurnId: t4.turn.id,
          requestRuntimeRestart: true,
        });
        const stopClear = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) =>
            e.sessionScoped === true &&
            e.providerThread.contextUsage?.policyMeasurement === undefined,
        );
        assert.equal(stopClear.providerThread.contextUsage?.usedTokens, 75_000);
        yield* fake2.emit("session/tokenUsage", {
          turnId: t4.nativeId,
          modelId: t4.model,
          promptTokens: 76_000,
          usage: { inputTokens: 76_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(t4.nativeId, 41),
        });
        yield* fake2.emit("session/contextUsage", {
          usedTokens: 77_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(t4.nativeId, 41),
        });
        const afterStopLate = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 77_000,
        );
        assert.isUndefined(afterStopLate.providerThread.contextUsage?.policyMeasurement);

        // 6. Idle session/modelChanged emits sessionScoped clear and disarms late boundary.
        const t5 = yield* runQualifiedOnFake2(5, afterStopLate.providerThread, 50, 82_000);
        yield* fake2.emit("session/modelChanged", { modelId: "different-idle-model" });
        const modelClear = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) =>
            e.sessionScoped === true &&
            e.providerThread.contextUsage?.policyMeasurement === undefined,
        );
        assert.equal(modelClear.providerThread.contextUsage?.usedTokens, 82_000);
        yield* fake2.emit("session/tokenUsage", {
          turnId: t5.nativeId,
          modelId: t5.model,
          promptTokens: 82_500,
          usage: { inputTokens: 82_500, outputTokens: 500, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(t5.nativeId, 51),
        });
        yield* fake2.emit("session/contextUsage", {
          usedTokens: 83_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(t5.nativeId, 51),
        });
        const afterModelChangeLate = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 83_000,
        );
        assert.isUndefined(afterModelChangeLate.providerThread.contextUsage?.policyMeasurement);

        // 7. Idle compaction emits sessionScoped clear so ProviderSessionManager persists it without subscribers.
        const t6 = yield* runQualifiedOnFake2(6, afterModelChangeLate.providerThread, 60, 84_000);
        yield* fake2.emit("item/completed", {
          turnId: t6.nativeId,
          sourceRange: sourceRange(t6.nativeId, 61),
          item: {
            itemId: "idle-cmp-p2-2",
            kind: "compaction",
            revision: 1,
            status: "completed",
            outcome: "compacted",
            turnId: t6.nativeId,
          },
        });
        const cmpClear = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) =>
            e.sessionScoped === true &&
            e.providerThread.contextUsage?.policyMeasurement === undefined,
        );
        assert.equal(cmpClear.providerThread.contextUsage?.usedTokens, 84_000);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "tracks Muse boundary qualification only for the active run and latest eligible boundary",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("p2-3-muse");
        const harness = yield* makeHarness(fake);
        let providerThread = harness.providerThread;
        const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
        const attachment = {
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
          providerThreadId: providerThread.id,
          nativeThreadId: nativeSessionId,
          generation: "gen-muse-p2-3",
        };
        const sourceRange = (streamId: string, sequence: number) => ({
          first: { id: `evt-${streamId}-${sequence}`, sequence },
          last: { id: `evt-${streamId}-${sequence}`, sequence },
          stream: { kind: "run", id: streamId },
        });
        const runTurn = Effect.fnUntraced(function* (
          ordinal: number,
          seq: number,
          usedTokens: number,
        ) {
          const base = yield* turnInput(providerThread, ordinal, harness.policy);
          yield* harness.runtime.startTurn({
            ...base,
            contextPolicy: {
              key: { source: "thread", revision: CommandId.make("cmd-muse-p2-3") },
              policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
              basis: { modelSelection: base.modelSelection },
              resolution: { status: "pending", reason: "unknownWindow" },
            } satisfies ContextPolicySnapshot,
            contextPolicyAttachment: attachment,
          });
          const started = yield* fake.takeCall("turn/start");
          const nativeId = started.commandId!;
          yield* fake.emit("session/tokenUsage", {
            turnId: nativeId,
            modelId: base.modelSelection.model,
            promptTokens: usedTokens - 1_000,
            usage: {
              inputTokens: usedTokens - 1_000,
              outputTokens: 1_000,
              cachedTokens: 0,
              reasoningTokens: 0,
            },
            sourceRange: sourceRange(nativeId, seq),
          });
          yield* fake.emit("session/contextUsage", {
            usedTokens,
            windowTokens: 200_000,
            sourceRange: sourceRange(nativeId, seq),
          });
          yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
          const settled = yield* harness.takeEvent(
            "provider_thread.updated",
            (e) =>
              e.providerThread.status === "idle" && e.providerThread.lastRunOrdinal === ordinal,
          );
          yield* harness.takeEvent("turn.terminal");
          providerThread = settled.providerThread;
          return { nativeId, model: base.modelSelection.model, settled };
        });

        const turn1 = yield* runTurn(1, 50, 70_000);
        assert.equal(
          turn1.settled.providerThread.contextUsage?.policyMeasurement?.sampleOrdinal,
          1,
        );

        // Turn 2 has a lower stream-local sequence than turn 1 and still qualifies cleanly.
        const turn2 = yield* runTurn(2, 5, 80_000);
        assert.equal(
          turn2.settled.providerThread.contextUsage?.policyMeasurement?.sampleOrdinal,
          2,
        );

        // Late update for older turn 1 (even at sequence 51 > 50) cannot qualify once turn 2 settled.
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: turn1.model,
          promptTokens: 74_000,
          usage: { inputTokens: 74_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn1.nativeId, 51),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 75_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn1.nativeId, 51),
        });
        const oldLate = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 75_000,
        );
        assert.isUndefined(oldLate.providerThread.contextUsage?.policyMeasurement);

        // Late update for the latest boundary (turn 2, sequence 6) still qualifies via compact boundary state.
        yield* fake.emit("session/tokenUsage", {
          turnId: turn2.nativeId,
          modelId: turn2.model,
          promptTokens: 84_000,
          usage: { inputTokens: 84_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn2.nativeId, 6),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 85_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn2.nativeId, 6),
        });
        const latestLate = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 85_000,
        );
        assert.equal(latestLate.providerThread.contextUsage?.policyMeasurement?.sampleOrdinal, 3);
        assert.equal(latestLate.sessionScoped, true);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "tolerates unrecognized or unordered Muse provenance and optional counts without failing display or terminal paths",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("p3-1-muse");
        const harness = yield* makeHarness(fake);
        const providerThread = harness.providerThread;
        const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
        const attachment = {
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
          providerThreadId: providerThread.id,
          nativeThreadId: nativeSessionId,
          generation: "gen-muse-p3-1",
        };
        const base = yield* turnInput(providerThread, 1, harness.policy);
        yield* harness.runtime.startTurn({
          ...base,
          contextPolicy: {
            key: { source: "thread", revision: CommandId.make("cmd-muse-p3-1") },
            policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
            basis: { modelSelection: base.modelSelection },
            resolution: { status: "pending", reason: "unknownWindow" },
          } satisfies ContextPolicySnapshot,
          contextPolicyAttachment: attachment,
        });
        const started = yield* fake.takeCall("turn/start");
        const nativeId = started.commandId!;

        // 1. Legacy-compatible session/contextUsage with partial sourceRange and empty viewCursor updates display without host failure.
        yield* fake.emit("session/contextUsage", {
          usedTokens: 42_000,
          windowTokens: 200_000,
          viewCursor: "",
          sourceRange: { stream: { kind: "run", id: nativeId } },
        });
        const partialUsage = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 42_000,
        );
        assert.isUndefined(partialUsage.providerThread.contextUsage?.policyMeasurement);

        // 2. Inverted/unordered sourceRange (first.sequence > last.sequence) stays display-only and never qualifies.
        yield* fake.emit("session/tokenUsage", {
          turnId: nativeId,
          modelId: base.modelSelection.model,
          promptTokens: 59_000,
          usage: { inputTokens: 59_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: {
            first: { id: "evt-20", sequence: 20 },
            last: { id: "evt-10", sequence: 10 },
            stream: { kind: "run", id: nativeId },
          },
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 60_000,
          windowTokens: 200_000,
          sourceRange: {
            first: { id: "evt-20", sequence: 20 },
            last: { id: "evt-10", sequence: 10 },
            stream: { kind: "run", id: nativeId },
          },
        });
        const invertedUsage = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 60_000,
        );
        assert.isUndefined(invertedUsage.providerThread.contextUsage?.policyMeasurement);

        // 3. session/tokenUsage with unrecognized sourceRange and non-string modelId does not break billing/host.
        yield* fake.emit("session/tokenUsage", {
          turnId: nativeId,
          modelId: { id: base.modelSelection.model },
          promptTokens: 61_000,
          usage: { inputTokens: 61_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: { stream: { kind: "run", id: nativeId } },
        });

        // 4. Compaction item with unrecognized optional counts and partial sourceRange still projects cleanly.
        yield* fake.emit("item/completed", {
          sourceRange: { stream: { kind: "run", id: nativeId } },
          item: {
            itemId: "cmp-p3-1",
            kind: "compaction",
            revision: 1,
            status: "completed",
            turnId: nativeId,
            outcome: "compacted",
            text: "Compacted safely",
            tokensBefore: "n/a",
            tokensAfter: -5,
          },
        });
        const compItem = yield* harness.takeEvent(
          "turn_item.updated",
          (e) => e.turnItem.type === "compaction",
        );
        assert(compItem.turnItem.type === "compaction");
        assert.equal(compItem.turnItem.status, "completed");
        assert.isUndefined(compItem.turnItem.beforeTokenCount);
        assert.isUndefined(compItem.turnItem.afterTokenCount);

        // 5. turn/completed with unrecognized sourceRange settles cleanly as completed without host failure.
        yield* fake.emit("turn/completed", {
          turnId: nativeId,
          terminal: "completed",
          sourceRange: { unexpected: true },
        });
        const terminal = yield* harness.takeEvent("turn.terminal");
        assert.equal(terminal.status, "completed");
        assert.isNull(terminal.failure);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "prevents stale Muse floor publication across pending newer readings and completes cross-terminal joins",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeMuse("p1-5-muse");
        const harness = yield* makeHarness(fake);
        let providerThread = harness.providerThread;
        const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
        const attachment = {
          providerSessionId: ProviderSessionId.make(`session-${INSTANCE_ID}`),
          providerThreadId: providerThread.id,
          nativeThreadId: nativeSessionId,
          generation: "gen-muse-p1-5",
        };
        const sourceRange = (streamId: string, sequence: number) => ({
          first: { id: `evt-${streamId}-${sequence}`, sequence },
          last: { id: `evt-${streamId}-${sequence}`, sequence },
          stream: { kind: "run", id: streamId },
        });
        const startAttached = Effect.fnUntraced(function* (ordinal: number) {
          const base = yield* turnInput(providerThread, ordinal, harness.policy);
          yield* harness.runtime.startTurn({
            ...base,
            contextPolicy: {
              key: { source: "thread", revision: CommandId.make("cmd-muse-p1-5") },
              policy: { mode: "threshold", at: { unit: "tokens", value: 100_000 } },
              basis: { modelSelection: base.modelSelection },
              resolution: { status: "pending", reason: "unknownWindow" },
            } satisfies ContextPolicySnapshot,
            contextPolicyAttachment: attachment,
          });
          const started = yield* fake.takeCall("turn/start");
          return { nativeId: started.commandId!, input: base };
        });

        // 1. Seq 10 matched (150k) -> seq 11 contextUsage (40k) pending -> turn/completed -> idle seq 11 tokenUsage.
        //    turn/completed must NOT revert to 150k lowerBound; idle tokenUsage must complete the 40k join.
        const turn1 = yield* startAttached(1);
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: turn1.input.modelSelection.model,
          promptTokens: 149_000,
          usage: { inputTokens: 149_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn1.nativeId, 10),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 150_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn1.nativeId, 10),
        });
        yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 150_000,
        );
        yield* fake.emit("session/contextUsage", {
          usedTokens: 40_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn1.nativeId, 11),
        });
        yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 40_000,
        );
        yield* fake.emit("turn/completed", { turnId: turn1.nativeId, terminal: "completed" });
        const turn1Done = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.completedAt !== null,
        );
        const thread1Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        providerThread = thread1Done.providerThread;
        assert.equal(turn1Done.providerTurn.tokenUsage?.usedTokens, 40_000);
        assert.isUndefined(turn1Done.providerTurn.tokenUsage?.policyMeasurement);
        assert.equal(thread1Done.providerThread.contextUsage?.usedTokens, 40_000);
        assert.isUndefined(thread1Done.providerThread.contextUsage?.policyMeasurement);

        // Idle matching session/tokenUsage completes the carried-over seq 11 join.
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: turn1.input.modelSelection.model,
          promptTokens: 39_000,
          usage: { inputTokens: 39_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn1.nativeId, 11),
        });
        const joinedThread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.policyMeasurement !== undefined,
        );
        const joinedTurn = yield* harness.takeEvent(
          "provider_turn.updated",
          (e) => e.providerTurn.tokenUsage?.policyMeasurement !== undefined,
        );
        providerThread = joinedThread.providerThread;
        assert.isTrue(joinedThread.sessionScoped);
        assert.equal(joinedThread.providerThread.contextUsage?.usedTokens, 40_000);
        assert.equal(
          joinedThread.providerThread.contextUsage?.policyMeasurement?.quality,
          "lowerBound",
        );
        assert.equal(joinedThread.providerThread.contextUsage?.policyMeasurement?.sampleOrdinal, 1);
        assert.deepStrictEqual(
          joinedTurn.providerTurn.tokenUsage?.policyMeasurement,
          joinedThread.providerThread.contextUsage?.policyMeasurement,
        );

        // 2. Idle context-first -> token-second ordering (seq 12) also completes the join cleanly.
        yield* fake.emit("session/contextUsage", {
          usedTokens: 48_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn1.nativeId, 12),
        });
        const idlePendingThread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 48_000,
        );
        assert.isUndefined(idlePendingThread.providerThread.contextUsage?.policyMeasurement);
        yield* fake.emit("session/tokenUsage", {
          turnId: turn1.nativeId,
          modelId: turn1.input.modelSelection.model,
          promptTokens: 47_000,
          usage: { inputTokens: 47_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn1.nativeId, 12),
        });
        const idleJoinedThread = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) =>
            e.providerThread.contextUsage?.usedTokens === 48_000 &&
            e.providerThread.contextUsage.policyMeasurement !== undefined,
        );
        providerThread = idleJoinedThread.providerThread;
        assert.isTrue(idleJoinedThread.sessionScoped);
        assert.equal(
          idleJoinedThread.providerThread.contextUsage?.policyMeasurement?.quality,
          "lowerBound",
        );
        assert.equal(
          idleJoinedThread.providerThread.contextUsage?.policyMeasurement?.sampleOrdinal,
          2,
        );

        // 3. Compaction barrier at seq 20 clears pending candidate at seq 20 so idle tokenUsage cannot publish it.
        const turn2 = yield* startAttached(2);
        yield* fake.emit("session/contextUsage", {
          usedTokens: 95_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn2.nativeId, 20),
        });
        yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 95_000,
        );
        yield* fake.emit("item/completed", {
          turnId: turn2.nativeId,
          sourceRange: sourceRange(turn2.nativeId, 20),
          item: {
            itemId: "cmp-barrier-20",
            kind: "compaction",
            revision: 1,
            status: "completed",
            outcome: "compacted",
            turnId: turn2.nativeId,
          },
        });
        yield* harness.takeEvent("turn_item.updated", (e) => e.turnItem.type === "compaction");
        yield* fake.emit("turn/completed", { turnId: turn2.nativeId, terminal: "completed" });
        const thread2Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        providerThread = thread2Done.providerThread;
        assert.isNull(thread2Done.providerThread.contextUsage);
        // Late idle tokenUsage for the compacted seq 20 must not resurrect a floor measurement;
        // a later display-only update at seq 21 confirms seq 20 never published.
        yield* fake.emit("session/tokenUsage", {
          turnId: turn2.nativeId,
          modelId: turn2.input.modelSelection.model,
          promptTokens: 94_000,
          usage: { inputTokens: 94_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn2.nativeId, 20),
        });
        yield* fake.emit("session/contextUsage", {
          usedTokens: 22_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn2.nativeId, 21),
        });
        const afterBarrierDisplay = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 22_000,
        );
        providerThread = afterBarrierDisplay.providerThread;
        assert.isUndefined(afterBarrierDisplay.providerThread.contextUsage?.policyMeasurement);

        // 4. Older compaction replay (seq 25) preserves a strictly newer pending candidate (seq 30).
        const turn3 = yield* startAttached(3);
        yield* fake.emit("session/contextUsage", {
          usedTokens: 30_000,
          windowTokens: 200_000,
          sourceRange: sourceRange(turn3.nativeId, 30),
        });
        yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.usedTokens === 30_000,
        );
        yield* fake.emit("item/completed", {
          turnId: turn3.nativeId,
          sourceRange: sourceRange(turn3.nativeId, 25),
          item: {
            itemId: "cmp-older-25",
            kind: "compaction",
            revision: 1,
            status: "completed",
            outcome: "compacted",
            turnId: turn3.nativeId,
          },
        });
        yield* harness.takeEvent("turn_item.updated", (e) => e.turnItem.type === "compaction");
        yield* fake.emit("turn/completed", { turnId: turn3.nativeId, terminal: "completed" });
        const thread3Done = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.status === "idle",
        );
        yield* harness.takeEvent("turn.terminal");
        providerThread = thread3Done.providerThread;
        assert.isUndefined(thread3Done.providerThread.contextUsage?.policyMeasurement);
        yield* fake.emit("session/tokenUsage", {
          turnId: turn3.nativeId,
          modelId: turn3.input.modelSelection.model,
          promptTokens: 29_000,
          usage: { inputTokens: 29_000, outputTokens: 1_000, cachedTokens: 0, reasoningTokens: 0 },
          sourceRange: sourceRange(turn3.nativeId, 30),
        });
        const survivedJoin = yield* harness.takeEvent(
          "provider_thread.updated",
          (e) => e.providerThread.contextUsage?.policyMeasurement !== undefined,
        );
        assert.isTrue(survivedJoin.sessionScoped);
        assert.equal(survivedJoin.providerThread.contextUsage?.usedTokens, 30_000);
        assert.equal(
          survivedJoin.providerThread.contextUsage?.policyMeasurement?.quality,
          "lowerBound",
        );
        assert.equal(survivedJoin.providerThread.contextUsage?.policyMeasurement?.sampleOrdinal, 3);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
