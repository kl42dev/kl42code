import { noExactWork } from "./testkit/ProviderSessionManagerFixtures.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  DEFAULT_THREAD_TASKS_POLICY,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE,
  PeerThreadChildStatusFrameV1,
  type PeerThreadChildStatusV1,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type ThreadTaskGeneration,
  type ThreadTaskKey,
  type ThreadTaskRequestId,
  type ThreadTasksFrameV1,
} from "@t3tools/contracts";
import type {
  ProviderAdapterV2ExactNativeCapture,
  ProviderAdapterV2SessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EnvironmentRegistry } from "../../../../packages/client-runtime/src/connection/registry.ts";
import { EnvironmentSupervisor } from "../../../../packages/client-runtime/src/connection/supervisor.ts";
import type { RpcSession } from "../../../../packages/client-runtime/src/rpc/session.ts";
import {
  canPageThreadTaskReceipts,
  createThreadTasksEnvironmentAtoms,
  selectThreadTaskAction,
  selectThreadTasks,
} from "../../../../packages/client-runtime/src/state/threadTasks.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as Sse from "effect/encoding/Sse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LinkThreadHttp from "../peer/linkThreadHttp.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as NativeChildWorkQuery from "./NativeChildWorkQuery.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { ThreadTaskProviderStopIssuer } from "./ThreadTaskProviderStopIssuer.ts";
import { ThreadTaskStopStore } from "./ThreadTaskStopStore.ts";
import { planThreadTaskControls } from "./ThreadTaskStopPlanning.ts";
import * as ThreadTasksService from "./ThreadTasksService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const envId = EnvironmentId.make("env:tasks-test");
const projectId = ProjectId.make("project:tasks-test");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const ompDriver = ProviderDriverKind.make("omp");
const ompInstanceId = ProviderInstanceId.make("omp");
const modelSelection: ModelSelection = { instanceId, model: "gpt-5.4" };

const ordinaryOperator: ThreadTasksService.ThreadTasksAuthority = {
  audience: "ordinary",
  sessionId: AuthSessionId.make("session:operator"),
  principal: "user:operator",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const ordinaryReader: ThreadTasksService.ThreadTasksAuthority = {
  audience: "ordinary",
  sessionId: AuthSessionId.make("session:reader"),
  principal: "user:reader",
  scopes: [AuthOrchestrationReadScope],
};
const teamHostOperator: ThreadTasksService.ThreadTasksAuthority = {
  audience: "trusted-operator",
  sessionId: AuthSessionId.make("session:th-op"),
  principal: "team:operator",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const teamHostViewer: ThreadTasksService.ThreadTasksAuthority = {
  audience: "viewer",
  sessionId: AuthSessionId.make("session:th-viewer"),
  principal: "team:viewer",
  scopes: [AuthOrchestrationReadScope],
};
const linkedReader: ThreadTasksService.ThreadTasksAuthority = {
  audience: "linked",
  sessionId: AuthSessionId.make("session:linked"),
  principal: "peer:linked",
  scopes: [AuthOrchestrationReadScope],
};

function makeThread(
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: `Thread ${threadId}`,
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeStoppableWatch(now: DateTime.Utc) {
  return {
    host: "github.com",
    repository: "org/repo",
    number: 42,
    url: "https://github.com/org/repo/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(now),
    snapshot: null,
    stack: null,
    watch: {
      watchGeneration: "watch:tasks-test",
      startedAt: DateTime.formatIso(now),
      headSha: "abc123",
      failedChecks: [],
      passed: false,
      passedChecks: [],
      remarksThrough: DateTime.formatIso(now),
      remarkIds: [],
      conflicting: false,
      wakes: 0,
    },
  } as const satisfies NonNullable<OrchestrationV2AppThread["pullRequests"]>[number];
}

function makeHarness<ReceiptError = never>(options?: {
  readonly liveSessions?: Ref.Ref<ReadonlyMap<ProviderSessionId, ProviderAdapterV2SessionRuntime>>;
  readonly schedules?: Ref.Ref<
    ReadonlyMap<ThreadId, ReadonlyArray<ScheduledTaskService.BoundThreadScheduleSummary>>
  >;
  readonly scheduleChanges?: PubSub.PubSub<ThreadId | "*">;
  readonly onScheduleRead?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly receiptReader?: Layer.Layer<never, ReceiptError>;
  readonly remoteChildObserver?: Layer.Layer<never>;
}) {
  const layerDb = Sqlite.layerMemory;
  const layerInfra = Layer.mergeAll(
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
  ).pipe(Layer.provide(layerDb));
  const layerEventStore = EventStore.layerFromOrchestrationEventStore.pipe(
    Layer.provide(layerInfra),
  );
  const layerReceipts = CommandReceiptStore.layerFromApplicationReceipts.pipe(
    Layer.provide(layerInfra),
  );
  const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDb));
  const layerProjects = ProjectStore.layer.pipe(Layer.provide(layerDb));
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
  const layerPositions = TurnItemPositionStore.layer.pipe(Layer.provide(layerDb));
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDb,
        layerEventStore,
        layerProjection,
        layerProjects,
        layerReceipts,
        layerOutbox,
        layerPositions,
        ThreadViewers.layer,
      ),
    ),
  );
  const layerSessions = Layer.effect(
    ProviderSessionManager.ProviderSessionManagerV2,
    Effect.gen(function* () {
      const ref =
        options?.liveSessions ??
        (yield* Ref.make<ReadonlyMap<ProviderSessionId, ProviderAdapterV2SessionRuntime>>(
          new Map(),
        ));
      return ProviderSessionManager.ProviderSessionManagerV2.of({
        ...noExactWork,
        captureExactWork: (owner) => {
          const work = Ref.getUnsafe(ref).get(owner.providerSessionId)?.exactWork?.capture(owner);
          if (work === undefined) return noExactWork.captureExactWork();
          return {
            prospective: work.prospective,
            eligible: work.eligible.map((native) => ({
              ...owner,
              loadedProviderThreadId: owner.providerThreadId,
              loadedCacheKey: "fixture-load",
              continuationGeneration: "fixture-generation",
              toolsIncarnation: 1,
              native,
            })),
          };
        },
        openExactWorkInterest: (owner) => {
          const watch = Ref.getUnsafe(ref).get(owner.providerSessionId)?.exactWork?.watch;
          if (watch === undefined) return undefined;
          let position = 0;
          const close = watch(owner, () => {
            position++;
            owner.onChange();
          });
          return { position: () => position, close };
        },
        peekThreadToolsAttachment: () => Effect.undefined,
        readInstructionSessionContext: () => Effect.die("unused"),
        shutdown: Effect.void,
        open: () => Effect.die("unused"),
        get: (id) => Ref.get(ref).pipe(Effect.map((m) => Option.fromNullishOr(m.get(id)))),
        peek: (id) => Ref.get(ref).pipe(Effect.map((m) => Option.fromNullishOr(m.get(id)))),
        sessionChanges: Stream.empty,
        isLive: (id) => Ref.get(ref).pipe(Effect.map((m) => m.has(id))),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => Effect.void,
        detach: () => Effect.void,
        otherWorkingThreads: () => Effect.succeed([]),
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
        subscribePromptSuggestion: () => Stream.empty,
      });
    }),
  );
  const layerSchedules = Layer.effect(
    ScheduledTaskService.ScheduledTaskService,
    Effect.gen(function* () {
      const ref =
        options?.schedules ??
        (yield* Ref.make<
          ReadonlyMap<ThreadId, ReadonlyArray<ScheduledTaskService.BoundThreadScheduleSummary>>
        >(new Map()));
      const changes = options?.scheduleChanges ?? (yield* PubSub.unbounded<ThreadId | "*">());
      return ScheduledTaskService.ScheduledTaskService.of({
        list: () => Effect.succeed({ tasks: [] }),
        subscribeList: () => Stream.empty,
        listForThread: (threadId) =>
          (options?.onScheduleRead?.(threadId) ?? Effect.void).pipe(
            Effect.andThen(Ref.get(ref)),
            Effect.map((m) => m.get(threadId) ?? []),
          ),
        watchThreadChanges: (threadId) =>
          Stream.fromPubSub(changes).pipe(
            Stream.filter((id) => id === "*" || id === threadId),
            Stream.as(undefined),
          ),
        upsert: () => Effect.die("unused"),
        setEnabled: () => Effect.die("unused"),
        delete: () => Effect.die("unused"),
        deleteForThread: () => Effect.void,
        moveThreadTasks: () => Effect.void,
        runNow: () => Effect.die("unused"),
        rotateWebhookToken: () => Effect.die("unused"),
        listWebhookDeliveries: () => Effect.die("unused"),
        getWebhookDelivery: () => Effect.die("unused"),
        applyThreadTaskScheduleAction: () => Effect.die("unused"),
        triggerWebhook: () => Effect.die("unused"),
      });
    }),
  );
  const layerTasks = ThreadTasksService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDb,
        layerProjection,
        layerEventSink,
        layerOutbox,
        layerSessions,
        layerSchedules,
        NodeCrypto.layer,
        ...(options?.remoteChildObserver === undefined ? [] : [options.remoteChildObserver]),
        ...(options?.receiptReader === undefined ? [] : [options.receiptReader]),
      ),
    ),
  );
  return Layer.mergeAll(
    layerDb,
    layerProjection,
    layerEventSink,
    layerOutbox,
    layerSessions,
    layerSchedules,
    layerTasks,
  );
}

