import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  ContextRescueMethod,
  ContextTransferId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  OrchestrationV2ThreadStreamItem,
  RunAttemptId,
  NodeId,
  type ContextRescuePreflight,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ConversationMessage,
  GuestMessageId,
  PlanId,
  RunId,
  ScheduledTaskId,
  MessageId,
  ThreadId,
  ThreadTaskRequestId,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  TeamHostApprovalId,
  TeamHostEnrollmentId,
  TeamHostTeamId,
} from "@t3tools/contracts/teamHostAccess";

import { teamHostThreadProjection } from "../cloud/TeamHostView.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import * as Seeds from "./ContextRescueSeeds.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextRescueClientAuthority from "./ContextRescueClientAuthority.ts";
import { AuthenticatedComposerCommand } from "./ContextRescueComposer.ts";
import * as ContextRescue from "./ContextRescueService.ts";
import {
  contextRescueCancellationId,
  contextRescueJsonDigest,
  rescuePayloadBytes,
  rescuePromptMatches,
} from "./ContextRescueRecord.ts";
import * as Store from "./ContextRescueStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadTaskStopService from "./ThreadTaskStopService.ts";
import { ThreadTaskStopStore } from "./ThreadTaskStopStore.ts";
import * as ThreadTasksService from "./ThreadTasksService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  ingestRealOmpTurns,
  softSourceId,
  REAL_OMP_DRIVER,
  REAL_OMP_INSTANCE_ID,
  REAL_OMP_SELECTION,
} from "./testkit/RealOmpRescueTurns.ts";

import { isHumanRescueComposerPrompt } from "./ContextRescueComposer.ts";

type Dispatch = Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>;

const prompt: Dispatch = {
  type: "message.dispatch",
  commandId: CommandId.make("composer"),
  threadId: ThreadId.make("destination"),
  messageId: MessageId.make("message"),
  createdBy: "user",
  creationSource: "web",
  text: "Continue the implementation",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
};

it.each<readonly [string, Partial<Dispatch>]>([
  ["guest acceptance", { guestMessageId: GuestMessageId.make("guest") }],
  [
    "guest attribution",
    {
      context: {
        version: 1,
        records: [],
        guest: { guestMessageId: GuestMessageId.make("guest"), name: "Guest", text: "Test" },
      },
    },
  ],
  ["manual continuation", { manualContinuationOfRunId: RunId.make("run") }],
  ["restart continuation", { restartContinuationOfRunId: RunId.make("run") }],
  ["usage limit continuation", { usageLimitContinuationOfRunId: RunId.make("run") }],
  ["usage limit recovery request", { usageLimitRecoveryRequestId: CommandId.make("recover") }],
  ["steer follow-up owner", { steerFollowUpOfRunId: RunId.make("run") }],
  ["steer follow-up position", { steerFollowUpAfterRunOrdinal: 1 }],
  ["steer intent", { deliveryIntent: "steer" }],
  ["restart intent", { deliveryIntent: "restart" }],
  [
    "explicit steer mode",
    { dispatchMode: { type: "steer_active", targetRunId: RunId.make("run") } },
  ],
  [
    "explicit restart mode",
    { dispatchMode: { type: "restart_active", targetRunId: RunId.make("run") } },
  ],
  ["scheduled task", { scheduledTaskId: ScheduledTaskId.make("task") }],
  ["agent send", { senderThreadId: ThreadId.make("caller") }],
  [
    "linked send",
    {
      linkedSender: {
        environmentId: EnvironmentId.make("linked"),
        threadId: prompt.threadId,
        title: "Linked",
      },
    },
  ],
  [
    "delegated completion",
    { delegatedCompletion: { parentRunId: RunId.make("run"), generation: 1, taskIds: [] } },
  ],
  [
    "provider wake",
    { notification: { source: { kind: "system" }, outcome: "completed", summary: "wake" } },
  ],
  ["legacy idle compaction", { idleCompaction: "onReturn" }],
  ["compact", { text: "/compact" }],
  ["sign out", { text: "/logout" }],
  ["goal control", { text: "/goal pause" }],
  ["plan action", { sourcePlanRef: { threadId: prompt.threadId, planId: PlanId.make("plan") } }],
  ["agent provenance", { createdBy: "agent", creationSource: "provider" }],
])("excludes %s from the rescue composer stamp", (_name, variant) => {
  expect(isHumanRescueComposerPrompt({ ...prompt, ...variant }, prompt.commandId)).toBe(false);
});

it("requires the exact authenticated composer command, including for a genuine fresh prompt", () => {
  expect(isHumanRescueComposerPrompt(prompt, undefined)).toBe(false);
  expect(isHumanRescueComposerPrompt(prompt, CommandId.make("other-command"))).toBe(false);
  expect(isHumanRescueComposerPrompt(prompt, prompt.commandId)).toBe(true);
  expect(isHumanRescueComposerPrompt({ ...prompt, freshContext: true }, prompt.commandId)).toBe(
    true,
  );
});

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const selection = { instanceId, model: "small-fixture" };
const human = {
  principal: { kind: "human", key: "owner" },
  authorize: () => Effect.succeed(true),
} satisfies ContextRescue.ContextRescueAccess;
const agent = {
  ...human,
  principal: { kind: "agent", key: "agent-a" },
} satisfies ContextRescue.ContextRescueAccess;

const recordSettingsReadsInTransaction = (reads: Array<string>) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      return {
        ...base,
        getSettings: Effect.serviceOption(sql.transactionService).pipe(
          Effect.flatMap((transaction) => {
            if (Option.isSome(transaction)) reads.push("getSettings");
            return base.getSettings;
          }),
        ),
      };
    }),
  );

const layerFixture = (
  options: {
    readonly prepare?: ProviderAdapter.ProviderContextRescueFreshBinding["prepare"];
    readonly plan?: ContextRescue.ContextRescueMethods["Service"]["plan"];
    readonly build?: ContextRescue.ContextRescueMethods["Service"]["prepare"];
    readonly methods?: Layer.Layer<
      ContextRescue.ContextRescueMethods,
      never,
      SqlClient.SqlClient | ServerSettings.ServerSettingsService
    >;
    readonly authority?: ContextRescue.ContextRescueAuthority["Service"];
    readonly settings?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];
    readonly settingsReadsInTransaction?: Array<string>;
    readonly checkReplayBudget?: ProviderAdapter.ProviderContextRescueFreshBinding["checkReplayBudget"];
    readonly instanceId?: ProviderInstanceId;
    readonly driver?: ProviderDriverKind;
  } = {},
) => {
  const fixtureInstanceId = options.instanceId ?? instanceId;
  const fixtureDriver = options.driver ?? driver;
  const port = {
    inspect: (source) =>
      Effect.succeed({
        idle: true,
        routeKey: "fixture",
        historyHead: source.providerThread.nativeThreadRef?.nativeId ?? "missing",
        diagnosis: "unknown",
      }),
    fresh: {
      prepare:
        options.prepare ??
        (({ reservationId }) =>
          Effect.succeed({
            type: "accepted",
            value: { kind: "confirmed", nativeThreadId: `fresh-${reservationId}` },
          })),
      checkReplayBudget: options.checkReplayBudget ?? (() => Effect.succeed(true)),
    },
  } satisfies NonNullable<ProviderAdapter.ProviderAdapterV2["Service"]["contextRescue"]>;
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId: fixtureInstanceId,
    driver: fixtureDriver,
    contextRescue: port,
    getCapabilities: () => Effect.die("Fixture called unrelated capability port."),
    planSelectionTransition: () => Effect.die("Fixture called provider switch."),
    openSession: () => Effect.die("Fixture opened a provider session."),
  };
  const methods =
    options.methods ??
    Layer.succeed(ContextRescue.ContextRescueMethods, {
      plan:
        options.plan ??
        (({ order }) =>
          Effect.succeed(
            order.map((method) => ({
              candidate: {
                method,
                disposition:
                  method === "soft" || method === "promotion" ? "available" : "unavailable",
                ...(method === "promotion"
                  ? { targetSelection: { ...selection, model: "large-fixture" } }
                  : {}),
              },
              ...(method === "soft" ? { inputText: "Redacted fixture input." } : {}),
            })),
          )),
      prepare:
        options.build ??
        (({ plan, issue }) => {
          const seed = Effect.succeed({
            type: "accepted",
            value: {
              method: plan.candidate.method,
              format: "text",
              payload: "Fixture seed.",
              digest: contextRescueJsonDigest("Fixture seed."),
            },
          } as const);
          return plan.candidate.method === "soft" ? issue(seed) : seed;
        }),
    });
  const stores = Layer.mergeAll(
    Store.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
    EventSink.layer.pipe(Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer))),
  );
  const fixtureSettings =
    fixtureInstanceId === REAL_OMP_INSTANCE_ID
      ? {
          ...options.settings,
          providerInstances: {
            ...options.settings?.providerInstances,
            [REAL_OMP_INSTANCE_ID]: {
              driver: REAL_OMP_DRIVER,
              enabled: true,
              ...options.settings?.providerInstances?.[REAL_OMP_INSTANCE_ID],
            },
          },
        }
      : options.settings;
  const rescue = ContextRescue.layer.pipe(
    Layer.provideMerge(stores),
    Layer.provide(
      Layer.mergeAll(
        methods,
        options.authority === undefined
          ? Layer.empty
          : Layer.succeed(ContextRescue.ContextRescueAuthority, options.authority),
        ProviderAdapterRegistry.layerSingle(adapter),
        ThreadCommandExecutor.layer,
      ),
    ),
    Layer.provideMerge(
      options.settingsReadsInTransaction === undefined
        ? ServerSettings.layerTest(fixtureSettings)
        : recordSettingsReadsInTransaction(options.settingsReadsInTransaction).pipe(
            Layer.provide(ServerSettings.layerTest(fixtureSettings)),
          ),
    ),
  );
  return EffectWorker.layer.pipe(
    Layer.provide(Layer.mock(EffectWorker.OrchestrationEffectExecutorV2)({})),
    Layer.provideMerge(rescue),
    Layer.provideMerge(Sqlite.layerMemory),
  );
};

const order = (first: "soft" | "promotion") => [
  first,
  ...ContextRescueMethod.literals.filter((method) => method !== first),
];

const makeThread = Effect.fn("test.makeRescueThread")(function* (
  name: string,
  first: "soft" | "promotion" | "default" = "soft",
  providerSessionId: ProviderSessionId | null = ProviderSessionId.make("fixture-runtime"),
  customOrder?: ReadonlyArray<ContextRescueMethod>,
) {
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(name);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make(`binding-${name}`),
    driver,
    providerInstanceId: instanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: `native-${name}`, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const contextRescueOrder =
    customOrder !== undefined ? [...customOrder] : first === "default" ? undefined : order(first);
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("rescue-project"),
    title: name,
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: instanceId,
    modelSelection: selection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: "/fixture",
    activeProviderThreadId: providerThread.id,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    ...(contextRescueOrder === undefined ? {} : { contextRescueOrder }),
  };
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`create-${name}`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    },
    {
      id: EventId.make(`provider-${name}`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread,
    },
  ];
  return { threadId, thread, providerThread, events, now };
});

const stop = Effect.fn("test.stopRescue")(function* (threadId: ThreadId, label: string) {
  const sink = yield* EventSink.EventSinkV2;
  return yield* sink.commitCommand({
    commandType: "thread.stop",
    commandId: CommandId.make(label),
    threadId,
    acceptedAt: yield* DateTime.now,
    events: [],
    effects: [],
  });
});

function requiredCut(preflight: ContextRescuePreflight) {
  expect(preflight.blocked).toBeUndefined();
  if (preflight.cut === undefined) throw new Error("The fixture did not return a rescue cut.");
  return preflight.cut;
}

for (const first of ["soft", "promotion"] as const) {
  for (const access of [human, agent]) {
    effectIt.effect(
      `${access.principal.kind} starts ${first} first and replays one receipt after expiry`,
      () =>
        Effect.gen(function* () {
          const service = yield* ContextRescue.ContextRescueService;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const { threadId, providerThread, events } = yield* makeThread("source", first);
          yield* sink.write({ events });
          const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, access));
          const request = { threadId, requestId: CommandId.make("stable-start"), cut };
          const accepted = yield* service.start(request, access);
          expect(accepted).toMatchObject({
            phase: "reserved",
            queueHeld: true,
            actor: access.principal.kind,
          });
          yield* worker.drain();
          const prepared = yield* service.status({ threadId }, access);
          expect(prepared).toMatchObject({
            id: accepted.id,
            phase: "prepared",
            method: first,
            replacementCommitted: true,
            queueHeld: true,
            seedTransfer: "not-sent",
          });
          const { thread, providerThreads } = yield* projections.getThreadRecords(threadId, [
            "providerThreads",
          ]);
          expect(thread.activeProviderThreadId).not.toBe(providerThread.id);
          expect(thread.modelSelection.model).toBe(
            first === "promotion" ? "large-fixture" : "small-fixture",
          );
          expect(providerThreads.find((row) => row.id === providerThread.id)).toMatchObject({
            status: "closed",
            contextRescueRetired: true,
          });
          // Late projection writes from the original runtime must not select it.
          yield* sink.write({
            events: [
              {
                id: EventId.make("late-source"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: providerThread,
              },
            ],
          });
          expect((yield* projections.getThread(threadId)).activeProviderThreadId).toBe(
            thread.activeProviderThreadId,
          );
          yield* TestClock.adjust("61 seconds");
          expect(yield* service.start(request, access)).toEqual(prepared);
          expect(
            (yield* service.start({ ...request, cut: "different-cut" }, access).pipe(Effect.flip))
              .reason,
          ).toBe("request-conflict");
          yield* service.recover();
          expect((yield* service.status({ threadId }, access))?.phase).toBe("prepared");
          yield* stop(threadId, "prepared-stop");
          expect(yield* service.status({ threadId }, access)).toMatchObject({
            id: accepted.id,
            phase: "discarded",
            queueHeld: true,
          });
          expect((yield* projections.getThread(threadId)).activeProviderThreadId).toBe(
            thread.activeProviderThreadId,
          );
        }).pipe(Effect.provide(layerFixture())),
    );
  }
}

effectIt.effect(
  "a Stop before start makes its disclosure stale without spending the allowance",
  () =>
    Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const sink = yield* EventSink.EventSinkV2;
      const { threadId, events } = yield* makeThread("stop-before-start");
      yield* sink.write({ events });
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, agent));
      yield* stop(threadId, "before-start");
      const refused = yield* service
        .start({ threadId, cut, requestId: CommandId.make("stale-start") }, agent)
        .pipe(Effect.flip);
      expect(refused.reason).toBe("stale-cut");
      const fresh = yield* service.preflight({ threadId, route: "fresh" }, agent);
      expect(fresh.agentAllowanceSpent).toBe(false);
      expect(fresh.cut).toBeDefined();
    }).pipe(Effect.provide(layerFixture())),
);

effectIt.effect(
  "Stop during issue cancels the worker and leaves the old binding with one spent allowance",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const cancel = Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid);
      const scenario = Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, providerThread, events } = yield* makeThread("stop-at-issue");
        yield* sink.write({ events });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, agent));
        const request = { threadId, cut, requestId: CommandId.make("issue-start") };
        const accepted = yield* service.start(request, agent);
        const running = yield* worker.drain().pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* stop(threadId, "during-issue");
        yield* Deferred.await(cancelled);
        yield* Fiber.join(running);
        const stopped = yield* service.start(request, agent);
        expect(stopped).toMatchObject({
          id: accepted.id,
          phase: "stopped",
          queueHeld: true,
          replacementCommitted: false,
        });
        expect(stopped.candidates[0]?.transfer).toBe("unconfirmed");
        expect((yield* projections.getThread(threadId)).activeProviderThreadId).toBe(
          providerThread.id,
        );
        expect((yield* service.preflight({ threadId, route: "fresh" }, agent)).blocked).toBe(
          "agent-limit-reached",
        );
        expect((yield* service.preflight({ threadId, route: "fresh" }, human)).cut).toBeDefined();
      });
      return yield* scenario.pipe(
        Effect.provide(
          layerFixture({
            build: ({ issue }) =>
              issue(
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => cancel),
                ),
              ),
          }),
        ),
      );
    }),
);

for (const [label, outcome, expectedTransfer] of [
  [
    "not-sent refusal",
    { type: "refused", reason: "interrupted", transfer: "not-sent" } as const,
    "not-sent",
  ],
  ["unknown outcome", { type: "unknown" } as const, "unconfirmed"],
  [
    "late accepted seed",
    {
      type: "accepted",
      value: {
        method: "soft",
        format: "text",
        payload: "Late summary after stop.",
        digest: contextRescueJsonDigest("Late summary after stop."),
      },
    } as const,
    "confirmed",
  ],
] as const) {
  effectIt.effect(
    `Stop racing Soft issue cannot leave stopped phase or active candidate disposition: ${label}`,
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        return yield* Effect.gen(function* () {
          const service = yield* ContextRescue.ContextRescueService;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sink = yield* EventSink.EventSinkV2;
          const store = yield* Store.ContextRescueStore;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const { threadId, providerThread, events } = yield* makeThread(`stop-race-${label}`);
          yield* sink.write({ events });
          const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
          const request = { threadId, cut, requestId: CommandId.make(`stop-race-${label}`) };
          const accepted = yield* service.start(request, human);
          const running = yield* worker.drain().pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* store.stop(threadId);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(running);
          const stopped = yield* service.status({ threadId }, human);
          expect(stopped).toMatchObject({
            id: accepted.id,
            phase: "stopped",
            reason: "interrupted",
            queueHeld: true,
            replacementCommitted: false,
          });
          expect(stopped?.candidates).toHaveLength(1);
          expect(stopped?.candidates[0]).toMatchObject({
            method: "soft",
            disposition: "failed",
            transfer: expectedTransfer,
          });
          expect((yield* projections.getThread(threadId)).activeProviderThreadId).toBe(
            providerThread.id,
          );
          expect((yield* store.readThread(threadId)).phase).toBe("stopped");
        }).pipe(
          Effect.provide(
            layerFixture({
              build: ({ issue }) =>
                issue(
                  Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(outcome),
                  ),
                ),
            }),
          ),
        );
      }),
  );
}

effectIt.effect("a spent allowance crosses forks at commit even when the source spends later", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* Store.ContextRescueStore;
    const service = yield* ContextRescue.ContextRescueService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const a = yield* makeThread("root");
    yield* sink.write({ events: a.events });
    const fork = Effect.fn("test.commitRescueFork")(function* (source: typeof a, name: string) {
      const target = yield* makeThread(name);
      const result = yield* sink.commitCommand({
        commandId: CommandId.make(`fork-${name}`),
        commandType: "thread.fork",
        threadId: target.threadId,
        acceptedAt: target.now,
        effects: [],
        events: [
          ...target.events,
          {
            id: EventId.make(`transfer-${name}`),
            type: "context-transfer.created",
            threadId: target.threadId,
            occurredAt: target.now,
            payload: {
              id: ContextTransferId.make(`transfer-${name}`),
              type: "fork",
              sourceThreadId: source.threadId,
              targetThreadId: target.threadId,
              sourcePoint: { threadId: source.threadId },
              basePoint: null,
              sourceProviderInstanceId: instanceId,
              targetProviderInstanceId: instanceId,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "agent",
              error: null,
              createdAt: target.now,
              updatedAt: target.now,
              consumedAt: target.now,
            },
          },
        ],
      });
      expect((yield* store.readThread(target.threadId)).spentSequence).toBe(
        result.receipt.resultSequence,
      );
      expect(yield* service.status({ threadId: target.threadId }, human)).toBeNull();
      return target;
    });
    const b = yield* fork(a, "child");
    const c = yield* fork(b, "grandchild");
    const plannedMerge = {
      commandId: CommandId.make("merge-spent-source"),
      commandType: "thread.merge_back",
      threadId: b.threadId,
      acceptedAt: b.now,
      effects: [],
      events: [
        {
          type: "context-transfer.created",
          id: EventId.make("merge-after-source-spend"),
          threadId: b.threadId,
          occurredAt: b.now,
          payload: {
            id: ContextTransferId.make("merge-after-source-spend"),
            type: "merge_back",
            sourceThreadId: a.threadId,
            targetThreadId: b.threadId,
            sourcePoint: { threadId: a.threadId },
            basePoint: null,
            sourceProviderInstanceId: instanceId,
            targetProviderInstanceId: instanceId,
            targetRunId: null,
            status: "pending",
            resolution: null,
            createdBy: "agent",
            error: null,
            createdAt: b.now,
            updatedAt: b.now,
            consumedAt: null,
          },
        },
      ],
    } satisfies Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0];
    const cut = requiredCut(
      yield* service.preflight({ threadId: a.threadId, route: "fresh" }, agent),
    );
    yield* service.start(
      { threadId: a.threadId, cut, requestId: CommandId.make("spend-a") },
      agent,
    );
    for (const target of [b, c]) {
      expect(
        (yield* service.preflight({ threadId: target.threadId, route: "fresh" }, agent)).blocked,
      ).toBe("agent-limit-reached");
    }
    // A person's own Rescue press on a clean fork is never blocked by the spent agent allowance.
    const humanForkPreflight = yield* service.preflight(
      { threadId: c.threadId, route: "fresh" },
      human,
    );
    expect(humanForkPreflight.agentAllowanceSpent).toBe(true);
    const humanForkCut = requiredCut(humanForkPreflight);
    const humanForkStarted = yield* service.start(
      { threadId: c.threadId, cut: humanForkCut, requestId: CommandId.make("human-fork-rescue") },
      human,
    );
    expect(humanForkStarted.phase).toBe("reserved");
    yield* worker.drain();
    expect((yield* service.status({ threadId: c.threadId }, human))?.phase).toBe("prepared");
    expect(
      (yield* service.preflight({ threadId: c.threadId, route: "fresh" }, agent)).blocked,
    ).toBe("agent-limit-reached");

    const runId = RunId.make("fresh-human-run");
    const messageId = MessageId.make("fresh-human-message");
    const message: OrchestrationV2ConversationMessage = {
      id: messageId,
      threadId: b.threadId,
      runId,
      nodeId: null,
      role: "user",
      text: "Please continue.",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: b.now,
      updatedAt: b.now,
    };
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: b.threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection: selection,
      providerThreadId: b.providerThread.id,
      userMessageId: messageId,
      rootNodeId: NodeId.make("human-root"),
      activeAttemptId: RunAttemptId.make("human-attempt"),
      status: "starting",
      requestedAt: b.now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const commandId = CommandId.make("human-admission");
    yield* sink.commitCommand({
      commandId,
      commandType: "message.dispatch",
      threadId: b.threadId,
      acceptedAt: b.now,
      rescueComposerMessageId: messageId,
      events: [
        {
          id: EventId.make("human-message"),
          type: "message.updated",
          threadId: b.threadId,
          occurredAt: b.now,
          payload: message,
        },
        {
          id: EventId.make("human-run"),
          type: "run.created",
          threadId: b.threadId,
          occurredAt: b.now,
          payload: run,
        },
      ],
      effects: [
        {
          id: "start-human-run",
          commandId,
          threadId: b.threadId,
          request: { type: "provider-turn.start", runId },
        },
      ],
    });
    const after = yield* store.readThread(b.threadId);
    expect(after.promptSequence).toBeGreaterThan(after.spentSequence);
    expect((yield* store.readThread(c.threadId)).promptSequence).toBe(0);
    expect((yield* store.readThread(a.threadId)).promptSequence).toBe(0);
    // Complete the admitted human run so b is idle and verify agent preflight succeeds on the rearmed fork.
    yield* sink.write({
      events: [
        {
          id: EventId.make("human-run-complete"),
          type: "run.updated",
          threadId: b.threadId,
          occurredAt: b.now,
          payload: { ...run, status: "completed", startedAt: b.now, completedAt: b.now },
        },
      ],
    });
    const rearmedPreflight = yield* service.preflight(
      { threadId: b.threadId, route: "fresh" },
      agent,
    );
    expect(rearmedPreflight.agentAllowanceSpent).toBe(false);
    expect(requiredCut(rearmedPreflight)).toBeDefined();
    expect(
      (yield* service.preflight({ threadId: c.threadId, route: "fresh" }, agent)).blocked,
    ).toBe("agent-limit-reached");
    const merged = yield* sink.commitCommand(plannedMerge);
    expect((yield* store.readThread(b.threadId)).spentSequence).toBe(merged.receipt.resultSequence);
    expect(yield* service.status({ threadId: b.threadId }, human)).toBeNull();
  }).pipe(Effect.provide(layerFixture())),
);

