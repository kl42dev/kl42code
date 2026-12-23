import { noExactWork } from "./testkit/ProviderSessionManagerFixtures.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  THREAD_TASKS_MAX_FRAME_BYTES,
  THREAD_TASKS_MAX_ROW_BYTES,
  ThreadId,
  ThreadTasksFrameV1,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type ThreadTasksFrameV1 as ThreadTasksFrameV1Type,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { encodedFrameBytes, threadTasksPacingDelayMs } from "./ThreadTasksFraming.ts";
import * as ThreadTasksService from "./ThreadTasksService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const envId = EnvironmentId.make("env:wire-test");
const projectId = ProjectId.make("project:wire-test");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = { instanceId, model: "gpt-5.4" };
const authority: ThreadTasksService.ThreadTasksAuthority = {
  audience: "ordinary",
  sessionId: AuthSessionId.make("session:wire"),
  principal: "user:wire",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};

const encodeFrameJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(ThreadTasksFrameV1)),
);
const decodeFrameJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(ThreadTasksFrameV1)),
);

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Wire test thread",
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
  };
}

function makeWireLayer(options?: {
  readonly dbPath?: string;
  readonly gatePublication?: (events: ReadonlyArray<unknown>) => Effect.Effect<void>;
  readonly onActiveWorkRead?: (threadId: ThreadId) => void;
  readonly afterActiveWorkRead?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly scheduleThreadChanges?: Stream.Stream<ThreadId | "*">;
}) {
  const layerDb =
    options?.dbPath === undefined
      ? Sqlite.layerMemory
      : Sqlite.layerFromPath(options.dbPath).pipe(Layer.provide(NodeServices.layer));
  const layerInfra = Layer.mergeAll(
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
  ).pipe(Layer.provide(layerDb));
  const baseEventStore = EventStore.layerFromOrchestrationEventStore.pipe(
    Layer.provide(layerInfra),
  );
  const layerEventStore =
    options?.gatePublication === undefined
      ? baseEventStore
      : Layer.effect(
          EventStore.EventStoreV2,
          Effect.map(EventStore.EventStoreV2, (store) =>
            EventStore.EventStoreV2.of({
              ...store,
              publishCommitted: (events) =>
                options.gatePublication!(events).pipe(
                  Effect.andThen(store.publishCommitted(events)),
                ),
            }),
          ),
        ).pipe(Layer.provide(baseEventStore));
  const layerReceipts = CommandReceiptStore.layerFromApplicationReceipts.pipe(
    Layer.provide(layerInfra),
  );
  const baseProjection = ProjectionStore.layer.pipe(Layer.provide(layerDb));
  const layerProjection =
    options?.onActiveWorkRead === undefined && options?.afterActiveWorkRead === undefined
      ? baseProjection
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
            ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getThreadActiveWork: (threadId, opts) =>
                Effect.sync(() => {
                  options.onActiveWorkRead?.(threadId);
                }).pipe(
                  Effect.andThen(store.getThreadActiveWork(threadId, opts)),
                  Effect.tap(() => options.afterActiveWorkRead?.(threadId) ?? Effect.void),
                ),
            }),
          ),
        ).pipe(Layer.provide(baseProjection));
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
  const layerSchedules = Layer.succeed(
    ScheduledTaskService.ScheduledTaskService,
    ScheduledTaskService.ScheduledTaskService.of({
      list: () => Effect.succeed({ tasks: [] }),
      subscribeList: () => Stream.empty,
      listForThread: () => Effect.succeed([]),
      watchThreadChanges: (threadId) =>
        (options?.scheduleThreadChanges ?? Stream.empty).pipe(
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
      ),
    ),
  );
  return Layer.mergeAll(layerDb, layerProjection, layerEventSink, layerOutbox, layerTasks);
}