describe("ThreadTasksService", () => {
  it.effect(
    "assembles a live Tasks cut with a selectable queue removal, Stop all, and receipt access",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:tasks-client-cut");
        const owner = { environmentId: envId, threadId };
        const runId = RunId.make("run:tasks-client-cut");
        const now = yield* DateTime.now;
        const eventSink = yield* EventSink.EventSinkV2;
        const tasks = yield* ThreadTasksService.ThreadTasksService;
        const actions = yield* ServerEnvironment.ThreadTaskActionsGate;
        const actionsEnabled = yield* actions.enabled;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:tasks-client-thread"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: makeThread(threadId, now),
            },
            {
              id: EventId.make("event:tasks-client-queue"),
              type: "run.created",
              threadId,
              runId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("message:tasks-client-queue"),
                rootNodeId: NodeId.make("node:tasks-client-queue"),
                activeAttemptId: null,
                status: "queued",
                queuePosition: 1,
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        let subscriptions = 0;
        let actionRequests = 0;
        let pageRequests = 0;
        const socket = {
          initialConfig: Effect.succeed({
            environment: {
              capabilities: {
                threadTasksV1: true,
                ...(actionsEnabled ? { threadTaskActionsV1: true } : {}),
              },
            },
          }),
          client: {
            [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: () => {
              subscriptions += 1;
              return tasks.subscribe({ owner, authority: ordinaryOperator, actions });
            },
            [ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction]: () => {
              actionRequests += 1;
              return Effect.die("Tasks must wait for the user to select an action");
            },
            [ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]: () => {
              pageRequests += 1;
              return Effect.die("Tasks must wait for the user to open receipt history");
            },
          },
        } as unknown as RpcSession;
        const supervisor = {
          target: { environmentId: envId, label: "Local fixture" },
          session: yield* SubscriptionRef.make(Option.some(socket)),
        } as unknown as EnvironmentSupervisor["Service"];
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry, {
            followStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
              Stream.provideService(stream, EnvironmentSupervisor, supervisor),
          } as unknown as EnvironmentRegistry["Service"]),
        );
        const atoms = createThreadTasksEnvironmentAtoms(runtime);
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const direct = atoms.directTasksAtom(owner);
        yield* AtomRegistry.mount(registry, direct);
        const state = yield* AtomRegistry.toStream(registry, direct).pipe(
          Stream.filter((current) => current.sync.kind === "ready"),
          Stream.runHead,
        );
        const ready = Option.getOrThrow(state);
        const view = selectThreadTasks(ready);
        assert.strictEqual(view.rowCount, 1);
        const row = view.rows[0]!;
        assert.strictEqual(row.kind, "queue");
        const selected = selectThreadTaskAction(ready, row.key);
        assert(selected?.selection.action === "removeQueued");
        assert.deepEqual(selected.selection.locator, { kind: "run", runId });
        assert(view.stopAllAction);
        assert.strictEqual(view.stopAll?.queuePolicy, "hold");
        const access = registry.get(atoms.readAccessAtom(envId));
        assert.isTrue(access.readable);
        assert.isTrue(canPageThreadTaskReceipts(ready, access));
        assert.deepStrictEqual(
          { subscriptions, actionRequests, pageRequests },
          {
            subscriptions: 1,
            actionRequests: 0,
            pageRequests: 0,
          },
        );
      }).pipe(
        Effect.provide(Layer.merge(makeHarness(), ServerEnvironment.layerThreadTaskActionsEnabled)),
      ),
  );

  it.effect("publishes committed receipt-only revisions to the mounted owner reader", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:tasks-receipt-owner");
      const otherThreadId = ThreadId.make("thread:tasks-receipt-neighbor");
      const otherReads = yield* Ref.make(0);
      const ownerReads = yield* Ref.make(0);
      const operationId = "00000000-0000-4000-8000-000000009101" as ThreadTaskRequestId;
      const scheduleOperationId = "00000000-0000-4000-8000-000000009102" as ThreadTaskRequestId;
      const composerOperationId = "00000000-0000-4000-8000-000000009103" as ThreadTaskRequestId;
      const layerStore = ThreadTaskStopStore.layer.pipe(Layer.provide(Sqlite.layerMemory));
      const harness = makeHarness({
        receiptReader: ThreadTasksService.layerReceiptReader.pipe(
          Layer.provide(Layer.merge(layerStore, ServerEnvironment.layerThreadTaskActionsEnabled)),
        ),
        onScheduleRead: (id) =>
          Ref.update(id === otherThreadId ? otherReads : ownerReads, (n) => n + 1),
      });
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const tasks = yield* ThreadTasksService.ThreadTasksService;
        const store = yield* ThreadTaskStopStore;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [threadId, otherThreadId].map((id) => ({
            id: EventId.make(`event:${id}`),
            type: "thread.created" as const,
            threadId: id,
            occurredAt: now,
            payload: makeThread(id, now),
          })),
        });

        const baseOperation = {
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: ordinaryOperator.principal,
          audience: "ordinary",
          canonicalRequestDigest: "a".repeat(64),
        } as const;
        const baseTarget = {
          ordinal: 0,
          rowKey: "b".repeat(64) as ThreadTaskKey,
          expectedGeneration: "c".repeat(64) as ThreadTaskGeneration,
        };
        yield* store.insertOperation({
          ...baseOperation,
          operationId,
          targets: [
            {
              ...baseTarget,
              action: "interruptTurn",
              targetKind: "provider",
              outcome: { state: "accepted" },
            },
          ],
        });
        yield* store.insertOperation({
          ...baseOperation,
          operationId: scheduleOperationId,
          targets: [
            {
              ...baseTarget,
              action: "pauseSchedule",
              targetKind: "sync",
              outcome: { state: "confirmed", disposition: "paused" },
            },
          ],
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const reader = yield* eventSink.openTasksInvalidationReader({ threadIds: [threadId] });
            assert.strictEqual(reader.position(), 0);
            assert.isFalse(yield* reader.clearDirty);
          }),
        );

        const mount = Effect.fnUntraced(function* (id: ThreadId) {
          const received = yield* Queue.unbounded<ThreadTasksFrameV1>();
          const ready = yield* Deferred.make<void>();
          yield* tasks
            .subscribe({
              owner: { environmentId: envId, threadId: id },
              authority: ordinaryOperator,
            })
            .pipe(
              Stream.runForEach((frame) =>
                Queue.offer(received, frame).pipe(
                  Effect.andThen(
                    frame.kind === "ready" ? Deferred.succeed(ready, undefined) : Effect.void,
                  ),
                ),
              ),
              Effect.forkScoped,
            );
          yield* Deferred.await(ready);
          return received;
        });

        const otherFrames = yield* mount(otherThreadId);
        const otherInitial = yield* Queue.clear(otherFrames);
        assert.isFalse(
          otherInitial.some(
            (frame) =>
              frame.kind === "rows" && frame.entries.some((entry) => entry.kind === "receipt"),
          ),
        );
        const beforeOther = yield* Ref.get(otherReads);
        const ownerFrames = yield* mount(threadId);
        const ownerInitial = yield* Queue.clear(ownerFrames);
        const initial = ownerInitial
          .flatMap((frame) => (frame.kind === "rows" ? frame.entries : []))
          .find((entry) => entry.kind === "receipt" && entry.receipt.operationId === operationId);
        assert(initial?.kind === "receipt", "the mounted owner starts with its accepted receipt");
        assert.strictEqual(initial.receipt.totals.accepted, 1);

        const beforeComposer = yield* Ref.get(ownerReads);
        yield* store.insertOperation({
          ...baseOperation,
          operationId: composerOperationId,
          operationKind: "composer",
          targets: [
            {
              ...baseTarget,
              action: "interruptTurn",
              targetKind: "composer",
              outcome: { state: "accepted" },
            },
          ],
        });
        yield* TestClock.adjust("1 second");
        assert.strictEqual(
          yield* Ref.get(ownerReads),
          beforeComposer,
          "composer commit must not reread Tasks",
        );
        yield* store.recordOutcome({
          operationId: composerOperationId,
          ordinal: 0,
          outcome: { state: "confirmed", disposition: "interrupted" },
          source: "evidence",
        });
        yield* TestClock.adjust("1 second");
        assert.strictEqual(
          yield* Ref.get(ownerReads),
          beforeComposer,
          "composer outcome must not reread Tasks",
        );

        const before = yield* eventSink.latestSequence({ threadId });
        const workerId = "receipt-reader-test";
        yield* store.claimNextTarget({ workerId });
        yield* store.markIssued({ operationId, ordinal: 0, workerId });
        yield* store.writeExactOutcome({
          operationId,
          ordinal: 0,
          write: { kind: "ended", status: "interrupted" },
        });
        assert.strictEqual(yield* eventSink.latestSequence({ threadId }), before);
        yield* TestClock.adjust("1 second");

        const patch = (yield* Queue.clear(ownerFrames)).find((frame) => frame.kind === "patch");
        assert(patch?.kind === "patch", "the committed receipt alone produces a new cut");
        assert.strictEqual(patch.baseRevision, 1);
        assert.strictEqual(patch.revision, 2);
        const updated = patch.upserts.find(
          (entry) => entry.kind === "receipt" && entry.receipt.operationId === operationId,
        );
        assert(updated?.kind === "receipt");
        assert.strictEqual(updated.receipt.revision, initial.receipt.revision + 1);
        assert.strictEqual(updated.receipt.totals.ended, 1);
        assert.strictEqual(yield* Ref.get(otherReads), beforeOther);
        assert.deepEqual(yield* Queue.clear(otherFrames), []);

        const owner = { environmentId: envId, threadId };
        const fresh = yield* tasks.readSnapshot({ owner, authority: ordinaryOperator });
        assert.deepEqual(
          fresh.receipts.find((receipt) => receipt.operationId === operationId),
          updated.receipt,
        );
        assert.isTrue(
          fresh.receipts.some((receipt) => receipt.operationId === scheduleOperationId),
        );
        for (const authority of [teamHostViewer, teamHostOperator]) {
          const restricted = yield* tasks.readSnapshot({ owner, authority });
          assert.deepEqual(
            restricted.receipts.map((receipt) => receipt.operationId),
            [operationId],
          );
        }
      }).pipe(Effect.provide(Layer.merge(harness, layerStore)));
    }),
  );

  it.effect("withholds Tasks receipt reads and wakes while the action gate is closed", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:tasks-receipt-gate");
      const owner = { environmentId: envId, threadId };
      const operationId = "00000000-0000-4000-8000-000000009104" as ThreadTaskRequestId;
      const gate = yield* ServerEnvironment.makeThreadTaskActionsGate(false);
      const actionsEnabled = yield* Ref.make(false);
      const actionChanges = yield* PubSub.unbounded<void>();
      const actions = {
        enabled: Ref.get(actionsEnabled),
        changes: Stream.fromPubSub(actionChanges),
      };
      const reads = yield* Ref.make(0);
      const storeLayer = ThreadTaskStopStore.layer.pipe(Layer.provide(Sqlite.layerMemory));
      const harness = makeHarness({
        receiptReader: ThreadTasksService.layerReceiptReader.pipe(
          Layer.provide(
            Layer.merge(storeLayer, Layer.succeed(ServerEnvironment.ThreadTaskActionsGate, gate)),
          ),
        ),
        onScheduleRead: () => Ref.update(reads, (n) => n + 1),
      });
      yield* Effect.gen(function* () {
        const tasks = yield* ThreadTasksService.ThreadTasksService;
        const store = yield* ThreadTaskStopStore;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("e:receipt-gate"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: makeThread(threadId, now, { pullRequests: [makeStoppableWatch(now)] }),
            },
          ],
        });
        yield* store.insertOperation({
          operationId,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: envId,
          principal: ordinaryOperator.principal,
          audience: "ordinary",
          canonicalRequestDigest: "a".repeat(64),
          targets: [
            {
              ordinal: 0,
              rowKey: "b".repeat(64) as ThreadTaskKey,
              action: "interruptTurn",
              targetKind: "provider",
              outcome: { state: "accepted" },
            },
          ],
        });

        const withoutReceipts = yield* ThreadTasksService.ThreadTasksService.pipe(
          Effect.provide(makeHarness()),
        );
        const cut = Effect.fnUntraced(function* (
          service: ThreadTasksService.ThreadTasksService["Service"],
          authority: ThreadTasksService.ThreadTasksAuthority,
        ) {
          let statements = 0;
          const frames = yield* service.subscribe({ owner, authority }).pipe(
            Stream.takeUntil((frame) => frame.kind === "ready"),
            Stream.runCollect,
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              statements++;
              return Effect.succeed(statement);
            }),
          );
          return { frames, statements };
        });
        for (const authority of [
          ordinaryOperator,
          teamHostViewer,
          teamHostOperator,
          linkedReader,
        ]) {
          const off = yield* cut(tasks, authority);
          const base = yield* cut(withoutReceipts, authority);
          assert.isFalse(
            off.frames.some(
              (frame) =>
                frame.kind === "rows" && frame.entries.some((entry) => entry.kind === "receipt"),
            ),
            authority.audience,
          );
          assert.strictEqual(off.statements, base.statements, authority.audience);
        }
        const queue = yield* Queue.unbounded<ThreadTasksFrameV1>();
        yield* tasks.subscribe({ owner, authority: ordinaryOperator, actions }).pipe(
          Stream.runForEach((frame) => Queue.offer(queue, frame)),
          Effect.forkScoped,
        );
        const takeCut = () =>
          Stream.fromQueue(queue).pipe(
            Stream.takeUntil((frame) => frame.kind === "ready"),
            Stream.runCollect,
          );
        yield* takeCut();
        const beforeOutcome = yield* Ref.get(reads);
        const workerId = "gate-receipt-reader-test";
        yield* store.claimNextTarget({ workerId });
        yield* store.markIssued({ operationId, ordinal: 0, workerId });
        yield* store.writeExactOutcome({
          operationId,
          ordinal: 0,
          write: { kind: "ended", status: "interrupted" },
        });
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Ref.get(reads), beforeOutcome);
        yield* gate.setEnabled(true);
        yield* TestClock.adjust("250 millis");
        const opened = yield* takeCut();
        assert(
          opened.some(
            (frame) =>
              frame.kind === "patch" &&
              frame.upserts.some(
                (entry) => entry.kind === "receipt" && entry.receipt.operationId === operationId,
              ),
          ),
        );
        yield* gate.setEnabled(false);
        yield* TestClock.adjust("250 millis");
        assert(
          (yield* takeCut()).some(
            (frame) =>
              frame.kind === "patch" &&
              frame.removes.some((entry) => entry.kind === "receipt" && entry.key === operationId),
          ),
        );
        yield* Ref.set(actionsEnabled, true);
        yield* PubSub.publish(actionChanges, undefined);
        yield* TestClock.adjust("250 millis");
        const actionCut = yield* Queue.clear(queue);
        assert.isTrue(
          actionCut.some((frame) => frame.kind === "ready" && frame.stopAll !== undefined),
          "the distinct action gate must wake the mounted cut",
        );
      }).pipe(Effect.provide(Layer.merge(harness, storeLayer)));
    }),
  );

  it.effect(
    "inventories active turns, off-window tools, old rosters, persistent monitors, liveness loss, rollback, watches and schedules",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:tasks-full");
        const activeSessionId = ProviderSessionId.make("session:live-1");
        const oldSessionId = ProviderSessionId.make("session:old-dead");
        const liveSessions = yield* Ref.make<
          ReadonlyMap<ProviderSessionId, ProviderAdapterV2SessionRuntime>
        >(
          new Map([
            [
              activeSessionId,
              {
                driver,
                instanceId,
                providerSessionId: activeSessionId,
              } as ProviderAdapterV2SessionRuntime,
            ],
          ]),
        );
        const schedulesRef = yield* Ref.make<
          ReadonlyMap<ThreadId, ReadonlyArray<ScheduledTaskService.BoundThreadScheduleSummary>>
        >(
          new Map([
            [
              threadId,
              [
                {
                  id: ScheduledTaskId.make("sched:nightly"),
                  title: "Nightly check https://host/pair#token=secret123",
                  enabled: true,
                  trigger: "interval",
                  expired: false,
                  dispatching: true,
                  nextRunAt: DateTime.add(now, { hours: 1 }),
                  updatedAt: now,
                },
                {
                  id: ScheduledTaskId.make("sched:expired-once"),
                  title: "Expired once",
                  enabled: false,
                  trigger: "once",
                  expired: true,
                  dispatching: false,
                  nextRunAt: null,
                  updatedAt: now,
                },
              ],
            ],
          ]),
        );

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;

          const activePtId = ProviderThreadId.make("pt:active");
          const oldPtId = ProviderThreadId.make("pt:older");
          const runId = RunId.make("run:active:2");
          const rolledBackRunId = RunId.make("run:rolled-back:1");
          const attemptId = RunAttemptId.make("attempt:active:2");
          const turnId = ProviderTurnId.make("pturn:active:2");

          const activePt: OrchestrationV2ProviderThread = {
            id: activePtId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: activeSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 2,
            lastRunOrdinal: 2,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            pendingBackgroundTasks: [
              {
                taskId: "roster-cmd-1",
                kind: "command",
                description: "yarn dev",
                command: "yarn dev --token=abc",
              },
            ],
          };
          const oldPt: OrchestrationV2ProviderThread = {
            ...activePt,
            id: oldPtId,
            providerSessionId: oldSessionId,
            status: "closed",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            pendingBackgroundTasks: [
              {
                taskId: "old-roster-job",
                kind: "background_task",
                description: "Older provider job",
              },
            ],
          };
          const activeRun: OrchestrationV2Run = {
            id: runId,
            threadId,
            ordinal: 2,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: activePtId,
            userMessageId: MessageId.make("msg:2"),
            rootNodeId: NodeId.make("node:2"),
            activeAttemptId: attemptId,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now, {
                  activeProviderThreadId: activePtId,
                  pullRequests: [
                    {
                      host: "github.com",
                      repository: "org/repo",
                      number: 42,
                      url: "https://github.com/org/repo/pull/42",
                      source: "manual",
                      linkedAt: DateTime.formatIso(now),
                      snapshot: null,
                      stack: null,
                      watch: {
                        startedAt: DateTime.formatIso(now),
                        headSha: "abc123",
                        failedChecks: [],
                        passed: false,
                        passedChecks: [],
                        remarksThrough: DateTime.formatIso(now),
                        remarkIds: [],
                        conflicting: false,
                        wakes: 0,
                      },
                    },
                  ],
                }),
              },
              {
                id: EventId.make("e:pt-active"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: activePt,
              },
              {
                id: EventId.make("e:pt-old"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: oldPt,
              },
              {
                id: EventId.make("e:session-attached"),
                type: "provider-session.attached",
                threadId,
                occurredAt: now,
                payload: {
                  id: activeSessionId,
                  driver,
                  providerInstanceId: instanceId,
                  status: "running",
                  cwd: "/repo",
                  model: "gpt-5.4",
                  capabilities: {
                    ...CodexProviderCapabilitiesV2,
                    sessions: {
                      ...CodexProviderCapabilitiesV2.sessions,
                      supportsMultipleProviderThreadsPerSession: false,
                    },
                  },
                  extensionStatuses: [],
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
              },
              {
                id: EventId.make("e:run-rb"),
                type: "run.created",
                threadId,
                runId: rolledBackRunId,
                occurredAt: now,
                payload: {
                  ...activeRun,
                  id: rolledBackRunId,
                  ordinal: 1,
                  activeAttemptId: null,
                  status: "rolled_back",
                },
              },
              {
                id: EventId.make("e:run-active"),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: activeRun,
              },
              {
                id: EventId.make("e:attempt"),
                type: "run-attempt.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: attemptId,
                  runId,
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node:2"),
                  providerInstanceId: instanceId,
                  providerThreadId: activePtId,
                  providerTurnId: turnId,
                  reason: "initial",
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
              // Foreground command item on active turn
              {
                id: EventId.make("e:item-fg"),
                type: "turn-item.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:fg-cmd"),
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId,
                  nodeId: NodeId.make("node:2"),
                  providerThreadId: activePtId,
                  providerTurnId: turnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: "npm test",
                  input: "npm test",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              // Persistent monitor item (must classify as background even on active turn)
              {
                id: EventId.make("e:item-monitor"),
                type: "turn-item.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:monitor"),
                  type: "command_execution",
                  status: "running",
                  monitor: true,
                  threadId,
                  runId,
                  nodeId: NodeId.make("node:2"),
                  providerThreadId: activePtId,
                  providerTurnId: turnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  title: "tail -f server.log",
                  input: "tail -f server.log",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              // Open item belonging to a rolled-back run (must be excluded)
              {
                id: EventId.make("e:item-rb"),
                type: "turn-item.updated",
                threadId,
                runId: rolledBackRunId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:rolled-back"),
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId: rolledBackRunId,
                  nodeId: NodeId.make("node:1"),
                  providerThreadId: oldPtId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: "rolled-back command",
                  input: "echo rb",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          });

          // Internal liveness hint on a provider thread with no enumerated jobs, then marked unknown on process loss.
          yield* projections.setProviderLiveness({
            threadId,
            ownerKey: "provider_turn:hint-turn",
            source: "provider_turn",
            providerThreadId: ProviderThreadId.make("pt:hint-only"),
            providerTurnId: ProviderTurnId.make("pturn:hint-only"),
            runId,
            providerSessionId: activeSessionId,
            pending: true,
            updatedAt: now,
          });
          yield* projections.markProviderLivenessUnknownForProcessLoss;

          const owner = { environmentId: envId, threadId };
          const local = yield* tasks.readLocal({ owner, authority: ordinaryOperator });

          assert.isTrue(
            local.rows.some((row) => row.kind === "run" && row.status === "running"),
            "active running turn present",
          );
          assert.isTrue(
            local.rows.some(
              (row) => row.kind === "tool" && row.tool === "command" && row.title === "npm test",
            ),
            "foreground tool present",
          );
          assert.isTrue(
            local.rows.some((row) => row.kind === "background" && row.work === "monitor"),
            "persistent monitor classified as background",
          );
          assert.isTrue(
            local.rows.some(
              (row) =>
                row.kind === "background" &&
                row.work === "task" &&
                row.title === "Older provider job" &&
                row.status === "lastReported",
            ),
            "older dead-session roster preserved as lastReported",
          );
          assert.isTrue(
            local.rows.some(
              (row) =>
                row.kind === "background" &&
                row.work === "providerHint" &&
                row.status === "lastReported",
            ),
            "process-loss liveness hint surfaced as lastReported",
          );
          assert.isFalse(
            local.rows.some((row) => row.title === "rolled-back command"),
            "rolled-back item filtered out",
          );
          assert.isTrue(
            local.rows.some((row) => row.kind === "watch" && row.navigation?.kind === "watch"),
            "PR watch present",
          );
          assert.isTrue(
            local.rows.some(
              (row) =>
                row.kind === "schedule" && row.status === "enabled" && row.dispatching === true,
            ),
            "dispatching schedule present",
          );
          assert.isTrue(
            local.rows.some((row) => row.kind === "schedule" && row.status === "expired"),
            "expired one-shot schedule present",
          );
          assert.isTrue(
            local.backgroundOwners.some((bg) => bg.rosterTaskId === "old-roster-job"),
            "WP5 backgroundOwners records older provider roster owner",
          );

          // Team Host operator & viewer withhold schedules and redact command bodies / capability URLs.
          const thOp = yield* tasks.readSnapshot({ owner, authority: teamHostOperator });
          assert.isFalse(thOp.rows.some((row) => row.kind === "schedule"));
          assert.isTrue(
            thOp.sources.some(
              (source) =>
                source.kind === "schedules" && source.availability === "permission_denied",
            ),
          );
          assert.isFalse(
            thOp.rows.some((row) => row.title?.includes("npm test") === true),
            "Team Host strips command bodies",
          );

          const thView = yield* tasks.readSnapshot({ owner, authority: teamHostViewer });
          assert.isFalse(thView.rows.some((row) => row.kind === "schedule"));
          assert.isTrue(
            thView.rows.every((row) => row.control.kind === "readOnly"),
            "viewer receives only read-only controls",
          );
        }).pipe(Effect.provide(makeHarness({ liveSessions, schedules: schedulesRef })));
      }),
  );

  it.effect(
    "emits OMP subagent inspection navigation only when live OMP reader and audience permit while keeping correlation identity",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:omp-nav");
        const ompSessionId = ProviderSessionId.make("session:omp-live");
        const liveSessions = yield* Ref.make<
          ReadonlyMap<ProviderSessionId, ProviderAdapterV2SessionRuntime>
        >(
          new Map([
            [
              ompSessionId,
              {
                driver: ompDriver,
                instanceId: ompInstanceId,
                providerSessionId: ompSessionId,
                providerSession: { status: "ready" },
                canReadSubagentWork: ({
                  providerThread,
                  nativeTaskId,
                }: {
                  readonly providerThread: { readonly id: ProviderThreadId };
                  readonly nativeTaskId: string;
                }) =>
                  providerThread.id === ProviderThreadId.make("pt:omp") &&
                  nativeTaskId === "native-1",
                readSubagentWork: () =>
                  Effect.succeed({
                    conversationId: "native-1",
                    role: "Subagent",
                    canSteer: false,
                    messages: [],
                  }),
              } as unknown as ProviderAdapterV2SessionRuntime,
            ],
          ]),
        );

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const ompPtId = ProviderThreadId.make("pt:omp");
          const otherPtId = ProviderThreadId.make("pt:other-owner");
          const ompSubId = NodeId.make("sub:omp-1");
          const missingRunSubId = NodeId.make("sub:omp-missing-run");
          const differentOwnerSubId = NodeId.make("sub:omp-different-owner");
          const reboundSubId = NodeId.make("sub:omp-rebound");
          const codexSubId = NodeId.make("sub:codex-1");
          const oversizedSubId = NodeId.make(`sub:${"x".repeat(200)}`);
          const runId = RunId.make("run:omp:1");
          const otherRunId = RunId.make("run:omp:other-owner");
          const missingRunId = RunId.make("run:omp:missing");

          const baseSub: Omit<OrchestrationV2Subagent, "id" | "driver" | "providerInstanceId"> = {
            threadId,
            runId,
            parentNodeId: NodeId.make("node:omp:1"),
            origin: "provider_native",
            createdBy: "agent",
            providerThreadId: ompPtId,
            childThreadId: null,
            nativeTaskRef: { driver: ompDriver, nativeId: "native-1", strength: "strong" },
            prompt: "work",
            title: "Native child",
            model: null,
            status: "running",
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          };

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:omp:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now, { activeProviderThreadId: ompPtId }),
              },
              {
                id: EventId.make("e:omp:session"),
                type: "provider-session.attached",
                threadId,
                occurredAt: now,
                payload: {
                  id: ompSessionId,
                  driver: ompDriver,
                  providerInstanceId: ompInstanceId,
                  status: "running",
                  cwd: "/repo",
                  model: "omp-1",
                  capabilities: CodexProviderCapabilitiesV2,
                  extensionStatuses: [],
                  lastError: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:omp:pt"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: ompPtId,
                  driver: ompDriver,
                  providerInstanceId: ompInstanceId,
                  providerSessionId: ompSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  status: "active",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:omp:pt-other"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: otherPtId,
                  driver: ompDriver,
                  providerInstanceId: ompInstanceId,
                  providerSessionId: ompSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  status: "active",
                  firstRunOrdinal: 2,
                  lastRunOrdinal: 2,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:omp:run"),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: ompInstanceId,
                  modelSelection: { instanceId: ompInstanceId, model: "omp-1" },
                  providerThreadId: ompPtId,
                  userMessageId: MessageId.make("msg:omp:1"),
                  rootNodeId: NodeId.make("node:omp:1"),
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("e:omp:run-other"),
                type: "run.created",
                threadId,
                runId: otherRunId,
                occurredAt: now,
                payload: {
                  id: otherRunId,
                  threadId,
                  ordinal: 2,
                  providerInstanceId: ompInstanceId,
                  modelSelection: { instanceId: ompInstanceId, model: "omp-1" },
                  providerThreadId: otherPtId,
                  userMessageId: MessageId.make("msg:omp:2"),
                  rootNodeId: NodeId.make("node:omp:2"),
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("e:omp:sub"),
                type: "subagent.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...baseSub,
                  id: ompSubId,
                  driver: ompDriver,
                  providerInstanceId: ompInstanceId,
                },
              },
              {
                id: EventId.make("e:omp:sub-missing-run"),
                type: "subagent.updated",
                threadId,
                runId: missingRunId,
                occurredAt: now,
                payload: {
                  ...baseSub,
                  id: missingRunSubId,
                  runId: missingRunId,
                  driver: ompDriver,
                  providerInstanceId: ompInstanceId,
                },
              },
              {
                id: EventId.make("e:omp:sub-different-owner"),
                type: "subagent.updated",
                threadId,
                runId: otherRunId,
                occurredAt: now,
                payload: {
                  ...baseSub,
                  id: differentOwnerSubId,
                  runId: otherRunId,
                  providerThreadId: ompPtId,
                  driver: ompDriver,
                  providerInstanceId: ompInstanceId,
                },
              },
              {
                id: EventId.make("e:omp:sub-rebound"),
                type: "subagent.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...baseSub,
                  id: reboundSubId,
                  nativeTaskRef: {
                    driver: ompDriver,
                    nativeId: "native-rebound",
                    strength: "strong",
                  },
                  driver: ompDriver,
                  providerInstanceId: ompInstanceId,
                },
              },
              {
                id: EventId.make("e:codex:sub"),
                type: "subagent.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...baseSub,
                  id: codexSubId,
                  driver,
                  providerInstanceId: instanceId,
                  nativeTaskRef: { driver, nativeId: "native-codex", strength: "strong" },
                },
              },
              {
                id: EventId.make("e:long:sub"),
                type: "subagent.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...baseSub,
                  id: oversizedSubId,
                  driver: ompDriver,
                  providerInstanceId: ompInstanceId,
                },
              },
            ],
          });

          const owner = { environmentId: envId, threadId };
          const readByAudience = (authority: ThreadTasksService.ThreadTasksAuthority) =>
            tasks.readSnapshot({ owner, authority });

          const asOp = yield* readByAudience(ordinaryOperator);
          const asThOp = yield* readByAudience(teamHostOperator);
          const asViewer = yield* readByAudience(teamHostViewer);
          const asLinked = yield* readByAudience(linkedReader);
          const asReader = yield* readByAudience(ordinaryReader);

          const findSub = (snap: ThreadTasksService.ThreadTasksSnapshot, taskId: NodeId) =>
            snap.rows.find(
              (
                row,
              ): row is Extract<
                ThreadTasksService.ThreadTasksSnapshot["rows"][number],
                { kind: "native" }
              > => row.kind === "native" && row.subagent?.taskId === taskId,
            );

          // Live OMP + ordinary or trusted-operator gets navigation.kind === "subagent"
          assert.deepStrictEqual(findSub(asOp, ompSubId)?.navigation, {
            kind: "subagent",
            taskId: ompSubId,
          });
          assert.deepStrictEqual(findSub(asThOp, ompSubId)?.navigation, {
            kind: "subagent",
            taskId: ompSubId,
          });
          assert.deepStrictEqual(findSub(asReader, ompSubId)?.navigation, {
            kind: "subagent",
            taskId: ompSubId,
          });
          // Team Host viewer and linked reader omit navigation while keeping subagent identity for correlation
          assert.isUndefined(findSub(asViewer, ompSubId)?.navigation);
          assert.deepStrictEqual(findSub(asViewer, ompSubId)?.subagent, {
            kind: "subagent",
            taskId: ompSubId,
          });
          assert.isUndefined(findSub(asLinked, ompSubId)?.navigation);
          assert.deepStrictEqual(findSub(asLinked, ompSubId)?.subagent, {
            kind: "subagent",
            taskId: ompSubId,
          });
          // Non-OMP driver never gets subagent navigation, but keeps subagent identity for targeted cuts
          assert.isUndefined(findSub(asOp, codexSubId)?.navigation);
          assert.deepStrictEqual(findSub(asOp, codexSubId)?.subagent, {
            kind: "subagent",
            taskId: codexSubId,
          });
          // Missing run, different run owner, or rebound runtime incarnation omit navigation while keeping identity
          for (const uninspectableId of [missingRunSubId, differentOwnerSubId, reboundSubId]) {
            assert.isUndefined(
              findSub(asOp, uninspectableId)?.navigation,
              `Expected no navigation for ${uninspectableId}`,
            );
            assert.deepStrictEqual(findSub(asOp, uninspectableId)?.subagent, {
              kind: "subagent",
              taskId: uninspectableId,
            });
          }

          // Positive fixture actually reaches NativeChildWorkQuery end-to-end; missing-run fails there.
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const nativeWorkLayer = NativeChildWorkQuery.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  getThreadRecords: (tid, collections, filter) =>
                    projections.getThreadRecords(tid, collections, filter).pipe(Effect.orDie),
                }),
                Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessions),
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-omp-nav-test-" }).pipe(
                  Layer.provide(NodeServices.layer),
                ),
                NodeServices.layer,
                NodeCrypto.layer,
              ),
            ),
          );
          const nativeQuery = yield* NativeChildWorkQuery.NativeChildWorkQuery.pipe(
            Effect.provide(nativeWorkLayer),
          );
          const workResult = yield* nativeQuery.getNativeChildWork({
            threadId,
            subagentId: ompSubId,
          });
          assert.equal(workResult.children[0]?.conversationId, "native-1");
          const missingRunErr = yield* nativeQuery
            .getNativeChildWork({ threadId, subagentId: missingRunSubId })
            .pipe(Effect.flip);
          assert.include(String(missingRunErr.cause), "Native child does not belong");
          // Oversized locator (> 192 bytes) omits subagent/navigation and stays readOnly with locator_too_long
          const oversizedRow = asOp.rows.find(
            (row) => row.kind === "native" && row.subagent === undefined,
          );
          assert.isDefined(oversizedRow);
          assert.deepStrictEqual(oversizedRow?.control, {
            kind: "readOnly",
            reason: "locator_too_long",
          });
          assert.isUndefined(oversizedRow?.navigation);

          // Targeted cut correlates read-only non-OMP row via subagent locator and omits stopAll
          const targeted = yield* tasks.readSnapshot({
            owner,
            authority: ordinaryOperator,
            targets: [{ kind: "subagent", taskId: codexSubId }],
          });
          assert.lengthOf(targeted.rows, 1);
          assert.deepStrictEqual(
            targeted.rows[0]?.kind === "native" ? targeted.rows[0].subagent : undefined,
            { kind: "subagent", taskId: codexSubId },
          );
          assert.isUndefined(targeted.stopAll);
        }).pipe(Effect.provide(makeHarness({ liveSessions })));
      }),
  );

  it.effect(
    "includes prepared starting runs, wakes open readers on effects-only enqueue, invalidates on worker claim before native startup, and keeps retry ineligible",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:claim-invalidation");
        const runId = RunId.make("run:claim:1");
        const attemptId = RunAttemptId.make("attempt:claim:1");

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const owner = { environmentId: envId, threadId };

          // 1. Write a prepared run (workspacePreparation retained after prep succeeds, status = "starting")
          //    WITHOUT enqueuing provider-turn.start yet.
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:claim:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now),
              },
              {
                id: EventId.make("e:claim:run"),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: ProviderThreadId.make("pt:claim:1"),
                  userMessageId: MessageId.make("msg:claim:1"),
                  rootNodeId: NodeId.make("node:claim:1"),
                  activeAttemptId: attemptId,
                  status: "starting",
                  workspacePreparation: { type: "root" },
                  requestedAt: now,
                  startedAt: null,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("e:claim:attempt"),
                type: "run-attempt.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: attemptId,
                  runId,
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node:claim:1"),
                  providerInstanceId: instanceId,
                  providerThreadId: ProviderThreadId.make("pt:claim:1"),
                  providerTurnId: null,
                  reason: "initial",
                  status: "pending",
                  startedAt: null,
                  completedAt: null,
                },
              },
            ],
          });

          // 2. Open subscription BEFORE the effects-only enqueue (recovery resend path).
          const frames = yield* Queue.unbounded<ThreadTasksFrameV1>();
          const initialReady = yield* Deferred.make<void>();
          const enqueuePatchReady = yield* Deferred.make<void>();
          const claimPatchReady = yield* Deferred.make<void>();
          const subFiber = yield* tasks.subscribe({ owner, authority: ordinaryOperator }).pipe(
            Stream.runForEach((frame) =>
              Effect.gen(function* () {
                yield* Queue.offer(frames, frame);
                if (frame.kind === "ready" && frame.revision === 1) {
                  yield* Deferred.succeed(initialReady, undefined);
                }
                if (frame.kind === "ready" && frame.revision === 2) {
                  yield* Deferred.succeed(enqueuePatchReady, undefined);
                }
                if (frame.kind === "ready" && frame.revision === 3) {
                  yield* Deferred.succeed(claimPatchReady, undefined);
                }
              }),
            ),
            Effect.forkScoped,
          );

          yield* Deferred.await(initialReady);

          // 3. Effects-only enqueue via EventSink.writeWithEffects (no events) must wake the open reader
          //    and expose the prepared run's unclaimed initial start candidate.
          yield* eventSink.writeWithEffects({
            events: [],
            effects: [
              {
                id: "effect:start:1",
                commandId: CommandId.make("cmd:claim:1"),
                threadId,
                request: { type: "provider-turn.start", runId },
              },
            ],
          });

          const afterEnqueue = yield* tasks.readLocal({ owner, authority: ordinaryOperator });
          assert.isTrue(
            afterEnqueue.candidates.some(
              (c) =>
                c.kind === "row" &&
                c.fence.kind === "initialStart" &&
                c.fence.effectId === "effect:start:1",
            ),
            "prepared starting run with unclaimed pending start is a cancelStart candidate",
          );

          // Advance TestClock past the 250 ms coalescing floor so the enqueue patch flushes.
          yield* TestClock.adjust("300 millis");
          assert.isTrue(
            yield* Deferred.isDone(enqueuePatchReady),
            "open reader must wake on effects-only writeWithEffects enqueue",
          );

          // 4. Drive the real EffectWorker and hold it at the native admission boundary.
          const enteredNativeAdmission = yield* Deferred.make<void>();
          const releaseNativeAdmission = yield* Deferred.make<void>();
          const workerLayer = EffectWorker.layerWithOptions({
            workerId: "worker:1",
            maxAttempts: 3,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
                Layer.succeed(
                  EffectWorker.OrchestrationEffectExecutorV2,
                  EffectWorker.OrchestrationEffectExecutorV2.of({
                    execute: (effect) =>
                      Effect.gen(function* () {
                        yield* Deferred.succeed(enteredNativeAdmission, undefined);
                        yield* Deferred.await(releaseNativeAdmission);
                        return yield* new EffectWorker.OrchestrationEffectExecutionError({
                          effectId: effect.id,
                          effectType: effect.request.type,
                          cause: new Error("transient provider startup failure"),
                        });
                      }),
                  }),
                ),
              ),
            ),
          );
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
            Effect.provide(workerLayer),
          );

          const workerFiber = yield* Effect.forkScoped(worker.runOnce());
          yield* Deferred.await(enteredNativeAdmission);

          // While held BEFORE native startup completes, claim has already invalidated the open stream.
          yield* TestClock.adjust("300 millis");
          yield* Deferred.await(claimPatchReady);

          const afterClaim = yield* tasks.readLocal({ owner, authority: ordinaryOperator });
          assert.isFalse(
            afterClaim.candidates.some((c) => c.kind === "row" && c.fence.kind === "initialStart"),
            "claimed start loses cancelStart eligibility immediately before native startup",
          );

          // 5. Release worker so it fails retryably; retried effect keeps attempt_count = 1 and stays ineligible.
          yield* Deferred.succeed(releaseNativeAdmission, undefined);
          yield* Fiber.join(workerFiber);
          const afterRetry = yield* tasks.readLocal({ owner, authority: ordinaryOperator });
          assert.isFalse(
            afterRetry.candidates.some((c) => c.kind === "row" && c.fence.kind === "initialStart"),
            "retried start stays ineligible",
          );
          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(makeHarness()));
      }),
  );

  it.effect(
    "keeps a finished delegated child visible when only pending input keeps the child alive and wakes parent on child change",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const parentId = ThreadId.make("thread:parent-child-alive");
        const childId = ThreadId.make("thread:child-pending-input");
        const taskId = NodeId.make("sub:delegated-1");

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const owner = { environmentId: envId, threadId: parentId };

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:p:thread"),
                type: "thread.created",
                threadId: parentId,
                occurredAt: now,
                payload: makeThread(parentId, now),
              },
              {
                id: EventId.make("e:c:thread"),
                type: "thread.created",
                threadId: childId,
                occurredAt: now,
                payload: makeThread(childId, now, {
                  title: "Child Worker",
                  lineage: {
                    parentThreadId: parentId,
                    relationshipToParent: "subagent",
                    rootThreadId: parentId,
                  },
                }),
              },
              {
                id: EventId.make("e:p:sub-completed"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId: parentId,
                  runId: null,
                  parentNodeId: NodeId.make("node:p:1"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  childThreadId: childId,
                  nativeTaskRef: null,
                  prompt: "delegate",
                  title: "Finished task",
                  model: null,
                  status: "completed",
                  result: "done",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });

          // Subscribe while child is idle: parent has 0 rows.
          const initialReady = yield* Deferred.make<void>();
          const childWokeParent = yield* Deferred.make<void>();
          const received: Array<ThreadTasksFrameV1> = [];
          const subFiber = yield* tasks.subscribe({ owner, authority: ordinaryOperator }).pipe(
            Stream.runForEach((frame) =>
              Effect.gen(function* () {
                received.push(frame);
                if (frame.kind === "ready" && frame.revision === 1) {
                  yield* Deferred.succeed(initialReady, undefined);
                }
                if (frame.kind === "ready" && frame.revision === 2) {
                  yield* Deferred.succeed(childWokeParent, undefined);
                }
              }),
            ),
            Effect.forkScoped,
          );

          yield* Deferred.await(initialReady);
          assert.isTrue(
            received.some((f) => f.kind === "reset" && f.revision === 1 && f.totalCount === 0),
          );

          // Now child gains a pending runtime request -> parent Tasks stream must wake via reverse child index!
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:c:req"),
                type: "runtime-request.updated",
                threadId: childId,
                occurredAt: now,
                payload: {
                  id: RuntimeRequestId.make("req:child:1"),
                  nodeId: NodeId.make("node:c:1"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });

          yield* TestClock.adjust("1 millis");
          yield* TestClock.adjust("300 millis");
          yield* Deferred.await(childWokeParent);

          const snap = yield* tasks.readSnapshot({ owner, authority: ordinaryOperator });
          // Independent child activity shown as child row without attributing it to the finished task
          assert.isTrue(snap.rows.some((row) => row.kind === "child" && row.status === "active"));
          assert.isFalse(snap.rows.some((row) => row.kind === "delegate"));
          yield* Fiber.interrupt(subFiber);

          const queuedTaskId = NodeId.make("node:p:queued-delegate");
          const queuedRunId = RunId.make("run:c:queued-delegate");
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:p:sub-queued"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: queuedTaskId,
                  threadId: parentId,
                  runId: null,
                  parentNodeId: NodeId.make("node:p:1"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  childThreadId: childId,
                  nativeTaskRef: null,
                  prompt: "delegate",
                  title: "Queued delegate",
                  model: null,
                  status: "pending",
                  result: null,
                  startedAt: null,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:c:queued-delegate"),
                type: "run.created",
                threadId: childId,
                runId: queuedRunId,
                occurredAt: now,
                payload: {
                  id: queuedRunId,
                  threadId: childId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("msg:c:queued-delegate"),
                  rootNodeId: null,
                  activeAttemptId: null,
                  delegatedTaskId: queuedTaskId,
                  status: "queued",
                  queuePosition: 1,
                  requestedAt: now,
                  startedAt: null,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
          const actions = { enabled: Effect.succeed(true), changes: Stream.empty };
          const withDelegate = yield* tasks.readSnapshot({
            owner,
            authority: ordinaryOperator,
            actions,
          });
          const delegate = withDelegate.rows.find((row) => row.kind === "delegate");
          assert(delegate?.control.kind === "row");
          assert.strictEqual(delegate.control.action, "removeQueuedDelegate");
          assert.deepEqual(delegate.control.locator, { kind: "subagent", taskId: queuedTaskId });
          assert.deepEqual(withDelegate.stopAll?.targets, [{ kind: "delegate", count: 1 }]);
        }).pipe(Effect.provide(makeHarness()));
      }),
  );

  it.effect(
    "aggregates peer source availability across all children and budgets remote IDs against worst-case response frames",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const parentId = ThreadId.make("thread:remote-agg-parent");
        const peerEnv = EnvironmentId.make("env:remote-peer-agg");
        const idleRemoteChild = ThreadId.make("thread:remote-1-idle");
        const missingRemoteChild = ThreadId.make("thread:remote-2-missing");
        // Fits in a 12,288-byte POST body, but exceeds 12,288 bytes in an 8-activity `rows` response frame.
        const oversizedResponseChild = ThreadId.make(`thread:remote-3-${"x".repeat(12_060)}`);
        const observedBatches: Array<ReadonlyArray<ThreadId>> = [];

        const releasePeerObs = yield* Deferred.make<void>();
        const observerLayer = Layer.succeed(ThreadTasksService.ThreadTasksRemoteChildObserver, {
          observeBatch: ({ childThreadIds }) => {
            observedBatches.push(childThreadIds);
            return Stream.fromEffect(Deferred.await(releasePeerObs)).pipe(
              Stream.map(() => ({
                availability: "complete" as const,
                label: "Peer Box",
                statuses: new Map([
                  [idleRemoteChild, { threadId: idleRemoteChild, status: "idle" as const }],
                  [
                    missingRemoteChild,
                    { threadId: missingRemoteChild, status: "not_found" as const },
                  ],
                ]),
              })),
            );
          },
        });

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const owner = { environmentId: envId, threadId: parentId };

          const makeRemoteSub = (id: string, remoteThreadId: ThreadId) => ({
            id: EventId.make(`e:sub:${id}`),
            type: "subagent.updated" as const,
            threadId: parentId,
            occurredAt: now,
            payload: {
              id: NodeId.make(`sub:${id}`),
              threadId: parentId,
              runId: null,
              parentNodeId: NodeId.make("node:p:1"),
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              remoteChild: {
                environmentId: peerEnv,
                label: "Peer Box",
                threadId: remoteThreadId,
                title: `Remote ${id}`,
                stoppedThere: true,
              },
              nativeTaskRef: null,
              prompt: "remote",
              title: `Remote ${id}`,
              model: null,
              status: "completed" as const,
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:remote-agg:thread"),
                type: "thread.created",
                threadId: parentId,
                occurredAt: now,
                payload: makeThread(parentId, now, { pullRequests: [makeStoppableWatch(now)] }),
              },
              makeRemoteSub("1", idleRemoteChild),
              makeRemoteSub("2", missingRemoteChild),
              makeRemoteSub("3", oversizedResponseChild),
            ],
          });

          const initialReady = yield* Deferred.make<void>();
          const readySeen = yield* Deferred.make<void>();
          let latestSources: ReadonlyArray<ThreadTasksFrameV1> = [];
          const actions = { enabled: Effect.succeed(true), changes: Stream.empty };
          const subFiber = yield* tasks
            .subscribe({ owner, authority: ordinaryOperator, actions })
            .pipe(
              Stream.runForEach((frame) =>
                Effect.gen(function* () {
                  latestSources = [...latestSources, frame];
                  if (frame.kind === "ready" && frame.revision === 1) {
                    yield* Deferred.succeed(initialReady, undefined);
                  }
                  if (frame.kind === "ready" && frame.revision >= 2) {
                    yield* Deferred.succeed(readySeen, undefined);
                  }
                }),
              ),
              Effect.forkScoped,
            );
          yield* Deferred.await(initialReady);
          yield* Deferred.succeed(releasePeerObs, undefined);
          yield* TestClock.adjust("1 millis");
          yield* TestClock.adjust("300 millis");
          yield* Deferred.await(readySeen);

          const local = yield* tasks.readSnapshot({ owner, authority: ordinaryOperator, actions });
          const observed = latestSources.find(
            (frame) => frame.kind === "ready" && frame.revision === 2,
          );
          assert(observed?.kind === "ready" && observed.stopAll && local.stopAll);
          assert.deepEqual(observed.stopAll.targets, [{ kind: "watch", count: 1 }]);
          assert.strictEqual(observed.totalCount, 3);
          assert.strictEqual(observed.stopAll.excludedCount, 2);
          assert.strictEqual(observed.stopAll.actionSetStamp, local.stopAll.actionSetStamp);

          // Oversized-for-response child ID must NOT have been sent in any peer batch!
          assert.isTrue(observedBatches.length >= 1);
          for (const batch of observedBatches) {
            assert.isFalse(batch.includes(oversizedResponseChild));
          }

          // Peer source must NOT be masked as "complete" by the preceding idle child!
          const peerSourceEntries = latestSources.flatMap((frame) =>
            frame.kind === "rows"
              ? frame.entries.filter((e) => e.kind === "source" && e.source.kind === "peer")
              : frame.kind === "patch"
                ? frame.upserts.filter((e) => e.kind === "source" && e.source.kind === "peer")
                : [],
          );
          const lastPeerSource = peerSourceEntries.at(-1);
          assert.isDefined(lastPeerSource);
          assert.notEqual(
            lastPeerSource?.kind === "source" ? lastPeerSource.source.availability : undefined,
            "complete",
          );
          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(makeHarness({ remoteChildObserver: observerLayer })));
      }),
  );

  it.effect(
    "preserves separate roster and foreground rows on stale or weak native matches and marks unowned detached items lastReported",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:roster-incarnation");
        const run1Id = RunId.make("run:roster:1");
        const run2Id = RunId.make("run:roster:2");
        const attempt2Id = RunAttemptId.make("attempt:roster:2");
        const ptId = ProviderThreadId.make("pt:roster:1");
        const turn2Id = ProviderTurnId.make("pturn:roster:2");
        const sessionId = ProviderSessionId.make("session:roster:1");
        let native: Extract<
          ProviderAdapterV2ExactNativeCapture,
          { readonly action: "interruptTurn" }
        > = {
          providerInstanceId: instanceId,
          routeIncarnation: "route:roster",
          action: "interruptTurn",
          runId: run2Id,
          attemptId: attempt2Id,
          providerTurnId: turn2Id,
          nativeThreadId: "native-pt",
          nativeTurnId: "native-turn",
        };
        const exactWakes = new Set<() => void>();
        let prospectiveOnly = false;
        const rotate = (routeIncarnation: string) => {
          native = { ...native, routeIncarnation };
          for (const changed of exactWakes) changed();
        };
        const providerSession = {
          id: sessionId,
          driver,
          providerInstanceId: instanceId,
          status: "running" as const,
          cwd: "/repo",
          model: "gpt-5.4",
          capabilities: CodexProviderCapabilitiesV2,
          extensionStatuses: [],
          lastError: null,
          createdAt: now,
          updatedAt: now,
        };
        const unexpectedProviderCall = () => Effect.die("inventory must not issue a provider call");
        const runtime: ProviderAdapterV2SessionRuntime = {
          driver,
          instanceId,
          providerSessionId: sessionId,
          providerSession,
          events: Stream.empty,
          ensureThread: unexpectedProviderCall,
          resumeThread: unexpectedProviderCall,
          startTurn: unexpectedProviderCall,
          steerTurn: unexpectedProviderCall,
          interruptTurn: unexpectedProviderCall,
          respondToRuntimeRequest: unexpectedProviderCall,
          readThreadSnapshot: unexpectedProviderCall,
          rollbackThread: unexpectedProviderCall,
          forkThread: unexpectedProviderCall,
          exactWork: {
            capture: () => ({ prospective: true, eligible: prospectiveOnly ? [] : [native] }),
            watch: (_owner, changed) => {
              exactWakes.add(changed);
              if (prospectiveOnly) {
                prospectiveOnly = false;
                changed();
              }
              return () => {
                exactWakes.delete(changed);
              };
            },
            prepareStop: unexpectedProviderCall,
            retire: () => {},
          },
        };
        const liveSessions = yield* Ref.make<
          ReadonlyMap<ProviderSessionId, ProviderAdapterV2SessionRuntime>
        >(new Map([[sessionId, runtime]]));

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const owner = { environmentId: envId, threadId };

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:roster:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now, { activeProviderThreadId: ptId }),
              },
              {
                id: EventId.make("e:roster:session"),
                type: "provider-session.attached",
                threadId,
                occurredAt: now,
                payload: providerSession,
              },
              {
                id: EventId.make("e:roster:run1"),
                type: "run.created",
                threadId,
                runId: run1Id,
                occurredAt: now,
                payload: {
                  id: run1Id,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: ptId,
                  userMessageId: MessageId.make("msg:roster:1"),
                  rootNodeId: NodeId.make("node:roster:1"),
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("e:roster:run2"),
                type: "run.created",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: run2Id,
                  threadId,
                  ordinal: 2,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: ptId,
                  userMessageId: MessageId.make("msg:roster:2"),
                  rootNodeId: NodeId.make("node:roster:2"),
                  activeAttemptId: attempt2Id,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("e:roster:attempt2"),
                type: "run-attempt.updated",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: attempt2Id,
                  runId: run2Id,
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node:roster:2"),
                  providerInstanceId: instanceId,
                  providerThreadId: ptId,
                  providerTurnId: turn2Id,
                  reason: "initial",
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                id: EventId.make("e:roster:pt"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: ptId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: sessionId,
                  nativeThreadRef: { driver, nativeId: "native-pt", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "active",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 2,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [
                    // Earlier run roster entry reusing native ID "cmd-1"
                    {
                      taskId: "bg-earlier",
                      kind: "command",
                      nativeItemId: "cmd-1",
                      runId: run1Id,
                      description: "Earlier run background job",
                    },
                    // Same-run roster entry whose turn item only has a weak ref
                    {
                      taskId: "bg-weak",
                      kind: "command",
                      nativeItemId: "cmd-weak",
                      runId: run2Id,
                      description: "Weak-ref roster job",
                    },
                    // Unstamped roster entry with no run provenance
                    {
                      taskId: "bg-unstamped",
                      kind: "command",
                      nativeItemId: "cmd-unstamped",
                      description: "Unstamped roster job",
                    },
                    // Same-run strong native fallback (should merge)
                    {
                      taskId: "bg-same-run",
                      kind: "command",
                      nativeItemId: "cmd-same",
                      runId: run2Id,
                      description: "Same-run background command",
                    },
                    // Explicit T3 itemId match (should merge)
                    {
                      taskId: "bg-explicit",
                      kind: "command",
                      itemId: TurnItemId.make("item:explicit-bg"),
                      runId: run1Id,
                      description: "Explicit itemId background job",
                    },
                  ],
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:roster:provider-turn"),
                type: "provider-turn.updated",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: turn2Id,
                  providerThreadId: ptId,
                  nodeId: NodeId.make("node:roster:2"),
                  runAttemptId: attempt2Id,
                  nativeTurnRef: { driver, nativeId: "native-turn", strength: "strong" },
                  ordinal: 1,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
              // Current foreground command on run2 reusing native ID "cmd-1"
              {
                id: EventId.make("e:roster:item-fg-reuse"),
                type: "turn-item.updated",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:fg-reuse"),
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId: run2Id,
                  nodeId: NodeId.make("node:roster:2"),
                  providerThreadId: ptId,
                  providerTurnId: turn2Id,
                  nativeItemRef: { driver, nativeId: "cmd-1", strength: "strong" },
                  parentItemId: null,
                  ordinal: 1,
                  title: "Current foreground npm test",
                  input: "npm test",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              // Current foreground command on run2 with weak nativeItemRef
              {
                id: EventId.make("e:roster:item-fg-weak"),
                type: "turn-item.updated",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:fg-weak"),
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId: run2Id,
                  nodeId: NodeId.make("node:roster:2"),
                  providerThreadId: ptId,
                  providerTurnId: turn2Id,
                  nativeItemRef: { driver, nativeId: "cmd-weak", strength: "weak" },
                  parentItemId: null,
                  ordinal: 2,
                  title: "Foreground weak-ref command",
                  input: "echo weak",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              // Current foreground command on run2 colliding with unstamped roster entry
              {
                id: EventId.make("e:roster:item-fg-unstamped"),
                type: "turn-item.updated",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:fg-unstamped"),
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId: run2Id,
                  nodeId: NodeId.make("node:roster:2"),
                  providerThreadId: ptId,
                  providerTurnId: turn2Id,
                  nativeItemRef: { driver, nativeId: "cmd-unstamped", strength: "strong" },
                  parentItemId: null,
                  ordinal: 3,
                  title: "Foreground unstamped-collision command",
                  input: "echo unstamped",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              // Same-run strong native fallback item (should merge with bg-same-run)
              {
                id: EventId.make("e:roster:item-same"),
                type: "turn-item.updated",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:same-bg"),
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId: run2Id,
                  nodeId: NodeId.make("node:roster:2"),
                  providerThreadId: ptId,
                  providerTurnId: turn2Id,
                  nativeItemRef: { driver, nativeId: "cmd-same", strength: "strong" },
                  parentItemId: null,
                  ordinal: 4,
                  title: "Same-run background command",
                  input: "sleep 60",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              // Explicit itemId match item (should merge with bg-explicit)
              {
                id: EventId.make("e:roster:item-explicit"),
                type: "turn-item.updated",
                threadId,
                runId: run1Id,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:explicit-bg"),
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId: run1Id,
                  nodeId: NodeId.make("node:roster:1"),
                  providerThreadId: ptId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: "Explicit itemId background job",
                  input: "sleep 120",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              // Unbound detached item with no matching provider thread
              {
                id: EventId.make("e:roster:item-unowned"),
                type: "turn-item.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:unowned-bg"),
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId: null,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 5,
                  title: "Unowned detached command",
                  input: "sleep 300",
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          });

          const local = yield* tasks.readLocal({ owner, authority: ordinaryOperator });

          const actions = { enabled: Effect.succeed(true), changes: Stream.empty };
          const withoutIssuer = yield* tasks.readSnapshot({
            owner,
            authority: ordinaryOperator,
            actions,
          });
          assert.deepEqual(withoutIssuer.rows.find((row) => row.kind === "run")?.control, {
            kind: "readOnly",
            reason: "provider_unsupported",
          });
          assert.isUndefined(withoutIssuer.stopAll);
          const readOnly = yield* tasks.readLocal({ owner, authority: ordinaryReader });
          assert.isFalse(local.candidates.some((candidate) => candidate.fence.kind === "provider"));
          assert.isFalse(
            readOnly.candidates.some((candidate) => candidate.fence.kind === "provider"),
          );

          const withIssuer = yield* ThreadTasksService.ThreadTasksService.pipe(
            Effect.provide(
              Layer.fresh(ThreadTasksService.layer).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(ThreadTaskProviderStopIssuer, {
                      exact: {
                        issueCommitted: () =>
                          Effect.die("inventory must not issue a provider stop"),
                      },
                    }),
                    ServerEnvironment.layerThreadTaskActionsEnabled,
                    NodeCrypto.layer,
                  ),
                ),
              ),
            ),
          );
          const resolved = yield* withIssuer.readLocal({ owner, authority: ordinaryOperator });
          assert.isTrue(
            resolved.candidates.some(
              (candidate) =>
                candidate.fence.kind === "provider" && candidate.fence.capture.native === native,
            ),
          );
          const actionable = yield* withIssuer.readSnapshot({
            owner,
            authority: ordinaryOperator,
            actions,
          });
          const control = actionable.rows.find((row) => row.kind === "run")?.control;
          assert(control?.kind === "row");
          assert.strictEqual(control.action, "interruptTurn");
          assert.deepEqual(actionable.stopAll?.targets, [{ kind: "run", count: 1 }]);

          for (const authority of [ordinaryReader, teamHostViewer, linkedReader]) {
            const cut = yield* withIssuer.readSnapshot({ owner, authority, actions });
            assert.isFalse(
              cut.rows.some(
                (row) => row.control.kind === "row" && row.control.action === "interruptTurn",
              ),
            );
          }
          const operatorCut = yield* withIssuer.readSnapshot({
            owner,
            authority: teamHostOperator,
            actions,
          });
          assert.isTrue(
            operatorCut.rows.some(
              (row) => row.control.kind === "row" && row.control.action === "interruptTurn",
            ),
          );
          rotate("route:rotated");
          const rotated = yield* withIssuer.readSnapshot({
            owner,
            authority: ordinaryOperator,
            actions,
          });
          const next = rotated.rows.find((row) => row.kind === "run")?.control;
          assert(next?.kind === "row");
          assert.notEqual(next.expectedGeneration, control.expectedGeneration);
          assert.notEqual(rotated.stopAll?.actionSetStamp, actionable.stopAll?.actionSetStamp);

          const sql = yield* SqlClient.SqlClient;
          const hasRunStop = (cut: ThreadTasksService.ThreadTasksSnapshot) =>
            cut.rows.some(
              (row) => row.control.kind === "row" && row.control.action === "interruptTurn",
            );
          const snapshot = () =>
            withIssuer.readSnapshot({ owner, authority: ordinaryOperator, actions });
          yield* sql`UPDATE orchestration_v2_projection_provider_turns
            SET payload_json = json_set(payload_json, '$.nativeTurnRef.nativeId', 'different-native-turn')
            WHERE provider_turn_id = ${turn2Id}`;
          assert.isFalse(hasRunStop(yield* snapshot()));
          yield* sql`UPDATE orchestration_v2_projection_provider_turns
            SET payload_json = json_set(payload_json, '$.nativeTurnRef.nativeId', 'native-turn')
            WHERE provider_turn_id = ${turn2Id}`;
          yield* sql`DELETE FROM orchestration_v2_projection_provider_session_bindings
            WHERE provider_session_id = ${sessionId} AND thread_id = ${threadId}`;
          assert.isFalse(hasRunStop(yield* snapshot()));
          yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id)
            VALUES (${sessionId}, ${threadId})`;
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'waiting' WHERE run_id = ${run2Id}`;
          assert.isFalse(hasRunStop(yield* snapshot()));
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = ${run2Id}`;

          const hasExact = (frames: ReadonlyArray<ThreadTasksFrameV1>) =>
            frames.some((frame) => {
              const entries =
                frame.kind === "rows" ? frame.entries : frame.kind === "patch" ? frame.upserts : [];
              return entries.some(
                (entry) =>
                  entry.kind === "row" &&
                  entry.row.control.kind === "row" &&
                  entry.row.control.action === "interruptTurn",
              );
            });
          const subscribe = () =>
            withIssuer.subscribe({ owner, authority: ordinaryOperator, actions });
          const initial = subscribe().pipe(
            Stream.takeUntil((frame) => frame.kind === "ready"),
            Stream.runCollect,
          );
          prospectiveOnly = true;
          assert.isTrue(hasExact(yield* initial), "a ready edge during registration is visible");
          assert.equal(exactWakes.size, 0);

          let reads = 0;
          const tearCut = (limit: number) => (statement: Statement.Statement<unknown>) =>
            Effect.sync(() => {
              const [query] = statement.compile();
              if (
                query.includes(
                  "JOIN orchestration_v2_projection_provider_session_bindings AS binding",
                ) &&
                ++reads <= limit
              ) {
                rotate(`route:torn:${limit}:${reads}`);
              }
              return statement;
            });
          reads = 0;
          assert.isTrue(
            hasExact(
              yield* initial.pipe(Effect.provideService(Statement.CurrentTransformer, tearCut(1))),
            ),
            "the first torn cut gets one fresh proof",
          );
          assert.equal(reads, 2);
          reads = 0;
          assert.isFalse(
            hasExact(
              yield* initial.pipe(Effect.provideService(Statement.CurrentTransformer, tearCut(2))),
            ),
            "a second torn initial cut remains inventory-only",
          );
          assert.equal(reads, 2);
          assert.equal(exactWakes.size, 0);

          const frames = yield* Queue.unbounded<ThreadTasksFrameV1>();
          reads = 0;
          let tearSteady = false;
          const mounted = yield* subscribe().pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              tearSteady ? tearCut(1)(statement) : Effect.succeed(statement),
            ),
            Effect.forkScoped,
          );
          const revision = Stream.fromQueue(frames).pipe(
            Stream.takeUntil((frame) => frame.kind === "ready"),
            Stream.runCollect,
          );
          assert.isTrue(hasExact(yield* revision));
          assert.equal(exactWakes.size, 1);
          tearSteady = true;
          rotate("route:steady");
          yield* TestClock.adjust("300 millis");
          assert.isFalse(hasExact(yield* revision), "a torn steady-state cut drops its old proof");
          yield* TestClock.adjust("300 millis");
          assert.isTrue(hasExact(yield* revision), "the dirty re-cut publishes the current proof");
          yield* Fiber.interrupt(mounted);
          assert.equal(exactWakes.size, 0);

          // 1. Earlier run roster job and current run2 foreground tool must remain separate!
          assert.isTrue(
            local.rows.some(
              (r) => r.kind === "background" && r.title === "Earlier run background job",
            ),
            "earlier roster job preserved as background row",
          );
          assert.isTrue(
            local.rows.some((r) => r.kind === "tool" && r.title === "Current foreground npm test"),
            "current foreground tool stays in tool group",
          );

          // 2. Weak native ref must NOT merge with roster
          assert.isTrue(
            local.rows.some((r) => r.kind === "background" && r.title === "Weak-ref roster job"),
            "weak-ref roster preserved separately",
          );
          assert.isTrue(
            local.rows.some((r) => r.kind === "tool" && r.title === "Foreground weak-ref command"),
            "weak-ref foreground tool stays in tool group",
          );

          // 3. Unstamped roster entry must NOT merge with run2 foreground tool
          assert.isTrue(
            local.rows.some((r) => r.kind === "background" && r.title === "Unstamped roster job"),
            "unstamped roster preserved separately",
          );
          assert.isTrue(
            local.rows.some(
              (r) => r.kind === "tool" && r.title === "Foreground unstamped-collision command",
            ),
            "foreground tool stays in tool group when roster lacks runId",
          );

          // 4. Same-run strong native fallback DOES merge into one background row
          const sameRunRows = local.rows.filter((r) => r.title === "Same-run background command");
          assert.lengthOf(sameRunRows, 1);
          assert.equal(sameRunRows[0]?.kind, "background");

          // 5. Explicit T3 itemId DOES merge into one background row
          const explicitRows = local.rows.filter(
            (r) => r.title === "Explicit itemId background job",
          );
          assert.lengthOf(explicitRows, 1);
          assert.equal(explicitRows[0]?.kind, "background");

          // 6. Unbound detached item with no matching provider thread must be lastReported / owner_unknown
          const unownedRow = local.rows.find((r) => r.title === "Unowned detached command");
          assert.isDefined(unownedRow);
          assert.equal(unownedRow?.kind, "background");
          assert.equal(
            unownedRow?.kind === "background" ? unownedRow.status : undefined,
            "lastReported",
          );
          assert.deepStrictEqual(unownedRow?.control, {
            kind: "readOnly",
            reason: "owner_unknown",
          });
        }).pipe(Effect.provide(makeHarness({ liveSessions })));
      }),
  );

  it.effect(
    "guards provider liveness writes by owner generation, publishes only post-commit, survives foreground terminal, and transitions to unknown on restart",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:liveness-guards");
        const run1Id = RunId.make("run:liveness:1");
        const run2Id = RunId.make("run:liveness:2");
        const attempt1Id = RunAttemptId.make("attempt:liveness:1");
        const attempt2Id = RunAttemptId.make("attempt:liveness:2");
        const ptId = ProviderThreadId.make("pt:liveness:shared");
        const sessionId = ProviderSessionId.make("session:liveness:1");
        const liveSessions = yield* Ref.make<
          ReadonlyMap<ProviderSessionId, ProviderAdapterV2SessionRuntime>
        >(new Map([[sessionId, {} as ProviderAdapterV2SessionRuntime]]));

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const owner = { environmentId: envId, threadId };

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:live:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now, { activeProviderThreadId: ptId }),
              },
              {
                id: EventId.make("e:live:session"),
                type: "provider-session.attached",
                threadId,
                occurredAt: now,
                payload: {
                  id: sessionId,
                  driver,
                  providerInstanceId: instanceId,
                  status: "running",
                  cwd: "/repo",
                  model: "gpt-5.4",
                  capabilities: CodexProviderCapabilitiesV2,
                  extensionStatuses: [],
                  lastError: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:live:run1"),
                type: "run.created",
                threadId,
                runId: run1Id,
                occurredAt: now,
                payload: {
                  id: run1Id,
                  threadId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: ptId,
                  userMessageId: MessageId.make("msg:live:1"),
                  rootNodeId: NodeId.make("node:live:1"),
                  activeAttemptId: attempt1Id,
                  status: "completed",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("e:live:run2"),
                type: "run.created",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: run2Id,
                  threadId,
                  ordinal: 2,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: ptId,
                  userMessageId: MessageId.make("msg:live:2"),
                  rootNodeId: NodeId.make("node:live:2"),
                  activeAttemptId: attempt2Id,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: EventId.make("e:live:pt"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: ptId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: sessionId,
                  nativeThreadRef: { driver, nativeId: "native-live", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "active",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 2,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });

          // 1. Two runs sharing a provider thread: run2 sets pending: true, duplicate flag is a no-op,
          //    and older run1's late false/true writes are rejected without deleting or stealing ownership.
          //    Use explicit registrations on the same invalidation channel plus a downstream marker on
          //    markerThreadId to prove absence deterministically without scheduler yields.
          const markerThreadId = ThreadId.make("thread:liveness-guards-marker");
          const livenessReader = yield* eventSink.openTasksInvalidationReader({
            threadIds: [threadId],
          });
          const markerReader = yield* eventSink.openTasksInvalidationReader({
            threadIds: [markerThreadId],
          });
          const assertNoSignalAfterMarker = Effect.fnUntraced(function* (label: string) {
            const posBefore = livenessReader.position();
            yield* eventSink.notifyTasksInvalidated([markerThreadId]);
            yield* markerReader.takeDirty;
            assert.isAbove(
              livenessReader.position(),
              posBefore,
              `${label}: downstream marker must advance router position`,
            );
            assert.isFalse(
              yield* livenessReader.clearDirty,
              `${label}: livenessReader must remain clean after downstream marker`,
            );
          });

          const firstChanged = yield* eventSink.writeProviderLiveness({
            threadId,
            ownerKey: `provider_thread:${ptId}`,
            source: "provider_thread",
            providerThreadId: ptId,
            providerTurnId: null,
            runId: run2Id,
            providerSessionId: sessionId,
            pending: true,
            updatedAt: now,
            ownerGuard: {
              providerThreadId: ptId,
              runId: run2Id,
              activeAttemptId: attempt2Id,
              expectedLastRunOrdinal: 2,
              enforceProviderThreadOwner: true,
            },
          });
          assert.isTrue(firstChanged, "initial pending=true transition must change state");
          yield* livenessReader.takeDirty;

          const duplicateChanged = yield* eventSink.writeProviderLiveness({
            threadId,
            ownerKey: `provider_thread:${ptId}`,
            source: "provider_thread",
            providerThreadId: ptId,
            providerTurnId: null,
            runId: run2Id,
            providerSessionId: sessionId,
            pending: true,
            updatedAt: now,
            ownerGuard: {
              providerThreadId: ptId,
              runId: run2Id,
              activeAttemptId: attempt2Id,
              expectedLastRunOrdinal: 2,
              enforceProviderThreadOwner: true,
            },
          });
          assert.isFalse(duplicateChanged, "identical pending=true flag must be a no-op");
          yield* assertNoSignalAfterMarker("duplicate pending=true");

          const staleFalseChanged = yield* eventSink.writeProviderLiveness({
            threadId,
            ownerKey: `provider_thread:${ptId}`,
            source: "provider_thread",
            providerThreadId: ptId,
            providerTurnId: null,
            runId: run1Id,
            providerSessionId: sessionId,
            pending: false,
            updatedAt: now,
            ownerGuard: {
              providerThreadId: ptId,
              runId: run1Id,
              activeAttemptId: attempt1Id,
              expectedLastRunOrdinal: 1,
              enforceProviderThreadOwner: true,
            },
          });
          assert.isFalse(staleFalseChanged, "stale run1 false must be rejected");
          yield* assertNoSignalAfterMarker("stale run1 false");
          const afterStaleFalse = yield* projections.getThreadActiveWork(threadId);
          const hintRowAfterFalse = afterStaleFalse.providerLiveness.find(
            (r) => r.ownerKey === `provider_thread:${ptId}`,
          );
          assert.isDefined(hintRowAfterFalse, "stale run1 false must not delete run2 pending hint");
          assert.equal(hintRowAfterFalse?.runId, run2Id);
          assert.isTrue(hintRowAfterFalse?.pending);

          const staleTrueChanged = yield* eventSink.writeProviderLiveness({
            threadId,
            ownerKey: `provider_thread:${ptId}`,
            source: "provider_thread",
            providerThreadId: ptId,
            providerTurnId: null,
            runId: run1Id,
            providerSessionId: sessionId,
            pending: true,
            updatedAt: now,
            ownerGuard: {
              providerThreadId: ptId,
              runId: run1Id,
              activeAttemptId: attempt1Id,
              expectedLastRunOrdinal: 1,
              enforceProviderThreadOwner: true,
            },
          });
          assert.isFalse(staleTrueChanged, "stale run1 true must be rejected");
          const afterStaleTrue = yield* projections.getThreadActiveWork(threadId);
          const hintRowAfterTrue = afterStaleTrue.providerLiveness.find(
            (r) => r.ownerKey === `provider_thread:${ptId}`,
          );
          assert.equal(
            hintRowAfterTrue?.runId,
            run2Id,
            "stale run1 true must not steal ownership from run2",
          );
          yield* assertNoSignalAfterMarker("stale run1 true");

          // 2. Liveness-only update held inside a provider batch must NOT notify before commit,
          //    and a rolled-back liveness-only batch must persist nothing and emit zero invalidations.
          const enteredBatch = yield* Deferred.make<void>();
          const releaseBatch = yield* Deferred.make<void>();
          const batchTurnId = ProviderTurnId.make("pturn:live:batch");
          const batchFiber = yield* Effect.forkScoped(
            eventSink.withProviderBatch(
              Effect.gen(function* () {
                yield* eventSink.writeProviderLiveness({
                  threadId,
                  ownerKey: `provider_turn:${batchTurnId}`,
                  source: "provider_turn",
                  providerThreadId: ptId,
                  providerTurnId: batchTurnId,
                  runId: run2Id,
                  providerSessionId: sessionId,
                  pending: true,
                  updatedAt: now,
                });
                yield* Deferred.succeed(enteredBatch, undefined);
                yield* Deferred.await(releaseBatch);
              }),
            ),
          );
          yield* Deferred.await(enteredBatch);
          yield* assertNoSignalAfterMarker("liveness invalidation before batch commit");

          yield* Deferred.succeed(releaseBatch, undefined);
          yield* Fiber.join(batchFiber);
          yield* livenessReader.takeDirty;

          // 3. Rollback of a liveness-only batch must persist nothing and emit zero signals.
          const rbTurnId = ProviderTurnId.make("pturn:live:rollback");
          const rollbackExit = yield* Effect.exit(
            eventSink.withProviderBatch(
              Effect.gen(function* () {
                yield* eventSink.writeProviderLiveness({
                  threadId,
                  ownerKey: `provider_turn:${rbTurnId}`,
                  source: "provider_turn",
                  providerThreadId: ptId,
                  providerTurnId: rbTurnId,
                  runId: run2Id,
                  providerSessionId: sessionId,
                  pending: true,
                  updatedAt: now,
                });
                return yield* Effect.fail("abort-batch");
              }),
            ),
          );
          assert.equal(rollbackExit._tag, "Failure");
          yield* assertNoSignalAfterMarker("rolled-back liveness batch");
          const workAfterRollback = yield* projections.getThreadActiveWork(threadId);
          assert.isFalse(
            workAfterRollback.providerLiveness.some(
              (r) => r.ownerKey === `provider_turn:${rbTurnId}`,
            ),
            "rolled-back liveness write must not persist",
          );

          // 4. Foreground terminal event keeps the persisted background hint; restart transitions
          //    persisted pending=true to unknown=true (lastReported).
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:live:run2-terminal"),
                type: "run.updated",
                threadId,
                runId: run2Id,
                occurredAt: now,
                payload: {
                  id: run2Id,
                  threadId,
                  ordinal: 2,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: ptId,
                  userMessageId: MessageId.make("msg:live:2"),
                  rootNodeId: NodeId.make("node:live:2"),
                  activeAttemptId: attempt2Id,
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
          const beforeRestart = yield* tasks.readLocal({ owner, authority: ordinaryOperator });
          assert.isTrue(
            beforeRestart.rows.some((r) => r.kind === "background" && r.status === "running"),
            "background hint survives foreground terminal event as running while session is live",
          );

          const affectedOnRestart = yield* projections.markProviderLivenessUnknownForProcessLoss;
          assert.deepStrictEqual(affectedOnRestart, [threadId]);
          const afterRestart = yield* tasks.readLocal({ owner, authority: ordinaryOperator });
          const afterRestartBg = afterRestart.rows.find((r) => r.kind === "background");
          assert.isDefined(afterRestartBg);
          assert.equal(
            afterRestartBg?.kind === "background" ? afterRestartBg.status : undefined,
            "lastReported",
          );
        }).pipe(Effect.provide(makeHarness({ liveSessions })));
      }),
  );

  it.effect(
    "notifies open Tasks stream on an accepted true-to-true liveness handoff from a detached session to a live session",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:liveness-handoff");
        const owner = { environmentId: envId, threadId };
        const ptId = ProviderThreadId.make("pt:liveness-handoff");
        const runA = RunId.make("run:liveness-handoff:a");
        const runB = RunId.make("run:liveness-handoff:b");
        const attemptA = RunAttemptId.make("attempt:liveness-handoff:a");
        const attemptB = RunAttemptId.make("attempt:liveness-handoff:b");
        const detachedSessionId = ProviderSessionId.make("session:liveness-detached");
        const liveSessionId = ProviderSessionId.make("session:liveness-live");
        const liveSessions = yield* Ref.make<
          ReadonlyMap<ProviderSessionId, ProviderAdapterV2SessionRuntime>
        >(
          new Map([
            [
              liveSessionId,
              {
                driver,
                instanceId,
                providerSessionId: liveSessionId,
                providerSession: { status: "ready" },
              } as unknown as ProviderAdapterV2SessionRuntime,
            ],
          ]),
        );

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const makeRunEvent = (id: RunId, activeAttemptId: RunAttemptId, ordinal: number) => ({
            id: EventId.make(`e:lh:${id}`),
            type: "run.created" as const,
            threadId,
            runId: id,
            occurredAt: now,
            payload: {
              id,
              threadId,
              ordinal,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: ptId,
              userMessageId: MessageId.make(`msg:lh:${id}`),
              rootNodeId: NodeId.make(`node:lh:${id}`),
              activeAttemptId,
              status: "running" as const,
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
          const makePtEvent = (lastRunOrdinal: number) => ({
            id: EventId.make(`e:lh:pt:${lastRunOrdinal}`),
            type: "provider-thread.updated" as const,
            threadId,
            occurredAt: now,
            payload: {
              id: ptId,
              appThreadId: threadId,
              ownerNodeId: null,
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "active" as const,
              firstRunOrdinal: 1,
              lastRunOrdinal,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          });

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:lh:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now),
              },
              makeRunEvent(runA, attemptA, 1),
              makePtEvent(1),
            ],
          });

          assert.isTrue(
            yield* eventSink.writeProviderLiveness({
              threadId,
              ownerKey: `provider_thread:${ptId}`,
              source: "provider_thread",
              providerThreadId: ptId,
              providerTurnId: null,
              runId: runA,
              providerSessionId: detachedSessionId,
              pending: true,
              updatedAt: now,
              ownerGuard: {
                providerThreadId: ptId,
                runId: runA,
                activeAttemptId: attemptA,
                expectedLastRunOrdinal: 1,
                enforceProviderThreadOwner: true,
              },
            }),
          );

          yield* eventSink.write({
            events: [makeRunEvent(runB, attemptB, 2), makePtEvent(2)],
          });

          const frames = yield* Queue.unbounded<ThreadTasksFrameV1>();
          const subFiber = yield* tasks.subscribe({ owner, authority: ordinaryOperator }).pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.forkScoped,
          );
          const nextCut = Effect.gen(function* () {
            const cut: Array<ThreadTasksFrameV1> = [];
            for (;;) {
              const frame = yield* Queue.take(frames);
              cut.push(frame);
              if (frame.kind === "ready") break;
            }
            return cut;
          });
          const hintStatus = (cut: ReadonlyArray<ThreadTasksFrameV1>) => {
            for (const f of cut) {
              const entries = f.kind === "rows" ? f.entries : f.kind === "patch" ? f.upserts : [];
              for (const e of entries) {
                if (e.kind === "row" && e.row.kind === "background") return e.row.status;
              }
            }
            return undefined;
          };

          assert.strictEqual(hintStatus(yield* nextCut), "lastReported");

          const handoffChanged = yield* eventSink.writeProviderLiveness({
            threadId,
            ownerKey: `provider_thread:${ptId}`,
            source: "provider_thread",
            providerThreadId: ptId,
            providerTurnId: null,
            runId: runB,
            providerSessionId: liveSessionId,
            pending: true,
            updatedAt: now,
            ownerGuard: {
              providerThreadId: ptId,
              runId: runB,
              activeAttemptId: attemptB,
              expectedLastRunOrdinal: 2,
              enforceProviderThreadOwner: true,
            },
          });
          assert.isTrue(handoffChanged, "accepted ownership handoff must report a change");
          yield* TestClock.adjust("300 millis");
          assert.strictEqual(
            hintStatus(yield* nextCut),
            "running",
            "open stream must transition detached hint to running after ownership handoff",
          );
          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(makeHarness({ liveSessions })));
      }),
  );

  it.effect(
    "matches direct owner liveness for child owner-node rosters, >8 open items, rolled-back runs, and wakes parent on detach/idle transitions",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const parentId = ThreadId.make("thread:p28-parent");
        const childOwnerNodeId = ThreadId.make("thread:p28-child-owner-node");
        const childManyItemsId = ThreadId.make("thread:p28-child-many-items");
        const childRolledBackId = ThreadId.make("thread:p28-child-rolled-back");
        const childNodeId = NodeId.make("node:p28-child-owner");
        const childPtId = ProviderThreadId.make("pt:p28-child-owner-node");
        const callerSessionId = "session:p28-link";

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const parentOwner = { environmentId: envId, threadId: parentId };

          const makeDelegatedChildPayload = (cid: ThreadId) =>
            makeThread(cid, now, {
              title: cid,
              lineage: {
                parentThreadId: parentId,
                relationshipToParent: "subagent",
                rootThreadId: parentId,
              },
              delegatedFrom: {
                environmentId: envId,
                threadId: parentId,
                title: "Parent",
              },
              linkOrigin: {
                sessionId: callerSessionId,
                label: "Parent",
              },
            });

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:p28:parent"),
                type: "thread.created",
                threadId: parentId,
                occurredAt: now,
                payload: makeThread(parentId, now),
              },
              {
                id: EventId.make("e:p28:child1"),
                type: "thread.created",
                threadId: childOwnerNodeId,
                occurredAt: now,
                payload: makeDelegatedChildPayload(childOwnerNodeId),
              },
              {
                id: EventId.make("e:p28:child2"),
                type: "thread.created",
                threadId: childManyItemsId,
                occurredAt: now,
                payload: makeDelegatedChildPayload(childManyItemsId),
              },
              {
                id: EventId.make("e:p28:child3"),
                type: "thread.created",
                threadId: childRolledBackId,
                occurredAt: now,
                payload: makeDelegatedChildPayload(childRolledBackId),
              },
              // Parent has completed app_owned subagent records for all three children.
              ...[
                { subId: "sub:p28:1", cid: childOwnerNodeId },
                { subId: "sub:p28:2", cid: childManyItemsId },
                { subId: "sub:p28:3", cid: childRolledBackId },
              ].map(({ subId, cid }, idx) => ({
                id: EventId.make(`e:p28:sub:${idx}`),
                type: "subagent.updated" as const,
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: NodeId.make(subId),
                  threadId: parentId,
                  runId: null,
                  parentNodeId: NodeId.make("node:p28:root"),
                  origin: "app_owned" as const,
                  createdBy: "agent" as const,
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  childThreadId: cid,
                  nativeTaskRef: null,
                  prompt: "delegate",
                  title: `Finished ${idx}`,
                  model: null,
                  status: "completed" as const,
                  result: "done",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              })),
              // Child 1: Finished run, NO direct thread_id on provider_thread — ONLY ownerNodeId on child1!
              {
                id: EventId.make("e:p28:c1:node"),
                type: "node.updated",
                threadId: childOwnerNodeId,
                occurredAt: now,
                payload: {
                  id: childNodeId,
                  threadId: childOwnerNodeId,
                  runId: null,
                  parentNodeId: null,
                  rootNodeId: childNodeId,
                  kind: "subagent",
                  status: "completed",
                  countsForRun: false,
                  providerThreadId: childPtId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make("e:p28:c1:pt"),
                type: "provider-thread.updated",
                threadId: childOwnerNodeId,
                occurredAt: now,
                payload: {
                  id: childPtId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: null,
                  appThreadId: null,
                  ownerNodeId: childNodeId,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  status: "closed",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [
                    {
                      taskId: "bg-owner-node-1",
                      kind: "command",
                      command: "tail -f app.log",
                    },
                  ],
                  createdAt: now,
                  updatedAt: now,
                },
              },
              // Child 2: 10 open command items + 11th open link_request item (exceeds old sample of 8).
              ...Array.from({ length: 10 }, (_, idx) => ({
                id: EventId.make(`e:p28:c2:cmd:${idx}`),
                type: "turn-item.updated" as const,
                threadId: childManyItemsId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`item:p28:cmd:${idx}`),
                  type: "command_execution" as const,
                  status: "running" as const,
                  threadId: childManyItemsId,
                  runId: null,
                  nodeId: NodeId.make("node:p28:c2"),
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: idx + 1,
                  title: `cmd ${idx}`,
                  input: `echo ${idx}`,
                  output: "",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              })),
              {
                id: EventId.make("e:p28:c2:link"),
                type: "turn-item.updated",
                threadId: childManyItemsId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:p28:link:11"),
                  type: "link_request",
                  status: "waiting",
                  threadId: childManyItemsId,
                  runId: null,
                  nodeId: NodeId.make("node:p28:c2"),
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 11,
                  title: "Link remote machine",
                  reason: "Need remote access",
                  linkStatus: "pending",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              // Child 3: ONLY a rolled-back run carrying open delegatedCompletion (must be idle!).
              {
                id: EventId.make("e:p28:c3:run-rb"),
                type: "run.created",
                threadId: childRolledBackId,
                runId: RunId.make("run:p28:c3:rb"),
                occurredAt: now,
                payload: {
                  id: RunId.make("run:p28:c3:rb"),
                  threadId: childRolledBackId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("msg:p28:c3:rb"),
                  rootNodeId: NodeId.make("node:p28:c3:rb"),
                  activeAttemptId: null,
                  status: "rolled_back",
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: 1,
                    delivery: null,
                  },
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });

          // 1. Direct read of child 1 sees its owner-node detached background row.
          const directChild1 = yield* tasks.readSnapshot({
            owner: { environmentId: envId, threadId: childOwnerNodeId },
            authority: ordinaryOperator,
          });
          assert.isTrue(
            directChild1.rows.some((r) => r.kind === "background"),
            "direct read sees owner-node detached background work on child 1",
          );

          // 2. Peer-child read matches direct owner read on all three children!
          const { statuses: peerStatuses } = yield* projections.getDelegatedChildActiveStatus({
            parentEnvironmentId: envId,
            parentThreadId: parentId,
            callerSessionId,
            childThreadIds: [childOwnerNodeId, childManyItemsId, childRolledBackId],
          });
          assert.deepStrictEqual(
            peerStatuses.find((s) => s.threadId === childOwnerNodeId),
            {
              threadId: childOwnerNodeId,
              status: "active",
              activity: ["background"],
            },
            "peer child status must see owner-node detached roster on finished child 1",
          );
          const child2Status = peerStatuses.find((s) => s.threadId === childManyItemsId);
          assert.strictEqual(child2Status?.status, "active");
          assert.isTrue(
            child2Status?.status === "active" &&
              child2Status.activity.includes("background") &&
              child2Status.activity.includes("pendingRequest"),
            "peer child status must detect pendingRequest behind >8 command items",
          );
          assert.deepStrictEqual(
            peerStatuses.find((s) => s.threadId === childRolledBackId),
            { threadId: childRolledBackId, status: "idle" },
            "rolled-back run with open delegatedCompletion must report idle",
          );

          // 3. Parent Tasks stream sees child 1 & child 2 active (and NOT rolled-back child 3),
          //    and wakes on owner-node roster clear to remove child 1 ONLY when verified idle.
          const readyQueue = yield* Queue.unbounded<number>();
          const subFiber = yield* tasks
            .subscribe({ owner: parentOwner, authority: ordinaryOperator })
            .pipe(
              Stream.runForEach((frame) =>
                frame.kind === "ready" ? Queue.offer(readyQueue, frame.revision) : Effect.void,
              ),
              Effect.forkScoped,
            );
          assert.strictEqual(yield* Queue.take(readyQueue), 1);

          const parentBeforeClear = yield* tasks.readSnapshot({
            owner: parentOwner,
            authority: ordinaryOperator,
          });
          const activeChildIdsBefore = parentBeforeClear.rows
            .filter(
              (r): r is Extract<typeof r, { readonly kind: "child" }> =>
                r.kind === "child" && r.navigation?.kind === "thread",
            )
            .map((r) => (r.navigation?.kind === "thread" ? r.navigation.threadId : undefined));
          assert.isTrue(
            activeChildIdsBefore.includes(childOwnerNodeId),
            "parent Tasks view must keep child 1 active while owner-node roster exists",
          );
          assert.isTrue(
            activeChildIdsBefore.includes(childManyItemsId),
            "parent Tasks view must keep child 2 active",
          );
          assert.isFalse(
            activeChildIdsBefore.includes(childRolledBackId),
            "parent Tasks view must omit rolled-back idle child 3",
          );

          // Clear owner-node roster (even via a provider-thread.updated whose appThreadId is null):
          // parent must wake and clear child 1 once verified idle.
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:p28:c1:pt-clear"),
                type: "provider-thread.updated",
                threadId: childOwnerNodeId,
                occurredAt: now,
                payload: {
                  id: childPtId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: null,
                  appThreadId: null,
                  ownerNodeId: childNodeId,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  status: "closed",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [],
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          yield* TestClock.adjust("300 millis");
          assert.strictEqual(yield* Queue.take(readyQueue), 2);

          const parentAfterClear = yield* tasks.readSnapshot({
            owner: parentOwner,
            authority: ordinaryOperator,
          });
          assert.isFalse(
            parentAfterClear.rows.some(
              (r) =>
                r.kind === "child" &&
                r.navigation?.kind === "thread" &&
                r.navigation.threadId === childOwnerNodeId,
            ),
            "verified idle clears child 1 from parent Tasks view",
          );
          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(makeHarness()));
      }),
  );

  it.effect(
    "transitions a paused one-shot schedule to expired on an open stream when its runAt passes on a quiet thread",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:p31-paused-once");
        const taskId = ScheduledTaskId.make("task:p31-once");
        const owner = { environmentId: envId, threadId };
        const runAt = DateTime.addDuration(now, "10 seconds");

        const layerDb = Sqlite.layerMemory;
        const layerInfra = Layer.mergeAll(
          OrchestrationEventStore.layer,
          OrchestrationCommandReceipts.layer,
        ).pipe(Layer.provide(layerDb));
        const layerEventStore = EventStore.layerFromOrchestrationEventStore.pipe(
          Layer.provide(layerInfra),
        );
        const layerReceipts = CommandReceiptStore.layerFromApplicationReceipts.pipe(
          Layer.provide(layerInfra),
        );
        const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDb));
        const layerProjects = ProjectStore.layer.pipe(Layer.provide(layerDb));
        const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
        const layerPositions = TurnItemPositionStore.layer.pipe(Layer.provide(layerDb));
        const layerEventSink = EventSink.layerFromStores.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerDb,
              layerEventStore,
              layerProjection,
              layerProjects,
              layerReceipts,
              layerOutbox,
              layerPositions,
              ThreadViewers.layer,
            ),
          ),
        );
        const layerSessions = Layer.succeed(
          ProviderSessionManager.ProviderSessionManagerV2,
          ProviderSessionManager.ProviderSessionManagerV2.of({
            ...noExactWork,
            peekThreadToolsAttachment: () => Effect.undefined,
            readInstructionSessionContext: () => Effect.die("unused"),
            shutdown: Effect.void,
            open: () => Effect.die("unused"),
            get: () => Effect.succeedNone,
            peek: () => Effect.succeedNone,
            sessionChanges: Stream.empty,
            isLive: () => Effect.succeed(false),
            close: () => Effect.void,
            closeInstance: () => Effect.void,
            release: () => Effect.void,
            detach: () => Effect.void,
            otherWorkingThreads: () => Effect.succeed([]),
            releaseUnlessBusy: () => Effect.succeed(true),
            forgetLoadedProviderThread: () => Effect.void,
            subscribePromptSuggestion: () => Stream.empty,
          }),
        );
        const layerSchedules = ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerDb,
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: () =>
                  Effect.succeed({
                    projectId,
                    archivedAt: null,
                    deletedAt: null,
                  } as never),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              NodeCrypto.layer,
              Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
            ),
          ),
        );
        const layerTasks = ThreadTasksService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerDb,
              layerProjection,
              layerEventSink,
              layerOutbox,
              layerSessions,
              layerSchedules,
              NodeCrypto.layer,
            ),
          ),
        );
        const testLayer = Layer.mergeAll(layerEventSink, layerSchedules, layerTasks);

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const schedules = yield* ScheduledTaskService.ScheduledTaskService;
          const tasks = yield* ThreadTasksService.ThreadTasksService;

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:p31:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now),
              },
            ],
          });

          // Create a paused one-shot schedule 10 seconds in the future bound to this thread.
          yield* schedules.upsert({
            id: taskId,
            title: "One-shot reminder",
            prompt: "Remind me",
            enabled: false,
            schedule: { type: "once", runAt: DateTime.formatIso(runAt) },
            projectId,
            threadId,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          });

          const frames = yield* Queue.unbounded<ThreadTasksFrameV1>();
          const readyRevisions = yield* Queue.unbounded<number>();
          const subFiber = yield* tasks
            .subscribe({
              owner,
              authority: ordinaryOperator,
              actions: { enabled: Effect.succeed(true), changes: Stream.empty },
            })
            .pipe(
              Stream.runForEach((frame) =>
                Effect.gen(function* () {
                  yield* Queue.offer(frames, frame);
                  if (frame.kind === "ready") {
                    yield* Queue.offer(readyRevisions, frame.revision);
                  }
                }),
              ),
              Effect.forkScoped,
            );

          assert.strictEqual(yield* Queue.take(readyRevisions), 1);
          const rev1Frames = yield* Queue.clear(frames);
          const rev1ScheduleRow = rev1Frames
            .flatMap((f) => (f.kind === "rows" ? f.entries : []))
            .find((e) => e.kind === "row" && e.row.kind === "schedule");
          assert.isDefined(rev1ScheduleRow);
          assert.strictEqual(
            rev1ScheduleRow?.kind === "row" && rev1ScheduleRow.row.kind === "schedule"
              ? rev1ScheduleRow.row.status
              : undefined,
            "paused",
            "initial stream cut reports paused before runAt",
          );
          assert(rev1ScheduleRow?.kind === "row" && rev1ScheduleRow.row.control.kind === "row");
          assert.strictEqual(rev1ScheduleRow.row.control.action, "resumeSchedule");
          assert.deepEqual(rev1ScheduleRow.row.control.locator, {
            kind: "schedule",
            scheduleId: taskId,
          });
          assert.isUndefined(rev1Frames.find((frame) => frame.kind === "ready")?.stopAll);

          // Advance TestClock past runAt + pacing floor with ZERO incoming writes on this quiet thread.
          yield* TestClock.adjust("10 seconds");
          yield* TestClock.adjust("300 millis");
          assert.strictEqual(yield* Queue.take(readyRevisions), 2);
          const rev2Frames = yield* Queue.clear(frames);
          const rev2ScheduleRow = rev2Frames
            .flatMap((f) => (f.kind === "patch" ? f.upserts : f.kind === "rows" ? f.entries : []))
            .find((e) => e.kind === "row" && e.row.kind === "schedule");
          assert.isDefined(
            rev2ScheduleRow,
            "quiet stream must automatically emit expired schedule patch when runAt passes",
          );
          assert.strictEqual(
            rev2ScheduleRow?.kind === "row" && rev2ScheduleRow.row.kind === "schedule"
              ? rev2ScheduleRow.row.status
              : undefined,
            "expired",
          );
          assert.deepStrictEqual(
            rev2ScheduleRow?.kind === "row" && rev2ScheduleRow.row.kind === "schedule"
              ? rev2ScheduleRow.row.control
              : undefined,
            { kind: "readOnly", reason: "schedule_expired" },
          );

          // One-shot timer must not keep polling after expiration.
          yield* TestClock.adjust("60 seconds");
          assert.lengthOf(yield* Queue.clear(frames), 0);

          yield* Fiber.interrupt(subFiber);
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("performs a single local active-work cut when syncing remote peer observers", () =>
    Effect.gen(function* () {
      const peerEnv = EnvironmentId.make("env:single-cut-peer");
      const remoteChildId = ThreadId.make("thread:single-cut-remote-child");
      const singleCutThread = ThreadId.make("thread:single-cut-owner");
      const singleCutOwner = { environmentId: envId, threadId: singleCutThread };
      let activeWorkReads = 0;

      yield* Effect.gen(function* () {
        const baseStore = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("e:single-cut:thread"),
              type: "thread.created",
              threadId: singleCutThread,
              occurredAt: now,
              payload: makeThread(singleCutThread, now),
            },
            {
              id: EventId.make("e:single-cut:sub"),
              type: "subagent.updated",
              threadId: singleCutThread,
              occurredAt: now,
              payload: {
                id: NodeId.make("sub:single-cut:remote"),
                threadId: singleCutThread,
                runId: null,
                parentNodeId: NodeId.make("node:single-cut:root"),
                childThreadId: null,
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: instanceId,
                providerThreadId: null,
                nativeTaskRef: null,
                title: "Remote child",
                prompt: "do remote work",
                model: null,
                status: "running",
                result: null,
                remoteChild: {
                  environmentId: peerEnv,
                  threadId: remoteChildId,
                  label: "Peer Box",
                  title: "Remote child",
                  stoppedThere: false,
                },
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });

        const countedStore = ProjectionStore.ProjectionStoreV2.of({
          ...baseStore,
          getThreadActiveWork: (tid, opts) =>
            Effect.sync(() => {
              if (tid === singleCutThread) activeWorkReads += 1;
            }).pipe(Effect.andThen(baseStore.getThreadActiveWork(tid, opts))),
        });
        const localTasksCtx = yield* Layer.build(
          Layer.fresh(ThreadTasksService.layer).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ProjectionStore.ProjectionStoreV2, countedStore),
                Layer.succeed(EventSink.EventSinkV2, sink),
                Layer.succeed(EffectOutbox.EffectOutboxV2, yield* EffectOutbox.EffectOutboxV2),
                Layer.succeed(
                  ProviderSessionManager.ProviderSessionManagerV2,
                  yield* ProviderSessionManager.ProviderSessionManagerV2,
                ),
                Layer.succeed(
                  ScheduledTaskService.ScheduledTaskService,
                  yield* ScheduledTaskService.ScheduledTaskService,
                ),
                NodeCrypto.layer,
                Layer.succeed(ThreadTasksService.ThreadTasksRemoteChildObserver, {
                  observeBatch: () => Stream.never,
                }),
              ),
            ),
          ),
        );
        const localTasks = Context.get(localTasksCtx, ThreadTasksService.ThreadTasksService);
        const frames = yield* Queue.unbounded<ThreadTasksFrameV1>();
        const fiber = yield* localTasks
          .subscribe({ owner: singleCutOwner, authority: ordinaryOperator })
          .pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.forkScoped,
          );
        for (;;) {
          const frame = yield* Queue.take(frames);
          if (frame.kind === "ready") break;
        }
        assert.strictEqual(
          activeWorkReads,
          1,
          "initial cut with remote peer observer sync must execute only ONE local active-work cut",
        );
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(makeHarness()));
    }),
  );

  it.effect(
    "tracks remote peer availability per batch so a verified idle batch clears while another batch is incomplete",
    () =>
      Effect.gen(function* () {
        const peerEnv = EnvironmentId.make("env:per-batch-peer");
        const ownerThread = ThreadId.make("thread:per-batch-owner");
        const owner = { environmentId: envId, threadId: ownerThread };
        const childIds = Array.from({ length: 130 }, (_, i) =>
          ThreadId.make(`thread:per-batch-child:${String(i).padStart(3, "0")}`),
        );
        let batchCalls = 0;

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:per-batch:thread"),
                type: "thread.created",
                threadId: ownerThread,
                occurredAt: now,
                payload: makeThread(ownerThread, now),
              },
              ...childIds.map((cid, i) => ({
                id: EventId.make(`e:per-batch:sub:${i}`),
                type: "subagent.updated" as const,
                threadId: ownerThread,
                occurredAt: now,
                payload: {
                  id: NodeId.make(`sub:per-batch:${i}`),
                  threadId: ownerThread,
                  runId: null,
                  parentNodeId: NodeId.make("node:per-batch:root"),
                  childThreadId: null,
                  origin: "app_owned" as const,
                  createdBy: "agent" as const,
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  nativeTaskRef: null,
                  title: `Child ${i}`,
                  prompt: "done",
                  model: null,
                  status: "completed" as const,
                  result: "ok",
                  remoteChild: {
                    environmentId: peerEnv,
                    threadId: cid,
                    label: "Peer Box",
                    title: `Child ${i}`,
                    stoppedThere: true,
                  },
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              })),
            ],
          });

          const frames = yield* Queue.unbounded<ThreadTasksFrameV1>();
          const fiber = yield* tasks.subscribe({ owner, authority: ordinaryOperator }).pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.forkScoped,
          );
          const nextCut = Effect.gen(function* () {
            const cut: Array<ThreadTasksFrameV1> = [];
            for (;;) {
              const frame = yield* Queue.take(frames);
              cut.push(frame);
              if (frame.kind === "ready") break;
            }
            return cut;
          });

          // Batch 1 (128 children) immediately completes as idle while batch 2 (2 children) is incomplete.
          // Per-batch availability must clear batch 1's 128 verified-idle children and keep only batch 2's 2 unknown rows,
          // while the peer source displays aggregated availability "incomplete".
          const initialCut = yield* nextCut;
          assert.strictEqual(batchCalls, 2);
          const initialEntries = initialCut.flatMap((f) => (f.kind === "rows" ? f.entries : []));
          const childRows = initialEntries.filter(
            (e) => e.kind === "row" && e.row.kind === "child",
          );
          assert.strictEqual(
            childRows.length,
            2,
            "batch 1's 128 verified-idle children must clear even while batch 2 is incomplete",
          );
          const peerSource = initialEntries.find(
            (e) => e.kind === "source" && e.source.kind === "peer",
          );
          assert.isDefined(peerSource);
          if (peerSource !== undefined && peerSource.kind === "source") {
            assert.strictEqual(peerSource.source.availability, "incomplete");
          }

          yield* Fiber.interrupt(fiber);
        }).pipe(
          Effect.provide(
            makeHarness({
              remoteChildObserver: Layer.succeed(
                ThreadTasksService.ThreadTasksRemoteChildObserver,
                {
                  observeBatch: ({ childThreadIds }) => {
                    batchCalls += 1;
                    if (childThreadIds.length === 128) {
                      return Stream.make({
                        availability: "complete" as const,
                        label: "Peer Box",
                        statuses: new Map(
                          childThreadIds.map((id) => [
                            id,
                            { threadId: id, status: "idle" as const },
                          ]),
                        ),
                      }).pipe(Stream.concat(Stream.never));
                    }
                    return Stream.make({
                      availability: "incomplete" as const,
                      label: "Peer Box",
                    }).pipe(Stream.concat(Stream.never));
                  },
                },
              ),
            }),
          ),
        );
      }),
  );

  it.effect(
    "keeps direct read, local child, peer child status, and open streams in parity for referenced provider owners",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const now = yield* DateTime.now;

          const parentId = ThreadId.make("thread:ref-parity-parent");
          const childId = ThreadId.make("thread:ref-parity-child");
          const reportingThreadId = ThreadId.make("thread:ref-parity-reporting");
          const runId = RunId.make("run:ref-parity-open-cohort");
          const ptId = ProviderThreadId.make("pt:ref-parity-owner");
          const callerSessionId = "fixture-session-ref-parity";

          const makeRosterEvent = (
            id: string,
            pendingBackgroundTasks: ReadonlyArray<{
              readonly taskId: string;
              readonly kind: "command";
              readonly description: string;
            }>,
          ) => ({
            id: EventId.make(id),
            type: "provider-thread.updated" as const,
            threadId: reportingThreadId,
            occurredAt: now,
            payload: {
              id: ptId,
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: reportingThreadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "closed" as const,
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              pendingBackgroundTasks,
            },
          });

          const childRun = {
            id: EventId.make("e:rp:child-run"),
            type: "run.created" as const,
            threadId: childId,
            runId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId: childId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: ptId,
              userMessageId: MessageId.make("msg:rp:1"),
              rootNodeId: NodeId.make("node:rp:1"),
              activeAttemptId: null,
              status: "completed" as const,
              delegatedCompletion: {
                disposition: "open" as const,
                nextGeneration: 1,
                delivery: null,
              },
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          };

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:rp:parent"),
                type: "thread.created",
                threadId: parentId,
                occurredAt: now,
                payload: makeThread(parentId, now),
              },
              {
                id: EventId.make("e:rp:reporting"),
                type: "thread.created",
                threadId: reportingThreadId,
                occurredAt: now,
                payload: makeThread(reportingThreadId, now),
              },
              {
                id: EventId.make("e:rp:child"),
                type: "thread.created",
                threadId: childId,
                occurredAt: now,
                payload: {
                  ...makeThread(childId, now),
                  delegatedFrom: {
                    environmentId: envId,
                    threadId: parentId,
                    title: "Parent",
                  },
                  linkOrigin: { sessionId: callerSessionId, label: "Parent" },
                },
              },
              makeRosterEvent("e:rp:roster:initial", [
                {
                  taskId: "roster:reference",
                  kind: "command",
                  description: "initial roster title",
                },
              ]),
              childRun,
              {
                id: EventId.make("e:rp:subagent"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("sub:rp:1"),
                  threadId: parentId,
                  parentNodeId: NodeId.make("node:rp:parent"),
                  runId: null,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  nativeTaskRef: null,
                  childThreadId: childId,
                  title: "Referenced child",
                  prompt: "done",
                  model: null,
                  status: "completed",
                  result: "ok",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });

          // 1. Direct read on child sees the referenced closed provider thread's roster.
          const directFirst = yield* tasks.readSnapshot({
            owner: { environmentId: envId, threadId: childId },
            authority: ordinaryOperator,
          });
          const bgRow = directFirst.rows.find((row) => row.kind === "background");
          assert.strictEqual(bgRow?.title, "initial roster title");

          // 2. Peer child-status read MUST include BOTH "background" and "completionWake",
          //    and expose the referenced providerThreadId so peer SSE streams watch it too.
          const peerCut = yield* projections.getDelegatedChildActiveStatus({
            parentEnvironmentId: envId,
            parentThreadId: parentId,
            callerSessionId,
            childThreadIds: [childId],
          });
          const peerEntry = peerCut.statuses[0];
          assert.strictEqual(peerEntry?.status, "active");
          assert.isTrue(
            peerEntry?.status === "active" &&
              peerEntry.activity.includes("background") &&
              peerEntry.activity.includes("completionWake"),
            `expected peer child status to include both background and completionWake, got ${JSON.stringify(peerEntry)}`,
          );
          assert.isTrue(
            peerCut.referencedProviderThreadIds.includes(ptId),
            "peer child-status cut must expose referenced providerThreadId for stream interest",
          );

          // 3. Direct Tasks stream on childId MUST wake when provider-thread.updated commits under reportingThreadId.
          const childFrames = yield* Queue.unbounded<ThreadTasksFrameV1>();
          const childFiber = yield* tasks
            .subscribe({
              owner: { environmentId: envId, threadId: childId },
              authority: ordinaryOperator,
            })
            .pipe(
              Stream.runForEach((frame) => Queue.offer(childFrames, frame)),
              Effect.forkScoped,
            );
          const takeCut = (q: Queue.Queue<ThreadTasksFrameV1>) =>
            Effect.gen(function* () {
              const cut: Array<ThreadTasksFrameV1> = [];
              for (;;) {
                const frame = yield* Queue.take(q);
                cut.push(frame);
                if (frame.kind === "ready") break;
              }
              return cut;
            });

          yield* takeCut(childFrames);
          yield* eventSink.write({
            events: [
              makeRosterEvent("e:rp:roster:renamed", [
                {
                  taskId: "roster:reference",
                  kind: "command",
                  description: "changed roster title",
                },
              ]),
            ],
          });
          yield* TestClock.adjust("500 millis");
          const childUpdated = yield* takeCut(childFrames);
          const updatedBg = childUpdated
            .flatMap((f) => (f.kind === "patch" ? f.upserts : f.kind === "rows" ? f.entries : []))
            .find((e) => e.kind === "row" && e.row.kind === "background");
          assert.isDefined(updatedBg);
          if (updatedBg?.kind === "row") {
            assert.strictEqual(updatedBg.row.title, "changed roster title");
          }
          yield* Fiber.interrupt(childFiber);

          const request = {
            id: EventId.make("e:rp:open-link"),
            type: "turn-item.updated" as const,
            threadId: childId,
            runId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:rp:open-link"),
              type: "link_request" as const,
              status: "pending" as const,
              threadId: childId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              title: "Link request",
              reason: "Fixture",
              linkStatus: "pending" as const,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          };
          yield* eventSink.write({
            events: [
              {
                ...childRun,
                type: "run.updated",
                id: EventId.make("e:rp:close-cohort"),
                payload: {
                  ...childRun.payload,
                  delegatedCompletion: {
                    disposition: "disposed",
                    nextGeneration: 1,
                    delivery: null,
                  },
                },
              },
              request,
            ],
          });
          const readReferences = Effect.gen(function* () {
            const peer = yield* projections.getDelegatedChildActiveStatus({
              parentEnvironmentId: envId,
              parentThreadId: parentId,
              callerSessionId,
              childThreadIds: [childId],
            });
            const direct = yield* projections.getThreadActiveWork(childId);
            const parent = yield* projections.getThreadActiveWork(parentId);
            return {
              peer: peer.statuses[0],
              peerReferences: peer.referencedProviderThreadIds,
              directReferences: direct.referencedProviderThreadIds,
              roster: direct.providerThreads.find((owner) => owner.id === ptId)
                ?.pendingBackgroundTasks?.[0]?.taskId,
              parentActivity: parent.localChildren.get(childId)?.activity,
            };
          });
          const retainedRunReferences = yield* readReferences;
          yield* eventSink.write({
            events: [
              {
                ...request,
                id: EventId.make("e:rp:closed-link"),
                payload: { ...request.payload, status: "completed", completedAt: now },
              },
              {
                id: EventId.make("e:rp:native-delivery"),
                type: "subagent.updated",
                threadId: childId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("sub:rp:native-delivery"),
                  threadId: childId,
                  runId: null,
                  parentNodeId: NodeId.make("node:rp:1"),
                  origin: "provider_native",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: ptId,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Fixture",
                  title: "Native delivery",
                  model: null,
                  status: "completed",
                  result: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  completionDelivery: { state: "pending", observedByRunId: null },
                },
              },
            ],
          });
          const nativeDeliveryReferences = yield* readReferences;
          for (const [actual, activity] of [
            [retainedRunReferences, ["background", "pendingRequest"]],
            [nativeDeliveryReferences, ["background", "completionWake"]],
          ] as const) {
            assert.deepEqual(actual, {
              peer: { threadId: childId, status: "active", activity },
              peerReferences: [ptId],
              directReferences: [ptId],
              roster: "roster:reference",
              parentActivity: activity,
            });
          }

          // 4. Open Tasks stream on PARENT must wake when a local child's referenced provider owner
          //    (owned by reportingThreadId via child's owner node) clears its roster without any write
          //    to parentId or childId.
          const childOwnerNodeId = NodeId.make("node:rp:child-owner");
          const ptOwnerNode = ProviderThreadId.make("pt:rp:child-owner-node");
          const parentChildId = ThreadId.make("thread:ref-parity-parent-child");
          const makeOwnerNodeRosterEvent = (
            id: string,
            pendingBackgroundTasks: ReadonlyArray<{
              readonly taskId: string;
              readonly kind: "command";
              readonly description: string;
            }>,
          ) => ({
            id: EventId.make(id),
            type: "provider-thread.updated" as const,
            threadId: reportingThreadId,
            occurredAt: now,
            payload: {
              id: ptOwnerNode,
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: reportingThreadId,
              ownerNodeId: childOwnerNodeId,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "closed" as const,
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              pendingBackgroundTasks,
            },
          });
          const ownerNode = {
            id: EventId.make("e:rp:parent-child-node"),
            type: "node.updated" as const,
            threadId: parentChildId,
            occurredAt: now,
            payload: {
              id: childOwnerNodeId,
              threadId: parentChildId,
              runId: null,
              parentNodeId: null,
              rootNodeId: childOwnerNodeId,
              kind: "subagent" as const,
              status: "completed" as const,
              countsForRun: false,
              providerThreadId: ptOwnerNode,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: now,
            },
          };
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:rp:parent-child"),
                type: "thread.created",
                threadId: parentChildId,
                occurredAt: now,
                payload: {
                  ...makeThread(parentChildId, now),
                  delegatedFrom: { environmentId: envId, threadId: parentId, title: "Parent" },
                  linkOrigin: { sessionId: callerSessionId, label: "Parent" },
                },
              },
              makeOwnerNodeRosterEvent("e:rp:owner-node-roster:initially-empty", []),
              {
                id: EventId.make("e:rp:subagent-parent-child"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("sub:rp:2"),
                  threadId: parentId,
                  parentNodeId: NodeId.make("node:rp:parent"),
                  runId: null,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  nativeTaskRef: null,
                  childThreadId: parentChildId,
                  title: "Owner-node child",
                  prompt: "done",
                  model: null,
                  status: "completed",
                  result: "ok",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });

          const parentFrames = yield* Queue.unbounded<ThreadTasksFrameV1>();
          const parentFiber = yield* tasks
            .subscribe({
              owner: { environmentId: envId, threadId: parentId },
              authority: ordinaryOperator,
            })
            .pipe(
              Stream.runForEach((frame) => Queue.offer(parentFrames, frame)),
              Effect.forkScoped,
            );
          const route = yield* HttpRouter.toHttpEffect(
            LinkThreadHttp.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(ThreadTasksService.ThreadTasksService, tasks),
                  Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
                  Layer.succeed(EventSink.EventSinkV2, eventSink),
                  Layer.succeed(ServerEnvironment.ServerEnvironment, {
                    getEnvironmentId: Effect.succeed(envId),
                    getDescriptor: Effect.die("unused"),
                  }),
                ),
              ),
            ),
          );
          const response = yield* route.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request(`http://127.0.0.1${PEER_LINK_THREAD_CHILD_STATUS_V1_ROUTE}`, {
                  method: "POST",
                  body: JSON.stringify({
                    version: 1,
                    parentEnvironmentId: envId,
                    parentThreadId: parentId,
                    childThreadIds: [parentChildId],
                  }),
                }),
              ),
            ),
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                  authenticateMcpClient: () =>
                    Effect.succeed({
                      sessionId: AuthSessionId.make(callerSessionId),
                      label: "Parent",
                      access: "read-only",
                      peerLink: true,
                      mayShareDevices: false,
                    }),
                }),
                Layer.mock(ThreadManagement.ThreadManagementService)({}),
                Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
                ServerSettings.layerTest({ linkedEnvironmentsEnabled: true }),
                NodeCrypto.layer,
              ),
            ),
          );
          assert.strictEqual(response.status, 200);
          if (response.body._tag !== "Stream")
            return yield* Effect.die("Expected child-status SSE");
          const decodeStatus = Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.toCodecJson(PeerThreadChildStatusFrameV1)),
          );
          const httpStatuses = yield* Queue.unbounded<PeerThreadChildStatusV1>();
          yield* response.body.stream.pipe(
            Stream.decodeText,
            Stream.pipeThroughChannel(Sse.decode()),
            Stream.mapEffect((event) => decodeStatus(event.data)),
            Stream.runForEach((frame) =>
              frame.kind === "rows" ? Queue.offerAll(httpStatuses, frame.children) : Effect.void,
            ),
            Effect.forkScoped,
          );
          const activeStatus: PeerThreadChildStatusV1 = {
            threadId: parentChildId,
            status: "active",
            activity: ["background"],
          };
          const idleStatus: PeerThreadChildStatusV1 = { threadId: parentChildId, status: "idle" };
          assert.deepEqual(yield* Queue.take(httpStatuses), idleStatus);

          const isChild = (entry: {
            readonly kind: string;
            readonly row?: (typeof directFirst.rows)[number];
          }) =>
            entry.kind === "row" &&
            entry.row?.kind === "child" &&
            entry.row.navigation?.kind === "thread" &&
            entry.row.navigation.threadId === parentChildId;
          const parentInitial = yield* takeCut(parentFrames);
          assert.isFalse(parentInitial.some((f) => f.kind === "rows" && f.entries.some(isChild)));

          // Write the roster while its owner node is missing, then insert the node.
          const liveRoster = [
            { taskId: "roster:on", kind: "command" as const, description: "active child roster" },
          ];
          yield* eventSink.write({
            events: [makeOwnerNodeRosterEvent("e:rp:owner-node-roster:on", liveRoster)],
          });
          yield* eventSink.write({ events: [ownerNode] });
          yield* TestClock.adjust("500 millis");
          const appeared = (yield* Queue.clear(parentFrames))
            .flatMap((f) => (f.kind === "patch" ? f.upserts : []))
            .find(isChild);
          assert.isDefined(appeared, "inserting the owner node must wake the mounted parent");
          assert.deepEqual(yield* Queue.clear(httpStatuses), [activeStatus]);
          const parentChildRowKey = appeared?.kind === "row" ? appeared.row.key : "";

          // Clear and reopen under the reporting thread after the provider ID drops out of interest.
          yield* eventSink.write({
            events: [makeOwnerNodeRosterEvent("e:rp:owner-node-roster:off", [])],
          });
          yield* TestClock.adjust("500 millis");
          assert.isTrue(
            (yield* Queue.clear(parentFrames)).some(
              (f) =>
                f.kind === "patch" &&
                f.removes.some((r) => r.kind === "row" && r.key === parentChildRowKey),
            ),
            "clearing the roster must remove the child",
          );
          assert.deepEqual(yield* Queue.clear(httpStatuses), [idleStatus]);

          yield* eventSink.write({
            events: [makeOwnerNodeRosterEvent("e:rp:owner-node-roster:back", liveRoster)],
          });
          const fresh = yield* tasks.readSnapshot({
            owner: { environmentId: envId, threadId: parentId },
            authority: ordinaryOperator,
          });
          assert.isTrue(fresh.rows.some((row) => isChild({ kind: "row", row })));
          yield* TestClock.adjust("500 millis");
          assert.isTrue(
            (yield* Queue.clear(parentFrames)).some(
              (f) => f.kind === "patch" && f.upserts.some(isChild),
            ),
            "reopening the roster under the reporting thread must wake the mounted parent",
          );
          assert.deepEqual(yield* Queue.clear(httpStatuses), [activeStatus]);

          const reportingReader = yield* eventSink.openTasksInvalidationReader({
            threadIds: [reportingThreadId],
          });
          yield* eventSink.write({
            events: [
              {
                ...ownerNode,
                id: EventId.make("e:rp:owner-node:moved"),
                threadId: reportingThreadId,
                payload: { ...ownerNode.payload, threadId: reportingThreadId },
              },
            ],
          });
          assert.isTrue(yield* reportingReader.clearDirty, "the new node owner must be notified");
          yield* TestClock.adjust("500 millis");
          assert.isTrue(
            (yield* Queue.clear(parentFrames)).some(
              (f) =>
                f.kind === "patch" &&
                f.removes.some((r) => r.kind === "row" && r.key === parentChildRowKey),
            ),
            "moving the owner node must wake its previous owner",
          );
          assert.deepEqual(yield* Queue.clear(httpStatuses), [idleStatus]);

          const freshOwnerNodeId = NodeId.make("node:rp:fresh-owner");
          yield* eventSink.write({
            events: [
              {
                ...ownerNode,
                id: EventId.make("e:rp:fresh-owner-node"),
                payload: {
                  ...ownerNode.payload,
                  id: freshOwnerNodeId,
                  rootNodeId: freshOwnerNodeId,
                },
              },
            ],
          });
          yield* TestClock.adjust("500 millis");
          assert.deepEqual(yield* Queue.clear(httpStatuses), []);
          const firstRoster = makeOwnerNodeRosterEvent("e:rp:first-roster", liveRoster);
          yield* eventSink.write({
            events: [
              {
                ...firstRoster,
                payload: {
                  ...firstRoster.payload,
                  id: ProviderThreadId.make("pt:rp:first-roster"),
                  ownerNodeId: freshOwnerNodeId,
                },
              },
            ],
          });
          yield* TestClock.adjust("500 millis");
          assert.deepEqual(yield* Queue.clear(httpStatuses), [activeStatus]);
          assert.isTrue(
            (yield* Queue.clear(parentFrames)).some(
              (frame) => frame.kind === "patch" && frame.upserts.some(isChild),
            ),
            "the first provider write for a new owner must wake the mounted parent",
          );

          yield* Fiber.interrupt(parentFiber);
        }).pipe(Effect.provide(makeHarness())),
      ),
  );

  it.effect(
    "publishes queue proofs only to authorized readers and redacts Team Host queue previews",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const tasks = yield* ThreadTasksService.ThreadTasksService;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:th-queue-preview");
        const msgId = MessageId.make("msg:th-queue-1");
        const runId = RunId.make("run:th-queue-1");

        const longClaims = Buffer.from(
          JSON.stringify({
            version: 1,
            kind: "project-favicon",
            workspaceRoot: `/synthetic/example/workspace/${"p".repeat(240)}`,
            relativePath: "favicon.ico",
            expiresAt: 0,
          }),
        ).toString("base64url");
        const fullUrl = `/api/assets/${longClaims}.synthetic-signature/favicon.ico`;
        const claimPrefix = longClaims.slice(0, 20);

        yield* eventSink.write({
          events: [
            {
              id: EventId.make("e:thq:thread"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: makeThread(threadId, now),
            },
            {
              id: EventId.make("e:thq:msg"),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: msgId,
                threadId,
                runId: null,
                nodeId: null,
                role: "user",
                text: fullUrl,
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "web",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("e:thq:run"),
              type: "run.created",
              threadId,
              runId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: msgId,
                rootNodeId: NodeId.make("node:thq:1"),
                activeAttemptId: null,
                status: "queued",
                queuePosition: 1,
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });

        const enabled = { enabled: Effect.succeed(true), changes: Stream.empty };
        const disabled = { enabled: Effect.succeed(false), changes: Stream.empty };
        for (const [authority, canStop] of [
          [ordinaryOperator, true],
          [teamHostOperator, true],
          [{ ...teamHostViewer, scopes: ordinaryOperator.scopes }, false],
          [ordinaryReader, false],
          [{ ...linkedReader, scopes: ordinaryOperator.scopes }, false],
        ] as const) {
          const snap = yield* tasks.readSnapshot({
            owner: { environmentId: envId, threadId },
            authority,
            actions: enabled,
          });
          const queueRow = snap.rows.find((row) => row.kind === "queue");
          assert(queueRow);
          assert.strictEqual(queueRow.control.kind, canStop ? "row" : "readOnly");
          if (canStop) {
            assert(queueRow.control.kind === "row");
            assert.strictEqual(queueRow.control.action, "removeQueued");
            assert.deepEqual(queueRow.control.locator, { kind: "run", runId });
            assert.deepEqual(snap.stopAll?.targets, [{ kind: "queue", count: 1 }]);
            assert.strictEqual(snap.stopAll?.queuePolicy, "hold");
            assert.strictEqual(snap.stopAll?.excludedCount, 0);
          } else {
            assert.isUndefined(snap.stopAll);
          }
          if (authority.audience === "viewer" || authority.audience === "trusted-operator") {
            assert.strictEqual(queueRow.title, "/api/assets/redacted");
            assert.isFalse(
              queueRow.title?.includes(claimPrefix) ?? false,
              `${authority.audience} queue preview must not leak truncated capability claims`,
            );
          }
          const off = yield* tasks.readSnapshot({
            owner: { environmentId: envId, threadId },
            authority,
            actions: disabled,
          });
          assert.strictEqual(off.rows[0]?.control.kind, "readOnly");
          assert.isUndefined(off.stopAll);
        }

        const work = yield* tasks.readLocal({
          owner: { environmentId: envId, threadId },
          authority: ordinaryOperator,
        });
        const sourceKey = work.rows[0]!.key;
        for (const incomplete of [
          { ...work, ownerAvailability: "incomplete" as const },
          {
            ...work,
            rows: work.rows.map((row) => ({ ...row, sourceKey })),
            sources: [
              { key: sourceKey, kind: "provider" as const, availability: "incomplete" as const },
            ],
          },
        ]) {
          const controls = planThreadTaskControls({
            work: incomplete,
            authority: ordinaryOperator,
            policy: DEFAULT_THREAD_TASKS_POLICY,
            includeStopAll: true,
          });
          assert.strictEqual(controls.selections.size, 0);
          assert.isUndefined(controls.stopAll);
        }
        const policy = {
          stopAllQueuePolicy: "clear",
          allowTrustedOperatorTasksStopAll: false,
        } as const;
        const controls = planThreadTaskControls({
          work,
          authority: teamHostOperator,
          policy,
          includeStopAll: true,
        });
        assert.strictEqual(controls.selections.size, 1);
        assert.isUndefined(controls.stopAll);
      }).pipe(Effect.provide(makeHarness())),
  );
});