for (const [origin, stopDuringDelivery] of [
  ["human", false],
  ["agent", false],
  ["scheduled", false],
  ["human", true],
] as const) {
  effectIt.effect(
    stopDuringDelivery
      ? "Stop fences an issuing seed and a late receipt cannot resume the queue"
      : `only one admitted ${origin} prompt can issue a prepared seed`,
    () => {
      const settingsReadsInTransaction: Array<string> = [];
      return Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, events, now } = yield* makeThread(`delivery-${origin}`);
        yield* sink.write({ events });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const receipt = yield* service.start(
          { threadId, cut, requestId: CommandId.make("prepare-delivery") },
          human,
        );
        yield* worker.drain();
        const { thread, providerThreads } = yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ]);
        const providerThread = providerThreads.find(
          (row) => row.id === thread.activeProviderThreadId,
        );
        if (providerThread?.nativeThreadRef?.nativeId == null)
          throw new Error("No replacement binding.");
        const nativeThreadId = providerThread.nativeThreadRef.nativeId;

        const runId = RunId.make("delivery-run");
        const attemptId = RunAttemptId.make("delivery-attempt");
        const rootNodeId = NodeId.make("delivery-root");
        const messageId = MessageId.make("delivery-message");
        const message: OrchestrationV2ConversationMessage = {
          id: messageId,
          threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: "First compatible prompt",
          attachments: [],
          streaming: false,
          createdBy: origin === "agent" ? "agent" : "user",
          creationSource: origin === "agent" ? "provider" : "web",
          ...(origin === "scheduled" ? { scheduledTaskId: ScheduledTaskId.make("scheduled") } : {}),
          createdAt: now,
          updatedAt: now,
        };
        const run: OrchestrationV2Run = {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection: selection,
          providerThreadId: providerThread.id,
          userMessageId: messageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "starting",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        const commandId = CommandId.make("first-ordinary-prompt");
        const admission = {
          commandId,
          commandType: "message.dispatch",
          threadId,
          acceptedAt: now,
          events: [
            {
              id: EventId.make("delivery-message"),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: message,
            },
            {
              id: EventId.make("delivery-run"),
              type: "run.created",
              threadId,
              occurredAt: now,
              payload: run,
            },
          ],
          effects: [
            {
              id: "start-run-delivery",
              commandId,
              threadId,
              request: { type: "provider-turn.start", runId },
            },
          ],
        } satisfies Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0];
        expect((yield* sink.commitCommand(admission).pipe(Effect.flip))._tag).toBe(
          "EventSinkWriteError",
        );
        yield* sink.commitCommand({
          commandId: CommandId.make("explicit-resume"),
          commandType: "queue.resume",
          resumeContextRescue: true,
          threadId,
          acceptedAt: now,
          effects: [],
          events: [],
        });
        yield* sink.commitCommand(admission);
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          phase: "claimed",
          runId,
          messageId,
        });
        yield* sink.write({
          events: [
            {
              id: EventId.make("delivery-running"),
              type: "run.updated",
              threadId,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
          ],
        });

        const input: ProviderAdapter.ProviderAdapterV2TurnInput = {
          appThread: thread,
          threadId,
          runId,
          attemptId,
          rootNodeId,
          providerThread,
          modelSelection: selection,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          message: {
            messageId,
            text: message.text,
            attachments: [],
            createdBy: message.createdBy,
            creationSource: message.creationSource,
          },
          runtimePolicy: {
            cwd: "/fixture",
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          },
        };
        let deliveries = 0;
        const entered = yield* Deferred.make<void>();
        const runtime = {
          instanceId,
          deliverRescueSeed: ({ seed }) =>
            Effect.gen(function* () {
              deliveries += 1;
              expect(seed.payload).toBe("Fixture seed.");
              if (stopDuringDelivery) {
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never;
              }
              return { type: "accepted", value: { nativeThreadId } } as const;
            }),
        } satisfies Pick<
          ProviderAdapter.ProviderAdapterV2SessionRuntime,
          "instanceId" | "deliverRescueSeed"
        >;
        if (stopDuringDelivery) {
          const sending = yield* service
            .deliver(input, runtime)
            .pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(entered);
          yield* stop(threadId, "stop-issuing-seed");
          yield* Fiber.join(sending);
          expect(yield* service.status({ threadId }, human)).toMatchObject({
            id: receipt.id,
            phase: "delivery-unconfirmed",
            queueHeld: true,
          });
          const ack = {
            receiptId: receipt.id,
            threadId,
            runId,
            messageId,
            providerThreadId: providerThread.id,
            nativeThreadId,
          };
          expect(yield* service.acknowledgeDelivery({ ...ack, nativeThreadId: "wrong" })).toBe(
            false,
          );
          expect(yield* service.acknowledgeDelivery(ack)).toBe(true);
        } else {
          yield* service.deliver(input, runtime);
        }
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          id: receipt.id,
          phase: "delivered",
          seedTransfer: "confirmed",
          queueHeld: stopDuringDelivery,
        });
        yield* service.deliver(input, runtime).pipe(Effect.flip);
        expect(deliveries).toBe(1);
        const readOnly = {
          ...human,
          authorize: (_threadId: ThreadId, operation: string) =>
            Effect.succeed(operation === "read"),
        };
        expect((yield* service.status({ threadId }, readOnly))?.phase).toBe("delivered");
        expect((yield* service.details({ threadId }, readOnly).pipe(Effect.flip)).reason).toBe(
          "forbidden",
        );
        expect((yield* service.details({ threadId }, agent).pipe(Effect.flip)).reason).toBe(
          "forbidden",
        );
        expect(settingsReadsInTransaction).toEqual([]);
      }).pipe(Effect.provide(layerFixture({ settingsReadsInTransaction })));
    },
  );
}

effectIt.effect(
  "process loss closes precommit attempts without resetting the spent allowance",
  () =>
    Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const { threadId, events } = yield* makeThread("recover-reserved");
      yield* sink.write({ events });
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, agent));
      const request = { threadId, cut, requestId: CommandId.make("interrupted-reservation") };
      const accepted = yield* service.start(request, agent);
      yield* service.recover();
      expect(yield* worker.drain()).toBe(0);
      expect(yield* service.start(request, agent)).toMatchObject({
        id: accepted.id,
        phase: "failed",
        reason: "interrupted",
        queueHeld: true,
      });
      expect((yield* service.preflight({ threadId, route: "fresh" }, agent)).blocked).toBe(
        "agent-limit-reached",
      );
    }).pipe(Effect.provide(layerFixture())),
);

effectIt.effect("an exact Stop with a stale observed rescue rolls back its receipt", () =>
  Effect.gen(function* () {
    const service = yield* ContextRescue.ContextRescueService;
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* Store.ContextRescueStore;
    const { threadId, events, now } = yield* makeThread("exact-stop");
    yield* sink.write({ events });
    const observed = yield* store.readThread(threadId);
    const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
    const started = yield* service.start(
      { threadId, cut, requestId: CommandId.make("caught-by-stop") },
      human,
    );
    const exactStop = {
      threadId,
      commandId: CommandId.make("exact-stop"),
      commandType: "test.exact-stop",
      acceptedAt: now,
      effects: [],
      events: [],
    };
    yield* sink.commitCommand({ ...exactStop, expectedRescueStop: observed }).pipe(Effect.flip);
    expect(yield* service.status({ threadId }, human)).toMatchObject({
      phase: "reserved",
      id: started.id,
    });
    expect((yield* store.readThread(threadId)).stopGeneration).toBe(observed.stopGeneration);
    const current = yield* store.readThread(threadId);
    expect(
      (yield* sink.commitCommand({ ...exactStop, expectedRescueStop: current })).committed,
    ).toBe(true);
    expect(yield* service.status({ threadId }, human)).toMatchObject({
      phase: "stopped",
      id: started.id,
      queueHeld: true,
    });
  }).pipe(Effect.provide(layerFixture())),
);

for (const [variant, shouldRearm] of [
  ["older queued", false],
  ["edited queued", false],
  ["new queued", true],
] as const) {
  effectIt.effect(`only an unchanged post-spend prompt rearms on admission: ${variant}`, () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* Store.ContextRescueStore;
      const service = yield* ContextRescue.ContextRescueService;
      const { threadId, events, now, providerThread } = yield* makeThread(variant);
      yield* sink.write({ events });
      const runId = RunId.make("queued-ordinary");
      const messageId = MessageId.make("queued-message");
      const message: OrchestrationV2ConversationMessage = {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text: "Original queued prompt",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      };
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: selection,
        providerThreadId: providerThread.id,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "queued",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const queue = {
        commandId: CommandId.make("queue-message"),
        commandType: "message.dispatch",
        threadId,
        acceptedAt: now,
        rescueComposerMessageId: messageId,
        effects: [],
        events: [
          {
            id: EventId.make("queue-message"),
            type: "message.updated",
            threadId,
            occurredAt: now,
            payload: message,
          },
          {
            id: EventId.make("queue-run"),
            type: "run.created",
            threadId,
            occurredAt: now,
            payload: run,
          },
        ],
      } satisfies Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0];
      if (variant === "older queued") yield* sink.commitCommand(queue);
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, agent));
      yield* service.start({ threadId, cut, requestId: CommandId.make("spend-before-run") }, agent);
      yield* stop(threadId, "stop-before-first-admission");
      if (variant !== "older queued") yield* sink.commitCommand(queue);
      if (variant === "edited queued") {
        for (const [index, text] of ["Replacement", message.text].entries()) {
          yield* sink.commitCommand({
            commandId: CommandId.make(`queued-edit-${index}`),
            commandType: "queued-run.edit",
            threadId,
            acceptedAt: now,
            effects: [],
            events: [
              {
                id: EventId.make(`queued-edit-${index}`),
                type: "message.updated",
                threadId,
                occurredAt: now,
                payload: { ...message, text },
              },
            ],
          });
        }
      }
      const replay = yield* sink.commitCommand(queue);
      expect(replay.committed).toBe(false);
      expect((yield* store.readThread(threadId)).promptSequence).toBe(0);
      yield* sink.commitCommand({
        commandId: CommandId.make("resume-queued-message"),
        commandType: "queue.resume",
        resumeContextRescue: true,
        threadId,
        acceptedAt: now,
        events: [],
        effects: [],
      });
      yield* sink.writeWithEffects({
        events: [
          {
            id: EventId.make("queued-admission"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status: "starting", queueHeld: false },
          },
        ],
        effects: [
          {
            id: "start-queued-human",
            commandId: CommandId.make("queue-message"),
            threadId,
            request: { type: "provider-turn.start", runId },
          },
        ],
      });
      const state = yield* store.readThread(threadId);
      expect(state.promptSequence > state.spentSequence).toBe(shouldRearm);
    }).pipe(Effect.provide(layerFixture())),
  );
}

const ompPromotedSelection = { instanceId: REAL_OMP_INSTANCE_ID, model: "large-fixture" };

const ingestRealOmpRescueThread = (
  name: string,
  options?: {
    readonly first?: "soft" | "promotion" | "default";
    readonly customOrder?: ReadonlyArray<ContextRescueMethod>;
    readonly userSuffix?: string;
    readonly assistantSuffix?: string;
    readonly assistantText?: string;
  },
) => {
  const first = options?.first ?? "soft";
  const contextRescueOrder =
    options?.customOrder !== undefined
      ? options.customOrder
      : first === "default"
        ? undefined
        : order(first);
  return ingestRealOmpTurns({
    name,
    ...(contextRescueOrder === undefined ? {} : { contextRescueOrder }),
    turns: [
      {
        user: `Fix the date export without changing UTC.${options?.userSuffix ?? ""}`,
        assistant:
          options?.assistantText ??
          `File: src/export.ts\nNext step: add tests.${options?.assistantSuffix ?? ""}`,
      },
    ],
  });
};

effectIt.effect.each([
  {
    outcome: "unavailable",
    finalPhase: "prepared",
    method: "shake",
    transfer: "not-sent",
    generates: 0,
  },
  {
    outcome: "not-sent",
    finalPhase: "prepared",
    method: "shake",
    transfer: "not-sent",
    generates: 1,
  },
  { outcome: "rejected", finalPhase: "failed", method: "soft", transfer: "rejected", generates: 1 },
  {
    outcome: "stale-route",
    finalPhase: "failed",
    method: "soft",
    transfer: "not-sent",
    generates: 0,
  },
  {
    outcome: "unknown",
    finalPhase: "failed",
    method: "soft",
    transfer: "unconfirmed",
    generates: 1,
  },
  {
    outcome: "invalid-summary",
    finalPhase: "failed",
    method: "soft",
    transfer: "confirmed",
    generates: 1,
  },
  {
    outcome: "accepted",
    finalPhase: "prepared",
    method: "soft",
    transfer: "confirmed",
    generates: 1,
  },
  {
    outcome: "accepted-fresh-refused",
    finalPhase: "failed",
    method: "soft",
    transfer: "confirmed",
    generates: 1,
  },
] as const)("Soft $outcome visits only the allowed candidates", (fixture) => {
  let generations = 0;
  let bindings = 0;
  let generatorRouteKey = "summary-fixture";
  const seedCanary = "fixture-private-generated-summary";
  const configuredCredential = "synthetic-sensitive-provider-variable";
  const sourceCredential = "synthetic-source-provider-variable";
  const summary = TextGeneration.RescueSummary.of({
    resolve: () =>
      Effect.succeed(
        fixture.outcome === "unavailable"
          ? { type: "unavailable", reason: "unqualified" }
          : {
              type: "available",
              generator: {
                route: {
                  key: generatorRouteKey,
                  kind: "standalone",
                  selection: {
                    instanceId: ProviderInstanceId.make("fixture-generator"),
                    model: "fixture",
                  },
                  destination: "https://summary.test",
                  maxInputBytes: 6_144,
                  maxOutputTokens: 1_024,
                },
                generateRescueSummary: (prompt) =>
                  Effect.sync(() => {
                    generations++;
                    expect(prompt).toContain("Fix the date export without changing UTC.");
                    expect(prompt).not.toContain(sourceCredential);
                    expect(prompt).not.toContain("json-only-secret");
                    switch (fixture.outcome) {
                      case "not-sent":
                        return {
                          type: "refused",
                          reason: "pre-issue-refused",
                          transfer: "not-sent",
                        } as const;
                      case "rejected":
                        return {
                          type: "refused",
                          reason: "destination-rejected",
                          transfer: "rejected",
                        } as const;
                      case "unknown":
                        return { type: "unknown" } as const;
                      case "invalid-summary":
                        return { type: "accepted", text: "Invalid reply" } as const;
                      default: {
                        const goalSourceId = softSourceId(prompt, "user");
                        return {
                          type: "accepted",
                          text: JSON.stringify({
                            goal: {
                              sourceId: goalSourceId,
                              text: 'Fix the date export without changing UTC. [redacted] {"api_key": [redacted]}',
                            },
                            facts: [
                              {
                                kind: "fact",
                                sourceIds: [goalSourceId],
                                text: `${seedCanary} ${configuredCredential}`,
                              },
                            ],
                          }),
                        } as const;
                      }
                    }
                  }),
              },
            },
      ),
  });
  const methods = Seeds.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(TextGeneration.RescueSummary, summary),
        Layer.succeed(Seeds.ContextRescuePlanning, {
          assess: () =>
            Effect.succeed({
              current: {
                selection: REAL_OMP_SELECTION,
                windowTokens: 200_000,
                maxWireBytes: 32_768,
                reservedWireBytes: 512,
                reservedContextTokens: 16_000,
                formats: ["text", "history"],
              },
              promotions: [],
            }),
        }),
      ),
    ),
  );
  const logEntries: unknown[] = [];
  const spanNames: string[] = [];
  const spanAttributes: unknown[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spanNames.push(options.name);
      spanAttributes.push(span.attributes);
      return span;
    },
  });
  return Effect.gen(function* () {
    const service = yield* ContextRescue.ContextRescueService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const ingested = yield* ingestRealOmpRescueThread(`real-seed-plans-${fixture.outcome}`, {
      first: "soft",
      userSuffix: ` ${sourceCredential} {"api_key": "json-only-secret"}`,
    });
    const threadId = ingested.threadId;
    const preflight = yield* service.preflight({ threadId, route: "fresh" }, human);
    const cut = requiredCut(preflight);
    expect(generations).toBe(0);
    const reserved = yield* service.start(
      { threadId, cut, requestId: CommandId.make("fixture-rescue") },
      human,
    );
    if (fixture.outcome === "stale-route") generatorRouteKey = "changed-fixture-route";
    yield* worker.drain();
    const receipt = yield* service.status({ threadId }, human);
    expect(receipt).toMatchObject({
      id: reserved.id,
      phase: fixture.finalPhase,
      method: fixture.method,
    });
    expect(receipt?.candidates.map(({ method }) => method)).toEqual(
      fixture.method === "shake" ? ["soft", "shake"] : ["soft"],
    );
    expect(receipt?.candidates[0]?.transfer).toBe(fixture.transfer);
    expect(generations).toBe(fixture.generates);
    expect(bindings).toBe(
      fixture.finalPhase === "prepared" || fixture.outcome === "accepted-fresh-refused" ? 1 : 0,
    );

    if (fixture.outcome === "accepted") {
      const detail = yield* service.details({ threadId }, human);
      expect(detail).toMatchObject({ seedText: expect.stringContaining(seedCanary) });
      expect(JSON.stringify(detail).includes(configuredCredential)).toBe(false);
      expect(JSON.stringify(detail).includes(sourceCredential)).toBe(false);
      expect(JSON.stringify(detail).includes("json-only-secret")).toBe(false);
      const viewer = {
        principal: { kind: "human", key: "team-viewer" },
        authorize: (_threadId: ThreadId, operation: string) => Effect.succeed(operation === "read"),
      } as const;
      expect((yield* service.details({ threadId }, viewer).pipe(Effect.flip)).reason).toBe(
        "forbidden",
      );
      const snapshot = yield* projections.getThreadSnapshot(threadId);
      expect(snapshot.projection.thread.activeProviderThreadId).not.toContain(reserved.id);
      const encode = Schema.encodeEffect(
        Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
      );
      const linked = yield* encode(buildBoundedThreadStreamSnapshot(snapshot));
      const teamHost = yield* encode(
        buildBoundedThreadStreamSnapshot({
          ...snapshot,
          projection: teamHostThreadProjection(snapshot.projection),
        }),
      );
      expect(linked).toContain(reserved.id);
      expect(teamHost).toContain(reserved.id);
      expect(linked).not.toContain(seedCanary);
      expect(teamHost).not.toContain(seedCanary);
      expect(linked).not.toContain(configuredCredential);
      expect(teamHost).not.toContain(configuredCredential);
      expect(JSON.stringify(preflight)).not.toContain("Fix the date export");
      expect(JSON.stringify(logEntries)).not.toContain(seedCanary);
      expect(JSON.stringify(logEntries)).not.toContain(sourceCredential);
      const attributes = spanAttributes.flatMap((entry) =>
        entry instanceof Map ? [...entry] : [],
      );
      expect(JSON.stringify(attributes)).not.toContain(seedCanary);
      expect(JSON.stringify(attributes)).not.toContain(sourceCredential);
      expect(spanNames.filter((name) => name.startsWith("ContextRescueSeeds."))).toEqual([]);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerFixture({
        instanceId: REAL_OMP_INSTANCE_ID,
        driver: REAL_OMP_DRIVER,
        methods,
        settings: {
          providerInstances: {
            [REAL_OMP_INSTANCE_ID]: {
              driver: REAL_OMP_DRIVER,
              enabled: true,
              environment: [
                {
                  name: "CUSTOM_PROVIDER_VALUE",
                  value: configuredCredential,
                  sensitive: true,
                  valueRedacted: true,
                },
                {
                  name: "SOURCE_PROVIDER_VALUE",
                  value: sourceCredential,
                  sensitive: true,
                  valueRedacted: true,
                },
              ],
            },
          },
        },
        prepare: ({ reservationId }) =>
          Effect.sync(() => {
            bindings++;
            return fixture.outcome === "accepted-fresh-refused"
              ? { type: "refused", reason: "pre-issue-refused", transfer: "not-sent" }
              : {
                  type: "accepted",
                  value: { kind: "confirmed", nativeThreadId: `fresh-${reservationId}` },
                };
          }),
      }),
    ),
    Effect.provideService(Tracer.Tracer, tracer),
    Effect.withLogger(
      Logger.make(({ message, cause }) => {
        logEntries.push({ message, cause });
      }),
    ),
  );
});