describe("ThreadTasksWire", () => {
  it.effect(
    "delivers an idle open in two small frames and 110+ rows across <= 12 KiB chunks with zero clock advance",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const idleThreadId = ThreadId.make("thread:wire-idle");
        const heavyThreadId = ThreadId.make("thread:wire-110");

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:idle:thread"),
                type: "thread.created",
                threadId: idleThreadId,
                occurredAt: now,
                payload: makeThread(idleThreadId, now),
              },
              {
                id: EventId.make("e:heavy:thread"),
                type: "thread.created",
                threadId: heavyThreadId,
                occurredAt: now,
                payload: makeThread(heavyThreadId, now),
              },
            ],
          });

          // 1. Idle open: exactly 2 frames (reset + ready), no clock advance.
          const idleFrames = yield* tasks
            .subscribe({ owner: { environmentId: envId, threadId: idleThreadId }, authority })
            .pipe(Stream.take(2), Stream.runCollect);
          assert.lengthOf(idleFrames, 2);
          assert.strictEqual(idleFrames[0]?.kind, "reset");
          assert.strictEqual(idleFrames[1]?.kind, "ready");
          const idleBytes = idleFrames.reduce(
            (sum, frame) => sum + Buffer.byteLength(encodeFrameJson(frame), "utf8"),
            0,
          );
          assert.isBelow(idleBytes, 512);

          // 2. Seed 110 queued runs + roster jobs with oversized titles to test row & frame caps.
          const events = [];
          for (let i = 1; i <= 110; i += 1) {
            const runId = RunId.make(`run:heavy:${i}`);
            events.push({
              id: EventId.make(`e:heavy:run:${i}`),
              type: "run.created" as const,
              threadId: heavyThreadId,
              runId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId: heavyThreadId,
                ordinal: i,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make(`msg:heavy:${i}`),
                rootNodeId: NodeId.make(`node:heavy:${i}`),
                activeAttemptId: null,
                status: "queued" as const,
                queuePosition: i,
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            });
          }
          events.push({
            id: EventId.make("e:heavy:pt"),
            type: "provider-thread.updated" as const,
            threadId: heavyThreadId,
            occurredAt: now,
            payload: {
              id: ProviderThreadId.make("pt:heavy"),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: heavyThreadId,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "active" as const,
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              pendingBackgroundTasks: Array.from({ length: 10 }, (_, idx) => ({
                taskId: `roster-heavy-${idx}`,
                kind: "background_task" as const,
                description: `Long background description ${idx} ${"z".repeat(400)}`,
              })),
            },
          });
          yield* eventSink.write({ events });

          // Collect cold snapshot until `ready` WITHOUT advancing TestClock!
          const heavyFrames = yield* tasks
            .subscribe({ owner: { environmentId: envId, threadId: heavyThreadId }, authority })
            .pipe(
              Stream.takeUntil((frame) => frame.kind === "ready"),
              Stream.runCollect,
            );
          const reset = heavyFrames[0];
          assert.strictEqual(reset?.kind, "reset");
          if (reset?.kind === "reset") {
            assert.strictEqual(reset.totalCount, 120);
          }
          const ready = heavyFrames.at(-1);
          assert.strictEqual(ready?.kind, "ready");
          const rowChunks = heavyFrames.filter((f) => f.kind === "rows");
          assert.isAbove(rowChunks.length, 2, "120 rows must span multiple <= 12 KiB chunks");

          let maxFrameBytes = 0;
          let maxRowBytes = 0;
          let totalBytes = 0;
          for (const frame of heavyFrames) {
            const wire = encodeFrameJson(frame);
            const bytes = Buffer.byteLength(wire, "utf8");
            totalBytes += bytes;
            maxFrameBytes = Math.max(maxFrameBytes, bytes);
            assert.isAtMost(bytes, THREAD_TASKS_MAX_FRAME_BYTES);
            assert.isAtMost(encodedFrameBytes(frame), THREAD_TASKS_MAX_FRAME_BYTES);
            const roundTripped = decodeFrameJson(wire);
            assert.strictEqual(roundTripped.kind, frame.kind);
            if (frame.kind === "rows") {
              for (const entry of frame.entries) {
                if (entry.kind === "row") {
                  const rowBytes = Buffer.byteLength(JSON.stringify(entry.row), "utf8");
                  maxRowBytes = Math.max(maxRowBytes, rowBytes);
                  assert.isAtMost(rowBytes, THREAD_TASKS_MAX_ROW_BYTES);
                }
              }
            }
          }
          assert.isAbove(totalBytes, THREAD_TASKS_MAX_FRAME_BYTES);

          // Reconnect starts a fresh epoch.
          const secondFrames = yield* tasks
            .subscribe({ owner: { environmentId: envId, threadId: idleThreadId }, authority })
            .pipe(Stream.take(2), Stream.runCollect);
          assert.notStrictEqual(secondFrames[0]?.epoch, idleFrames[0]?.epoch);
        }).pipe(Effect.provide(makeWireLayer()));
      }),
  );

  it.effect(
    "emits zero frames on text/progress/visit churn and coalesces rapid semantic updates with 250ms / 48 KiB/s pacing",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:wire-coalesce");
        const owner = { environmentId: envId, threadId };

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;

          const baseThread = makeThread(threadId, now);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:coal:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: baseThread,
              },
            ],
          });

          const collected = yield* Queue.unbounded<ThreadTasksFrameV1Type>();
          const initialReady = yield* Deferred.make<void>();
          const patchReady = yield* Deferred.make<void>();
          const fiber = yield* tasks.subscribe({ owner, authority }).pipe(
            Stream.runForEach((frame) =>
              Effect.gen(function* () {
                yield* Queue.offer(collected, frame);
                if (frame.kind === "ready" && frame.revision === 1) {
                  yield* Deferred.succeed(initialReady, undefined);
                }
                if (frame.kind === "ready" && frame.revision === 2) {
                  yield* Deferred.succeed(patchReady, undefined);
                }
              }),
            ),
            Effect.forkScoped,
          );

          yield* Deferred.await(initialReady);
          yield* Queue.clear(collected);

          // Churn: streaming assistant text deltas + reasoning deltas + visit mark -> ZERO Tasks frames.
          for (let i = 1; i <= 10; i += 1) {
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`e:coal:text:${i}`),
                  type: "turn-item.updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make("item:assistant:1"),
                    type: "assistant_message",
                    messageId: MessageId.make("msg:assistant:1"),
                    status: "running",
                    threadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    title: null,
                    text: `chunk ${i}`,
                    streaming: true,
                    startedAt: now,
                    completedAt: null,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make(`e:coal:visit:${i}`),
                  type: "thread.visited",
                  threadId,
                  occurredAt: now,
                  payload: { ...baseThread, lastVisitedAt: now },
                },
              ],
            });
          }
          yield* TestClock.adjust("500 millis");
          assert.lengthOf(
            yield* Queue.clear(collected),
            0,
            "text/visit churn must emit zero frames",
          );

          // Burst of 5 semantic queued-run commits -> coalesced into ONE patch after >= 250 ms!
          for (let i = 1; i <= 5; i += 1) {
            const runId = RunId.make(`run:coal:${i}`);
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`e:coal:run:${i}`),
                  type: "run.created",
                  threadId,
                  runId,
                  occurredAt: now,
                  payload: {
                    id: runId,
                    threadId,
                    ordinal: i,
                    providerInstanceId: instanceId,
                    modelSelection,
                    providerThreadId: null,
                    userMessageId: MessageId.make(`msg:coal:${i}`),
                    rootNodeId: NodeId.make(`node:coal:${i}`),
                    activeAttemptId: null,
                    status: "queued",
                    queuePosition: i,
                    requestedAt: now,
                    startedAt: null,
                    completedAt: null,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                },
              ],
            });
          }

          // Flush the invalidation listener so the 250 ms pacing timer starts deterministically.
          yield* TestClock.adjust("1 millis");

          // Before 250 ms elapses, no patch has been emitted yet.
          yield* TestClock.adjust("100 millis");
          assert.lengthOf(yield* Queue.clear(collected), 0);

          // At 250 ms, all 5 queued runs arrive in ONE coalesced patch revision 2!
          yield* TestClock.adjust("200 millis");
          yield* Deferred.await(patchReady);
          const patchFrames = yield* Queue.clear(collected);
          const readyFrame = patchFrames.find((f) => f.kind === "ready");
          assert.strictEqual(readyFrame?.kind, "ready");
          assert.strictEqual(readyFrame?.revision, 2);
          const patchDataFrames = patchFrames.filter(
            (f): f is Extract<ThreadTasksFrameV1Type, { kind: "patch" }> => f.kind === "patch",
          );
          assert.isAbove(patchDataFrames.length, 0);
          assert.strictEqual(patchDataFrames[0]?.baseRevision, 1);
          const addedRows = patchDataFrames.flatMap((f) =>
            f.upserts.filter((entry) => entry.kind === "row"),
          );
          assert.lengthOf(addedRows, 5);

          // Verify 48 KiB/s byte pacing floor calculation for large cuts.
          assert.strictEqual(threadTasksPacingDelayMs(1024), 250);
          assert.strictEqual(threadTasksPacingDelayMs(48 * 1024), 1000);
          assert.strictEqual(threadTasksPacingDelayMs(75 * 1024), 1563);

          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(makeWireLayer()));
      }),
  );

  it.effect("applies bounded backpressure to slow readers without breaking frame ordering", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:wire-slow");
      const owner = { environmentId: envId, threadId };

      yield* Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const tasks = yield* ThreadTasksService.ThreadTasksService;

        yield* eventSink.write({
          events: [
            {
              id: EventId.make("e:slow:thread"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: makeThread(threadId, now),
            },
            ...Array.from({ length: 120 }, (_, index) => {
              const runId = RunId.make(`run:slow:${index}`);
              return {
                id: EventId.make(`e:slow:run:${index}`),
                type: "run.created" as const,
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: index + 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make(`msg:slow:${index}`),
                  rootNodeId: NodeId.make(`node:slow:${index}`),
                  activeAttemptId: null,
                  status: "queued" as const,
                  queuePosition: index + 1,
                  requestedAt: now,
                  startedAt: null,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              };
            }),
          ],
        });

        // Slow consumer pulls frames one by one through a capacity-1 queue.
        const slowQueue = yield* tasks.subscribe({ owner, authority }).pipe(
          Stream.takeUntil((frame) => frame.kind === "ready"),
          Stream.toQueue({ capacity: 1 }),
        );
        const frames: Array<ThreadTasksFrameV1Type> = [];
        for (;;) {
          const frame = yield* Queue.take(slowQueue);
          frames.push(frame);
          if (frame.kind === "ready") break;
        }

        assert.strictEqual(frames[0]?.kind, "reset");
        assert.strictEqual(frames.at(-1)?.kind, "ready");
        const totalRows = frames
          .filter((f): f is Extract<ThreadTasksFrameV1Type, { kind: "rows" }> => f.kind === "rows")
          .flatMap((f) => f.entries)
          .filter((entry) => entry.kind === "row").length;
        assert.strictEqual(totalRows, 120);
      }).pipe(Effect.provide(makeWireLayer()));
    }),
  );

  it.effect(
    "skips Tasks parent lookups with zero readers, invalidates on persistent/command transitions, ignores unchanged churn, and preserves semantic keys across rollback",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:wire-semantic");
        const otherThreadId = ThreadId.make("thread:wire-other");
        const runId = RunId.make("run:wire-sem:1");
        const attemptId = RunAttemptId.make("attempt:wire-sem:1");
        const ptId = ProviderThreadId.make("pt:wire-sem:1");
        const pTurnId = ProviderTurnId.make("pturn:wire-sem:1");
        const dynItemId = TurnItemId.make("item:wire-dyn:1");
        const cmdItemId = TurnItemId.make("item:wire-cmd:1");
        const owner = { environmentId: envId, threadId };
        let activeWorkReadCount = 0;
        const schedulePubSub = yield* PubSub.unbounded<ThreadId | "*">();

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;

          const baseRun = {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: ptId,
            userMessageId: MessageId.make("msg:wire-sem:1"),
            rootNodeId: NodeId.make("node:wire-sem:1"),
            activeAttemptId: attemptId,
            status: "running" as const,
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          };
          const baseProviderTurn = {
            id: pTurnId,
            providerThreadId: ptId,
            nodeId: NodeId.make("node:wire-sem:1"),
            runAttemptId: attemptId,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running" as const,
            startedAt: now,
            completedAt: null,
            tokenUsage: {
              usedTokens: 30,
              inputTokens: 10,
              outputTokens: 20,
              updatedAt: DateTime.formatIso(now),
            },
          };
          const basePt = {
            id: ptId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active" as const,
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [
              {
                taskId: "roster-cmd-sem",
                kind: "command" as const,
                command: "sleep 10",
              },
            ],
            createdAt: now,
            updatedAt: now,
          };

          // 1. With ZERO Tasks readers open, relevant commits must NOT run parent lookups or Tasks reads.
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sem:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now),
              },
              {
                id: EventId.make("e:sem:run"),
                type: "run.created",
                threadId,
                runId,
                occurredAt: now,
                payload: baseRun,
              },
              {
                id: EventId.make("e:sem:pt"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: basePt,
              },
              {
                id: EventId.make("e:sem:pturn"),
                type: "provider-turn.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: baseProviderTurn,
              },
              {
                id: EventId.make("e:sem:dyn-0"),
                type: "turn-item.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: dynItemId,
                  type: "dynamic_tool",
                  status: "running",
                  threadId,
                  runId,
                  nodeId: NodeId.make("node:wire-sem:1"),
                  providerThreadId: ptId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: "watchTool",
                  toolName: "watchTool",
                  input: { persistent: false },
                  output: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:sem:cmd-0"),
                type: "turn-item.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: cmdItemId,
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId,
                  nodeId: NodeId.make("node:wire-sem:1"),
                  providerThreadId: ptId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  title: "build",
                  input: "npm run build",
                  output: "line 1",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          });
          assert.strictEqual(
            activeWorkReadCount,
            0,
            "zero Tasks active-work reads should run when no Tasks reader exists",
          );

          // 2. Open Tasks reader.
          const collected = yield* Queue.unbounded<ThreadTasksFrameV1Type>();
          const readyQueue = yield* Queue.unbounded<number>();
          const fiber = yield* tasks.subscribe({ owner, authority }).pipe(
            Stream.runForEach((frame) =>
              Effect.gen(function* () {
                yield* Queue.offer(collected, frame);
                if (frame.kind === "ready") {
                  yield* Queue.offer(readyQueue, frame.revision);
                }
              }),
            ),
            Effect.forkScoped,
          );
          assert.strictEqual(yield* Queue.take(readyQueue), 1);
          yield* Queue.clear(collected);
          const readsAfterOpen = activeWorkReadCount;
          assert.strictEqual(readsAfterOpen, 1);

          // 3a. Non-Tasks event types (text, reasoning, visit) and other-thread schedule writes
          // must trigger ZERO Tasks reloads, ZERO parent lookups, and ZERO frames.
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sem:assistant-text"),
                type: "turn-item.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("item:wire-assistant:1"),
                  type: "assistant_message",
                  status: "running",
                  threadId,
                  runId,
                  nodeId: NodeId.make("node:wire-sem:1"),
                  providerThreadId: ptId,
                  providerTurnId: pTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 3,
                  title: null,
                  messageId: MessageId.make("msg:wire-assistant:1"),
                  text: "streaming token",
                  streaming: true,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:sem:visit"),
                type: "thread.settled",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now),
              },
            ],
          });
          yield* PubSub.publish(schedulePubSub, otherThreadId);
          yield* TestClock.adjust("500 millis");
          assert.lengthOf(
            yield* Queue.clear(collected),
            0,
            "non-Tasks event types and other-thread schedules must emit zero frames",
          );
          assert.strictEqual(
            activeWorkReadCount,
            readsAfterOpen,
            "non-Tasks event types and other-thread schedules must not reload Tasks",
          );

          // 3b. Unchanged stdout, usage, and identical roster updates coalesce on the reader,
          // compare against the last sent cut, and emit ZERO frames with ZERO parent lookups.
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sem:cmd-stdout"),
                type: "turn-item.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: cmdItemId,
                  type: "command_execution",
                  status: "running",
                  threadId,
                  runId,
                  nodeId: NodeId.make("node:wire-sem:1"),
                  providerThreadId: ptId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  title: "build",
                  input: "npm run build",
                  output: "line 1\nline 2\nline 3",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:sem:pturn-usage"),
                type: "provider-turn.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...baseProviderTurn,
                  tokenUsage: {
                    usedTokens: 300,
                    inputTokens: 100,
                    outputTokens: 200,
                    updatedAt: DateTime.formatIso(now),
                  },
                },
              },
              {
                id: EventId.make("e:sem:pt-same"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: basePt,
              },
            ],
          });
          yield* TestClock.adjust("500 millis");
          assert.lengthOf(
            yield* Queue.clear(collected),
            0,
            "unchanged stdout/usage/roster churn must emit zero frames after reader comparison",
          );

          // 4. Dynamic tool switching input.persistent to true must emit a patch (tool -> background).
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sem:dyn-persistent"),
                type: "turn-item.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: dynItemId,
                  type: "dynamic_tool",
                  status: "running",
                  threadId,
                  runId,
                  nodeId: NodeId.make("node:wire-sem:1"),
                  providerThreadId: ptId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  title: "watchTool",
                  toolName: "watchTool",
                  input: { persistent: true },
                  output: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          });
          yield* TestClock.adjust("300 millis");
          const persistentFrames = yield* Queue.clear(collected);
          assert.isTrue(
            persistentFrames.some((f) => f.kind === "ready" && f.revision === 2),
            "persistent-bit transition must invalidate and emit revision 2",
          );
          yield* Queue.clear(readyQueue);

          // 5. Roster command fallback change (without description) must emit a patch.
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sem:pt-cmd-change"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...basePt,
                  pendingBackgroundTasks: [
                    {
                      taskId: "roster-cmd-sem",
                      kind: "command" as const,
                      command: "sleep 20",
                    },
                  ],
                },
              },
            ],
          });
          yield* TestClock.adjust("300 millis");
          const cmdFrames = yield* Queue.clear(collected);
          assert.isTrue(
            cmdFrames.some((f) => f.kind === "ready" && f.revision === 3),
            "roster command fallback change must invalidate and emit revision 3",
          );
          yield* Queue.clear(readyQueue);

          // 6. Rolled-back commit must NOT poison semantic keys for a subsequent identical write.
          const rolledBack = yield* Effect.exit(
            eventSink.withProviderBatch(
              Effect.gen(function* () {
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make("e:sem:run-waiting-rb"),
                      type: "run.updated",
                      threadId,
                      runId,
                      occurredAt: now,
                      payload: { ...baseRun, status: "waiting" as const },
                    },
                  ],
                });
                return yield* Effect.fail("rollback-run-waiting");
              }),
            ),
          );
          assert.strictEqual(rolledBack._tag, "Failure");
          yield* TestClock.adjust("300 millis");
          assert.lengthOf(yield* Queue.clear(collected), 0);

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sem:run-waiting-ok"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: { ...baseRun, status: "waiting" as const },
              },
            ],
          });
          yield* TestClock.adjust("300 millis");
          const afterRetryFrames = yield* Queue.clear(collected);
          assert.isTrue(
            afterRetryFrames.some((f) => f.kind === "ready" && f.revision === 4),
            "subsequent write after rolled-back commit must not be suppressed by poisoned semantic key",
          );

          yield* Fiber.interrupt(fiber);
        }).pipe(
          Effect.provide(
            makeWireLayer({
              onActiveWorkRead: () => {
                activeWorkReadCount += 1;
              },
              scheduleThreadChanges: Stream.fromPubSub(schedulePubSub),
            }),
          ),
        );
      }),
  );

  it.effect(
    "delivers committed A -> B -> A transitions when writer 2 prepares while writer 1 is publishing on separate WAL connections",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tasks-order-" });
        const dbPath = path.join(tempDir, "order.sqlite");

        const publishEntered = yield* Deferred.make<void>();
        const allowFirstPublish = yield* Deferred.make<void>();
        const secondPrepared = yield* Deferred.make<void>();
        const allowSecondCommit = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:wal-order-aba");
          const owner = { environmentId: envId, threadId };
          const itemId = TurnItemId.make("item:wal-order-aba");

          const itemEvent = (id: string, title: string) => ({
            id: EventId.make(id),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: now,
            payload: {
              id: itemId,
              type: "dynamic_tool" as const,
              status: "running" as const,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              title,
              toolName: "probe",
              input: { persistent: true },
              output: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          });

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:aba:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now),
              },
              itemEvent("e:aba:initial-a", "state A"),
            ],
          });

          const frames = yield* Queue.unbounded<ThreadTasksFrameV1Type>();
          const fiber = yield* tasks.subscribe({ owner, authority }).pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.forkScoped,
          );
          const nextCut = Effect.gen(function* () {
            const received: Array<ThreadTasksFrameV1Type> = [];
            for (;;) {
              const frame = yield* Queue.take(frames);
              received.push(frame);
              if (frame.kind === "ready") break;
            }
            return received;
          });
          const titleOfCut = (cutFrames: ReadonlyArray<ThreadTasksFrameV1Type>) =>
            cutFrames
              .flatMap((frame) =>
                frame.kind === "rows" ? frame.entries : frame.kind === "patch" ? frame.upserts : [],
              )
              .find(
                (entry): entry is Extract<typeof entry, { readonly kind: "row" }> =>
                  entry.kind === "row" && entry.row.kind === "background",
              )?.row.title;

          assert.strictEqual(titleOfCut(yield* nextCut), "state A");

          const sql = yield* SqlClient.SqlClient;
          const signals = yield* eventSink.openTasksInvalidationReader({ threadIds: [threadId] });
          const ambientStaged = yield* Deferred.make<void>();
          const finishAmbient = yield* Deferred.make<void>();
          const ambient = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const nested = yield* eventSink
                  .write({
                    events: [itemEvent("e:aba:ambient", "ambient write")],
                  })
                  .pipe(Effect.exit);
                yield* Deferred.succeed(ambientStaged, undefined);
                yield* Deferred.await(finishAmbient);
                return nested;
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(ambientStaged);
          const beforeAmbientCommit = yield* signals.clearDirty;
          yield* TestClock.adjust("300 millis");
          assert.deepEqual(yield* Queue.clear(frames), []);
          yield* Deferred.succeed(finishAmbient, undefined);
          const ambientWrite = yield* Fiber.join(ambient);
          assert.isFalse(
            beforeAmbientCommit,
            "an ambient savepoint must not signal before the outer commit",
          );
          assert.strictEqual(
            ambientWrite._tag,
            "Failure",
            "ambient sink writes must use the explicit outer batch",
          );
          assert.isFalse(yield* signals.clearDirty);

          // Writer 1 commits B and pauses in EventStore publication.
          const first = yield* eventSink
            .write({ events: [itemEvent("e:aba:b", "state B")] })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(publishEntered);
          const receiptThreadId = ThreadId.make("thread:receipt-only");
          const receiptSignals = yield* eventSink.openTasksInvalidationReader({
            threadIds: [receiptThreadId],
          });
          const receiptWake = yield* eventSink
            .notifyTasksInvalidated([receiptThreadId])
            .pipe(Effect.forkScoped({ startImmediately: true }));
          const receiptSignalledBeforePublication = yield* receiptSignals.clearDirty;

          // Writer 2 stages A inside a batch while Writer 1 is still publishing B.
          const second = yield* eventSink
            .withProviderBatch(
              Effect.gen(function* () {
                yield* eventSink.write({ events: [itemEvent("e:aba:final-a", "state A")] });
                yield* Deferred.succeed(secondPrepared, undefined);
                yield* Deferred.await(allowSecondCommit);
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(secondPrepared);

          // Release Writer 1 -> stream receives B.
          yield* Deferred.succeed(allowFirstPublish, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(receiptWake);
          assert.isFalse(
            receiptSignalledBeforePublication,
            "a receipt wake must join the publication lane",
          );
          assert.isTrue(yield* receiptSignals.clearDirty);

          yield* TestClock.adjust("300 millis");
          assert.strictEqual(titleOfCut(yield* nextCut), "state B");

          assert.isTrue(yield* signals.clearDirty, "the first commit must reach the registration");
          assert.deepEqual(yield* Queue.clear(frames), []);

          // Release Writer 2 -> stream MUST receive A (must not be suppressed by stale cache).
          yield* Deferred.succeed(allowSecondCommit, undefined);
          yield* Fiber.join(second);
          yield* TestClock.adjust("300 millis");
          assert.strictEqual(
            titleOfCut(yield* nextCut),
            "state A",
            "writer 2 commit A must emit a ready cut after writer 1 published B",
          );

          assert.isTrue(yield* signals.clearDirty, "the explicit outer commit must signal");
          const beforeRollback = signals.position();
          const rolledBack = yield* eventSink
            .withProviderBatch(
              eventSink
                .write({
                  events: [itemEvent("e:aba:rollback", "rolled back")],
                })
                .pipe(Effect.andThen(Effect.fail("rollback"))),
            )
            .pipe(Effect.exit);
          assert.strictEqual(rolledBack._tag, "Failure");
          assert.strictEqual(signals.position(), beforeRollback);
          assert.isFalse(yield* signals.clearDirty);
          yield* TestClock.adjust("300 millis");
          assert.deepEqual(yield* Queue.clear(frames), []);
          const fresh = yield* tasks.readSnapshot({ owner, authority });
          assert.isTrue(
            fresh.rows.some((row) => row.kind === "background" && row.title === "state A"),
          );

          yield* Fiber.interrupt(fiber);
        }).pipe(
          Effect.provide(
            makeWireLayer({
              dbPath,
              gatePublication: (events) =>
                events.some(
                  (stored) =>
                    typeof stored === "object" &&
                    stored !== null &&
                    "event" in stored &&
                    (stored as { readonly event?: { readonly id?: string } }).event?.id ===
                      "e:aba:b",
                )
                  ? Deferred.succeed(publishEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(allowFirstPublish)),
                    )
                  : Effect.void,
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "delivers a batch prepared before the first subscriber registers and committed afterward on separate WAL connections",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-tasks-cold-open-" });
        const dbPath = path.join(tempDir, "cold-open.sqlite");

        const batchPrepared = yield* Deferred.make<void>();
        const allowCommit = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:wal-cold-open");
          const owner = { environmentId: envId, threadId };
          const itemId = TurnItemId.make("item:wal-cold-open");

          const itemEvent = (id: string, title: string) => ({
            id: EventId.make(id),
            type: "turn-item.updated" as const,
            threadId,
            occurredAt: now,
            payload: {
              id: itemId,
              type: "dynamic_tool" as const,
              status: "running" as const,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              title,
              toolName: "probe",
              input: { persistent: true },
              output: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          });

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:cold:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: makeThread(threadId, now),
              },
              itemEvent("e:cold:initial-a", "state A"),
            ],
          });

          // Writer prepares B while ZERO readers exist, then waits before commit.
          const writer = yield* eventSink
            .withProviderBatch(
              Effect.gen(function* () {
                yield* eventSink.write({ events: [itemEvent("e:cold:during-open", "state B")] });
                yield* Deferred.succeed(batchPrepared, undefined);
                yield* Deferred.await(allowCommit);
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(batchPrepared);

          // First subscriber opens while B is still uncommitted -> sees A.
          const frames = yield* Queue.unbounded<ThreadTasksFrameV1Type>();
          const fiber = yield* tasks.subscribe({ owner, authority }).pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.forkScoped,
          );
          const nextCut = Effect.gen(function* () {
            const received: Array<ThreadTasksFrameV1Type> = [];
            for (;;) {
              const frame = yield* Queue.take(frames);
              received.push(frame);
              if (frame.kind === "ready") break;
            }
            return received;
          });
          const titleOfCut = (cutFrames: ReadonlyArray<ThreadTasksFrameV1Type>) =>
            cutFrames
              .flatMap((frame) =>
                frame.kind === "rows" ? frame.entries : frame.kind === "patch" ? frame.upserts : [],
              )
              .find(
                (entry): entry is Extract<typeof entry, { readonly kind: "row" }> =>
                  entry.kind === "row" && entry.row.kind === "background",
              )?.row.title;

          assert.strictEqual(titleOfCut(yield* nextCut), "state A");

          // Writer commits B -> open subscriber MUST receive revision 2 with B.
          yield* Deferred.succeed(allowCommit, undefined);
          yield* Fiber.join(writer);
          yield* TestClock.adjust("300 millis");
          assert.strictEqual(
            titleOfCut(yield* nextCut),
            "state B",
            "batch committed after cold-open subscriber read A must emit a ready cut",
          );

          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(makeWireLayer({ dbPath })));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "routes writes only to interested reader registrations and drops late child edges when the parent unmounts",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const parentId = ThreadId.make("thread:scoped-parent");
        const childId = ThreadId.make("thread:scoped-child");
        const unrelatedId = ThreadId.make("thread:scoped-unrelated");
        const readsByThread = new Map<ThreadId, number>();

        yield* Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;

          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sc:p"),
                type: "thread.created",
                threadId: parentId,
                occurredAt: now,
                payload: makeThread(parentId, now),
              },
              {
                id: EventId.make("e:sc:c"),
                type: "thread.created",
                threadId: childId,
                occurredAt: now,
                payload: makeThread(childId, now),
              },
              {
                id: EventId.make("e:sc:u"),
                type: "thread.created",
                threadId: unrelatedId,
                occurredAt: now,
                payload: makeThread(unrelatedId, now),
              },
            ],
          });

          // Mount unrelated reader (stays mounted across parent unmount).
          const unrelatedReady = yield* Queue.unbounded<number>();
          const unrelatedFiber = yield* tasks
            .subscribe({ owner: { environmentId: envId, threadId: unrelatedId }, authority })
            .pipe(
              Stream.runForEach((frame) =>
                frame.kind === "ready" ? Queue.offer(unrelatedReady, frame.revision) : Effect.void,
              ),
              Effect.forkScoped,
            );
          assert.strictEqual(yield* Queue.take(unrelatedReady), 1);

          // Mount parent reader in its own closeable scope.
          const parentScope = yield* Scope.make();
          const parentReady = yield* Queue.unbounded<number>();
          yield* tasks
            .subscribe({ owner: { environmentId: envId, threadId: parentId }, authority })
            .pipe(
              Stream.runForEach((frame) =>
                frame.kind === "ready" ? Queue.offer(parentReady, frame.revision) : Effect.void,
              ),
              Effect.forkIn(parentScope),
            );
          assert.strictEqual(yield* Queue.take(parentReady), 1);

          // Write a subagent edge linking childId under parentId AFTER parent's cut, then immediately
          // close parentScope BEFORE parent reads again (unrelated reader stays mounted).
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sc:sub-rolledback"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("sub:sc:late"),
                  threadId: parentId,
                  runId: RunId.make("run:sc:rb"),
                  parentNodeId: NodeId.make("node:sc:rb"),
                  origin: "app_owned",
                  createdBy: "agent",
                  providerInstanceId: instanceId,
                  driver,
                  providerThreadId: null,
                  childThreadId: childId,
                  nativeTaskRef: null,
                  prompt: "late",
                  title: "Late child",
                  model: null,
                  status: "completed",
                  result: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make("e:sc:run-rb"),
                type: "run.created",
                threadId: parentId,
                runId: RunId.make("run:sc:rb"),
                occurredAt: now,
                payload: {
                  id: RunId.make("run:sc:rb"),
                  threadId: parentId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("msg:sc:rb"),
                  rootNodeId: NodeId.make("node:sc:rb"),
                  activeAttemptId: null,
                  status: "rolled_back",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
          yield* Scope.close(parentScope, { _tag: "Success", value: undefined } as never);

          // Re-mount a fresh parent reader: its cut excludes the rolled-back subagent, so childId is NOT watched.
          const parentReady2 = yield* Queue.unbounded<number>();
          const parentFiber2 = yield* tasks
            .subscribe({ owner: { environmentId: envId, threadId: parentId }, authority })
            .pipe(
              Stream.runForEach((frame) =>
                frame.kind === "ready" ? Queue.offer(parentReady2, frame.revision) : Effect.void,
              ),
              Effect.forkScoped,
            );
          assert.strictEqual(yield* Queue.take(parentReady2), 1);

          const parentReadsBefore = readsByThread.get(parentId) ?? 0;
          const unrelatedReadsBefore = readsByThread.get(unrelatedId) ?? 0;

          // Write to childId: neither parent2 nor unrelated should wake or run a read!
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("e:sc:child-run"),
                type: "run.created",
                threadId: childId,
                runId: RunId.make("run:sc:child:1"),
                occurredAt: now,
                payload: {
                  id: RunId.make("run:sc:child:1"),
                  threadId: childId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("msg:sc:child:1"),
                  rootNodeId: NodeId.make("node:sc:child:1"),
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
          yield* TestClock.adjust("500 millis");
          assert.strictEqual(
            readsByThread.get(parentId) ?? 0,
            parentReadsBefore,
            "late child edge from unmounted parent must not wake new parent reader",
          );
          assert.strictEqual(
            readsByThread.get(unrelatedId) ?? 0,
            unrelatedReadsBefore,
            "write to child thread must do zero work on unrelated reader",
          );

          yield* Fiber.interrupt(parentFiber2);
          yield* Fiber.interrupt(unrelatedFiber);
        }).pipe(
          Effect.provide(
            makeWireLayer({
              onActiveWorkRead: (tid) => {
                readsByThread.set(tid, (readsByThread.get(tid) ?? 0) + 1);
              },
            }),
          ),
        );
      }),
  );
  it.effect(
    "reconciles a child write between the initial cut and registration of its dependency",
    () =>
      Effect.gen(function* () {
        const localCutRead = yield* Deferred.make<void>();
        const releaseLocalCut = yield* Deferred.make<void>();
        const parentId = ThreadId.make("tasks:fence:parent");
        const childId = ThreadId.make("tasks:fence:child");
        const notWatched = ThreadId.make("tasks:fence:unrelated");
        let parentReads = 0;
        yield* Effect.gen(function* () {
          const now = yield* DateTime.now;
          const sink = yield* EventSink.EventSinkV2;
          const tasks = yield* ThreadTasksService.ThreadTasksService;
          yield* sink.write({
            events: [parentId, childId, notWatched].map((threadId) => ({
              id: EventId.make(threadId + ":created"),
              type: "thread.created" as const,
              threadId,
              occurredAt: now,
              payload: makeThread(threadId, now),
            })),
          });
          yield* sink.write({
            events: [
              {
                id: EventId.make("tasks:fence:edge"),
                type: "subagent.updated",
                threadId: parentId,
                occurredAt: now,
                payload: {
                  id: NodeId.make("tasks:fence:subagent"),
                  threadId: parentId,
                  runId: null,
                  parentNodeId: NodeId.make("tasks:fence:node"),
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  childThreadId: childId,
                  nativeTaskRef: null,
                  prompt: "Child fixture",
                  title: "Child",
                  model: null,
                  status: "completed",
                  result: null,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          const unrelatedReader = yield* sink.openTasksInvalidationReader({
            threadIds: [notWatched],
          });
          const frames = yield* Queue.unbounded<ThreadTasksFrameV1Type>();
          const stream = yield* tasks
            .subscribe({
              owner: { environmentId: envId, threadId: parentId },
              authority,
            })
            .pipe(
              Stream.runForEach((frame) => Queue.offer(frames, frame)),
              Effect.forkScoped,
            );
          yield* Deferred.await(localCutRead);
          yield* sink.write({
            events: [
              {
                id: EventId.make("tasks:fence:child-running"),
                type: "run.created",
                threadId: childId,
                runId: RunId.make("tasks:fence:run"),
                occurredAt: now,
                payload: {
                  id: RunId.make("tasks:fence:run"),
                  threadId: childId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("tasks:fence:message"),
                  rootNodeId: NodeId.make("tasks:fence:root"),
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
          assert.isFalse(yield* unrelatedReader.clearDirty);
          yield* Deferred.succeed(releaseLocalCut, undefined);
          const rows = [];
          for (;;) {
            const frame = yield* Queue.take(frames);
            if (frame.kind === "rows") rows.push(...frame.entries);
            if (frame.kind === "ready") break;
          }
          assert.isTrue(rows.some((e) => e.kind === "row" && e.row.kind === "child"));
          assert.strictEqual(parentReads, 2);
          yield* Fiber.interrupt(stream);
        }).pipe(
          Effect.provide(
            makeWireLayer({
              afterActiveWorkRead: (threadId) =>
                Effect.suspend(() =>
                  threadId === parentId && ++parentReads === 1
                    ? Deferred.succeed(localCutRead, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseLocalCut)),
                      )
                    : Effect.void,
                ),
            }),
          ),
        );
      }),
  );

  it.effect("returns the initial cut without retrying for six unrelated publications", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:paused-read");
      const unrelatedId = ThreadId.make("thread:unrelated-writes");
      const milestones = yield* Queue.unbounded<"read" | "ready">();
      const releaseRead = yield* Queue.unbounded<void>();
      let reads = 0;
      yield* Effect.gen(function* () {
        const now = yield* DateTime.now;
        const sink = yield* EventSink.EventSinkV2;
        const tasks = yield* ThreadTasksService.ThreadTasksService;
        yield* sink.write({
          events: [threadId, unrelatedId].map((id) => ({
            id: EventId.make(id),
            type: "thread.created" as const,
            threadId: id,
            occurredAt: now,
            payload: makeThread(id, now),
          })),
        });
        const registration = yield* sink.openTasksInvalidationReader({ threadIds: [threadId] });
        yield* tasks.subscribe({ owner: { environmentId: envId, threadId }, authority }).pipe(
          Stream.runForEach((frame) =>
            frame.kind === "ready" ? Queue.offer(milestones, "ready") : Effect.void,
          ),
          Effect.forkScoped,
        );
        let milestone = yield* Queue.take(milestones);
        assert.strictEqual(milestone, "read");
        for (const index of [1, 2, 3, 4, 5, 6]) {
          yield* sink.write({
            events: [
              {
                id: EventId.make("e:unrelated:metadata:" + index),
                type: "thread.metadata-updated",
                threadId: unrelatedId,
                occurredAt: now,
                payload: { ...makeThread(unrelatedId, now), title: "Unrelated " + index },
              },
            ],
          });
          assert.isFalse(yield* registration.clearDirty);
          if (milestone === "read") {
            yield* Queue.offer(releaseRead, undefined);
            milestone = yield* Queue.take(milestones);
          }
        }
        if (milestone === "read") {
          yield* Queue.offer(releaseRead, undefined);
          assert.strictEqual(yield* Queue.take(milestones), "ready");
        }
        assert.strictEqual(reads, 1, "unrelated commits must not repeat a projection read");
      }).pipe(
        Effect.provide(
          makeWireLayer({
            afterActiveWorkRead: (seen) =>
              seen !== threadId
                ? Effect.void
                : Effect.sync(() => {
                    reads += 1;
                  }).pipe(
                    Effect.andThen(Queue.offer(milestones, "read")),
                    Effect.andThen(Queue.take(releaseRead)),
                  ),
          }),
        ),
      );
    }),
  );
  it.effect(
    "assigns one Tasks position to a committed batch and skips the router with no readers",
    () =>
      Effect.gen(function* () {
        const publications: Array<string> = [];
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:one-publication");
          const thread = makeThread(threadId, now);
          const position = yield* sink.openTasksInvalidationReader({ threadIds: [] });
          const beforeSeed = position.position();
          yield* sink.write({
            events: [
              {
                id: EventId.make("e:batch:seed"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: thread,
              },
            ],
          });
          const zeroReaderAdvance = position.position() - beforeSeed;
          const watched = yield* sink.openTasksInvalidationReader({ threadIds: [threadId] });
          const unrelated = yield* sink.openTasksInvalidationReader({
            threadIds: [ThreadId.make("thread:unused")],
          });
          const beforeBatch = watched.position();
          const ids = ["e:batch:1", "e:batch:2", "e:batch:3", "e:batch:4", "e:batch:5"];
          yield* sink.withProviderBatch(
            Effect.gen(function* () {
              yield* sink.notifyTasksInvalidated([threadId, threadId]);
              for (const id of ids) {
                yield* sink.write({
                  events: [
                    {
                      id: EventId.make(id),
                      type: "thread.metadata-updated",
                      threadId,
                      occurredAt: now,
                      payload: { ...thread, title: id },
                    },
                  ],
                });
              }
              assert.isFalse(yield* watched.clearDirty, "the staged batch must remain private");
            }),
          );
          assert.deepEqual(publications, ["e:batch:seed", ...ids]);
          assert.isTrue(yield* watched.clearDirty);
          assert.isFalse(yield* unrelated.clearDirty);
          assert.deepEqual(
            { zeroReaderAdvance, batchAdvance: watched.position() - beforeBatch },
            { zeroReaderAdvance: 0, batchAdvance: 1 },
          );
        }).pipe(
          Effect.provide(
            makeWireLayer({
              gatePublication: (events) =>
                Effect.sync(() => {
                  for (const stored of events) {
                    publications.push(
                      (stored as { readonly event: { readonly id: string } }).event.id,
                    );
                  }
                }),
            }),
          ),
        );
      }),
  );
});
