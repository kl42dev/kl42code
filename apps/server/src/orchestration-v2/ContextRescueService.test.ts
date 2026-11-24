import {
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
  TurnItemId,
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
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import type * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { teamHostThreadProjection } from "../cloud/TeamHostView.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import * as Seeds from "./ContextRescueSeeds.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ContextRescue from "./ContextRescueService.ts";
import { contextRescueJsonDigest } from "./ContextRescueRecord.ts";
import * as Store from "./ContextRescueStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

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

const layerFixture = (
  options: {
    readonly prepare?: ProviderAdapter.ProviderContextRescueFreshBinding["prepare"];
    readonly build?: ContextRescue.ContextRescueMethods["Service"]["prepare"];
    readonly methods?: Layer.Layer<
      ContextRescue.ContextRescueMethods,
      never,
      SqlClient.SqlClient | ServerSettings.ServerSettingsService
    >;
    readonly authority?: ContextRescue.ContextRescueAuthority["Service"];
    readonly settings?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];
  } = {},
) => {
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
            value: { nativeThreadId: `fresh-${reservationId}` },
          })),
      checkReplayBudget: () => Effect.succeed(true),
    },
  } satisfies NonNullable<ProviderAdapter.ProviderAdapterV2["Service"]["contextRescue"]>;
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    contextRescue: port,
    getCapabilities: () => Effect.die("Fixture called unrelated capability port."),
    planSelectionTransition: () => Effect.die("Fixture called provider switch."),
    openSession: () => Effect.die("Fixture opened a provider session."),
  };
  const methods =
    options.methods ??
    Layer.succeed(ContextRescue.ContextRescueMethods, {
      plan: ({ order }) =>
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
        ),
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
    Layer.provide(ServerSettings.layerTest(options.settings)),
  );
  return EffectWorker.layer.pipe(
    Layer.provide(Layer.mock(EffectWorker.OrchestrationEffectExecutorV2)({})),
    Layer.provideMerge(rescue),
    Layer.provide(Sqlite.layerMemory),
  );
};

const order = (first: "soft" | "promotion") => [
  first,
  ...ContextRescueMethod.literals.filter((method) => method !== first),
];