const deliverPreparedSeed = Effect.fn("test.deliverPreparedSeed")(function* (input: {
  readonly threadId: ThreadId;
  readonly receiptId: string;
  readonly expectedMethod: ContextRescueMethod;
  readonly expectedFormat: "text" | "history" | "frames";
  readonly expectedSelection: typeof selection;
  readonly suffix: string;
}) {
  const service = yield* ContextRescue.ContextRescueService;
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const thread = yield* projections.getThread(input.threadId);
  expect(thread.modelSelection).toEqual(input.expectedSelection);
  const providerThread = (yield* projections.getThreadSnapshot(
    input.threadId,
  )).projection.providerThreads.find((candidate) => candidate.id === thread.activeProviderThreadId);
  if (providerThread?.nativeThreadRef?.nativeId == null) {
    throw new Error("Expected committed fresh replacement binding.");
  }
  expect(providerThread.id).not.toContain(input.receiptId);
  const nativeThreadId = providerThread.nativeThreadRef.nativeId;
  const runId = RunId.make(`run-deliver-${input.suffix}`);
  const attemptId = RunAttemptId.make(`attempt-deliver-${input.suffix}`);
  const rootNodeId = NodeId.make(`root-deliver-${input.suffix}`);
  const messageId = MessageId.make(`msg-deliver-${input.suffix}`);
  const message: OrchestrationV2ConversationMessage = {
    id: messageId,
    threadId: input.threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: "Continue after rescue.",
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
  };
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: input.threadId,
    ordinal: 2,
    providerInstanceId: input.expectedSelection.instanceId,
    modelSelection: input.expectedSelection,
    providerThreadId: providerThread.id,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  yield* sink.commitCommand({
    commandId: CommandId.make(`resume-${input.suffix}`),
    commandType: "queue.resume",
    resumeContextRescue: true,
    threadId: input.threadId,
    acceptedAt: now,
    effects: [],
    events: [],
  });
  const commandId = CommandId.make(`admit-${input.suffix}`);
  yield* sink.commitCommand({
    commandId,
    commandType: "message.dispatch",
    threadId: input.threadId,
    acceptedAt: now,
    events: [
      {
        id: EventId.make(`ev-msg-${input.suffix}`),
        type: "message.updated",
        threadId: input.threadId,
        occurredAt: now,
        payload: message,
      },
      {
        id: EventId.make(`ev-run-${input.suffix}`),
        type: "run.created",
        threadId: input.threadId,
        occurredAt: now,
        payload: run,
      },
    ],
    effects: [
      {
        id: `start-run-${input.suffix}`,
        commandId,
        threadId: input.threadId,
        request: { type: "provider-turn.start", runId },
      },
    ],
  });
  yield* sink.write({
    events: [
      {
        id: EventId.make(`ev-running-${input.suffix}`),
        type: "run.updated",
        threadId: input.threadId,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      },
    ],
  });
  let deliveredSeed: ProviderAdapter.ProviderContextRescueSeed | undefined;
  yield* service.deliver(
    {
      appThread: thread,
      threadId: input.threadId,
      runId,
      attemptId,
      rootNodeId,
      providerThread,
      modelSelection: input.expectedSelection,
      runOrdinal: 2,
      providerTurnOrdinal: 1,
      message: {
        messageId,
        text: message.text,
        attachments: [],
        createdBy: message.createdBy,
        creationSource: message.creationSource,
      },
      runtimePolicy: {
        cwd: "/fixture",
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
      },
    },
    {
      instanceId: input.expectedSelection.instanceId,
      deliverRescueSeed: ({ seed }) =>
        Effect.sync(() => {
          deliveredSeed = seed;
          return { type: "accepted", value: { nativeThreadId } } as const;
        }),
    },
  );
  expect(deliveredSeed?.method).toBe(input.expectedMethod);
  expect(deliveredSeed?.format).toBe(input.expectedFormat);
  expect(yield* service.status({ threadId: input.threadId }, human)).toMatchObject({
    phase: "delivered",
    method: input.expectedMethod,
    seedTransfer: "confirmed",
  });
  return deliveredSeed!;
});

const realVisionRoute = {
  imageTokens: () => 40,
  textTokens: (text: string) => Math.ceil(Buffer.byteLength(text) / 3),
  frameOverheadBytes: 128,
} as const;

effectIt.effect.each([
  {
    name: "default order prepares and delivers Shake (position 1)",
    actor: "human" as const,
    expectedMethod: "shake" as const,
    expectedFormat: "history" as const,
    expectedVisited: ["shake"] as const,
    expectedSelection: REAL_OMP_SELECTION,
    formats: ["text", "history", "frames"] as const,
    maxWireBytes: 250_000,
    withVision: true,
    withPromotion: true,
    softAvailable: true,
    assistantSuffix: "",
  },
  {
    name: "default order advances past unavailable Shake to Handoff (position 2)",
    actor: "human" as const,
    expectedMethod: "handoff" as const,
    expectedFormat: "text" as const,
    expectedVisited: ["shake", "handoff"] as const,
    expectedSelection: REAL_OMP_SELECTION,
    formats: ["text"] as const,
    maxWireBytes: 32_768,
    withVision: false,
    withPromotion: false,
    softAvailable: true,
    assistantSuffix: "",
  },
  {
    name: "default order advances to Snapcompact with real vision frames (position 3)",
    actor: "human" as const,
    expectedMethod: "snapcompact" as const,
    expectedFormat: "frames" as const,
    expectedVisited: ["shake", "handoff", "snapcompact"] as const,
    expectedSelection: REAL_OMP_SELECTION,
    formats: ["frames"] as const,
    maxWireBytes: 250_000,
    withVision: true,
    withPromotion: false,
    softAvailable: false,
    assistantSuffix: `\n${"Source fixture.ts\n".repeat(110)}Use 年 as canary.`,
  },
  {
    name: "default order advances to Soft for human when Handoff exceeds delivery budget (position 4)",
    actor: "human" as const,
    expectedMethod: "soft" as const,
    expectedFormat: "text" as const,
    expectedVisited: ["shake", "handoff", "snapcompact", "soft"] as const,
    expectedSelection: REAL_OMP_SELECTION,
    formats: ["text"] as const,
    maxWireBytes: 4_608,
    withVision: false,
    withPromotion: false,
    softAvailable: true,
    assistantSuffix: `\n${Array.from({ length: 12 }, (_, index) => `Open issue: item-${index}-${"X".repeat(330)}`).join("\n")}`,
  },
  {
    name: "authorized agent runs full default order reaching Soft (position 4)",
    actor: "agent" as const,
    expectedMethod: "soft" as const,
    expectedFormat: "text" as const,
    expectedVisited: ["shake", "handoff", "snapcompact", "soft"] as const,
    expectedSelection: REAL_OMP_SELECTION,
    formats: ["text"] as const,
    maxWireBytes: 4_608,
    withVision: false,
    withPromotion: false,
    softAvailable: true,
    assistantSuffix: `\n${Array.from({ length: 12 }, (_, index) => `Open issue: item-${index}-${"X".repeat(330)}`).join("\n")}`,
  },
  {
    name: "default order advances through all earlier methods to Promotion for human (position 5)",
    actor: "human" as const,
    expectedMethod: "promotion" as const,
    expectedFormat: "history" as const,
    expectedVisited: ["shake", "handoff", "snapcompact", "soft", "promotion"] as const,
    expectedSelection: ompPromotedSelection,
    formats: [] as const,
    maxWireBytes: 2_000,
    withVision: false,
    withPromotion: true,
    softAvailable: false,
    assistantSuffix: "",
  },
  {
    name: "authorized agent runs full default order reaching Promotion (position 5)",
    actor: "agent" as const,
    expectedMethod: "promotion" as const,
    expectedFormat: "history" as const,
    expectedVisited: ["shake", "handoff", "snapcompact", "soft", "promotion"] as const,
    expectedSelection: ompPromotedSelection,
    formats: [] as const,
    maxWireBytes: 2_000,
    withVision: false,
    withPromotion: true,
    softAvailable: false,
    assistantSuffix: "",
  },
])("real Seeds.layer end-to-end: $name", (fixture) => {
  const access = fixture.actor === "agent" ? agent : human;
  const summary = TextGeneration.RescueSummary.of({
    resolve: () =>
      Effect.succeed(
        !fixture.softAvailable
          ? { type: "unavailable", reason: "unqualified" }
          : {
              type: "available",
              generator: {
                route: {
                  key: "e2e-soft-route",
                  kind: "standalone",
                  selection: {
                    instanceId: ProviderInstanceId.make("fixture-generator"),
                    model: "fixture",
                  },
                  destination: "https://summary.test",
                  maxInputBytes: 6_144,
                  maxOutputTokens: 1_024,
                },
                generateRescueSummary: (prompt) =>
                  Effect.succeed({
                    type: "accepted",
                    text: JSON.stringify({
                      goal: {
                        sourceId: softSourceId(prompt, "user"),
                        text: "Fix the date export without changing UTC.",
                      },
                      facts: [
                        {
                          kind: "remaining",
                          sourceIds: [softSourceId(prompt, "assistant")],
                          text: "Finish tests in src/export.ts.",
                        },
                      ],
                    }),
                  }),
              },
            },
      ),
  });
  const methods = Seeds.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(TextGeneration.RescueSummary, summary),
        Layer.succeed(Seeds.ContextRescuePlanning, {
          assess: () =>
            Effect.succeed({
              current: {
                selection: REAL_OMP_SELECTION,
                windowTokens: 200_000,
                maxWireBytes: fixture.maxWireBytes,
                reservedWireBytes: 512,
                reservedContextTokens: 16_000,
                formats: fixture.formats,
                ...(fixture.withVision ? { vision: realVisionRoute } : {}),
              },
              promotions: fixture.withPromotion
                ? [
                    {
                      selection: ompPromotedSelection,
                      windowTokens: 1_000_000,
                      maxWireBytes: 950_000,
                      reservedWireBytes: 512,
                      reservedContextTokens: 16_000,
                      formats: ["history"],
                    },
                  ]
                : [],
            }),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* ContextRescue.ContextRescueService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const slug = `${fixture.expectedMethod}-${fixture.actor}`;
    const ingested = yield* ingestRealOmpRescueThread(`e2e-${slug}`, {
      first: "default",
      assistantSuffix: fixture.assistantSuffix,
    });
    const threadId = ingested.threadId;
    const preflight = yield* service.preflight({ threadId, route: "fresh" }, access);
    expect(preflight.orderSource).toBe("default");
    expect(preflight.order).toEqual(ContextRescueMethod.literals);
    const cut = requiredCut(preflight);
    if (fixture.actor === "human" && fixture.softAvailable) {
      expect(yield* service.details({ threadId, cut, method: "soft" }, human)).toMatchObject({
        inputText: expect.stringContaining("Fix the date export without changing UTC."),
      });
    }
    const reserved = yield* service.start(
      { threadId, cut, requestId: CommandId.make(`start-${slug}`) },
      access,
    );
    yield* worker.drain();
    const prepared = yield* service.status({ threadId }, human);
    expect(prepared).toMatchObject({
      id: reserved.id,
      phase: "prepared",
      method: fixture.expectedMethod,
      replacementCommitted: true,
      queueHeld: true,
      seedTransfer: "not-sent",
    });
    expect(prepared?.candidates.map(({ method }) => method)).toEqual(fixture.expectedVisited);

    if (fixture.expectedMethod === "handoff") {
      expect(
        yield* service.details({ threadId, receiptId: reserved.id, method: "handoff" }, human),
      ).toMatchObject({
        receiptId: reserved.id,
        seedText: expect.stringContaining("Verified progress\nUnknown."),
      });
      expect(
        yield* service.details({ threadId, receiptId: reserved.id, method: "soft" }, human),
      ).not.toHaveProperty("seedText");
    } else if (fixture.expectedMethod === "soft") {
      expect(
        yield* service.details({ threadId, receiptId: reserved.id, method: "soft" }, human),
      ).toMatchObject({
        receiptId: reserved.id,
        inputText: expect.stringContaining("Fix the date export without changing UTC."),
        seedText: expect.stringContaining("Finish tests in src/export.ts."),
      });
      expect(
        yield* service.details({ threadId, receiptId: reserved.id, method: "handoff" }, human),
      ).not.toHaveProperty("seedText");
    }

    // Server restart while Prepared must preserve valid real seeds across all five methods.
    yield* service.recover();
    expect(yield* service.status({ threadId }, human)).toMatchObject({
      id: reserved.id,
      phase: "prepared",
      method: fixture.expectedMethod,
      replacementCommitted: true,
      queueHeld: true,
      seedTransfer: "not-sent",
    });

    const delivered = yield* deliverPreparedSeed({
      threadId,
      receiptId: reserved.id,
      expectedMethod: fixture.expectedMethod,
      expectedFormat: fixture.expectedFormat,
      expectedSelection: fixture.expectedSelection,
      suffix: slug,
    });
    if (fixture.expectedMethod === "snapcompact") {
      expect(delivered.payload).toMatchObject({
        sidecar: expect.stringContaining("Use 年 as canary."),
        images: expect.arrayContaining([
          expect.objectContaining({ number: 1, base64: expect.stringMatching(/^iVBORw0KGgo/u) }),
        ]),
      });
    } else if (fixture.expectedMethod === "promotion") {
      expect(delivered.payload).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "user" }),
          expect.objectContaining({ role: "assistant" }),
        ]),
      });
    } else if (fixture.expectedMethod === "handoff") {
      expect(delivered.payload).toContain("Verified progress\nUnknown.");
      expect(delivered.payload).toContain("src/export.ts");
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerFixture({
        instanceId: REAL_OMP_INSTANCE_ID,
        driver: REAL_OMP_DRIVER,
        methods,
      }),
    ),
  );
});

effectIt.effect(
  "real Seeds.layer advances from pre-issue-refused Soft to Promotion and delivers",
  () => {
    const summary = TextGeneration.RescueSummary.of({
      resolve: () =>
        Effect.succeed({
          type: "available",
          generator: {
            route: {
              key: "soft-refused-route",
              kind: "standalone",
              selection: {
                instanceId: ProviderInstanceId.make("fixture-generator"),
                model: "fixture",
              },
              destination: "https://summary.test",
              maxInputBytes: 6_144,
              maxOutputTokens: 1_024,
            },
            generateRescueSummary: () =>
              Effect.succeed({
                type: "refused",
                reason: "pre-issue-refused",
                transfer: "not-sent",
              }),
          },
        }),
    });
    const methods = Seeds.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(TextGeneration.RescueSummary, summary),
          Layer.succeed(Seeds.ContextRescuePlanning, {
            assess: () =>
              Effect.succeed({
                current: {
                  selection: REAL_OMP_SELECTION,
                  windowTokens: 200_000,
                  maxWireBytes: 32_768,
                  reservedWireBytes: 512,
                  reservedContextTokens: 16_000,
                  formats: ["text"],
                },
                promotions: [
                  {
                    selection: ompPromotedSelection,
                    windowTokens: 1_000_000,
                    maxWireBytes: 950_000,
                    reservedWireBytes: 512,
                    reservedContextTokens: 16_000,
                    formats: ["history"],
                  },
                ],
              }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const ingested = yield* ingestRealOmpRescueThread("e2e-soft-refused-promo", {
        customOrder: ["soft", "promotion", "shake", "handoff", "snapcompact"],
      });
      const threadId = ingested.threadId;
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      const reserved = yield* service.start(
        { threadId, cut, requestId: CommandId.make("start-soft-refused-promo") },
        human,
      );
      yield* worker.drain();
      const status = yield* service.status({ threadId }, human);
      expect(status).toMatchObject({ phase: "prepared", method: "promotion" });
      expect(status?.candidates).toMatchObject([
        { method: "soft", disposition: "failed", transfer: "not-sent" },
        { method: "promotion", disposition: "prepared", transfer: "not-sent" },
      ]);
      yield* deliverPreparedSeed({
        threadId,
        receiptId: reserved.id,
        expectedMethod: "promotion",
        expectedFormat: "history",
        expectedSelection: ompPromotedSelection,
        suffix: "soft-refused-promo",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerFixture({
          instanceId: REAL_OMP_INSTANCE_ID,
          driver: REAL_OMP_DRIVER,
          methods,
        }),
      ),
    );
  },
);

effectIt.effect(
  "fresh replacement allows detached source sessions and does not inherit the retired providerSessionId",
  () =>
    Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      for (const [name, sourceSessionId] of [
        ["detached-source", null],
        ["exclusive-source", ProviderSessionId.make("retired-exclusive-session")],
      ] as const) {
        const { threadId, events } = yield* makeThread(name, "soft", sourceSessionId);
        yield* sink.write({ events });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        yield* service.start({ threadId, cut, requestId: CommandId.make(`start-${name}`) }, human);
        yield* worker.drain();
        const status = yield* service.status({ threadId }, human);
        expect(status).toMatchObject({
          phase: "prepared",
          replacementCommitted: true,
        });
        const { thread, providerThreads } = yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ]);
        const replacement = providerThreads.find((row) => row.id === thread.activeProviderThreadId);
        expect(replacement?.providerSessionId).toBeNull();
      }
    }).pipe(Effect.provide(layerFixture())),
);

const layerOrchestratorFixture = (
  options: {
    readonly prepare?: ProviderAdapter.ProviderContextRescueFreshBinding["prepare"];
    readonly native?: ProviderAdapter.ProviderContextRescueNative;
    readonly plan?: ContextRescue.ContextRescueMethods["Service"]["plan"];
    readonly methods?: Layer.Layer<
      ContextRescue.ContextRescueMethods,
      never,
      SqlClient.SqlClient | ServerSettings.ServerSettingsService
    >;
    readonly instanceId?: ProviderInstanceId;
    readonly driver?: ProviderDriverKind;
    readonly databaseLayer?: NonNullable<
      Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
    >["databaseLayer"];
  } = {},
) => {
  const fixtureInstanceId = options.instanceId ?? instanceId;
  const fixtureDriver = options.driver ?? driver;
  const port = {
    inspect: (source) =>
      Effect.succeed({
        idle: true,
        routeKey: "fixture",
        historyHead: source.providerThread.nativeThreadRef?.nativeId ?? "missing",
        diagnosis: "unknown",
      }),
    ...(options.native === undefined ? {} : { native: options.native }),
    fresh: {
      prepare:
        options.prepare ??
        (({ reservationId }) =>
          Effect.succeed({
            type: "accepted",
            value: { kind: "confirmed", nativeThreadId: `fresh-${reservationId}` },
          })),
      checkReplayBudget: () => Effect.succeed(true),
    },
  } satisfies NonNullable<ProviderAdapter.ProviderAdapterV2["Service"]["contextRescue"]>;
  const adapter = {
    instanceId: fixtureInstanceId,
    driver: fixtureDriver,
    contextRescue: port,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("Orchestrator fixture runs never open a real provider."),
  } as ProviderAdapter.ProviderAdapterV2["Service"];
  const methods =
    options.methods ??
    Layer.succeed(ContextRescue.ContextRescueMethods, {
      plan:
        options.plan ??
        (({ order }) =>
          Effect.succeed(
            order.map((method) => ({
              candidate: {
                method,
                disposition:
                  method === "soft" || method === "promotion" ? "available" : "unavailable",
                ...(method === "promotion"
                  ? { targetSelection: { ...selection, model: "large-fixture" } }
                  : {}),
              },
              ...(method === "soft" ? { inputText: "Redacted fixture input." } : {}),
            })),
          )),
      prepare: ({ plan, issue }) => {
        const seed = Effect.succeed({
          type: "accepted",
          value: {
            method: plan.candidate.method,
            format: "text",
            payload: "Fixture seed.",
            digest: contextRescueJsonDigest("Fixture seed."),
          },
        } as const);
        return plan.candidate.method === "soft" ? issue(seed) : seed;
      },
    });
  const database = options.databaseLayer ?? Sqlite.layerMemory;
  const registry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const harness = ProviderReplayHarness.layerWithRegistry(
    { name: "context-rescue-orchestrator" },
    registry,
    { databaseLayer: database, runEffectWorker: false },
  );
  const baseStores = Layer.mergeAll(
    database,
    Store.layer.pipe(Layer.provide(database)),
    ProjectionStore.layer.pipe(Layer.provide(database)),
    EventStore.layer.pipe(Layer.provide(database)),
    CommandReceiptStore.layer.pipe(Layer.provide(database)),
    harness,
  );
  const rescueSettings =
    fixtureInstanceId === REAL_OMP_INSTANCE_ID
      ? ServerSettings.layerTest({
          providerInstances: {
            [REAL_OMP_INSTANCE_ID]: { driver: REAL_OMP_DRIVER, enabled: true },
          },
        })
      : ServerSettings.layerTest();
  const rescueDeps = Layer.mergeAll(baseStores, rescueSettings);
  const rescue = ContextRescue.layer.pipe(
    Layer.provide(Layer.mergeAll(rescueDeps, methods.pipe(Layer.provide(rescueDeps)), registry)),
  );
  return ThreadManagementService.layer.pipe(Layer.provideMerge(Layer.mergeAll(rescueDeps, rescue)));
};

effectIt.effect("startup recovery requeues an unstarted rescue claim with the receipt hold", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const service = yield* ContextRescue.ContextRescueService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const { threadId, events } = yield* makeThread("recover-claimed-queue");
    yield* sink.write({ events });
    const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
    yield* service.start(
      { threadId, cut, requestId: CommandId.make("start-recovery-claim") },
      human,
    );
    expect(yield* service.runOne()).toBe(true);
    yield* orchestrator.dispatch({
      type: "queue.resume",
      holdReason: "context_rescue",
      commandId: CommandId.make("resume-before-claim"),
      threadId,
    });
    yield* orchestrator.dispatch({ ...prompt, threadId });
    const claim = yield* service.status({ threadId }, human);
    expect(claim).toMatchObject({ phase: "claimed", queueHeld: false });
    const followUp = MessageId.make("message-after-claim");
    yield* orchestrator.dispatch({
      ...prompt,
      threadId,
      commandId: CommandId.make("queue-after-claim"),
      messageId: followUp,
      dispatchMode: { type: "queue_after_active" },
    });
    expect(yield* projections.getRun(threadId, claim!.runId!)).toMatchObject({
      status: "starting",
      startedAt: null,
    });

    yield* recovery.reconcile("startup");

    expect(yield* service.status({ threadId }, human)).toMatchObject({
      phase: "prepared",
      queueHeld: true,
    });
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    expect(runs.find((run) => run.id === claim!.runId)).toMatchObject({
      queuePosition: 1,
      queueHeld: true,
      queueHoldReasons: ["context_rescue"],
    });
    expect(runs.find((run) => run.userMessageId === followUp)).toMatchObject({
      queuePosition: 2,
      queueHeld: true,
      queueHoldReasons: ["context_rescue"],
    });
  }).pipe(
    Effect.provide(
      ProviderRuntimeRecoveryService.layer.pipe(
        Layer.provideMerge(Layer.merge(layerOrchestratorFixture(), IdAllocator.layer)),
      ),
    ),
  ),
);

effectIt.effect.each([
  { action: "Composer Stop", claimFirst: true },
  { action: "Composer Stop", claimFirst: false },
  { action: "provider host Stop", claimFirst: false },
])("composes $action with the rescue hold (claimed: $claimFirst)", ({ action, claimFirst }) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const service = yield* ContextRescue.ContextRescueService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, events } = yield* makeThread("automatic-rescue-queue");
    yield* sink.write({ events });
    const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
    yield* service.start({ threadId, cut, requestId: CommandId.make("start-auto-hold") }, human);
    expect(yield* service.runOne()).toBe(true);
    if (claimFirst) {
      yield* orchestrator.dispatch({
        type: "queue.resume",
        holdReason: "context_rescue",
        commandId: CommandId.make("resume-auto-hold"),
        threadId,
      });
      yield* orchestrator.dispatch({ ...prompt, threadId });
      expect(yield* service.status({ threadId }, human)).toMatchObject({ phase: "claimed" });
    }
    const messageId = MessageId.make("auto-hold-follow-up");
    yield* orchestrator.dispatch({
      ...prompt,
      threadId,
      messageId,
      commandId: CommandId.make("queue-auto-hold"),
      dispatchMode: { type: "queue_after_active" },
    });
    const readQueued = Effect.fn("test.readAutomaticRescueHold")(function* () {
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      return runs.find((run) => run.userMessageId === messageId);
    });
    expect((yield* readQueued())?.queueHoldReasons).toEqual(
      claimFirst ? undefined : ["context_rescue"],
    );

    if (action === "Composer Stop") {
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-auto-hold"),
        threadId,
      });
    } else {
      yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
    }

    const held = yield* readQueued();
    expect(held?.queueHoldReasons).toHaveLength(2);
    expect(held?.queueHoldReasons).toEqual(expect.arrayContaining(["automatic", "context_rescue"]));
    yield* orchestrator.dispatch({
      type: "queue.resume",
      holdReason: "context_rescue",
      commandId: CommandId.make("rescue-resume-after-auto-hold"),
      threadId,
    });
    expect(yield* readQueued()).toMatchObject({
      status: "queued",
      queueHeld: true,
      queueHoldReason: "automatic",
    });
    expect((yield* readQueued())?.queueHoldReasons).toBeUndefined();
  }).pipe(Effect.provide(layerOrchestratorFixture())),
);

