import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  type ContextPolicyBinding,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type ThreadContextPolicy,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { ProviderAdapterV2SessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

import { idleCompactionWindow, type IdleCompactionRecords } from "./IdleCompaction.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, other providers, switched threads, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();
    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    // A turn Claude itself reported as cancelled did run, so it stays the latest.
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();
    const archived = records(cache);
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(idleCompactionWindow(archived, NOW_MS)).toBeNull();
    const sideChat = records(cache);
    expect(idleCompactionWindow(sideChat, NOW_MS)).not.toBeNull();
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, relationshipToParent: "fork", sideChat: true },
    };
    expect(idleCompactionWindow(sideChat, NOW_MS)).toBeNull();
  });

  it("still compacts while a delegated child thread runs on its own", () => {
    const delegating = records({ cacheExpiresInMs: 60 * MINUTE_MS });
    delegating.turnItems = [
      {
        id: TurnItemId.make("delegate-item"),
        threadId,
        runId,
        nodeId: NodeId.make("delegate-node"),
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Implement the feature",
        startedAt: at(-MINUTE_MS),
        completedAt: null,
        updatedAt: at(-MINUTE_MS),
        type: "subagent",
        subagentId: NodeId.make("delegate-node"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: ThreadId.make("delegate-child"),
        prompt: "Implement the feature",
        result: null,
      },
    ];
    expect(idleCompactionWindow(delegating, NOW_MS)?.runId).toBe(runId);
  });
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "off", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "onReturn", override: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", enabled: false, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "custom-codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "claudeAgent", instance: "custom-claude", reads: 1 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$enabled/$projectDisabled/$instance/$unconfigured",
    (scenario) => {
      const test = {
        override: "default",
        enabled: true,
        projectDisabled: false,
        ...scenario,
      } as const;
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data: OrchestrationV2ThreadProjection = {
          ...base,
          thread: {
            ...base.thread,
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
          })),
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };
        let historyReads = 0;
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("idle-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () =>
              Effect.sync(() => {
                historyReads++;
                return data;
              }),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: test.mode,
              providerInstances:
                "unconfigured" in test
                  ? {}
                  : {
                      [selectedInstance]: {
                        driver,
                        enabled: test.enabled,
                        config: { idleCompaction: test.override },
                      },
                    },
              projectSettingsOverrides: test.projectDisabled
                ? {
                    [data.thread.projectId]: {
                      providerInstances: { [selectedInstance]: { enabled: false } },
                    },
                  }
                : {},
            }),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.reads);
      });
    },
  );

  it.effect("keeps the latest run's compaction when an earlier run reports completed again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const laterRunId = RunId.make("run-2");
      const laterMessageId = MessageId.make("message-2");
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: laterRunId,
        ordinal: 2,
        userMessageId: laterMessageId,
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          { ...base.messages[0]!, id: laterMessageId, runId: laterRunId, text: "Keep going" },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      const completed = (run: typeof earlierRun) => ({
        id: EventId.make(`completed-${run.id}`),
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      });
      const dispatched: Array<string> = [];
      const streamDone = yield* Deferred.make<void>();
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          // A delegated completion on the earlier run lands after the later run completed.
          streamDomainEvents: Stream.make(completed(laterRun), completed(earlierRun)).pipe(
            Stream.ensuring(Deferred.succeed(streamDone, undefined)),
          ),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.commandId);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: (_threadId, _keys, options) =>
            Effect.succeed({
              ...data,
              messages: data.messages.filter(
                (message) =>
                  options?.messageRunIds === undefined ||
                  (message.runId !== null && options.messageRunIds.includes(message.runId)),
              ),
            }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
          }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(streamDone);
        yield* TestClock.adjust(9 * MINUTE_MS);
      }).pipe(Effect.provide(dependencies));
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );

  it.effect.each([
    {
      name: "explicit thread Off skips history read and timer dispatch",
      threadPolicy: { mode: "off" as const },
      expectedReads: 0,
      expectedDispatches: 0,
    },
    {
      name: "inherited project Off skips history read and timer dispatch",
      projectPolicy: { mode: "off" as const },
      expectedReads: 0,
      expectedDispatches: 0,
    },
    {
      name: "thread providerDefaults bypasses inherited project Off",
      threadPolicy: { mode: "providerDefaults" as const },
      projectPolicy: { mode: "off" as const },
      expectedReads: 1,
      expectedDispatches: 1,
    },
    {
      name: "verified live applied native threshold suppresses timer",
      threadPolicy: {
        mode: "threshold" as const,
        at: { unit: "tokens" as const, value: 120_000 },
      },
      bindingResult: {
        status: "applied" as const,
        target: { mode: "threshold" as const, atTokens: 120_000 },
      },
      bindingLive: true,
      expectedReads: 1,
      expectedDispatches: 0,
    },
    {
      name: "applied native threshold does not suppress when session is no longer live",
      threadPolicy: {
        mode: "threshold" as const,
        at: { unit: "tokens" as const, value: 120_000 },
      },
      bindingResult: {
        status: "applied" as const,
        target: { mode: "threshold" as const, atTokens: 120_000 },
      },
      bindingLive: false,
      expectedReads: 1,
      expectedDispatches: 1,
    },
    {
      name: "pending native threshold keeps legacy timer active",
      threadPolicy: {
        mode: "threshold" as const,
        at: { unit: "tokens" as const, value: 120_000 },
      },
      bindingResult: { status: "pending" as const, reason: "safeSession" as const },
      bindingLive: true,
      expectedReads: 1,
      expectedDispatches: 1,
    },
    {
      name: "applied native threshold with mismatched observed window keeps legacy timer active",
      threadPolicy: {
        mode: "threshold" as const,
        at: { unit: "tokens" as const, value: 120_000 },
      },
      bindingResult: {
        status: "applied" as const,
        target: { mode: "threshold" as const, atTokens: 120_000 },
      },
      observedWindowTokens: 400_000,
      bindingLive: true,
      expectedReads: 1,
      expectedDispatches: 1,
    },
    {
      name: "applied native threshold with missing observed window keeps legacy timer active",
      threadPolicy: {
        mode: "threshold" as const,
        at: { unit: "tokens" as const, value: 120_000 },
      },
      bindingResult: {
        status: "applied" as const,
        target: { mode: "threshold" as const, atTokens: 120_000 },
      },
      observedWindowTokens: undefined,
      bindingLive: true,
      expectedReads: 1,
      expectedDispatches: 1,
    },
    {
      name: "applied native threshold stops suppressing immediately when the live SDK query is replaced under the same manager generation before invalidation persists",
      threadPolicy: {
        mode: "threshold" as const,
        at: { unit: "tokens" as const, value: 120_000 },
      },
      bindingResult: {
        status: "applied" as const,
        target: { mode: "threshold" as const, atTokens: 120_000 },
      },
      bindingLive: true,
      queryBindingReplaced: true,
      expectedReads: 1,
      expectedDispatches: 1,
    },
  ])("$name", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
      const revision = CommandId.make("cmd-policy-1");
      const sessionId = ProviderSessionId.make("claude-session-1");
      const generation = "gen-live-1";
      const threadPolicy: ThreadContextPolicy | undefined =
        "threadPolicy" in scenario ? scenario.threadPolicy : undefined;
      const projectPolicy = "projectPolicy" in scenario ? scenario.projectPolicy : undefined;
      const bindingResult: ContextPolicyBinding["result"] | undefined =
        "bindingResult" in scenario ? scenario.bindingResult : undefined;
      const observedWindowTokens =
        "observedWindowTokens" in scenario ? scenario.observedWindowTokens : 200_000;
      const binding: ContextPolicyBinding | undefined =
        bindingResult === undefined
          ? undefined
          : {
              key: { source: "thread", revision },
              threadRevision: revision,
              basis: { modelSelection, windowTokens: 200_000 },
              attachment: {
                providerSessionId: sessionId,
                providerThreadId,
                nativeThreadId: "native-1",
                generation,
              },
              result: bindingResult,
            };
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        thread: {
          ...base.thread,
          ...(threadPolicy === undefined
            ? {}
            : { contextPolicy: threadPolicy, contextPolicyRevision: revision }),
        },
        providerThreads: [
          {
            ...base.providerThreads[0]!,
            providerSessionId: sessionId,
            nativeThreadRef: {
              driver: ProviderDriverKind.make("claudeAgent"),
              nativeId: "native-1",
              strength: "strong",
            },
            ...(binding === undefined ? {} : { contextPolicyBinding: binding }),
          },
        ],
        providerTurns: [
          {
            ...base.providerTurns[0]!,
            tokenUsage: {
              ...base.providerTurns[0]!.tokenUsage!,
              ...(observedWindowTokens === undefined
                ? { maxTokens: undefined }
                : { maxTokens: observedWindowTokens }),
            },
          },
        ],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      let historyReads = 0;
      let policyWindowReads = 0;
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue")
              Deferred.doneUnsafe(done, Effect.void);
          };
          return span;
        },
      });
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.make({
            id: EventId.make("idle-completed"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          }),
          dispatch: () =>
            Effect.sync(() => {
              dispatches++;
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(() => {
              if (filter?.latestProviderTurnUsageOnly === "highestOrdinal") policyWindowReads++;
              else historyReads++;
              return data;
            }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
            projectSettingsOverrides:
              projectPolicy === undefined
                ? {}
                : {
                    [data.thread.projectId]: {
                      contextPolicy: projectPolicy,
                      contextPolicyRevision: "proj-rev-1",
                    },
                  },
          }),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          peek: (id, gen, tid) =>
            Effect.succeed(
              "bindingLive" in scenario &&
                scenario.bindingLive === true &&
                id === sessionId &&
                gen === generation &&
                tid === threadId
                ? Option.some({
                    currentContextPolicyBinding: Effect.succeed(
                      binding !== undefined &&
                        !(
                          "queryBindingReplaced" in scenario &&
                          scenario.queryBindingReplaced === true
                        )
                        ? {
                            binding,
                            ...(observedWindowTokens === undefined
                              ? {}
                              : { windowTokens: binding.basis.windowTokens }),
                          }
                        : undefined,
                    ),
                  } as ProviderAdapterV2SessionRuntime)
                : Option.none(),
            ),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(done);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(historyReads).toBe(scenario.expectedReads);
      expect(policyWindowReads).toBe(bindingResult?.status === "applied" ? 1 : 0);
      expect(dispatches).toBe(scenario.expectedDispatches);
    }),
  );

  it.effect(
    "resumes legacy timer on the next completed turn after resetting Off, without retroactive firing, and preserves baseline timers across edits, snapshots, and brief Off toggles",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const suppressedThreadId = ThreadId.make("suppressed-thread");
        const baselineThreadId = ThreadId.make("baseline-thread");
        const makeProjection = (
          tid: ThreadId,
          rid: RunId,
          ordinal: number,
          cacheExpiresInMs: number,
          policy?: { readonly policy: ThreadContextPolicy; readonly revision: CommandId },
        ): OrchestrationV2ThreadProjection => {
          const base = records({ cacheExpiresInMs });
          const mid = MessageId.make(`message-${tid}-${ordinal}`);
          const ptid = ProviderThreadId.make(`pt-${tid}`);
          return {
            ...base,
            thread: {
              ...base.thread,
              id: tid,
              activeProviderThreadId: ptid,
              lineage: { rootThreadId: tid, parentThreadId: null, relationshipToParent: null },
              ...(policy === undefined
                ? {}
                : { contextPolicy: policy.policy, contextPolicyRevision: policy.revision }),
            },
            runs: [
              {
                ...base.runs[0]!,
                id: rid,
                threadId: tid,
                ordinal,
                userMessageId: mid,
                providerThreadId: ptid,
              },
            ],
            messages: [{ ...base.messages[0]!, id: mid, threadId: tid, runId: rid }],
            providerThreads: [
              { ...base.providerThreads[0]!, id: ptid, appThreadId: tid, lastRunOrdinal: ordinal },
            ],
            providerTurns: [{ ...base.providerTurns[0]!, providerThreadId: ptid }],
            attempts: [],
            nodes: [],
            subagents: [],
            providerSessions: [],
            plans: [],
            checkpointScopes: [],
            checkpoints: [],
            contextHandoffs: [],
            visibleTurnItems: [],
            updatedAt: at(),
          };
        };

        const run1 = RunId.make("run-suppressed-1");
        const run2 = RunId.make("run-suppressed-2");
        const baseRun1 = RunId.make("run-baseline-1");
        const stateByThread = yield* Ref.make(
          new Map<ThreadId, OrchestrationV2ThreadProjection>([
            [
              suppressedThreadId,
              makeProjection(suppressedThreadId, run1, 1, 10 * MINUTE_MS, {
                policy: { mode: "off" },
                revision: CommandId.make("cmd-off-1"),
              }),
            ],
            [baselineThreadId, makeProjection(baselineThreadId, baseRun1, 1, 10 * MINUTE_MS)],
          ]),
        );
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const dispatched: Array<string> = [];
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.commandId);
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: (tid) =>
              Ref.get(stateByThread).pipe(Effect.map((map) => map.get(tid)!.thread)),
            getThreadRecords: (tid) =>
              Ref.get(stateByThread).pipe(Effect.map((map) => map.get(tid)!)),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: "beforeCacheExpires",
            }),
          }),
        );

        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          const initial = yield* Ref.get(stateByThread);

          // Both threads complete at T=0: suppressedThread is Off, baselineThread is baseline.
          yield* Queue.offer(events, {
            id: EventId.make("ev-sup-1"),
            type: "run.updated",
            threadId: suppressedThreadId,
            runId: run1,
            occurredAt: at(),
            payload: initial.get(suppressedThreadId)!.runs[0]!,
          });
          yield* Queue.offer(events, {
            id: EventId.make("ev-base-1"),
            type: "run.updated",
            threadId: baselineThreadId,
            runId: baseRun1,
            occurredAt: at(),
            payload: initial.get(baselineThreadId)!.runs[0]!,
          });
          yield* TestClock.adjust(2 * MINUTE_MS);

          // Reset suppressedThread to baseline: must NOT retroactively fire on run1.
          yield* Ref.update(stateByThread, (map) => {
            const next = new Map(map);
            const current = next.get(suppressedThreadId)!;
            const { contextPolicy: _removed, ...restThread } = current.thread;
            next.set(suppressedThreadId, {
              ...current,
              thread: { ...restThread, contextPolicyRevision: CommandId.make("cmd-reset-1") },
            });
            return next;
          });
          // Baseline parity: title edit, idle provider snapshot, and brief Off->baseline toggle
          // before the baseline timer wakes leave the scheduled baseline timer intact.
          const baseSnapshot = (yield* Ref.get(stateByThread)).get(baselineThreadId)!;
          yield* Ref.update(stateByThread, (map) => {
            const next = new Map(map);
            next.set(baselineThreadId, {
              ...baseSnapshot,
              thread: {
                ...baseSnapshot.thread,
                title: "Renamed thread",
                contextPolicy: { mode: "off" as const },
                contextPolicyRevision: CommandId.make("cmd-brief-off"),
              },
            });
            return next;
          });
          yield* Queue.offer(events, {
            id: EventId.make("ev-title"),
            type: "thread.metadata-updated",
            threadId: baselineThreadId,
            occurredAt: at(2 * MINUTE_MS),
            payload: (yield* Ref.get(stateByThread)).get(baselineThreadId)!.thread,
          });
          yield* Queue.offer(events, {
            id: EventId.make("ev-pt-snap"),
            type: "provider-thread.updated",
            threadId: baselineThreadId,
            occurredAt: at(2 * MINUTE_MS),
            payload: baseSnapshot.providerThreads[0]!,
          });
          yield* Ref.update(stateByThread, (map) => {
            const next = new Map(map);
            next.set(baselineThreadId, {
              ...baseSnapshot,
              thread: { ...baseSnapshot.thread, title: "Renamed thread" },
            });
            return next;
          });

          // Advance past the 8m trigger (10m expiry - 2m lead): only baselineThread fires.
          yield* TestClock.adjust(7 * MINUTE_MS);
          expect(dispatched).toEqual([`server:idle-compact:${baselineThreadId}:${baseRun1}`]);

          // Next completed turn on suppressedThread (now reset to baseline) resumes legacy timer.
          const afterReset = makeProjection(suppressedThreadId, run2, 2, 19 * MINUTE_MS);
          yield* Ref.update(stateByThread, (map) =>
            new Map(map).set(suppressedThreadId, afterReset),
          );
          yield* Queue.offer(events, {
            id: EventId.make("ev-sup-2"),
            type: "run.updated",
            threadId: suppressedThreadId,
            runId: run2,
            occurredAt: at(9 * MINUTE_MS),
            payload: afterReset.runs[0]!,
          });
          yield* TestClock.adjust(9 * MINUTE_MS);
          expect(dispatched).toEqual([
            `server:idle-compact:${baselineThreadId}:${baseRun1}`,
            `server:idle-compact:${suppressedThreadId}:${run2}`,
          ]);
        }).pipe(Effect.provide(dependencies));
      }),
  );

  it.effect(
    "suppresses an already-sleeping baseline timer if Off is still active when it wakes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
        const data: OrchestrationV2ThreadProjection = {
          ...base,
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };
        const currentProjection = yield* Ref.make(data);
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const dispatched: Array<string> = [];
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.commandId);
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Ref.get(currentProjection).pipe(Effect.map((p) => p.thread)),
            getThreadRecords: () => Ref.get(currentProjection),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: "beforeCacheExpires",
            }),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("ev-sleep-1"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          });
          yield* TestClock.adjust(2 * MINUTE_MS);
          yield* Ref.update(currentProjection, (current) => ({
            ...current,
            thread: {
              ...current.thread,
              contextPolicy: { mode: "off" as const },
              contextPolicyRevision: CommandId.make("cmd-off-while-sleeping"),
            },
          }));
          yield* TestClock.adjust(8 * MINUTE_MS);
          expect(dispatched).toEqual([]);
        }).pipe(Effect.provide(dependencies));
      }),
  );
});