const makeThread = Effect.fn("test.makeRescueThread")(function* (
  name: string,
  first: "soft" | "promotion" | "default" = "soft",
  customOrder?: ReadonlyArray<ContextRescueMethod>,
) {
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(name);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make(`binding-${name}`),
    driver,
    providerInstanceId: instanceId,
    providerSessionId: ProviderSessionId.make("fixture-runtime"),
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

effectIt.effect("a spent allowance crosses forks at commit even when the source spends later", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* Store.ContextRescueStore;
    const service = yield* ContextRescue.ContextRescueService;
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
    () =>
      Effect.gen(function* () {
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
      }).pipe(Effect.provide(layerFixture())),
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

const committedRescueHistory = (
  threadId: ThreadId,
  providerThread: OrchestrationV2ProviderThread,
  now: DateTime.Utc,
  options?: {
    readonly userSuffix?: string;
    readonly assistantSuffix?: string;
  },
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const runId = RunId.make("accepted-run");
  const nodeId = NodeId.make("accepted-root");
  const assistantNodeId = NodeId.make("accepted-assistant-node");
  const attemptId = RunAttemptId.make("accepted-attempt");
  const providerTurnId = ProviderTurnId.make("accepted-turn");
  const messageId = MessageId.make("accepted-message");
  const assistantMessageId = MessageId.make("accepted-assistant-message");
  const userText = `Fix the date export without changing UTC.${options?.userSuffix ?? ""}`;
  const assistantText = `File: src/export.ts\nNext step: add tests.${options?.assistantSuffix ?? ""}`;
  const provenance = { createdBy: "user", creationSource: "web" } as const;
  return [
    {
      id: EventId.make("accepted-run"),
      type: "run.created",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        providerThreadId: providerThread.id,
        modelSelection: selection,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      id: EventId.make("accepted-attempt"),
      type: "run-attempt.created",
      threadId,
      occurredAt: now,
      payload: {
        id: attemptId,
        nativeThreadId: providerThread.nativeThreadRef?.nativeId ?? "missing",
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId: instanceId,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    },
    {
      id: EventId.make("accepted-root-node"),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "root_turn",
        status: "completed",
        countsForRun: true,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    },
    {
      id: EventId.make("accepted-assistant-node"),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: assistantNodeId,
        threadId,
        runId,
        parentNodeId: nodeId,
        rootNodeId: nodeId,
        kind: "assistant_message",
        status: "completed",
        countsForRun: false,
        providerThreadId: providerThread.id,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    },
    {
      id: EventId.make("accepted-turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId: providerThread.id,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: "native:accepted", strength: "weak" },
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    },
    {
      id: EventId.make("accepted-message"),
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...provenance,
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: userText,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      id: EventId.make("accepted-item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...provenance,
        id: TurnItemId.make("accepted-item"),
        threadId,
        runId,
        nodeId,
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text: userText,
        attachments: [],
      },
    },
    {
      id: EventId.make("accepted-assistant-item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("accepted-assistant-item"),
        threadId,
        runId,
        nodeId: assistantNodeId,
        providerThreadId: providerThread.id,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "assistant_message",
        messageId: assistantMessageId,
        text: assistantText,
        streaming: false,
      },
    },
  ];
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
                      default:
                        return {
                          type: "accepted",
                          text: JSON.stringify({
                            goal: {
                              sourceId: "accepted-item",
                              text: 'Fix the date export without changing UTC. [redacted] {"api_key": [redacted]}',
                            },
                            facts: [
                              {
                                kind: "fact",
                                sourceIds: ["accepted-item"],
                                text: `${seedCanary} ${configuredCredential}`,
                              },
                            ],
                          }),
                        } as const;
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
                selection,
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
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, providerThread, events, now } = yield* makeThread("real-seed-plans");
    yield* sink.write({
      events: [
        ...events,
        ...committedRescueHistory(threadId, providerThread, now, {
          userSuffix: ` ${sourceCredential} {"api_key": "json-only-secret"}`,
        }),
      ],
    });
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
    Effect.provide(
      layerFixture({
        methods,
        settings: {
          providerInstances: {
            [instanceId]: {
              driver,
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
              : { type: "accepted", value: { nativeThreadId: `fresh-${reservationId}` } };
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
  if (providerThread?.nativeThreadRef?.nativeId === undefined) {
    throw new Error("Expected committed fresh replacement binding.");
  }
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
    providerInstanceId: instanceId,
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
      instanceId,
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

const promotedSelection = { instanceId, model: "large-fixture" };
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
    expectedSelection: selection,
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
    expectedSelection: selection,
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
    expectedSelection: selection,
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
    expectedSelection: selection,
    formats: ["text"] as const,
    maxWireBytes: 4_608,
    withVision: false,
    withPromotion: false,
    softAvailable: true,
    assistantSuffix: `\n${Array.from({ length: 12 }, (_, index) => `Open issue: item-${index}-${"X".repeat(360)}`).join("\n")}`,
  },
  {
    name: "authorized agent runs full default order reaching Soft (position 4)",
    actor: "agent" as const,
    expectedMethod: "soft" as const,
    expectedFormat: "text" as const,
    expectedVisited: ["shake", "handoff", "snapcompact", "soft"] as const,
    expectedSelection: selection,
    formats: ["text"] as const,
    maxWireBytes: 4_608,
    withVision: false,
    withPromotion: false,
    softAvailable: true,
    assistantSuffix: `\n${Array.from({ length: 12 }, (_, index) => `Open issue: item-${index}-${"X".repeat(360)}`).join("\n")}`,
  },
  {
    name: "default order advances through all earlier methods to Promotion for human (position 5)",
    actor: "human" as const,
    expectedMethod: "promotion" as const,
    expectedFormat: "history" as const,
    expectedVisited: ["shake", "handoff", "snapcompact", "soft", "promotion"] as const,
    expectedSelection: promotedSelection,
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
    expectedSelection: promotedSelection,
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
                generateRescueSummary: () =>
                  Effect.succeed({
                    type: "accepted",
                    text: JSON.stringify({
                      goal: {
                        sourceId: "accepted-item",
                        text: "Fix the date export without changing UTC.",
                      },
                      facts: [
                        {
                          kind: "remaining",
                          sourceIds: ["accepted-assistant-item"],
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
                selection,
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
                      selection: promotedSelection,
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
    const sink = yield* EventSink.EventSinkV2;
    const slug = `${fixture.expectedMethod}-${fixture.actor}`;
    const { threadId, providerThread, events, now } = yield* makeThread(`e2e-${slug}`, "default");
    yield* sink.write({
      events: [
        ...events,
        ...committedRescueHistory(threadId, providerThread, now, {
          assistantSuffix: fixture.assistantSuffix,
        }),
      ],
    });
    const preflight = yield* service.preflight({ threadId, route: "fresh" }, access);
    expect(preflight.orderSource).toBe("default");
    expect(preflight.order).toEqual(ContextRescueMethod.literals);
    const cut = requiredCut(preflight);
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
  }).pipe(Effect.provide(layerFixture({ methods })));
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
                  selection,
                  windowTokens: 200_000,
                  maxWireBytes: 32_768,
                  reservedWireBytes: 512,
                  reservedContextTokens: 16_000,
                  formats: ["text"],
                },
                promotions: [
                  {
                    selection: promotedSelection,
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
      const sink = yield* EventSink.EventSinkV2;
      const { threadId, providerThread, events, now } = yield* makeThread(
        "e2e-soft-refused-promo",
        "default",
        ["soft", "promotion", "shake", "handoff", "snapcompact"],
      );
      yield* sink.write({
        events: [...events, ...committedRescueHistory(threadId, providerThread, now)],
      });
      const cut = requiredCut(yield* service.preflight({ threadId, route: "fresh" }, human));
      yield* service.start(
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
        expectedMethod: "promotion",
        expectedFormat: "history",
        expectedSelection: promotedSelection,
        suffix: "soft-refused-promo",
      });
    }).pipe(Effect.provide(layerFixture({ methods })));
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
                    selection,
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
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, providerThread, events, now } = yield* makeThread(
          "stop-real-soft",
          "soft",
        );
        yield* sink.write({
          events: [...events, ...committedRescueHistory(threadId, providerThread, now)],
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
      }).pipe(Effect.provide(layerFixture({ methods: softMethods })));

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
                      selection,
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
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, providerThread, events, now } = yield* makeThread(
          "stop-real-snap",
          "default",
        );
        yield* sink.write({
          events: [
            ...events,
            ...committedRescueHistory(threadId, providerThread, now, {
              assistantSuffix: `\n${"Source fixture.ts\n".repeat(110)}Use 年 as canary.`,
            }),
          ],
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
        expect((yield* projections.getThread(threadId)).activeProviderThreadId).not.toBe(
          providerThread.id,
        );
      }).pipe(Effect.provide(layerFixture({ methods: snapMethods })));
    }),
);

effectIt.effect(
  "real Seeds.layer recover() closes reserved and issuing Soft attempts while preserving confirmed transfer evidence",
  () =>
    Effect.gen(function* () {
      const makeSoftLayer = (
        onGenerate: () => Effect.Effect<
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
                      generateRescueSummary: () => onGenerate(),
                    },
                  }),
              }),
              Layer.succeed(Seeds.ContextRescuePlanning, {
                assess: () =>
                  Effect.succeed({
                    current: {
                      selection,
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
        const sink = yield* EventSink.EventSinkV2;
        const { threadId, providerThread, events, now } = yield* makeThread(
          "recover-real-reserved",
          "soft",
        );
        yield* sink.write({
          events: [...events, ...committedRescueHistory(threadId, providerThread, now)],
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
        Effect.provide(
          layerFixture({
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
        const sink = yield* EventSink.EventSinkV2;
        const { threadId, providerThread, events, now } = yield* makeThread(
          "recover-real-issuing",
          "soft",
        );
        yield* sink.write({
          events: [...events, ...committedRescueHistory(threadId, providerThread, now)],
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
        Effect.provide(
          layerFixture({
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
        const sink = yield* EventSink.EventSinkV2;
        const { threadId, providerThread, events, now } = yield* makeThread(
          "recover-real-confirmed",
          "soft",
        );
        yield* sink.write({
          events: [...events, ...committedRescueHistory(threadId, providerThread, now)],
        });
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
        Effect.provide(
          layerFixture({
            methods: makeSoftLayer(() =>
              Effect.succeed({
                type: "accepted" as const,
                text: JSON.stringify({
                  goal: {
                    sourceId: "accepted-item",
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