effectIt.effect("reserves rescue while another fiber holds the settings write permit", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const service = yield* ContextRescue.ContextRescueService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const { threadId, events } = yield* makeThread("rescue-settings-permit");
    yield* sink.write({ events });
    const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));

    const acquired = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holder = yield* settings
      .withSettingsSnapshot(() =>
        Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(acquired);
    const receipt = yield* service
      .start(
        { threadId, cut, requestId: CommandId.make("reserve-during-settings-snapshot") },
        human,
      )
      .pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    yield* Fiber.join(holder);
    expect(receipt).toMatchObject({ phase: "reserved", queueHeld: true });
  }).pipe(Effect.provide(layerOrchestratorFixture())),
);

const layerRescueTasksTest = ThreadTasksService.layer.pipe(
  Layer.provide(
    Layer.merge(
      NodeCrypto.layer,
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        listForThread: () => Effect.succeed([]),
      }),
    ),
  ),
);

effectIt.effect("reads the rescue stop cut from the same WAL snapshot as Tasks actions", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tasks-rescue-cut-" });

    yield* Effect.gen(function* () {
      const tasks = yield* ThreadTasksService.ThreadTasksService;
      const sink = yield* EventSink.EventSinkV2;
      const service = yield* ContextRescue.ContextRescueService;
      const store = yield* Store.ContextRescueStore;
      const { threadId, events } = yield* makeThread("tasks-rescue-wal");
      yield* sink.write({ events });
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      yield* service.start({ threadId, cut, requestId: CommandId.make("reserve-for-wal") }, human);

      for (const [query, projectionAlreadyRead] of [
        ["AS watches_json", false],
        ["AS queue_held", true],
      ] as const) {
        const before = yield* store.readStopCut(threadId);
        expect(before).not.toBeNull();
        const reading = yield* Deferred.make<void>();
        const writer = yield* Deferred.await(reading).pipe(
          Effect.andThen(stop(threadId, `stop-${query}`)),
          Effect.forkScoped,
        );
        const work = yield* tasks
          .readLocal({
            owner: { environmentId: EnvironmentId.make("rescue-fixture"), threadId },
            authority: {
              audience: "ordinary",
              principal: "owner",
              sessionId: AuthSessionId.make("rescue-cut-session"),
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            },
          })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              statement.compile()[0].includes(query)
                ? Deferred.succeed(reading, undefined).pipe(
                    Effect.andThen(Fiber.join(writer)),
                    Effect.orDie,
                    Effect.as(statement),
                  )
                : Effect.succeed(statement),
            ),
          );
        const after = yield* store.readStopCut(threadId);
        expect(after?.stopGeneration).toBe(before!.stopGeneration + 1);
        expect(work.contextRescueStop).toEqual(projectionAlreadyRead ? before : after);
      }
    }).pipe(
      Effect.provide(
        layerRescueTasksTest.pipe(
          Layer.provideMerge(
            layerOrchestratorFixture({
              databaseLayer: Sqlite.layerFromPath(path.join(directory, "state.sqlite")).pipe(
                Layer.provide(NodeServices.layer),
              ),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect.each([
  { case: "Tasks first, ordinary Resume first", tasksFirst: true },
  { case: "rescue first, Rescue Resume first", tasksFirst: false },
])("keeps the queue hold causes independent ($case)", ({ tasksFirst }) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const service = yield* ContextRescue.ContextRescueService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, events, now, providerThread } = yield* makeThread("tasks-rescue-queue");
    yield* sink.write({ events });
    const owner = { environmentId: EnvironmentId.make("rescue-fixture"), threadId };
    const authority = {
      audience: "ordinary",
      principal: "owner",
      sessionId: AuthSessionId.make("rescue-tasks-session"),
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    } as const;
    yield* Effect.gen(function* () {
      const tasks = yield* ThreadTasksService.ThreadTasksService;
      const stopTasks = yield* ThreadTaskStopService.ThreadTaskStopService;
      const runId = RunId.make("rescue-queued");
      const messageId = MessageId.make("rescue-queued-message");
      const message: OrchestrationV2ConversationMessage = {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text: "Queued follow-up",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      };
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: selection,
        providerThreadId: providerThread.id,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "queued",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* sink.write({
        events: [
          {
            type: "message.updated",
            id: EventId.make("rescue-queued-message"),
            threadId,
            occurredAt: now,
            payload: message,
          },
          {
            type: "run.created",
            id: EventId.make("rescue-queued-run"),
            threadId,
            occurredAt: now,
            payload: run,
          },
        ],
      });

      const readRun = () => projections.getRun(threadId, runId);
      const readQueued = () =>
        projections.getThreadRecords(threadId, ["runs"], { runStatuses: ["queued"] });

      const plan = Effect.fn("test.planRescueTasksStop")(function* () {
        const work = yield* tasks.readLocal({ owner, authority });
        const plan = ThreadTaskStopService.planThreadTasksStopAll({
          owner,
          audience: "ordinary",
          work,
        });
        expect(plan.kind).toBe("ready");
        if (plan.kind !== "ready") throw new Error("Expected Stop all to hold the queued prompt.");
        return plan.stopAll.actionSetStamp;
      });
      const stopAll = (actionSetStamp: string, requestId: string) =>
        stopTasks.apply({
          owner,
          authority,
          request: {
            threadId,
            requestId,
            selection: { kind: "all", actionSetStamp },
          },
        });

      if (tasksFirst) {
        yield* stopAll(yield* plan(), "b839d489-22dd-4a47-9696-4b46eb8d8793");
        expect(yield* readRun()).toMatchObject({ queueHeld: true, queueHoldReason: "tasks_stop" });
      }
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      yield* service.start(
        { threadId, cut, requestId: CommandId.make("start-tasks-rescue") },
        human,
      );
      if (!tasksFirst) {
        const held = yield* readRun();
        const receipt = yield* service.status({ threadId }, human);
        const suppressed = yield* orchestrator.dispatch({
          ...prompt,
          threadId,
          commandId: CommandId.make("suppress-timer-under-rescue-hold"),
          messageId: MessageId.make("suppressed-rescue-compaction"),
          idleCompaction: "beforeCacheExpires",
          text: "/compact",
        });
        expect(suppressed.storedEvents.map(({ event }) => event.type)).toEqual([
          "thread.metadata-updated",
        ]);
        expect(yield* readRun()).toEqual(held);
        expect(yield* service.status({ threadId }, human)).toEqual(receipt);
        const reservedStamp = yield* plan();
        expect(yield* service.runOne()).toBe(true);
        const rescueStore = yield* Store.ContextRescueStore;
        const observed = yield* rescueStore.readStopCut(threadId);
        expect(observed).not.toBeNull();
        const missedStart = yield* sink.commitThreadTaskStop({
          threadId,
          commandId: CommandId.make("missed-tasks-start-with-rescue"),
          contextRescueStop: observed,
          applyContextRescueStop: true,
          events: [],
          cancelPendingStarts: [
            {
              effectId: "missing-pending-start",
              runId,
              attemptId: RunAttemptId.make("missing-start-attempt"),
              reason: "Tasks Stop all",
            },
          ],
          writeReceipt: Effect.die("The losing start CAS cannot record the plan."),
        });
        expect(missedStart.status).toBe("start_cas_missed");
        expect(yield* rescueStore.readStopCut(threadId)).toEqual(observed);
        const queue = (yield* tasks.readLocal({ owner, authority })).candidates.find(
          ({ fence }) => fence.kind === "queue",
        );
        if (queue?.fence.kind !== "queue") throw new Error("Expected a queue stop candidate.");
        const stopStore = yield* ThreadTaskStopStore;
        const refused = yield* orchestrator.commitThreadTaskStopPlan({
          threadId,
          requestId: ThreadTaskRequestId.make("f9d27921-9a48-469a-b8b6-1c4065537c15"),
          beforePlan: Effect.succeed({
            kind: "execute",
            selectionKind: "all",
            contextRescueStop: observed,
            targets: [
              {
                ordinal: 0,
                rowKey: queue.rowKey,
                targetAction: "removeQueued",
                disposition: "hold",
                fence: { ...queue.fence, queueGeneration: "stale" },
                coalesceKey: null,
                payloadJson: null,
              },
            ],
          } as const),
          getRunQueueGeneration: stopStore.getRunQueueGeneration,
          writeReceipt: ({ outcomes }) => Effect.succeed(outcomes.map(({ outcome }) => outcome)),
          writeStaleRefusal: () => Effect.die("Expected the exact target to record its refusal."),
        });
        expect(refused).toEqual({
          status: "committed",
          receipt: [{ state: "refused", reason: "stale_generation" }],
        });
        expect(yield* rescueStore.readStopCut(threadId)).toEqual(observed);
        const stale = yield* stopAll(reservedStamp, "8cb2bfc2-59c2-461c-bb51-27d39718c431");
        expect(stale.receipt.totals.confirmed).toBe(0);
        expect(yield* service.status({ threadId }, human)).toMatchObject({ phase: "prepared" });
        yield* stopAll(yield* plan(), "d98b0b77-0355-468d-97a2-24758b606230");
        expect(yield* service.status({ threadId }, human)).toMatchObject({ phase: "discarded" });
        // A Stop on a settled, still-holding rescue only advances the generation the Stop all stamp hashes.
        const settledCut = yield* rescueStore.readStopCut(threadId);
        const tasksReader = yield* sink.openTasksInvalidationReader({ threadIds: [threadId] });
        yield* stop(threadId, "stop-after-discard");
        const stoppedCut = yield* rescueStore.readStopCut(threadId);
        expect(stoppedCut).toEqual({
          ...settledCut,
          stopGeneration: (settledCut?.stopGeneration ?? 0) + 1,
        });
        expect(yield* tasksReader.clearDirty).toBe(true);
        const tasksStop = yield* sink.commitThreadTaskStop({
          threadId,
          commandId: CommandId.make("tasks-stop-after-discard"),
          contextRescueStop: stoppedCut,
          applyContextRescueStop: true,
          events: [],
          cancelPendingStarts: [],
          writeReceipt: Effect.void,
        });
        expect(tasksStop.status).toBe("committed");
        expect(yield* tasksReader.clearDirty).toBe(true);
      } else {
        expect(yield* service.runOne()).toBe(true);
      }
      expect(yield* readRun()).toMatchObject({
        queueHeld: true,
        queueHoldReasons: expect.arrayContaining(["tasks_stop", "context_rescue"]),
      });
      const work = yield* tasks.readLocal({ owner, authority });
      expect(work.rows.find(({ kind }) => kind === "queue")).toMatchObject({
        status: "held",
        holdReasons: expect.arrayContaining(["tasks_stop", "context_rescue"]),
        control: { kind: "readOnly" },
      });

      if (tasksFirst) {
        const messageId = MessageId.make("send-during-rescue");
        yield* orchestrator.dispatch({
          ...prompt,
          threadId,
          messageId,
          commandId: CommandId.make("send-during-rescue"),
        });
        expect(
          (yield* readQueued()).runs.find((entry) => entry.userMessageId === messageId),
        ).toMatchObject({
          queueHeld: true,
          queueHoldReasons: expect.arrayContaining(["context_rescue"]),
        });
        expect(yield* readRun()).toMatchObject({
          queueHeld: true,
          queueHoldReasons: expect.arrayContaining(["tasks_stop", "context_rescue"]),
        });
        yield* orchestrator
          .dispatch({
            type: "queued-run.start",
            commandId: CommandId.make("try-selected-rescue-held-start"),
            threadId,
            runId,
          })
          .pipe(Effect.flip);
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel-extra-rescue-entry"),
          threadId,
          runId: (yield* readQueued()).runs.find((entry) => entry.userMessageId === messageId)!.id,
        });
      }

      const resume = (rescue: boolean) =>
        orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make(rescue ? "resume-rescue" : "resume-ordinary"),
          threadId,
          ...(rescue ? { holdReason: "context_rescue" as const } : {}),
        });
      yield* resume(!tasksFirst);
      expect(yield* readRun()).toMatchObject({
        status: "queued",
        queueHeld: true,
        ...(tasksFirst
          ? { queueHoldReasons: ["context_rescue"] }
          : { queueHoldReason: "tasks_stop" }),
      });
      expect((yield* service.status({ threadId }, human))?.queueHeld).toBe(tasksFirst);
      yield* resume(tasksFirst);
      expect((yield* readRun())?.queueHeld).toBe(false);
      expect((yield* service.status({ threadId }, human))?.queueHeld).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.fresh(ThreadTaskStopService.layer).pipe(Layer.provideMerge(layerRescueTasksTest)),
      ),
    );
  }).pipe(Effect.provide(layerOrchestratorFixture())),
);

effectIt.effect(
  "queued-message.promote-to-steer honors rescue seed claim fence and invalidates composer prompt stamps",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* ContextRescue.ContextRescueService;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* Store.ContextRescueStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      // 1. Promote-to-steer is rejected while a rescue seed is claimed on the target run.
      const { threadId, events } = yield* makeThread("promote-blocked");
      yield* sink.write({ events });
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      yield* service.start({ threadId, cut, requestId: CommandId.make("start-promote-1") }, human);
      expect(yield* service.runOne()).toBe(true);
      expect((yield* service.status({ threadId }, human))?.phase).toBe("prepared");

      yield* orchestrator.dispatch({
        type: "queue.resume",
        holdReason: "context_rescue",
        commandId: CommandId.make("resume-promote-1"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-seed-run"),
        threadId,
        messageId: MessageId.make("msg-seed-run"),
        text: "First prompt claiming seed",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const claimedStatus = yield* service.status({ threadId }, human);
      expect(claimedStatus?.phase).toBe("claimed");
      const targetRunId = claimedStatus!.runId!;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue-behind-seed"),
        threadId,
        messageId: MessageId.make("msg-behind-seed"),
        text: "Follow up while seed is claimed",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.status === "queued",
      )!;
      const promoted = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote-during-claim"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId,
        })
        .pipe(Effect.flip);
      expect(String(promoted.cause)).toContain("Context rescue is holding this thread's queue.");

      // 2. Outside rescue hold, promoting a queued human composer message to steer invalidates its stamp.
      const { threadId: stampThreadId, events: stampEvents } = yield* makeThread("promote-stamp");
      yield* sink.write({ events: stampEvents });
      yield* store.spend(stampThreadId, 1);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("active-before-promote"),
        threadId: stampThreadId,
        messageId: MessageId.make("msg-active-before-promote"),
        text: "Active turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(stampThreadId, ["runs"])).runs[0]!;
      const queuedCommandId = CommandId.make("queued-composer-before-promote");
      const queuedMessageId = MessageId.make("msg-queued-composer-before-promote");
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: queuedCommandId,
          threadId: stampThreadId,
          messageId: queuedMessageId,
          text: "Queued human message later promoted to steer",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(AuthenticatedComposerCommand, queuedCommandId));
      const stampedQueuedRun = (yield* projections.getThreadRecords(stampThreadId, [
        "runs",
      ])).runs.find((run) => run.userMessageId === queuedMessageId)!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote-stamped-queued"),
        threadId: stampThreadId,
        queuedRunId: stampedQueuedRun.id,
        targetRunId: activeRun.id,
      });
      const promotedMessage = (yield* projections.getMessagesById(stampThreadId, [
        queuedMessageId,
      ])).get(queuedMessageId);
      yield* store.admitPrompt(
        { ...stampedQueuedRun, status: "starting", steerWhenReadyRunId: undefined },
        promotedMessage,
      );
      const afterStamp = yield* store.readThread(stampThreadId);
      expect(afterStamp.promptSequence).toBe(0);
    }).pipe(Effect.provide(layerOrchestratorFixture())),
);

