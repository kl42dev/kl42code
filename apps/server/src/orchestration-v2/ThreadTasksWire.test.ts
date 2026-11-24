import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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
  readonly onParentLookup?: () => void;
  readonly onActiveWorkRead?: () => void;
  readonly scheduleThreadChanges?: Stream.Stream<ThreadId | "*">;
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
  const baseProjection = ProjectionStore.layer.pipe(Layer.provide(layerDb));
  const layerProjection =
    options?.onParentLookup === undefined && options?.onActiveWorkRead === undefined
      ? baseProjection
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
            ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getParentThreadIdsForChild: (childId) =>
                Effect.sync(() => {
                  options.onParentLookup?.();
                }).pipe(Effect.andThen(store.getParentThreadIdsForChild(childId))),
              getThreadActiveWork: (threadId, opts) =>
                Effect.sync(() => {
                  options.onActiveWorkRead?.();
                }).pipe(Effect.andThen(store.getThreadActiveWork(threadId, opts))),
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
      threadChanges: options?.scheduleThreadChanges ?? Stream.empty,
      upsert: () => Effect.die("unused"),
      setEnabled: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      deleteForThread: () => Effect.void,
      moveThreadTasks: () => Effect.void,
      runNow: () => Effect.die("unused"),
      rotateWebhookToken: () => Effect.die("unused"),
      listWebhookDeliveries: () => Effect.die("unused"),
      getWebhookDelivery: () => Effect.die("unused"),
      triggerWebhook: () => Effect.die("unused"),
    }),
  );
  const layerTasks = ThreadTasksService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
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
        let parentLookupCount = 0;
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
            parentLookupCount,
            0,
            "zero parent lookups should run when no Tasks or child-status readers exist",
          );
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

          // 3. Unchanged stdout, usage, roster churn, and schedule changes on another thread
          // must emit ZERO frames and trigger ZERO Tasks reloads or parent lookups.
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
          yield* PubSub.publish(schedulePubSub, otherThreadId);
          yield* TestClock.adjust("500 millis");
          assert.lengthOf(
            yield* Queue.clear(collected),
            0,
            "unchanged stdout/usage/roster churn and other-thread schedules must emit zero frames",
          );
          assert.strictEqual(
            activeWorkReadCount,
            readsAfterOpen,
            "unchanged churn and other-thread schedules must not reload Tasks",
          );
          assert.strictEqual(
            parentLookupCount,
            0,
            "indexed Tasks reader must not run SQL parent lookups",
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
              onParentLookup: () => {
                parentLookupCount += 1;
              },
              onActiveWorkRead: () => {
                activeWorkReadCount += 1;
              },
              scheduleThreadChanges: Stream.fromPubSub(schedulePubSub),
            }),
          ),
        );
      }),
  );
});