effectIt.effect(
  "stop-like actions (run.interrupt, runtime-mode interrupt, forceStopThread) settle claimed, delivering, and reserved rescues",
  () =>
    Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* Store.ContextRescueStore;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const claimSeed = (name: string) =>
        Effect.gen(function* () {
          const { threadId, events } = yield* makeThread(name);
          yield* sink.write({ events });
          const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
          yield* service.start(
            { threadId, cut, requestId: CommandId.make(`start-${name}`) },
            human,
          );
          expect(yield* service.runOne()).toBe(true);
          yield* orchestrator.dispatch({
            type: "queue.resume",
            holdReason: "context_rescue",
            commandId: CommandId.make(`resume-${name}`),
            threadId,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send-${name}`),
            threadId,
            messageId: MessageId.make(`msg-${name}`),
            text: "First prompt claiming seed",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const claimed = yield* service.status({ threadId }, human);
          expect(claimed?.phase).toBe("claimed");
          return { threadId, receiptId: claimed!.id, runId: claimed!.runId! };
        });

      const moveToDelivering = (threadId: ThreadId, runId: RunId) =>
        Effect.gen(function* () {
          const row = (yield* store.getCurrent(threadId))!;
          const updated = yield* store.update(row, {
            ...row.record,
            receipt: {
              ...row.record.receipt,
              phase: "delivering",
              seedTransfer: "unconfirmed",
              runId,
            },
          });
          expect(updated).toBe(true);
        });

      // 1. run.interrupt while claimed -> discarded + cancellation signal + thread not wedged.
      const c1 = yield* claimSeed("stop-like-interrupt-claimed");
      yield* orchestrator.dispatch({
        ...prompt,
        commandId: CommandId.make("queue-before-interrupt"),
        messageId: MessageId.make("queued-before-interrupt"),
        threadId: c1.threadId,
        dispatchMode: { type: "queue_after_active" },
      });
      const queuedRuns = () =>
        projections.getThreadRecords(c1.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
      expect((yield* queuedRuns()).runs.map((run) => run.queueHeld === true)).toEqual([false]);
      const cancel1 = outbox.awaitCancellation(contextRescueCancellationId(c1.receiptId));
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-claimed-1"),
        threadId: c1.threadId,
        runId: c1.runId,
      });
      expect(yield* service.status({ threadId: c1.threadId }, human)).toMatchObject({
        phase: "discarded",
        reason: "interrupted",
        queueHeld: true,
      });
      yield* cancel1;
      expect((yield* queuedRuns()).runs.map((run) => run.queueHeld === true)).toEqual([true]);
      expect((yield* store.getCurrent(c1.threadId))?.record.seed).toBeUndefined();
      // Subsequent preflight is not wedged at "busy".
      const afterC1 = yield* service.preflight({ threadId: c1.threadId, route: "fresh" }, human);
      expect(afterC1.blocked).toBeUndefined();

      // 2. run.interrupt while delivering -> delivery-unconfirmed + cancellation signal.
      const c2 = yield* claimSeed("stop-like-interrupt-delivering");
      yield* moveToDelivering(c2.threadId, c2.runId);
      const cancel2 = outbox.awaitCancellation(contextRescueCancellationId(c2.receiptId));
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-delivering-2"),
        threadId: c2.threadId,
        runId: c2.runId,
      });
      expect(yield* service.status({ threadId: c2.threadId }, human)).toMatchObject({
        phase: "delivery-unconfirmed",
        reason: "outcome-unknown",
        queueHeld: true,
      });
      yield* cancel2;

      // 3. thread.runtime-mode.set with apply: "interrupt" while claimed -> discarded.
      const c3 = yield* claimSeed("stop-like-runtime-mode");
      const cancel3 = outbox.awaitCancellation(contextRescueCancellationId(c3.receiptId));
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("runtime-mode-interrupt-3"),
        threadId: c3.threadId,
        runtimeMode: "full-access",
        apply: "interrupt",
      });
      expect(yield* service.status({ threadId: c3.threadId }, human)).toMatchObject({
        phase: "discarded",
        reason: "interrupted",
        queueHeld: true,
      });
      yield* cancel3;

      // 4a. forceStopThread while claimed (providerTurn === undefined -> run.interrupt path).
      const c4a = yield* claimSeed("stop-like-force-claimed");
      yield* threads.forceStopThread({ threadId: c4a.threadId });
      expect(yield* service.status({ threadId: c4a.threadId }, human)).toMatchObject({
        phase: "discarded",
        reason: "interrupted",
        queueHeld: true,
      });

      // 4b. forceStopThread while delivering with active providerTurn (thread.background-work.settle path).
      const c4b = yield* claimSeed("stop-like-force-delivering");
      yield* moveToDelivering(c4b.threadId, c4b.runId);
      const c4bRecords = yield* projections.getThreadRecords(c4b.threadId, [
        "runs",
        "attempts",
        "nodes",
      ]);
      const c4bRun = c4bRecords.runs.find((run) => run.id === c4b.runId)!;
      const now = yield* DateTime.now;
      const ptTurnId = ProviderTurnId.make("pturn-force-delivering");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt-force-deliv-run"),
            type: "run.updated",
            threadId: c4b.threadId,
            runId: c4bRun.id,
            occurredAt: now,
            payload: { ...c4bRun, status: "running", startedAt: now },
          },
          {
            id: EventId.make("evt-force-deliv-turn"),
            type: "provider-turn.updated",
            threadId: c4b.threadId,
            runId: c4bRun.id,
            nodeId: c4bRun.rootNodeId!,
            occurredAt: now,
            payload: {
              id: ptTurnId,
              providerThreadId: c4bRun.providerThreadId!,
              nodeId: c4bRun.rootNodeId!,
              runAttemptId: c4bRun.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      yield* threads.forceStopThread({ threadId: c4b.threadId });
      expect(yield* service.status({ threadId: c4b.threadId }, human)).toMatchObject({
        phase: "delivery-unconfirmed",
        reason: "outcome-unknown",
        queueHeld: true,
      });

      // 4c. forceStopThread while reserved on an idle thread -> stopped.
      const { threadId: idleThreadId, events: idleEvents } = yield* makeThread(
        "stop-like-force-reserved",
      );
      yield* sink.write({ events: idleEvents });
      const idleCut = requiredCut(
        yield* service.preflight({ threadId: idleThreadId, route: "fresh" }, human),
      );
      yield* service.start(
        { threadId: idleThreadId, cut: idleCut, requestId: CommandId.make("start-force-reserved") },
        human,
      );
      expect((yield* service.status({ threadId: idleThreadId }, human))?.phase).toBe("reserved");
      yield* threads.forceStopThread({ threadId: idleThreadId });
      expect(yield* service.status({ threadId: idleThreadId }, human)).toMatchObject({
        phase: "stopped",
        reason: "interrupted",
        queueHeld: true,
      });
    }).pipe(Effect.provide(layerOrchestratorFixture())),
);

effectIt.effect(
  "enforces per-method and per-format payload caps without a combined 1 MiB cut sum",
  () => {
    const promotionPrivateInput = "p".repeat(800_000);
    const softInputText = "s".repeat(300_000);
    // 1 MiB exact raw UTF-8 string whose JSON-escaped representation exceeds 2 MiB.
    const fullTextSeed = '"\n'.repeat(524_288);
    expect(Buffer.byteLength(fullTextSeed, "utf8")).toBe(1_048_576);
    // 4 x 1 MiB raw PNG frames encoded as base64 (~5.59 MiB) + 4 KiB sidecar.
    const oneMiBFrameB64 = Buffer.alloc(1_048_576, 0x41).toString("base64");
    const framesSeedPayload = {
      frames: [oneMiBFrameB64, oneMiBFrameB64, oneMiBFrameB64, oneMiBFrameB64],
      sidecar: "u".repeat(4_096),
    };
    const oversizedShakePrivateInput = "x".repeat(1_048_577);

    return Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

      // 1. 800 KiB Promotion + 300 KiB Soft + oversized Shake + unavailable Handoff with custom reason:
      // preflight succeeds (no combined 1 MiB cut sum), oversized Shake becomes unavailable with
      // seed-unavailable (not "unsupported"), and Handoff keeps its specific reason.
      const { threadId: promoThreadId, events: promoEvents } = yield* makeThread(
        "caps-promotion-and-soft",
        "promotion",
      );
      yield* sink.write({ events: promoEvents });
      const promoPreflight = yield* service.preflight(
        { threadId: promoThreadId, route: "fresh" },
        human,
      );
      expect(promoPreflight.blocked).toBeUndefined();
      const promoCut = requiredCut(promoPreflight);
      expect(promoPreflight.candidates.find((c) => c.method === "promotion")?.disposition).toBe(
        "available",
      );
      expect(promoPreflight.candidates.find((c) => c.method === "soft")?.disposition).toBe(
        "available",
      );
      expect(promoPreflight.candidates.find((c) => c.method === "shake")).toMatchObject({
        disposition: "unavailable",
        reason: "seed-unavailable",
      });
      expect(promoPreflight.candidates.find((c) => c.method === "handoff")).toMatchObject({
        disposition: "unavailable",
        reason: "source-unavailable",
      });

      // Preparing a 1 MiB UTF-8 Promotion text seed containing quotes/newlines succeeds.
      yield* service.start(
        { threadId: promoThreadId, cut: promoCut, requestId: CommandId.make("start-caps-promo") },
        human,
      );
      yield* worker.drain();
      expect(yield* service.status({ threadId: promoThreadId }, human)).toMatchObject({
        phase: "prepared",
        method: "promotion",
      });

      // 2. Snapcompact format: "frames" seed carrying 4 x 1 MiB base64 PNG frames + 4 KiB sidecar succeeds.
      const { threadId: framesThreadId, events: framesEvents } =
        yield* makeThread("caps-snapcompact-frames");
      const now = yield* DateTime.now;
      const framesCreated = framesEvents[0]!;
      if (framesCreated.type !== "thread.created") throw new Error("expected thread.created");
      yield* sink.write({
        events: [
          {
            ...framesCreated,
            payload: {
              ...framesCreated.payload,
              contextRescueOrder: ["snapcompact", "shake", "handoff", "soft", "promotion"],
              updatedAt: now,
            },
          },
          ...framesEvents.slice(1),
        ],
      });
      const framesPreflight = yield* service.preflight(
        { threadId: framesThreadId, route: "fresh" },
        human,
      );
      expect(framesPreflight.blocked).toBeUndefined();
      const framesCut = requiredCut(framesPreflight);
      yield* service.start(
        {
          threadId: framesThreadId,
          cut: framesCut,
          requestId: CommandId.make("start-caps-frames"),
        },
        human,
      );
      yield* worker.drain();
      expect(yield* service.status({ threadId: framesThreadId }, human)).toMatchObject({
        phase: "prepared",
        method: "snapcompact",
      });
    }).pipe(
      Effect.provide(
        layerFixture({
          plan: ({ order }) =>
            Effect.succeed(
              order.map((method) => {
                if (method === "promotion") {
                  return {
                    candidate: {
                      method,
                      disposition: "available" as const,
                      targetSelection: { ...selection, model: "large-fixture" },
                    },
                    privateInput: promotionPrivateInput,
                  };
                }
                if (method === "soft") {
                  return {
                    candidate: { method, disposition: "available" as const },
                    inputText: softInputText,
                  };
                }
                if (method === "snapcompact") {
                  return {
                    candidate: { method, disposition: "available" as const },
                    privateInput: { frameCount: 4, totalRawBytes: 4_194_304 },
                  };
                }
                if (method === "shake") {
                  return {
                    candidate: { method, disposition: "available" as const },
                    privateInput: oversizedShakePrivateInput,
                  };
                }
                return {
                  candidate: {
                    method,
                    disposition: "unavailable" as const,
                    reason: "source-unavailable" as const,
                    transfer: "not-sent" as const,
                  },
                };
              }),
            ),
          build: ({ plan }) => {
            if (plan.candidate.method === "promotion") {
              return Effect.succeed({
                type: "accepted" as const,
                value: {
                  method: "promotion" as const,
                  format: "text" as const,
                  payload: fullTextSeed,
                  digest: contextRescueJsonDigest(fullTextSeed),
                },
              });
            }
            if (plan.candidate.method === "snapcompact") {
              return Effect.succeed({
                type: "accepted" as const,
                value: {
                  method: "snapcompact" as const,
                  format: "frames" as const,
                  payload: framesSeedPayload,
                  digest: contextRescueJsonDigest(framesSeedPayload),
                },
              });
            }
            return Effect.succeed({
              type: "refused" as const,
              reason: "unsupported" as const,
              transfer: "not-sent" as const,
            });
          },
        }),
      ),
    );
  },
);

effectIt.effect("bounds rescue disclosure metadata, encoded cuts, and retained bytes", () => {
  const escapedText = "\0".repeat(1_048_576);
  return Effect.gen(function* () {
    const service = yield* ContextRescue.ContextRescueService;
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* Store.ContextRescueStore;
    for (const name of ["candidate-metadata", "cut-encoded", "cut-cache"]) {
      const { events } = yield* makeThread(name);
      yield* sink.write({ events });
    }
    const threadId = ThreadId.make("candidate-metadata");
    const preflight = yield* service.preflight({ threadId, route: "fresh" }, human);
    const receipt = yield* service.start(
      { threadId, cut: requiredCut(preflight), requestId: CommandId.make("bounded-metadata") },
      human,
    );
    const stored = yield* store.get(receipt.id);
    const publicPromotion = preflight.candidates.find(({ method }) => method === "promotion");
    const storedPromotion = stored?.record.plans.find(
      ({ candidate }) => candidate.method === "promotion",
    );

    const oversized = yield* service.preflight(
      { threadId: ThreadId.make("cut-encoded"), route: "fresh" },
      human,
    );
    const cacheThreadId = ThreadId.make("cut-cache");
    const issueCut = service.preflight({ threadId: cacheThreadId, route: "fresh" }, human);
    // Each cut retains about 12 MiB of encoded plan text despite its 2 MiB raw size.
    const cuts = yield* Effect.forEach(Array.from({ length: 6 }), () =>
      issueCut.pipe(Effect.map(requiredCut)),
    );
    const [first, second, latest] = yield* Effect.forEach([cuts[0]!, cuts[1]!, cuts[5]!], (cut) =>
      service.details({ threadId: cacheThreadId, cut }, human),
    );
    expect({
      disclosure: publicPromotion?.targetSelection === undefined,
      stored: storedPromotion?.candidate.targetSelection === undefined,
      reason: publicPromotion?.reason,
      oversizedCut: oversized.cut !== undefined,
      oversizedReason: oversized.blocked,
      evicted: first === null,
      retained: [second?.inputText?.length, latest?.inputText?.length],
    }).toEqual({
      disclosure: true,
      stored: true,
      reason: "seed-unavailable",
      oversizedCut: false,
      oversizedReason: "no-candidate",
      evicted: true,
      retained: [1_048_576, 1_048_576],
    });
  }).pipe(
    Effect.provide(
      layerFixture({
        plan: ({ source }) => {
          if (source.thread.id === "candidate-metadata") {
            return Effect.succeed([
              { candidate: { method: "soft", disposition: "available" } },
              {
                candidate: {
                  method: "promotion",
                  disposition: "available",
                  targetSelection: {
                    ...selection,
                    model: "x".repeat(70_000),
                  },
                },
              },
            ]);
          }
          const methods =
            source.thread.id === "cut-encoded" ? (["soft", "shake"] as const) : (["soft"] as const);
          return Effect.succeed(
            methods.map((method) => ({
              candidate: { method, disposition: "available" },
              inputText: escapedText,
              privateInput: escapedText,
            })),
          );
        },
      }),
    ),
  );
});

effectIt.effect(
  "ContextRescueClientAuthority matches SessionStore Team Host enrollment and link rules",
  () => {
    const database = Sqlite.layerMemory;
    const layer = Layer.mergeAll(
      database,
      AuthSessions.layer.pipe(Layer.provide(database)),
      ContextRescueClientAuthority.layer.pipe(Layer.provide(database)),
    );
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* AuthSessions.AuthSessionRepository;
      const authority = yield* ContextRescue.ContextRescueAuthority;
      const now = yield* DateTime.now;
      const future = DateTime.add(now, { hours: 1 });
      const enrollmentId = TeamHostEnrollmentId.make("enroll-1");
      const teamId = TeamHostTeamId.make("team-1");
      const approvalId = TeamHostApprovalId.make("approval-1");
      const threadId = ThreadId.make("auth-thread");

      yield* sql`
        INSERT INTO auth_team_host_enrollments (enrollment_id, enrollment_json, challenge_digest)
        VALUES (${enrollmentId}, '{}', 'digest-1')
      `;
      yield* sql`
        INSERT INTO auth_team_host_links (
          enrollment_id, team_id, team_name, approval_id, profile, permissions_json,
          challenge_jti, challenge_digest, approved_at
        )
        VALUES (
          ${enrollmentId},
          ${teamId},
          'Team One',
          ${approvalId},
          'trusted-operator',
          '["orchestration:read","orchestration:operate"]',
          'jti-1',
          'link-digest-1',
          ${DateTime.formatIso(now)}
        )
      `;

      const client = {
        label: null,
        ipAddress: null,
        userAgent: null,
        deviceType: "desktop" as const,
        os: null,
        browser: null,
      };
      const createSession = (
        id: string,
        overrides: Partial<AuthSessions.CreateAuthSessionInput> = {},
      ) =>
        sessions.create({
          sessionId: AuthSessionId.make(id),
          subject: "user-1",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          method: "dpop-access-token",
          client,
          issuedAt: now,
          expiresAt: future,
          teamEnrollmentId: enrollmentId,
          ...overrides,
        });

      yield* createSession("unlinked-team");
      yield* createSession("partial-team", { teamId });
      yield* createSession("linked-team", { teamId, teamApprovalId: approvalId });
      yield* createSession("viewer-team", { scopes: [AuthOrchestrationReadScope] });

      const verify = (key: string) =>
        authority.verify({
          principal: { kind: "human", key },
          threadId,
          acceptedAuthority: undefined,
          stage: "issue",
        });

      // Active Team Host enrollment without teamId/teamApprovalId must verify (mirrors SessionStore).
      expect(yield* verify("unlinked-team")).toBe(true);
      // Mismatched teamId/teamApprovalId must fail.
      expect(yield* verify("partial-team")).toBe(false);
      // Active linked Team Host session verifies.
      expect(yield* verify("linked-team")).toBe(true);
      // Viewer team session fails.
      expect(yield* verify("viewer-team")).toBe(false);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect(
  "real Seeds.layer Stop interrupts in-flight Soft and Snapcompact preparation and discards Prepared Snapcompact",
  () =>
    Effect.gen(function* () {
      // 1. Stop during Soft issuing interrupts the generator and keeps the old binding.
      const softEntered = yield* Deferred.make<void>();
      const softCancelled = yield* Deferred.make<void>();
      const softMethods = Seeds.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TextGeneration.RescueSummary, {
              resolve: () =>
                Effect.succeed({
                  type: "available",
                  generator: {
                    route: {
                      key: "stop-soft-route",
                      kind: "standalone",
                      selection: {
                        instanceId: ProviderInstanceId.make("fixture-generator"),
                        model: "fixture",
                      },
                      destination: "https://summary.test",
                      maxInputBytes: 6_144,
                      maxOutputTokens: 1_024,
                    },
                    generateRescueSummary: () =>
                      Deferred.succeed(softEntered, undefined).pipe(
                        Effect.andThen(Effect.never),
                        Effect.onInterrupt(() =>
                          Deferred.succeed(softCancelled, undefined).pipe(Effect.asVoid),
                        ),
                      ),
                  },
                }),
            }),
            Layer.succeed(Seeds.ContextRescuePlanning, {
              assess: () =>
                Effect.succeed({
                  current: {
                    selection: REAL_OMP_SELECTION,
                    windowTokens: 200_000,
                    maxWireBytes: 32_768,
                    reservedWireBytes: 512,
                    reservedContextTokens: 16_000,
                    formats: ["text"],
                  },
                  promotions: [],
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, providerThread } = yield* ingestRealOmpRescueThread("stop-real-soft", {
          first: "soft",
        });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const started = yield* service.start(
          { threadId, cut, requestId: CommandId.make("stop-real-soft-req") },
          human,
        );
        const running = yield* worker.drain().pipe(Effect.forkChild);
        yield* Deferred.await(softEntered);
        yield* stop(threadId, "stop-during-real-soft");
        yield* Deferred.await(softCancelled);
        yield* Fiber.join(running);
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          id: started.id,
          phase: "stopped",
          queueHeld: true,
          replacementCommitted: false,
          candidates: [expect.objectContaining({ method: "soft", transfer: "unconfirmed" })],
        });
        expect((yield* projections.getThread(threadId)).activeProviderThreadId).toBe(
          providerThread.id,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFixture({
            instanceId: REAL_OMP_INSTANCE_ID,
            driver: REAL_OMP_DRIVER,
            methods: softMethods,
          }),
        ),
      );

      // 2. Stop during Snapcompact preparation interrupts cleanly; Stop while Prepared discards seed.
      const snapEntered = yield* Deferred.make<void>();
      const snapCancelled = yield* Deferred.make<void>();
      let snapAssessCalls = 0;
      const snapMethods = Seeds.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TextGeneration.RescueSummary, {
              resolve: () => Effect.succeed({ type: "unavailable", reason: "unqualified" }),
            }),
            Layer.succeed(Seeds.ContextRescuePlanning, {
              assess: () =>
                Effect.suspend(() => {
                  snapAssessCalls += 1;
                  const fit = {
                    current: {
                      selection: REAL_OMP_SELECTION,
                      windowTokens: 200_000,
                      maxWireBytes: 250_000,
                      reservedWireBytes: 512,
                      reservedContextTokens: 16_000,
                      formats: ["frames"] as const,
                      vision: realVisionRoute,
                    },
                    promotions: [],
                  };
                  if (snapAssessCalls === 2) {
                    return Deferred.succeed(snapEntered, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() =>
                        Deferred.succeed(snapCancelled, undefined).pipe(Effect.asVoid),
                      ),
                    );
                  }
                  return Effect.succeed(fit);
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, providerThread } = yield* ingestRealOmpRescueThread("stop-real-snap", {
          first: "default",
          assistantSuffix: `\n${"Source fixture.ts\n".repeat(110)}Use 年 as canary.`,
        });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const started = yield* service.start(
          { threadId, cut, requestId: CommandId.make("stop-real-snap-req") },
          human,
        );
        const running = yield* worker.drain().pipe(Effect.forkChild);
        yield* Deferred.await(snapEntered);
        yield* stop(threadId, "stop-during-real-snap");
        yield* Deferred.await(snapCancelled);
        yield* Fiber.join(running);
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          id: started.id,
          phase: "stopped",
          queueHeld: true,
          replacementCommitted: false,
        });
        expect((yield* projections.getThread(threadId)).activeProviderThreadId).toBe(
          providerThread.id,
        );

        // Start again cleanly (calls 3+ return immediately) and Stop once Prepared -> discarded.
        const cut2 = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const started2 = yield* service.start(
          { threadId, cut: cut2, requestId: CommandId.make("stop-prepared-snap-req") },
          human,
        );
        yield* worker.drain();
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          id: started2.id,
          phase: "prepared",
          method: "snapcompact",
          replacementCommitted: true,
        });
        yield* stop(threadId, "stop-prepared-real-snap");
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          id: started2.id,
          phase: "discarded",
          queueHeld: true,
          replacementCommitted: true,
        });
        const replacementPtId = (yield* projections.getThread(threadId)).activeProviderThreadId;
        expect(replacementPtId).not.toBe(providerThread.id);
        expect(replacementPtId).not.toContain(started2.id);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFixture({
            instanceId: REAL_OMP_INSTANCE_ID,
            driver: REAL_OMP_DRIVER,
            methods: snapMethods,
          }),
        ),
      );
    }),
);

effectIt.effect(
  "deliver and recover fence corrupted seeds, classify authority/guard reasons, and clear claim ids on prepared",
  () => {
    let authorityAllowed = true;
    let checkReplayBudget: ProviderAdapter.ProviderContextRescueFreshBinding["checkReplayBudget"] =
      () => Effect.succeed(true);
    return Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* Store.ContextRescueStore;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const setupClaimed = (name: string) =>
        Effect.gen(function* () {
          authorityAllowed = true;
          const { threadId, events } = yield* makeThread(name, "promotion");
          yield* sink.write({ events });
          const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
          yield* service.start(
            { threadId, cut, requestId: CommandId.make(`start-${name}`) },
            human,
          );
          yield* worker.drain();
          const prepared = yield* service.status({ threadId }, human);
          expect(prepared?.phase).toBe("prepared");
          yield* sink.commitCommand({
            commandId: CommandId.make(`resume-${name}`),
            threadId,
            commandType: "queue.resume",
            resumeContextRescue: true,
            acceptedAt: yield* DateTime.now,
            events: [],
            effects: [],
          });
          const view = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
          const replacement = view.providerThreads.find(
            (pt) => pt.id === view.thread.activeProviderThreadId,
          )!;
          const runId = RunId.make(`run-${name}`);
          const attemptId = RunAttemptId.make(`attempt-${name}`);
          const nodeId = NodeId.make(`node-${name}`);
          const messageId = MessageId.make(`msg-${name}`);
          const now = yield* DateTime.now;
          const message: OrchestrationV2ConversationMessage = {
            id: messageId,
            threadId,
            runId,
            nodeId,
            role: "user",
            text: "Deliver seed",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy: "user",
            creationSource: "web",
          };
          const run: OrchestrationV2Run = {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: view.thread.modelSelection,
            providerThreadId: replacement.id,
            userMessageId: messageId,
            rootNodeId: nodeId,
            activeAttemptId: attemptId,
            status: "starting",
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          yield* sink.commitCommand({
            commandId: CommandId.make(`claim-${name}`),
            threadId,
            commandType: "message.dispatch",
            acceptedAt: now,
            events: [
              {
                id: EventId.make(`evt-msg-${name}`),
                type: "message.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: message,
              },
              {
                id: EventId.make(`evt-run-${name}`),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: run,
              },
            ],
            effects: [
              {
                id: `effect-start-${name}`,
                commandId: CommandId.make(`claim-${name}`),
                threadId,
                request: { type: "provider-turn.start", runId },
              },
            ],
          });
          yield* sink.write({
            events: [
              {
                id: EventId.make(`evt-run-running-${name}`),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: { ...run, status: "running", startedAt: now },
              },
            ],
          });
          const turn: ProviderAdapter.ProviderAdapterV2TurnInput = {
            threadId,
            runId,
            attemptId,
            appThread: view.thread,
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            rootNodeId: nodeId,
            providerThread: replacement,
            modelSelection: view.thread.modelSelection,
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/fixture",
            },
            message: {
              messageId,
              text: "Deliver seed",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          };
          return { threadId, runId, turn };
        });

      const runtimeOk = {
        instanceId,
        deliverRescueSeed: () =>
          Effect.succeed({
            type: "refused" as const,
            reason: "pre-issue-refused" as const,
            transfer: "not-sent" as const,
          }),
      };

      // 1. Corrupted seed digest in deliver() transitions to terminal seed-unavailable and drops seed.
      const d1 = yield* setupClaimed("corrupt-deliver");
      const row1 = (yield* store.getCurrent(d1.threadId))!;
      expect(
        yield* store.update(row1, {
          ...row1.record,
          seed: { ...row1.record.seed!, digest: "corrupted-digest" },
        }),
      ).toBe(true);
      const err1 = yield* service.deliver(d1.turn, runtimeOk).pipe(Effect.flip);
      expect(err1.reason).toBe("seed-unavailable");
      expect(yield* service.status({ threadId: d1.threadId }, human)).toMatchObject({
        phase: "seed-unavailable",
        reason: "seed-unavailable",
        queueHeld: true,
      });
      expect((yield* store.getCurrent(d1.threadId))?.record.seed).toBeUndefined();
      expect(yield* service.getDelivery(d1.threadId, d1.runId)).toBeUndefined();

      // 2. Corrupted seed digest on claimed row in recover() transitions to seed-unavailable (not prepared).
      const d2 = yield* setupClaimed("corrupt-recover");
      const row2 = (yield* store.getCurrent(d2.threadId))!;
      expect(
        yield* store.update(row2, {
          ...row2.record,
          seed: { ...row2.record.seed!, digest: "corrupted-digest-2" },
        }),
      ).toBe(true);
      const recovered2 = yield* service.recover();
      expect(recovered2.has(d2.runId)).toBe(true);
      expect(yield* service.status({ threadId: d2.threadId }, human)).toMatchObject({
        phase: "seed-unavailable",
        reason: "seed-unavailable",
        queueHeld: true,
      });
      expect((yield* store.getCurrent(d2.threadId))?.record.seed).toBeUndefined();
      expect(yield* service.getDelivery(d2.threadId, d2.runId)).toBeUndefined();

      // 3. Revoked authority in deliver() classifies as "forbidden" and clears runId/messageId on prepared.
      const d3 = yield* setupClaimed("revoked-deliver");
      authorityAllowed = false;
      const err3 = yield* service.deliver(d3.turn, runtimeOk).pipe(Effect.flip);
      expect(err3.reason).toBe("forbidden");
      const status3 = yield* service.status({ threadId: d3.threadId }, human);
      expect(status3).toMatchObject({ phase: "prepared", reason: "forbidden", queueHeld: true });
      expect(status3?.runId).toBeUndefined();
      expect(status3?.messageId).toBeUndefined();
      expect(yield* service.getDelivery(d3.threadId, d3.runId)).toBeUndefined();

      // 4. Guard mismatch classifies as "prompt-incompatible" and clears claim ids on prepared.
      const d4 = yield* setupClaimed("guard-mismatch-deliver");
      const err4 = yield* service
        .deliver({ ...d4.turn, modelSelection: { ...selection, model: "wrong-model" } }, runtimeOk)
        .pipe(Effect.flip);
      expect(err4.reason).toBe("prompt-incompatible");
      const status4 = yield* service.status({ threadId: d4.threadId }, human);
      expect(status4).toMatchObject({
        phase: "prepared",
        reason: "prompt-incompatible",
        queueHeld: true,
      });
      expect(status4?.runId).toBeUndefined();
      expect(status4?.messageId).toBeUndefined();

      // 5. Pre-issue not-sent refusal in deliver() and valid-seed recover() from claimed both clear runId/messageId.
      const d5 = yield* setupClaimed("preissue-refusal-deliver");
      const err5 = yield* service.deliver(d5.turn, runtimeOk).pipe(Effect.flip);
      expect(err5.reason).toBe("pre-issue-refused");
      const status5 = yield* service.status({ threadId: d5.threadId }, human);
      expect(status5).toMatchObject({
        phase: "prepared",
        reason: "pre-issue-refused",
        queueHeld: true,
      });
      expect(status5?.runId).toBeUndefined();
      expect(status5?.messageId).toBeUndefined();
      expect(yield* service.getDelivery(d5.threadId, d5.runId)).toBeUndefined();

      const d6 = yield* setupClaimed("valid-claimed-recover");
      const recovered6 = yield* service.recover();
      expect(recovered6.has(d6.runId)).toBe(true);
      const status6 = yield* service.status({ threadId: d6.threadId }, human);
      expect(status6).toMatchObject({ phase: "prepared", queueHeld: true });
      expect(status6?.runId).toBeUndefined();
      expect(status6?.messageId).toBeUndefined();
      expect(yield* service.getDelivery(d6.threadId, d6.runId)).toBeUndefined();

      const settings = yield* ServerSettings.ServerSettingsService;
      const classified = [];
      for (const reason of ["prompt-incompatible", "stale-cut"] as const) {
        const pending = yield* setupClaimed(`locked-guard-${reason}`);
        const enteredBudget = yield* Deferred.make<void>();
        const finishBudget = yield* Deferred.make<void>();
        checkReplayBudget = () =>
          Deferred.succeed(enteredBudget, undefined).pipe(
            Effect.andThen(Deferred.await(finishBudget)),
            Effect.as(true),
          );
        const delivery = yield* service
          .deliver(pending.turn, runtimeOk)
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(enteredBudget);
        if (reason === "stale-cut") {
          yield* settings.updateSettings({
            providerInstances: { [instanceId]: { driver, enabled: false } },
          });
        } else {
          const updatedAt = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("change-frozen-delivery-selection"),
                type: "thread.model-selection-updated",
                threadId: pending.threadId,
                occurredAt: updatedAt,
                payload: {
                  ...pending.turn.appThread,
                  modelSelection: { ...selection, model: "changed-after-budget-started" },
                  updatedAt,
                },
              },
            ],
          });
        }
        yield* Deferred.succeed(finishBudget, undefined);
        const error = yield* Fiber.join(delivery);
        const receipt = yield* service.status({ threadId: pending.threadId }, human);
        classified.push([error.reason, receipt?.phase, receipt?.reason, receipt?.queueHeld]);
      }
      expect(classified).toEqual([
        ["prompt-incompatible", "prepared", "prompt-incompatible", true],
        ["stale-cut", "prepared", "stale-cut", true],
      ]);
    }).pipe(
      Effect.provide(
        layerFixture({
          checkReplayBudget: (input) => checkReplayBudget(input),
          authority: {
            capture: () => Effect.undefined,
            verify: () => Effect.sync(() => authorityAllowed),
          },
        }),
      ),
    );
  },
);

effectIt.effect(
  "ProjectionStore.applyToProjection ignores late provider-thread.updated events for retired bindings",
  () =>
    Effect.gen(function* () {
      const { threadId, events, now } = yield* makeThread("apply-retired");
      const created = events[0]!;
      const initialProviderThread = events[1]!;
      if (
        created.type !== "thread.created" ||
        initialProviderThread.type !== "provider-thread.updated"
      )
        throw new Error("expected initial events");
      const source = initialProviderThread.payload;
      const replacement: OrchestrationV2ProviderThread = {
        ...source,
        id: ProviderThreadId.make("binding-apply-retired-replacement"),
        nativeThreadRef: {
          driver,
          nativeId: "native-apply-retired-replacement",
          strength: "strong",
        },
        firstRunOrdinal: 1,
        updatedAt: now,
      };
      const base = ProjectionStore.emptyProjection(created);
      const sequence: ReadonlyArray<OrchestrationV2DomainEvent> = [
        events[1]!,
        {
          id: EventId.make("retire-source"),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: { ...source, status: "closed", contextRescueRetired: true, updatedAt: now },
        },
        {
          id: EventId.make("activate-replacement"),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: replacement,
        },
        // Late update emitted by the retired runtime without contextRescueRetired: true.
        {
          id: EventId.make("late-source-update"),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: { ...source, status: "idle", updatedAt: now },
        },
      ];
      const replayed = sequence.reduce(ProjectionStore.applyToProjection, base);
      expect(replayed.thread.activeProviderThreadId).toBe(replacement.id);
      const retiredEntry = replayed.providerThreads.find((pt) => pt.id === source.id);
      expect(retiredEntry?.contextRescueRetired).toBe(true);
      expect(retiredEntry?.status).toBe("closed");
    }),
);

effectIt.effect(
  "real Seeds.layer recover() closes reserved and issuing Soft attempts while preserving confirmed transfer evidence",
  () =>
    Effect.gen(function* () {
      const makeSoftLayer = (
        onGenerate: (
          prompt: string,
        ) => Effect.Effect<
          { readonly type: "accepted"; readonly text: string } | { readonly type: "unknown" },
          never
        >,
      ) =>
        Seeds.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(TextGeneration.RescueSummary, {
                resolve: () =>
                  Effect.succeed({
                    type: "available",
                    generator: {
                      route: {
                        key: "recover-soft-route",
                        kind: "standalone",
                        selection: {
                          instanceId: ProviderInstanceId.make("fixture-generator"),
                          model: "fixture",
                        },
                        destination: "https://summary.test",
                        maxInputBytes: 6_144,
                        maxOutputTokens: 1_024,
                      },
                      generateRescueSummary: onGenerate,
                    },
                  }),
              }),
              Layer.succeed(Seeds.ContextRescuePlanning, {
                assess: () =>
                  Effect.succeed({
                    current: {
                      selection: REAL_OMP_SELECTION,
                      windowTokens: 200_000,
                      maxWireBytes: 32_768,
                      reservedWireBytes: 512,
                      reservedContextTokens: 16_000,
                      formats: ["text", "history"],
                    },
                    promotions: [],
                  }),
              }),
            ),
          ),
        );

      // 1. Restart before Soft issue (reserved) -> interrupted, zero Soft calls.
      let reservedGenerations = 0;
      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId } = yield* ingestRealOmpRescueThread("recover-real-reserved", {
          first: "soft",
        });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const started = yield* service.start(
          { threadId, cut, requestId: CommandId.make("recover-reserved-req") },
          human,
        );
        yield* service.recover();
        expect(yield* worker.drain()).toBe(0);
        expect(reservedGenerations).toBe(0);
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          id: started.id,
          phase: "failed",
          reason: "interrupted",
          queueHeld: true,
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFixture({
            instanceId: REAL_OMP_INSTANCE_ID,
            driver: REAL_OMP_DRIVER,
            methods: makeSoftLayer(() =>
              Effect.sync(() => {
                reservedGenerations += 1;
                return { type: "unknown" as const };
              }),
            ),
          }),
        ),
      );

      // 2. Restart mid-flight during Soft issuing -> outcome-unknown, unconfirmed transfer, no retry.
      const issuingEntered = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId } = yield* ingestRealOmpRescueThread("recover-real-issuing", {
          first: "soft",
        });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const started = yield* service.start(
          { threadId, cut, requestId: CommandId.make("recover-issuing-req") },
          human,
        );
        const running = yield* worker.drain().pipe(Effect.forkChild);
        yield* Deferred.await(issuingEntered);
        yield* Fiber.interrupt(running);
        yield* service.recover();
        expect(yield* worker.drain()).toBe(0);
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          id: started.id,
          phase: "failed",
          reason: "outcome-unknown",
          candidates: [expect.objectContaining({ method: "soft", transfer: "unconfirmed" })],
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFixture({
            instanceId: REAL_OMP_INSTANCE_ID,
            driver: REAL_OMP_DRIVER,
            methods: makeSoftLayer(() =>
              Deferred.succeed(issuingEntered, undefined).pipe(Effect.andThen(Effect.never)),
            ),
          }),
        ),
      );

      // 3. Restart after Soft accepted, mid-fresh.prepare -> outcome-unknown preserving confirmed Soft transfer.
      const freshEntered = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const ingested = yield* ingestRealOmpRescueThread("recover-real-confirmed", {
          first: "soft",
        });
        const threadId = ingested.threadId;
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const started = yield* service.start(
          { threadId, cut, requestId: CommandId.make("recover-confirmed-req") },
          human,
        );
        const running = yield* worker.drain().pipe(Effect.forkChild);
        yield* Deferred.await(freshEntered);
        yield* Fiber.interrupt(running);
        yield* service.recover();
        expect(yield* worker.drain()).toBe(0);
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          id: started.id,
          phase: "failed",
          reason: "outcome-unknown",
          preparationTransfer: "unconfirmed",
          candidates: [expect.objectContaining({ method: "soft", transfer: "confirmed" })],
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFixture({
            instanceId: REAL_OMP_INSTANCE_ID,
            driver: REAL_OMP_DRIVER,
            methods: makeSoftLayer((prompt) =>
              Effect.succeed({
                type: "accepted" as const,
                text: JSON.stringify({
                  goal: {
                    sourceId: softSourceId(prompt, "user"),
                    text: "Fix the date export without changing UTC.",
                  },
                  facts: [],
                }),
              }),
            ),
            prepare: () =>
              Deferred.succeed(freshEntered, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        ),
      );
    }),
);

effectIt.effect(
  "successive rescues without an intervening run rebind queued runs off the retired provider thread",
  () =>
    Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const { threadId, events, now } = yield* makeThread("successive-rescue-boundary");
      const created = events[0]!;
      const initialPt = events[1]!;
      if (created.type !== "thread.created" || initialPt.type !== "provider-thread.updated") {
        throw new Error("expected initial events");
      }
      // Run 1 completes (ordinal 1) on PT_0.
      const run1Id = RunId.make("run-successive-1");
      const msg1Id = MessageId.make("msg-successive-1");
      const node1Id = NodeId.make("node-successive-1");
      const attempt1Id = RunAttemptId.make("attempt-successive-1");
      yield* sink.write({
        events: [
          ...events,
          {
            id: EventId.make("evt-succ-msg-1"),
            type: "message.updated",
            threadId,
            runId: run1Id,
            occurredAt: now,
            payload: {
              id: msg1Id,
              threadId,
              runId: run1Id,
              nodeId: node1Id,
              role: "user",
              text: "First completed run",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("evt-succ-run-1"),
            type: "run.created",
            threadId,
            runId: run1Id,
            occurredAt: now,
            payload: {
              id: run1Id,
              threadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection: selection,
              providerThreadId: initialPt.payload.id,
              userMessageId: msg1Id,
              rootNodeId: node1Id,
              activeAttemptId: attempt1Id,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

      // Rescue 1 commits PT_1 (firstRunOrdinal: 2, contextRescueBoundaryOrdinal: 2).
      const cut1 = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      const r1 = yield* service.start(
        { threadId, cut: cut1, requestId: CommandId.make("start-succ-1") },
        human,
      );
      expect(yield* service.runOne()).toBe(true);
      const afterR1 = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
      const pt1Id = afterR1.thread.activeProviderThreadId!;
      expect(afterR1.thread.contextRescueBoundaryOrdinal).toBe(2);

      const tasksReader = yield* sink.openTasksInvalidationReader({ threadIds: [threadId] });
      // Discard Rescue 1 (keeps queueHeld: true), then queue Q1 on PT_1.
      yield* service.discard(
        { threadId, receiptId: r1.id, commandId: CommandId.make("discard-succ-1") },
        human,
      );
      expect(yield* tasksReader.clearDirty).toBe(true);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue-q1-on-pt1"),
        threadId,
        messageId: MessageId.make("msg-q1-on-pt1"),
        text: "Queued on PT_1 before Rescue 2",
        attachments: [],
        modelSelection: selection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedOnPt1 = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.status === "queued",
      )!;
      expect(queuedOnPt1.providerThreadId).toBe(pt1Id);

      // Rescue 2 commits PT_2 (same firstRunOrdinal: 2, same boundary: 2, PT_1 retired).
      const cut2 = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      yield* service.start(
        { threadId, cut: cut2, requestId: CommandId.make("start-succ-2") },
        human,
      );
      expect(yield* service.runOne()).toBe(true);
      const afterR2 = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
      const pt2Id = afterR2.thread.activeProviderThreadId!;
      expect(pt2Id).not.toBe(pt1Id);
      expect(afterR2.thread.contextRescueBoundaryOrdinal).toBe(2);
      expect(afterR2.providerThreads.find((pt) => pt.id === pt1Id)?.contextRescueRetired).toBe(
        true,
      );

      // Resume queue: Q1 must rebind off retired PT_1 onto PT_2 and claim Rescue 2's seed.
      yield* orchestrator.dispatch({
        type: "queue.resume",
        holdReason: "context_rescue",
        commandId: CommandId.make("resume-succ-2"),
        threadId,
      });
      const startedQ1 = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.id === queuedOnPt1.id,
      )!;
      expect(startedQ1.status).toBe("starting");
      expect(startedQ1.providerThreadId).toBe(pt2Id);
      expect(yield* service.status({ threadId }, human)).toMatchObject({
        phase: "claimed",
        runId: queuedOnPt1.id,
      });
    }).pipe(Effect.provide(layerOrchestratorFixture())),
);

effectIt.effect(
  "end-to-end Orchestrator admission: auto steer, delivering-seed fallback, reused launch, forks, merge-back, handoff, order-set, and incompatible Prepared prompts",
  () =>
    Effect.gen(function* () {
      const service = yield* ContextRescue.ContextRescueService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* Store.ContextRescueStore;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      // 1. deliveryIntent: "auto" resolves to implicit steer on a running turn without rearming allowance.
      const { threadId: autoThreadId, events: autoEvents } = yield* makeThread("e2e-auto-steer");
      yield* sink.write({ events: autoEvents });
      yield* store.spend(autoThreadId, 1);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("e2e-auto-active"),
        threadId: autoThreadId,
        messageId: MessageId.make("msg-e2e-auto-active"),
        text: "Active turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadRecords(autoThreadId, ["runs"])).runs[0]!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt-e2e-auto-run"),
            type: "run.updated",
            threadId: autoThreadId,
            runId: activeRun.id,
            occurredAt: now,
            payload: { ...activeRun, status: "running", startedAt: now },
          },
          {
            id: EventId.make("evt-e2e-auto-pturn"),
            type: "provider-turn.updated",
            threadId: autoThreadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId!,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("pturn-e2e-auto"),
              providerThreadId: activeRun.providerThreadId!,
              nodeId: activeRun.rootNodeId!,
              runAttemptId: activeRun.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      const autoSteerCmd = CommandId.make("e2e-auto-steer-cmd");
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: autoSteerCmd,
          threadId: autoThreadId,
          messageId: MessageId.make("msg-e2e-auto-steer"),
          text: "Steer into running turn",
          attachments: [],
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(AuthenticatedComposerCommand, autoSteerCmd));
      expect((yield* store.readThread(autoThreadId)).promptSequence).toBe(0);

      // 2. deliveryIntent: "auto" falls back to queuing when a rescue seed is claimed/delivering.
      const { threadId: delivThreadId, events: delivEvents } =
        yield* makeThread("e2e-auto-delivering");
      yield* sink.write({ events: delivEvents });
      const delivCut = requiredCut(
        yield* service.preflight({ threadId: delivThreadId, route: "fresh" }, human),
      );
      yield* service.start(
        { threadId: delivThreadId, cut: delivCut, requestId: CommandId.make("start-e2e-deliv") },
        human,
      );
      expect(yield* service.runOne()).toBe(true);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        holdReason: "context_rescue",
        commandId: CommandId.make("resume-e2e-deliv"),
        threadId: delivThreadId,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-e2e-deliv-1"),
        threadId: delivThreadId,
        messageId: MessageId.make("msg-e2e-deliv-1"),
        text: "Claim seed",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      expect((yield* service.status({ threadId: delivThreadId }, human))?.phase).toBe("claimed");
      const seedRun = (yield* projections.getThreadRecords(delivThreadId, ["runs"])).runs[0]!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt-e2e-deliv-run"),
            type: "run.updated",
            threadId: delivThreadId,
            runId: seedRun.id,
            occurredAt: now,
            payload: { ...seedRun, status: "running", startedAt: now },
          },
          {
            id: EventId.make("evt-e2e-deliv-pturn"),
            type: "provider-turn.updated",
            threadId: delivThreadId,
            runId: seedRun.id,
            nodeId: seedRun.rootNodeId!,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("pturn-e2e-deliv"),
              providerThreadId: seedRun.providerThreadId!,
              nodeId: seedRun.rootNodeId!,
              runAttemptId: seedRun.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-e2e-deliv-auto"),
        threadId: delivThreadId,
        messageId: MessageId.make("msg-e2e-deliv-auto"),
        text: "Auto follow-up during seed delivery",
        attachments: [],
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const afterAuto = (yield* projections.getThreadRecords(delivThreadId, ["runs"])).runs;
      expect(
        afterAuto.some(
          (run) =>
            run.userMessageId === MessageId.make("msg-e2e-deliv-auto") && run.status === "queued",
        ),
      ).toBe(true);

      // 3. Reused-launch initial message (${launchId}:initial-message with defer_start) rearms once; replay does not.
      const { threadId: launchThreadId, events: launchEvents } =
        yield* makeThread("e2e-reused-launch");
      yield* sink.write({ events: launchEvents });
      yield* store.spend(launchThreadId, 1);
      const launchMsgCmd = CommandId.make("launch-1:initial-message");
      const launchMsgId = MessageId.make("msg-launch-1");
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: launchMsgCmd,
          threadId: launchThreadId,
          messageId: launchMsgId,
          text: "Reused launch prompt",
          attachments: [],
          dispatchMode: { type: "defer_start", workspaceStrategy: { type: "root" } },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(AuthenticatedComposerCommand, launchMsgCmd));
      const deferredRun = (yield* projections.getThreadRecords(launchThreadId, ["runs"])).runs[0]!;
      expect(deferredRun.status).toBe("preparing");
      // Not rearmed until admitted as a starting run via prepared-run.release.
      expect((yield* store.readThread(launchThreadId)).promptSequence).toBe(0);
      yield* orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make("release-launch-1"),
        threadId: launchThreadId,
        runId: deferredRun.id,
      });
      const afterLaunchAdmit = yield* store.readThread(launchThreadId);
      expect(afterLaunchAdmit.promptSequence).toBeGreaterThan(afterLaunchAdmit.spentSequence);
      // Spending again and replaying the same launch commandId does not rearm.
      yield* store.spend(launchThreadId, afterLaunchAdmit.promptSequence + 100);
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: launchMsgCmd,
          threadId: launchThreadId,
          messageId: launchMsgId,
          text: "Reused launch prompt",
          attachments: [],
          dispatchMode: { type: "defer_start", workspaceStrategy: { type: "root" } },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(AuthenticatedComposerCommand, launchMsgCmd));
      const afterReplay = yield* store.readThread(launchThreadId);
      expect(afterReplay.spentSequence).toBeGreaterThan(afterReplay.promptSequence);

      // 4. Real thread.fork (normal + sideChat), thread.merge_back, and worktree handoff continuation.
      const { threadId: srcThreadId, events: srcEvents } = yield* makeThread("e2e-fork-src");
      const srcPt = srcEvents[1]!;
      if (srcPt.type !== "provider-thread.updated") throw new Error("expected provider-thread");
      const srcRunId = RunId.make("run-e2e-fork-src");
      const srcMsgId = MessageId.make("msg-e2e-fork-src");
      const srcNodeId = NodeId.make("node-e2e-fork-src");
      const srcAttemptId = RunAttemptId.make("attempt-e2e-fork-src");
      yield* sink.write({
        events: [
          ...srcEvents,
          {
            id: EventId.make("evt-fork-src-msg"),
            type: "message.updated",
            threadId: srcThreadId,
            runId: srcRunId,
            occurredAt: now,
            payload: {
              id: srcMsgId,
              threadId: srcThreadId,
              runId: srcRunId,
              nodeId: srcNodeId,
              role: "user",
              text: "Completed turn on source",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("evt-fork-src-run"),
            type: "run.created",
            threadId: srcThreadId,
            runId: srcRunId,
            occurredAt: now,
            payload: {
              id: srcRunId,
              threadId: srcThreadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection: selection,
              providerThreadId: srcPt.payload.id,
              userMessageId: srcMsgId,
              rootNodeId: srcNodeId,
              activeAttemptId: srcAttemptId,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      const normalForkId = ThreadId.make("e2e-fork-normal");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("cmd-fork-normal"),
        sourceThreadId: srcThreadId,
        targetThreadId: normalForkId,
        sourcePoint: { type: "run", runId: srcRunId },
        createdBy: "user",
        creationSource: "web",
      });
      const normalForkState = yield* store.readThread(normalForkId);
      expect(normalForkState.spentSequence).toBeGreaterThan(normalForkState.promptSequence);

      // sideChat with latest_stable when source has no checkpointed run creates a sideChat with forkedFrom: null,
      // and still starts with its agent rescue allowance spent.
      const sideChatId = ThreadId.make("e2e-fork-sidechat");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("cmd-fork-sidechat"),
        sourceThreadId: srcThreadId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const sideChatThread = yield* projections.getThread(sideChatId);
      expect(sideChatThread.lineage.sideChat).toBe(true);
      expect(sideChatThread.forkedFrom).toBeNull();
      const sideChatState = yield* store.readThread(sideChatId);
      expect(sideChatState.spentSequence).toBeGreaterThan(sideChatState.promptSequence);

      // Give normalFork a completed run so merge_back can merge it back to unspent srcThreadId.
      const forkRunId = RunId.make("run-e2e-fork-child");
      const forkMsgId = MessageId.make("msg-e2e-fork-child");
      const forkNodeId = NodeId.make("node-e2e-fork-child");
      const forkAttemptId = RunAttemptId.make("attempt-e2e-fork-child");
      const forkPtId = ProviderThreadId.make("pt-e2e-fork-child");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt-fork-child-pt"),
            type: "provider-thread.updated",
            threadId: normalForkId,
            occurredAt: now,
            payload: {
              ...srcPt.payload,
              id: forkPtId,
              appThreadId: normalForkId,
              nativeThreadRef: { driver, nativeId: "native-fork-child", strength: "strong" },
            },
          },
          {
            id: EventId.make("evt-fork-child-msg"),
            type: "message.updated",
            threadId: normalForkId,
            runId: forkRunId,
            occurredAt: now,
            payload: {
              id: forkMsgId,
              threadId: normalForkId,
              runId: forkRunId,
              nodeId: forkNodeId,
              role: "user",
              text: "Child completed turn",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("evt-fork-child-run"),
            type: "run.created",
            threadId: normalForkId,
            runId: forkRunId,
            occurredAt: now,
            payload: {
              id: forkRunId,
              threadId: normalForkId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection: selection,
              providerThreadId: forkPtId,
              userMessageId: forkMsgId,
              rootNodeId: forkNodeId,
              activeAttemptId: forkAttemptId,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      expect((yield* store.readThread(srcThreadId)).spentSequence).toBe(0);
      yield* orchestrator.dispatch({
        type: "thread.merge_back",
        commandId: CommandId.make("cmd-merge-back"),
        sourceThreadId: normalForkId,
        targetThreadId: srcThreadId,
        sourcePoint: { type: "run", runId: forkRunId },
        createdBy: "user",
        creationSource: "web",
      });
      const srcAfterMerge = yield* store.readThread(srcThreadId);
      expect(srcAfterMerge.spentSequence).toBeGreaterThan(srcAfterMerge.promptSequence);

      // Same-thread worktree handoff continuation (thread.metadata.update) must NOT rearm spent allowance.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("cmd-handoff-cont"),
        threadId: srcThreadId,
        worktreePath: "/fixture/wt-2",
        continuation: {
          messageId: MessageId.make("msg-handoff-cont"),
          text: "Continue in new worktree",
        },
      });
      const srcAfterHandoff = yield* store.readThread(srcThreadId);
      expect(srcAfterHandoff.spentSequence).toBeGreaterThan(srcAfterHandoff.promptSequence);

      // 5. Real thread.context-rescue-order.set: set, no-op equal write, reset to null, archived rejection.
      const { threadId: orderThreadId, events: orderEvents } = yield* makeThread("e2e-order-set");
      yield* sink.write({ events: orderEvents });
      const customOrder = ["promotion", "soft", "handoff", "shake", "snapcompact"] as const;
      const setCmd1 = CommandId.make("order-set-1");
      yield* orchestrator.dispatch({
        type: "thread.context-rescue-order.set",
        commandId: setCmd1,
        threadId: orderThreadId,
        order: [...customOrder],
      });
      const afterOrder1 = yield* projections.getThread(orderThreadId);
      expect(afterOrder1.contextRescueOrder).toEqual(customOrder);
      expect(afterOrder1.contextRescueOrderRevision).toBe(setCmd1);
      // Equal write is a no-op (keeps revision).
      yield* orchestrator.dispatch({
        type: "thread.context-rescue-order.set",
        commandId: CommandId.make("order-set-noop"),
        threadId: orderThreadId,
        order: [...customOrder],
      });
      expect((yield* projections.getThread(orderThreadId)).contextRescueOrderRevision).toBe(
        setCmd1,
      );
      // Reset to null clears order and bumps revision.
      const resetCmd = CommandId.make("order-set-null");
      yield* orchestrator.dispatch({
        type: "thread.context-rescue-order.set",
        commandId: resetCmd,
        threadId: orderThreadId,
        order: null,
      });
      const afterOrderNull = yield* projections.getThread(orderThreadId);
      expect(afterOrderNull.contextRescueOrder).toBeUndefined();
      expect(afterOrderNull.contextRescueOrderRevision).toBe(resetCmd);
      // Archived thread rejects order update.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("order-archive"),
        threadId: orderThreadId,
      });
      const archivedErr = yield* orchestrator
        .dispatch({
          type: "thread.context-rescue-order.set",
          commandId: CommandId.make("order-set-archived"),
          threadId: orderThreadId,
          order: [...customOrder],
        })
        .pipe(Effect.flip);
      expect(String(archivedErr.cause)).toContain("Thread is not active.");

      // 6. Incompatible prompts against Prepared via Orchestrator.dispatch and startNextQueuedRun.
      const { threadId: incompatThreadId, events: incompatEvents } = yield* makeThread(
        "e2e-incompat-prepared",
        "promotion",
      );
      yield* sink.write({ events: incompatEvents });
      const incompatCut = requiredCut(
        yield* service.preflight({ threadId: incompatThreadId, route: "fresh" }, human),
      );
      yield* service.start(
        {
          threadId: incompatThreadId,
          cut: incompatCut,
          requestId: CommandId.make("start-incompat"),
        },
        human,
      );
      expect(yield* service.runOne()).toBe(true);
      expect((yield* service.status({ threadId: incompatThreadId }, human))?.phase).toBe(
        "prepared",
      );

      // Queue an incompatible freshContext run while held, then resume: startNextQueuedRun cannot claim seed.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue-incompat-fresh"),
        threadId: incompatThreadId,
        messageId: MessageId.make("msg-incompat-fresh"),
        text: "Fresh context queued",
        attachments: [],
        freshContext: true,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        holdReason: "context_rescue",
        commandId: CommandId.make("resume-incompat"),
        threadId: incompatThreadId,
      });
      expect(yield* service.status({ threadId: incompatThreadId }, human)).toMatchObject({
        phase: "prepared",
        reason: "prompt-incompatible",
        queueHeld: true,
      });
      // Cancel the queued incompatible run and resume so direct dispatch hits Prepared seed claim.
      const queuedFresh = (yield* projections.getThreadRecords(incompatThreadId, ["runs"]))
        .runs[0]!;
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel-incompat-fresh"),
        threadId: incompatThreadId,
        runId: queuedFresh.id,
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        holdReason: "context_rescue",
        commandId: CommandId.make("resume-incompat-2"),
        threadId: incompatThreadId,
      });
      const rootCause = (error: unknown): unknown => {
        let current: unknown = error;
        while (
          typeof current === "object" &&
          current !== null &&
          "cause" in current &&
          (current as { readonly cause?: unknown }).cause !== undefined
        ) {
          current = (current as { readonly cause?: unknown }).cause;
        }
        return current;
      };
      // Direct dispatch with mismatched model selection is rejected (keeps seed prepared).
      const modelMismatch = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send-incompat-model"),
          threadId: incompatThreadId,
          messageId: MessageId.make("msg-incompat-model"),
          text: "Wrong model",
          attachments: [],
          modelSelection: { ...selection, model: "other-model" },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.flip);
      expect(rootCause(modelMismatch)).toMatchObject({
        _tag: "ContextRescueError",
        reason: "prompt-incompatible",
      });
      // Direct dispatch with freshContext: true is rejected (keeps seed prepared).
      const freshMismatch = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send-incompat-fresh"),
          threadId: incompatThreadId,
          messageId: MessageId.make("msg-incompat-fresh-2"),
          text: "Fresh context direct",
          attachments: [],
          freshContext: true,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.flip);
      expect(rootCause(freshMismatch)).toMatchObject({
        _tag: "ContextRescueError",
        reason: "prompt-incompatible",
      });
      // Direct dispatch with /compact is rejected (keeps seed prepared).
      const compactMismatch = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send-incompat-compact"),
          threadId: incompatThreadId,
          messageId: MessageId.make("msg-incompat-compact"),
          text: "/compact",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.flip);
      expect(rootCause(compactMismatch)).toMatchObject({
        _tag: "ContextRescueError",
        reason: "prompt-incompatible",
      });
      expect((yield* service.status({ threadId: incompatThreadId }, human))?.phase).toBe(
        "prepared",
      );
    }).pipe(Effect.provide(layerOrchestratorFixture())),
);

effectIt.effect(
  "native rescue route lifecycle covers completion, refusal, Stop during issuing, and restart recovery",
  () =>
    Effect.gen(function* () {
      let mode: "accept" | "refuse" | "gate" = "accept";
      let entered = yield* Deferred.make<void>();
      let release = yield* Deferred.make<void>();
      const nativePort: ProviderAdapter.ProviderContextRescueNative = {
        run: () => {
          if (mode === "accept") {
            return Effect.succeed({
              type: "accepted" as const,
              value: { transfer: "confirmed" as const },
            });
          }
          if (mode === "refuse") {
            return Effect.succeed({
              type: "refused" as const,
              reason: "destination-rejected" as const,
              transfer: "rejected" as const,
            });
          }
          return Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return { type: "accepted" as const, value: { transfer: "confirmed" as const } };
          });
        },
      };

      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;

        // 1. Happy path -> completed (queueHeld: true, replacementCommitted: false).
        const t1 = yield* makeThread("native-ok");
        yield* sink.write({ events: t1.events });
        const cut1 = requiredCut(
          yield* service.preflight({ threadId: t1.threadId, route: "native" }, human),
        );
        yield* service.start(
          { threadId: t1.threadId, cut: cut1, requestId: CommandId.make("start-native-ok") },
          human,
        );
        expect(yield* service.runOne()).toBe(true);
        expect(yield* service.status({ threadId: t1.threadId }, human)).toMatchObject({
          route: "native",
          phase: "completed",
          queueHeld: true,
          replacementCommitted: false,
          preparationTransfer: "confirmed",
        });

        // 2. Refusal -> failed with reason and preparationTransfer.
        mode = "refuse";
        const t2 = yield* makeThread("native-refuse");
        yield* sink.write({ events: t2.events });
        const cut2 = requiredCut(
          yield* service.preflight({ threadId: t2.threadId, route: "native" }, human),
        );
        yield* service.start(
          { threadId: t2.threadId, cut: cut2, requestId: CommandId.make("start-native-refuse") },
          human,
        );
        expect(yield* service.runOne()).toBe(true);
        expect(yield* service.status({ threadId: t2.threadId }, human)).toMatchObject({
          route: "native",
          phase: "failed",
          reason: "destination-rejected",
          preparationTransfer: "rejected",
          queueHeld: true,
          replacementCommitted: false,
        });

        // 3. Stop during native.run -> stopped, and late acceptance cannot overwrite stopped.
        mode = "gate";
        const t3 = yield* makeThread("native-stop");
        yield* sink.write({ events: t3.events });
        const cut3 = requiredCut(
          yield* service.preflight({ threadId: t3.threadId, route: "native" }, human),
        );
        yield* service.start(
          { threadId: t3.threadId, cut: cut3, requestId: CommandId.make("start-native-stop") },
          human,
        );
        const running3 = yield* service.runOne().pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-native-3"),
          threadId: t3.threadId,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(running3);
        expect(yield* service.status({ threadId: t3.threadId }, human)).toMatchObject({
          route: "native",
          phase: "stopped",
          reason: "interrupted",
          queueHeld: true,
        });

        // 4. Restart recovery during native issuing -> failed ("outcome-unknown").
        entered = yield* Deferred.make<void>();
        release = yield* Deferred.make<void>();
        const t4 = yield* makeThread("native-recover");
        yield* sink.write({ events: t4.events });
        const cut4 = requiredCut(
          yield* service.preflight({ threadId: t4.threadId, route: "native" }, human),
        );
        yield* service.start(
          { threadId: t4.threadId, cut: cut4, requestId: CommandId.make("start-native-recover") },
          human,
        );
        const running4 = yield* service.runOne().pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* service.recover();
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(running4);
        expect(yield* service.status({ threadId: t4.threadId }, human)).toMatchObject({
          route: "native",
          phase: "failed",
          reason: "outcome-unknown",
          queueHeld: true,
        });
      }).pipe(Effect.provide(layerOrchestratorFixture({ native: nativePort })));
    }),
);

const recordRescueSql = (queries: string[]) =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.map(
      SqlClient.SqlClient,
      (base) =>
        new Proxy(base, {
          apply(target, thisArg, argArray) {
            const strings = argArray[0];
            if (Array.isArray(strings)) {
              const text = strings.join("?");
              if (text.includes("orchestration_v2_context_rescue_")) {
                queries.push(text.replace(/\s+/g, " ").trim());
              }
            }
            return Reflect.apply(target, thisArg, argArray);
          },
        }),
    ),
  );

effectIt.effect(
  "ordinary non-rescue turns and idle EffectWorker ticks execute zero context rescue SQL queries",
  () => {
    const rescueSqlQueries: Array<string> = [];
    const countingDatabase = recordRescueSql(rescueSqlQueries).pipe(
      Layer.provide(Sqlite.layerMemory),
    );

    const baseLayer = layerOrchestratorFixture({ databaseLayer: countingDatabase });
    const workerLayer = Layer.fresh(EffectWorker.layer).pipe(
      Layer.provide(
        Layer.mock(EffectWorker.OrchestrationEffectExecutorV2)({
          execute: () => Effect.void,
        }),
      ),
      Layer.provideMerge(baseLayer),
    );

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const service = yield* ContextRescue.ContextRescueService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

      const { threadId, events } = yield* makeThread("ordinary-zero-sql");
      yield* sink.write({ events });

      // Idle EffectWorker runOnce must not query orchestration_v2_context_rescue_attempts.
      rescueSqlQueries.length = 0;
      expect(yield* worker.runOnce()).toBe(false);
      expect(rescueSqlQueries).toEqual([]);

      // Clear any startup queries and measure an ordinary authenticated human composer turn.
      rescueSqlQueries.length = 0;
      const cmdId = CommandId.make("ordinary-human-turn-1");
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: cmdId,
          threadId,
          messageId: MessageId.make("msg-ordinary-1"),
          text: "Normal message on a thread that never rescued",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(AuthenticatedComposerCommand, cmdId));
      expect(rescueSqlQueries).toEqual([]);
      // Drain the ordinary turn's provider-turn.start effect, then confirm idle runOnce still hits zero rescue SQL.
      yield* worker.drain();
      rescueSqlQueries.length = 0;
      expect(yield* worker.runOnce()).toBe(false);
      expect(rescueSqlQueries).toEqual([]);

      // Once a rescue is reserved on another thread, worker.runOnce picks it up and prepares it.
      const { threadId: rescueThreadId, events: rescueEvents } =
        yield* makeThread("reserved-wakes");
      const store = yield* Store.ContextRescueStore;
      const sql = yield* SqlClient.SqlClient;
      yield* sink.write({ events: rescueEvents });
      const cut = requiredCut(
        yield* service.preflight({ threadId: rescueThreadId, route: "fresh" }, human),
      );
      const reservation = yield* service.start(
        { threadId: rescueThreadId, cut, requestId: CommandId.make("start-reserved-wakes") },
        human,
      );
      const reserved = (yield* store.get(reservation.id))!;
      const rollback = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            expect(
              yield* store.update(reserved, {
                ...reserved.record,
                receipt: { ...reserved.record.receipt, phase: "preparing" },
              }),
            ).toBe(true);
            return yield* Effect.fail("abort reservation transition" as const);
          }),
        )
        .pipe(Effect.flip);
      expect(rollback).toBe("abort reservation transition");
      expect((yield* service.status({ threadId: rescueThreadId }, human))?.phase).toBe("reserved");
      expect(yield* worker.runOnce()).toBe(true);
      expect((yield* service.status({ threadId: rescueThreadId }, human))?.phase).toBe("prepared");
      // After draining reserved rescues, subsequent idle runOnce again hits zero rescue SQL.
      yield* worker.drain();
      rescueSqlQueries.length = 0;
      expect(yield* worker.runOnce()).toBe(false);
      expect(rescueSqlQueries).toEqual([]);
    }).pipe(Effect.provide(workerLayer));
  },
);

effectIt.effect("an ordinary turn after Stop skips rescue SQL across a database restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rescue-stop-fence-" });
    const queries: string[] = [];
    const fixture = () =>
      layerOrchestratorFixture({
        databaseLayer: recordRescueSql(queries).pipe(
          Layer.provide(Sqlite.layerFromPath(path.join(directory, "state.sqlite"))),
          Layer.provide(NodeServices.layer),
        ),
      });
    const send = Effect.fn("test.sendAfterOrdinaryStop")(function* (threadId: ThreadId) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const commandId = CommandId.make(`send-${threadId}`);
      queries.length = 0;
      yield* orchestrator
        .dispatch({
          ...prompt,
          threadId,
          commandId,
          messageId: MessageId.make(`message-${threadId}`),
        })
        .pipe(Effect.provideService(AuthenticatedComposerCommand, commandId));
      return [...queries];
    });
    const before = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      for (const label of ["before-restart", "after-restart"]) {
        const thread = yield* makeThread(label);
        yield* sink.write({ events: thread.events });
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop-${label}`),
          threadId: thread.threadId,
        });
      }
      return yield* send(ThreadId.make("before-restart"));
    }).pipe(Effect.provide(fixture()), Effect.scoped);
    const after = yield* send(ThreadId.make("after-restart")).pipe(
      Effect.provide(fixture()),
      Effect.scoped,
    );
    expect({ before, after }).toEqual({ before: [], after: [] });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("resolves a reopened bare queue hold against its rescue receipt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-rescue-hold-" });
    const fixture = () =>
      layerOrchestratorFixture({
        databaseLayer: Sqlite.layerFromPath(path.join(directory, "state.sqlite")).pipe(
          Layer.provide(NodeServices.layer),
        ),
      });
    const thread = yield* makeThread("legacy-rescue-hold");
    const { threadId, now } = thread;
    const runId = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const service = yield* ContextRescue.ContextRescueService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* sink.write({ events: thread.events });
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      const reserved = yield* service.start(
        { threadId, cut, requestId: CommandId.make("legacy-hold-reservation") },
        human,
      );
      expect(yield* service.runOne()).toBe(true);
      yield* orchestrator.dispatch({ ...prompt, threadId });
      yield* service.discard(
        { threadId, receiptId: reserved.id, commandId: CommandId.make("legacy-hold-discard") },
        human,
      );
      const queued = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
      const { queueHoldReason: _reason, queueHoldReasons: _reasons, ...legacy } = queued;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("legacy-bare-discarded-hold"),
            threadId,
            runId: queued.id,
            occurredAt: now,
            payload: { ...legacy, queueHeld: true },
          },
        ],
      });
      return queued.id;
    }).pipe(Effect.provide(fixture()), Effect.scoped);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* ContextRescue.ContextRescueService;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("legacy-ordinary-resume"),
        threadId,
      });
      expect((yield* projections.getRun(threadId, runId))?.queueHeld).toBe(true);
      expect((yield* service.status({ threadId }, human))?.queueHeld).toBe(true);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        holdReason: "context_rescue",
        commandId: CommandId.make("legacy-rescue-resume"),
        threadId,
      });
      expect((yield* projections.getRun(threadId, runId))?.queueHeld).toBe(false);
      expect((yield* service.status({ threadId }, human))?.queueHeld).toBe(false);
    }).pipe(Effect.provide(fixture()), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "failAttempt marks issuing candidates failed and ModelSelection equality ignores key order",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const reorderedPromotionSelection = {
        options: [
          { id: "fastMode", value: "on" },
          { id: "reasoningEffort", value: "high" },
        ],
        model: "large-fixture",
        instanceId,
      };
      const canonicalPromotionSelection = {
        instanceId,
        model: "large-fixture",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: "on" },
        ],
      };

      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* Store.ContextRescueStore;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        // 1. Failing during issuing (via recover()) marks the issuing candidate failed, not issuing.
        const t1 = yield* makeThread("fail-issuing-candidate", "soft");
        yield* sink.write({ events: t1.events });
        const cut1 = requiredCut(
          yield* service.preflight({ threadId: t1.threadId, route: "fresh" }, human),
        );
        yield* service.start(
          { threadId: t1.threadId, cut: cut1, requestId: CommandId.make("start-fail-issuing") },
          human,
        );
        const draining = yield* worker.drain().pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* service.recover();
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(draining);
        const failedReceipt = yield* service.status({ threadId: t1.threadId }, human);
        expect(failedReceipt).toMatchObject({ phase: "failed", reason: "outcome-unknown" });
        expect(failedReceipt?.candidates.some((c) => c.disposition === "issuing")).toBe(false);
        expect(failedReceipt?.candidates.find((c) => c.method === "soft")).toMatchObject({
          disposition: "failed",
          reason: "outcome-unknown",
        });

        // 2. rescuePromptMatches and prepare accept equivalent ModelSelections with different key orders.
        const t2 = yield* makeThread("key-order-selection", "promotion");
        yield* sink.write({ events: t2.events });
        const cut2 = requiredCut(
          yield* service.preflight({ threadId: t2.threadId, route: "fresh" }, human),
        );
        yield* service.start(
          { threadId: t2.threadId, cut: cut2, requestId: CommandId.make("start-key-order") },
          human,
        );
        yield* worker.drain();
        const preparedRow = (yield* store.getCurrent(t2.threadId))!;
        expect(preparedRow.record.receipt.phase).toBe("prepared");
        const now = yield* DateTime.now;
        const run: OrchestrationV2Run = {
          id: RunId.make("run-key-order"),
          threadId: t2.threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection: reorderedPromotionSelection,
          providerThreadId: preparedRow.record.target!.providerThreadId,
          userMessageId: MessageId.make("msg-key-order"),
          rootNodeId: NodeId.make("node-key-order"),
          activeAttemptId: RunAttemptId.make("attempt-key-order"),
          status: "starting",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        };
        const msg: OrchestrationV2ConversationMessage = {
          id: run.userMessageId,
          threadId: t2.threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          role: "user",
          text: "Prompt with reordered modelSelection keys",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        };
        expect(rescuePromptMatches(preparedRow.record, run, msg)).toBe(true);
      }).pipe(
        Effect.provide(
          layerFixture({
            plan: ({ order }) =>
              Effect.succeed(
                order.map((method) => ({
                  candidate: {
                    method,
                    disposition:
                      method === "soft" || method === "promotion" ? "available" : "unavailable",
                    ...(method === "promotion"
                      ? { targetSelection: canonicalPromotionSelection }
                      : {}),
                  },
                  ...(method === "soft" ? { inputText: "Soft input" } : {}),
                })),
              ),
            build: ({ plan, issue }) => {
              const seed = {
                type: "accepted" as const,
                value: {
                  method: plan.candidate.method,
                  format: "text" as const,
                  payload: "Seed",
                  digest: contextRescueJsonDigest("Seed"),
                },
              };
              if (plan.candidate.method === "soft") {
                return issue(
                  Effect.gen(function* () {
                    yield* Deferred.succeed(entered, undefined);
                    yield* Deferred.await(release);
                    return seed;
                  }),
                );
              }
              return Effect.succeed(seed);
            },
          }),
        ),
      );
    }),
);

effectIt.effect(
  "prepared-run.retry preserves rescue queue hold and details({ cut }) returns non-Soft inputText",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* ContextRescue.ContextRescueService;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const { threadId, events } = yield* makeThread("p3-2-retry-and-details", "promotion");
      yield* sink.write({ events });

      // 1. Pre-start details({ cut }) returns Promotion's preview inputText when Soft is unavailable,
      //    and details({ cut, method }) selects a specific candidate method explicitly.
      const preflight = yield* service.preflight({ threadId, route: "fresh" }, human);
      const cut = requiredCut(preflight);
      const cutDetails = yield* service.details({ threadId, cut }, human);
      expect(yield* service.details({ threadId, cut, method: "promotion" }, human)).toEqual({
        inputText: "Promotion replay preview",
      });
      expect(yield* service.details({ threadId, cut, method: "soft" }, human)).toEqual({});

      // 2. prepared-run.retry must not clear queueHeld on queued runs while a rescue holds the queue.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("p3-2-defer-start"),
        threadId,
        messageId: MessageId.make("p3-2-defer-msg"),
        text: "Deferred workspace preparation run",
        attachments: [],
        dispatchMode: { type: "defer_start", workspaceStrategy: { type: "root" } },
        createdBy: "user",
        creationSource: "web",
      });
      const preparedRun = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.userMessageId === MessageId.make("p3-2-defer-msg"),
      )!;
      expect(preparedRun.status).toBe("preparing");

      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("p3-2-defer-fail"),
        threadId,
        runId: preparedRun.id,
        failure: {
          class: "validation_error",
          message: "Worktree setup failed",
          code: null,
          retryable: true,
        },
      });

      // Start rescue so rescueStore holds the queue (latestExecutedRun is still preparedRun).
      const rescueCut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      yield* service.start(
        { threadId, cut: rescueCut, requestId: CommandId.make("p3-2-rescue-start") },
        human,
      );
      expect(yield* service.runOne()).toBe(true);
      expect((yield* service.status({ threadId }, human))?.queueHeld).toBe(true);

      // Queue a follow-up message while rescue holds the queue.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("p3-2-queue-msg-cmd"),
        threadId,
        messageId: MessageId.make("p3-2-queue-msg"),
        text: "Queued behind rescue hold",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedBeforeRetry = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.userMessageId === MessageId.make("p3-2-queue-msg"),
      )!;
      expect(queuedBeforeRetry.status).toBe("queued");
      expect(queuedBeforeRetry.queueHoldReasons).toEqual(["context_rescue"]);
      yield* sink.write({
        events: [
          {
            id: EventId.make("worktree-failure-and-rescue-hold"),
            type: "run.updated",
            threadId,
            runId: queuedBeforeRetry.id,
            occurredAt: yield* DateTime.now,
            payload: {
              ...queuedBeforeRetry,
              queueHoldReason: "automatic",
              queueHoldReasons: ["automatic", "context_rescue"],
            },
          },
        ],
      });

      // Preparation retry may release its own cause while rescue still holds the prompt.
      yield* orchestrator.dispatch({
        type: "prepared-run.retry",
        commandId: CommandId.make("p3-2-defer-retry"),
        threadId,
        runId: preparedRun.id,
      });
      const queuedAfterRetry = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.id === queuedBeforeRetry.id,
      )!;
      expect(queuedAfterRetry.queueHoldReasons).toEqual(["context_rescue"]);
      const receiptId = (yield* service.status({ threadId }, human))!.id;
      expect(yield* service.details({ threadId, receiptId, method: "promotion" }, human)).toEqual({
        receiptId,
        inputText: "Promotion replay preview",
        seedText: "Fixture seed.",
      });
      expect(yield* service.details({ threadId, receiptId, method: "soft" }, human)).toEqual({
        receiptId,
      });
      expect({
        cutDetails,
        queueHeldAfterRetry: queuedAfterRetry.queueHeld,
      }).toEqual({
        cutDetails: { inputText: "Promotion replay preview" },
        queueHeldAfterRetry: true,
      });
    }).pipe(
      Effect.provide(
        layerOrchestratorFixture({
          plan: ({ order }) =>
            Effect.succeed(
              order.map((method) => ({
                candidate: {
                  method,
                  disposition: method === "promotion" ? "available" : "unavailable",
                  ...(method === "promotion" ? { targetSelection: selection } : {}),
                },
                ...(method === "promotion" ? { inputText: "Promotion replay preview" } : {}),
              })),
            ),
        }),
      ),
    ),
);

effectIt.effect.each([
  "refused-not-sent",
  "unknown",
  "binding-conflict",
  "seed-unavailable",
  "release-unissued",
] as const)(
  "non-Stop rescue re-holds project queueHeld onto queued runs admitted meanwhile (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* ContextRescue.ContextRescueService;
      const store = yield* Store.ContextRescueStore;
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const { threadId, events } = yield* makeThread(`non-stop-rehold-${scenario}`);
      yield* sink.write({ events });
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      yield* service.start(
        { threadId, cut, requestId: CommandId.make(`start-rehold-${scenario}`) },
        human,
      );
      expect(yield* service.runOne()).toBe(true);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        holdReason: "context_rescue",
        commandId: CommandId.make(`resume-rehold-${scenario}`),
        threadId,
      });
      yield* orchestrator.dispatch({
        ...prompt,
        commandId: CommandId.make(`first-rehold-${scenario}`),
        messageId: MessageId.make(`first-msg-${scenario}`),
        threadId,
        dispatchMode: { type: "start_immediately" },
      });
      // Queue a follow-up while Run 1 holds the claim and rescue.queueHeld is false.
      yield* orchestrator.dispatch({
        ...prompt,
        commandId: CommandId.make(`queued-rehold-${scenario}`),
        messageId: MessageId.make(`queued-msg-${scenario}`),
        threadId,
        dispatchMode: { type: "queue_after_active" },
      });

      const before = yield* projections.getThreadRecords(threadId, [
        "runs",
        "attempts",
        "providerThreads",
      ]);
      const run1 = before.runs.find((run) => run.status === "starting")!;
      const run2 = before.runs.find((run) => run.status === "queued")!;
      const attempt1 = before.attempts.find((attempt) => attempt.runId === run1.id)!;
      const pt = before.providerThreads.find((row) => row.id === run1.providerThreadId)!;
      expect(run2.queueHeld === true).toBe(false);

      const now = yield* DateTime.now;
      const runningInput = {
        threadId,
        runId: run1.id,
        activeAttemptId: attempt1.id,
        expectedStatus: "starting",
        events: [
          {
            id: EventId.make(`run1-running-${scenario}`),
            type: "run.updated",
            threadId,
            runId: run1.id,
            occurredAt: now,
            payload: { ...run1, status: "running", startedAt: now },
          },
        ],
      } as const;
      const revision = CommandId.make(`policy-during-claim-${scenario}`);
      yield* orchestrator.dispatch({
        type: "thread.context-policy.set",
        threadId,
        commandId: revision,
        contextPolicy: { mode: "providerDefaults" },
      });
      expect(yield* sink.readThreadContextPolicy(threadId)).toMatchObject({
        contextPolicyRevision: revision,
        contextPolicy: { mode: "providerDefaults" },
      });
      const reader = yield* sink.openTasksInvalidationReader({ threadIds: [threadId] });
      const position = reader.position();
      expect(
        yield* sink.writeIfRunCurrent({
          ...runningInput,
          expectedThreadContextPolicyRevision: before.thread.contextPolicyRevision ?? null,
        }),
      ).toMatchObject({ committed: false, threadContextPolicyChanged: true, storedEvents: [] });
      expect(reader.position()).toBe(position);
      expect((yield* service.status({ threadId }, human))?.phase).toBe("claimed");
      const runningWrite = yield* sink.writeIfRunCurrent({
        ...runningInput,
        expectedThreadContextPolicyRevision: revision,
      });
      expect(reader.position()).toBeGreaterThan(position);
      expect(runningWrite.committed).toBe(true);
      const sequenceBeforeRehold = runningWrite.storedEvents.at(-1)!.sequence;

      const turn: ProviderAdapter.ProviderAdapterV2TurnInput = {
        appThread: before.thread,
        threadId,
        runId: run1.id,
        runOrdinal: run1.ordinal,
        providerTurnOrdinal: 1,
        attemptId: attempt1.id,
        rootNodeId: run1.rootNodeId!,
        providerThread: pt,
        message: {
          messageId: run1.userMessageId,
          text: prompt.text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: selection,
        runtimePolicy: {
          cwd: "/fixture",
          runtimeMode: "approval-required",
          interactionMode: "default",
        },
      };

      if (scenario === "release-unissued") {
        yield* service.releaseUnissued(threadId, run1.id, "pre-issue-refused");
      } else {
        if (scenario === "seed-unavailable") {
          const current = (yield* store.getCurrent(threadId))!;
          expect(
            yield* store.update(current, {
              ...current.record,
              seed: { ...current.record.seed!, digest: "corrupted-digest" },
            }),
          ).toBe(true);
        }
        const error = yield* service
          .deliver(turn, {
            instanceId,
            deliverRescueSeed: () =>
              Effect.succeed(
                scenario === "refused-not-sent"
                  ? ({
                      type: "refused",
                      reason: "pre-issue-refused",
                      transfer: "not-sent",
                    } as const)
                  : scenario === "binding-conflict"
                    ? ({
                        type: "accepted",
                        value: { nativeThreadId: "wrong-confirmed-native" },
                      } as const)
                    : ({ type: "unknown" } as const),
              ),
          })
          .pipe(Effect.flip);
        expect(error.reason).toBe(
          scenario === "refused-not-sent"
            ? "pre-issue-refused"
            : scenario === "unknown"
              ? "outcome-unknown"
              : scenario,
        );
      }

      const status = yield* service.status({ threadId }, human);
      const expectedPhase =
        scenario === "refused-not-sent" || scenario === "release-unissued"
          ? "prepared"
          : scenario === "seed-unavailable"
            ? "seed-unavailable"
            : "delivery-unconfirmed";
      expect(status).toMatchObject({ phase: expectedPhase, queueHeld: true });

      const queuedAfter = (yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["queued"],
      })).runs;
      expect(queuedAfter.map((run) => ({ id: run.id, queueHeld: run.queueHeld === true }))).toEqual(
        [{ id: run2.id, queueHeld: true }],
      );

      // The queued run's hold update committed alongside the receipt's re-hold marker.
      const afterEvents = Array.from(
        yield* Stream.runCollect(
          eventStore.read({ threadId, afterSequence: sequenceBeforeRehold }),
        ),
      );
      const holdEvent = afterEvents.find(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === run2.id &&
          event.payload.queueHeld === true,
      );
      const reholdMarker = afterEvents.findLast(
        ({ event }) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "system_notice" &&
          event.payload.contextRescue?.phase === expectedPhase &&
          event.payload.contextRescue?.queueHeld === true,
      );
      expect(holdEvent).toBeDefined();
      expect(reholdMarker).toBeDefined();
      expect(reholdMarker!.sequence - holdEvent!.sequence).toBe(1);
    }).pipe(Effect.provide(layerOrchestratorFixture())),
);

effectIt.effect(
  "real Seeds.layer enforces pending binding proof, 6 MiB frames / 2 MiB history bounds, opaque replacement IDs, and Stop/non-Stop queue holds",
  () =>
    Effect.gen(function* () {
      // 1. Pending fresh-session binding with real Seeds.layer + Orchestrator:
      //    no unproved native ID before proof, opaque replacement ID, non-Stop re-hold projects queueHeld,
      //    and proof delivery atomically confirms nativeThreadRef + attempt.nativeThreadId.
      const pendingMethods = Seeds.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TextGeneration.RescueSummary, {
              resolve: () => Effect.succeed({ type: "unavailable", reason: "unqualified" }),
            }),
            Layer.succeed(Seeds.ContextRescuePlanning, {
              assess: () =>
                Effect.succeed({
                  current: {
                    selection: REAL_OMP_SELECTION,
                    windowTokens: 200_000,
                    maxWireBytes: 250_000,
                    reservedWireBytes: 512,
                    reservedContextTokens: 16_000,
                    formats: ["text", "history"],
                  },
                  promotions: [],
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const service = yield* ContextRescue.ContextRescueService;
        const store = yield* Store.ContextRescueStore;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const { threadId } = yield* ingestRealOmpRescueThread("real-seeds-pending", {
          first: "default",
        });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const reserved = yield* service.start(
          { threadId, cut, requestId: CommandId.make("start-real-seeds-pending") },
          human,
        );
        expect(yield* service.runOne()).toBe(true);
        const preparedStatus = yield* service.status({ threadId }, human);
        expect(preparedStatus).toMatchObject({
          id: reserved.id,
          phase: "prepared",
          method: "shake",
          replacementCommitted: true,
          queueHeld: true,
          seedTransfer: "not-sent",
        });

        const afterSwap = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
        const replacementPt = afterSwap.providerThreads.find(
          (pt) => pt.id === afterSwap.thread.activeProviderThreadId,
        )!;
        expect(replacementPt.id).not.toContain(reserved.id);
        expect(replacementPt.nativeThreadRef).toBeNull();
        expect(replacementPt.providerSessionId).toBeNull();
        expect(store.isPendingBinding(replacementPt.id)).toBe(true);

        // Untagged writes attempting to publish an unproved native ID before proof are fenced.
        yield* sink.write({
          events: [
            {
              id: EventId.make("rogue-unproved-native"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...replacementPt,
                nativeThreadRef: {
                  driver: REAL_OMP_DRIVER,
                  nativeId: "rogue-unproved-native-id",
                  strength: "strong",
                },
              },
            },
          ],
        });
        const stillUnproved = (yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ])).providerThreads.find((pt) => pt.id === replacementPt.id);
        expect(stillUnproved?.nativeThreadRef).toBeNull();

        // Resume queue, admit first send claiming the real Shake seed, and queue a follow-up meanwhile.
        yield* orchestrator.dispatch({
          type: "queue.resume",
          holdReason: "context_rescue",
          commandId: CommandId.make("resume-real-seeds-pending-1"),
          threadId,
        });
        yield* orchestrator.dispatch({
          ...prompt,
          commandId: CommandId.make("first-real-seeds-pending"),
          messageId: MessageId.make("msg-first-real-seeds-pending"),
          threadId,
          modelSelection: REAL_OMP_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          ...prompt,
          commandId: CommandId.make("queued-real-seeds-pending"),
          messageId: MessageId.make("msg-queued-real-seeds-pending"),
          threadId,
          modelSelection: REAL_OMP_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });

        const beforeDeliver = yield* projections.getThreadRecords(threadId, [
          "runs",
          "attempts",
          "providerThreads",
        ]);
        const run1 = beforeDeliver.runs.find((run) => run.status === "starting")!;
        const run2 = beforeDeliver.runs.find((run) => run.status === "queued")!;
        const attempt1 = beforeDeliver.attempts.find((attempt) => attempt.runId === run1.id)!;
        const pt1 = beforeDeliver.providerThreads.find((row) => row.id === replacementPt.id)!;
        expect(run2.queueHeld === true).toBe(false);
        expect(pt1.nativeThreadRef).toBeNull();
        const now = yield* DateTime.now;
        yield* sink.writeIfRunCurrent({
          threadId,
          runId: run1.id,
          activeAttemptId: attempt1.id,
          expectedStatus: "starting",
          events: [
            {
              id: EventId.make("run1-running-real-seeds-pending"),
              type: "run.updated",
              threadId,
              runId: run1.id,
              occurredAt: now,
              payload: { ...run1, status: "running", startedAt: now },
            },
          ],
        });

        const makeTurn = (
          appThread: OrchestrationV2AppThread,
          run: OrchestrationV2Run,
          attemptId: RunAttemptId,
          pt: OrchestrationV2ProviderThread,
        ): ProviderAdapter.ProviderAdapterV2TurnInput => ({
          appThread,
          threadId,
          runId: run.id,
          runOrdinal: run.ordinal,
          providerTurnOrdinal: 1,
          attemptId,
          rootNodeId: run.rootNodeId!,
          providerThread: pt,
          message: {
            messageId: run.userMessageId,
            text: prompt.text,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: REAL_OMP_SELECTION,
          runtimePolicy: {
            cwd: "/fixture",
            runtimeMode: appThread.runtimeMode,
            interactionMode: appThread.interactionMode,
          },
        });

        // Non-Stop delivery refusal (not-sent) re-holds receipt AND projects queueHeld onto run2.
        const refused = yield* service
          .deliver(makeTurn(beforeDeliver.thread, run1, attempt1.id, pt1), {
            instanceId: REAL_OMP_INSTANCE_ID,
            deliverRescueSeed: () =>
              Effect.succeed({
                type: "refused",
                reason: "pre-issue-refused",
                transfer: "not-sent",
              } as const),
          })
          .pipe(Effect.flip);
        expect(refused.reason).toBe("pre-issue-refused");
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          phase: "prepared",
          queueHeld: true,
        });
        const queuedAfterRehold = (yield* projections.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued"],
        })).runs;
        expect(queuedAfterRehold.map((r) => ({ id: r.id, held: r.queueHeld === true }))).toEqual([
          { id: run2.id, held: true },
        ]);

        // Settle run1, cancel run2, resume, and deliver the still-prepared real Shake seed with matching proof.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("interrupt-run1-real-seeds-pending"),
          threadId,
          runId: run1.id,
        });
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel-run2-real-seeds-pending"),
          threadId,
          runId: run2.id,
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          holdReason: "context_rescue",
          commandId: CommandId.make("resume-real-seeds-pending-2"),
          threadId,
        });
        yield* orchestrator.dispatch({
          ...prompt,
          commandId: CommandId.make("retry-first-real-seeds-pending"),
          messageId: MessageId.make("msg-retry-first-real-seeds-pending"),
          threadId,
          modelSelection: REAL_OMP_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        const beforeProof = yield* projections.getThreadRecords(threadId, [
          "runs",
          "attempts",
          "providerThreads",
        ]);
        const run3 = beforeProof.runs.find((run) => run.status === "starting")!;
        const attempt3 = beforeProof.attempts.find((attempt) => attempt.runId === run3.id)!;
        const pt3 = beforeProof.providerThreads.find((row) => row.id === replacementPt.id)!;
        yield* sink.writeIfRunCurrent({
          threadId,
          runId: run3.id,
          activeAttemptId: attempt3.id,
          expectedStatus: "starting",
          events: [
            {
              id: EventId.make("run3-running-real-seeds-pending"),
              type: "run.updated",
              threadId,
              runId: run3.id,
              occurredAt: yield* DateTime.now,
              payload: { ...run3, status: "running", startedAt: yield* DateTime.now },
            },
          ],
        });
        let deliveredMethod: ContextRescueMethod | undefined;
        yield* service.deliver(makeTurn(beforeProof.thread, run3, attempt3.id, pt3), {
          instanceId: REAL_OMP_INSTANCE_ID,
          deliverRescueSeed: ({ seed, binding }) =>
            Effect.sync(() => {
              deliveredMethod = seed.method;
              expect(binding).toEqual({
                kind: "pending",
                reservationKey: `pending-res-${reserved.id}`,
              });
              return {
                type: "accepted",
                value: {
                  nativeThreadId: "confirmed-pending-native",
                  reservationKey: `pending-res-${reserved.id}`,
                },
              } as const;
            }),
        });
        expect(deliveredMethod).toBe("shake");
        expect(yield* service.status({ threadId }, human)).toMatchObject({
          phase: "delivered",
          seedTransfer: "confirmed",
        });
        expect(store.isPendingBinding(replacementPt.id)).toBe(false);
        const afterProof = yield* projections.getThreadRecords(threadId, [
          "providerThreads",
          "attempts",
        ]);
        expect(
          afterProof.providerThreads.find((row) => row.id === replacementPt.id)?.nativeThreadRef
            ?.nativeId,
        ).toBe("confirmed-pending-native");
        expect(afterProof.attempts.find((row) => row.id === attempt3.id)?.nativeThreadId).toBe(
          "confirmed-pending-native",
        );

        // Stop on a second thread with an active real Seeds.layer rescue also projects queueHeld onto queued runs.
        const stopThread = yield* ingestRealOmpRescueThread("real-seeds-stop-hold", {
          first: "default",
        });
        const stopCut = requiredCut(
          yield* service.preflight({ threadId: stopThread.threadId, route: "fresh" }, human),
        );
        yield* service.start(
          {
            threadId: stopThread.threadId,
            cut: stopCut,
            requestId: CommandId.make("start-real-seeds-stop-hold"),
          },
          human,
        );
        expect(yield* service.runOne()).toBe(true);
        yield* orchestrator.dispatch({
          type: "queue.resume",
          holdReason: "context_rescue",
          commandId: CommandId.make("resume-real-seeds-stop-hold"),
          threadId: stopThread.threadId,
        });
        yield* orchestrator.dispatch({
          ...prompt,
          commandId: CommandId.make("claim-real-seeds-stop-hold"),
          messageId: MessageId.make("msg-claim-real-seeds-stop-hold"),
          threadId: stopThread.threadId,
          modelSelection: REAL_OMP_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          ...prompt,
          commandId: CommandId.make("queued-real-seeds-stop-hold"),
          messageId: MessageId.make("msg-queued-real-seeds-stop-hold"),
          threadId: stopThread.threadId,
          modelSelection: REAL_OMP_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-real-seeds-stop-hold"),
          threadId: stopThread.threadId,
        });
        const stopQueued = (yield* projections.getThreadRecords(stopThread.threadId, ["runs"], {
          runStatuses: ["queued"],
        })).runs;
        expect(stopQueued.map((r) => r.queueHeld === true)).toEqual([true]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerOrchestratorFixture({
            instanceId: REAL_OMP_INSTANCE_ID,
            driver: REAL_OMP_DRIVER,
            methods: pendingMethods,
            prepare: ({ reservationId }) =>
              Effect.succeed({
                type: "accepted",
                value: { kind: "pending", reservationKey: `pending-res-${reservationId}` },
              }),
          }),
        ),
      );

      // 2. Per-format size bounds end-to-end with real Seeds.layer + ContextRescueService:
      //    > 1 MiB (<= 6 MiB) Snapcompact frames seed AND > 1 MiB (<= 2 MiB) Promotion history seed.
      let prng = 0x5eed_cafe;
      const nextChar = () => {
        prng = (Math.imul(prng, 1_664_525) + 1_013_904_223) >>> 0;
        return String.fromCharCode(33 + (prng % 94));
      };
      const denseLines = Array.from({ length: 374 }, (_, row) => {
        const prefix = `r${row}:`;
        let body = prefix;
        while (body.length < 133) body += nextChar();
        return body;
      }).join("\n");
      const largeFramesMethods = Seeds.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TextGeneration.RescueSummary, {
              resolve: () => Effect.succeed({ type: "unavailable", reason: "unqualified" }),
            }),
            Layer.succeed(Seeds.ContextRescuePlanning, {
              assess: () =>
                Effect.succeed({
                  current: {
                    selection: REAL_OMP_SELECTION,
                    windowTokens: 200_000,
                    maxWireBytes: 6 * 1_048_576,
                    reservedWireBytes: 512,
                    reservedContextTokens: 16_000,
                    formats: ["frames"],
                    vision: { ...realVisionRoute, imageTokens: () => 500 },
                  },
                  promotions: [],
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId } = yield* ingestRealOmpRescueThread("e2e-large-frames", {
          first: "default",
          assistantText: denseLines,
        });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const reserved = yield* service.start(
          { threadId, cut, requestId: CommandId.make("start-e2e-large-frames") },
          human,
        );
        yield* worker.drain();
        yield* service.recover();
        const delivered = yield* deliverPreparedSeed({
          threadId,
          receiptId: reserved.id,
          expectedMethod: "snapcompact",
          expectedFormat: "frames",
          expectedSelection: REAL_OMP_SELECTION,
          suffix: "e2e-large-frames",
        });
        expect(rescuePayloadBytes(delivered.payload)).toBeGreaterThan(1_048_576);
        expect(rescuePayloadBytes(delivered.payload)).toBeLessThanOrEqual(6 * 1_048_576);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFixture({
            instanceId: REAL_OMP_INSTANCE_ID,
            driver: REAL_OMP_DRIVER,
            methods: largeFramesMethods,
          }),
        ),
      );

      const largePromoMethods = Seeds.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TextGeneration.RescueSummary, {
              resolve: () => Effect.succeed({ type: "unavailable", reason: "unqualified" }),
            }),
            Layer.succeed(Seeds.ContextRescuePlanning, {
              assess: () =>
                Effect.succeed({
                  current: {
                    selection: REAL_OMP_SELECTION,
                    windowTokens: 200_000,
                    maxWireBytes: 2_000,
                    reservedWireBytes: 512,
                    reservedContextTokens: 16_000,
                    formats: [],
                  },
                  promotions: [
                    {
                      selection: ompPromotedSelection,
                      windowTokens: 1_000_000,
                      maxWireBytes: 2 * 1_048_576,
                      reservedWireBytes: 512,
                      reservedContextTokens: 16_000,
                      formats: ["history"],
                    },
                  ],
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ContextRescue.ContextRescueService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { threadId } = yield* ingestRealOmpRescueThread("e2e-large-promo", {
          first: "default",
          assistantText: '"\n'.repeat(425_000),
        });
        const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
        const reserved = yield* service.start(
          { threadId, cut, requestId: CommandId.make("start-e2e-large-promo") },
          human,
        );
        yield* worker.drain();
        yield* service.recover();
        const delivered = yield* deliverPreparedSeed({
          threadId,
          receiptId: reserved.id,
          expectedMethod: "promotion",
          expectedFormat: "history",
          expectedSelection: ompPromotedSelection,
          suffix: "e2e-large-promo",
        });
        expect(rescuePayloadBytes(delivered.payload)).toBeGreaterThan(1_048_576);
        expect(rescuePayloadBytes(delivered.payload)).toBeLessThanOrEqual(2 * 1_048_576);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerFixture({
            instanceId: REAL_OMP_INSTANCE_ID,
            driver: REAL_OMP_DRIVER,
            methods: largePromoMethods,
          }),
        ),
      );
    }),
);
