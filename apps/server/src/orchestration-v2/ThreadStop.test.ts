import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  PiDurablePreparedDelivery,
  PiDurableUnitBoundary,
} from "@t3tools/contracts/piDurableHost";
import { PI_DURABLE_DRIVER } from "@t3tools/provider-pi-durable/server";
import * as Deferred from "effect/Deferred";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type ThreadTaskGeneration,
  ThreadTaskKey,
  ThreadTaskRequestId,
  ThreadTasksError,
  type ThreadTasksPolicy,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as EventStore from "./EventStore.ts";
import * as TestClock from "effect/testing/TestClock";

import * as SessionStore from "../auth/SessionStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CLAUDE_PROVIDER } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RemoteComposerStop from "./RemoteComposerStopService.ts";
import { RemoteComposerStopWorker } from "./RemoteComposerStopWorker.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  ThreadTaskStopService,
  ThreadTasksPolicyService,
  computeThreadTaskGeneration,
  layer as layerThreadTaskStopService,
  planThreadTasksStopAll,
  type ThreadTaskCandidate,
} from "./ThreadTaskStopService.ts";
import { ThreadTaskStopStore } from "./ThreadTaskStopStore.ts";
import {
  ThreadTasksService,
  type ThreadTaskActiveWork,
  type ThreadTasksAuthority,
} from "./ThreadTasksService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-stop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const encodeEffectRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const createWatchingThread = (threadId: ThreadId, number: number) =>
  createThread(threadId).pipe(Effect.andThen(() => watch(threadId, number)));

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

it.effect.each([
  ["idle", "thread.stop"],
  ["idle", "run.interrupt"],
  ["idle", "subagent.stop"],
  ["running", "subagent.stop"],
  ["bound", "subagent.stop"],
  ["correlated", "subagent.stop"],
  ["archived", "thread.stop"],
  ["missing", "thread.stop"],
  ["running", "thread.stop"],
  ["queued", "thread.stop"],
  ["waiting", "thread.stop"],
  ["correlated", "thread.stop"],
  ["provider-active", "thread.stop"],
  ["roster", "thread.stop"],
  ["background", "thread.stop"],
  ["question", "thread.stop"],
  ["restart", "thread.stop"],
] as const)(
  "Stop clears an orphaned follow-up when its child is finished; its own Stop does unless a run is bound (%s via %s)",
  ([childState, type]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:orphan-parent:${childState}`);
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "original task");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const original = parent.subagents[0]!;
      const originalItem = parent.turnItems.find((item) => item.type === "subagent")!;
      const originalNode = parent.nodes.find((node) => node.id === original.id)!;
      const taskId = NodeId.make(`node:orphan-followup:${childState}`);
      const itemId = TurnItemId.make(`item:orphan-followup:${childState}`);
      const followupChildThreadId =
        childState === "missing" ? ThreadId.make("thread:missing-child") : childThreadId;
      const now = yield* DateTime.now;
      let sequence = 0;
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:orphan:${childState}:${sequence++}`),
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          status: "completed",
          result: "Original result",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* apply({
        type: "context-transfer.created",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...child.contextTransfers[0]!,
          id: ContextTransferId.make(`transfer:original-result:${childState}`),
          type: "subagent_result",
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: { threadId: childThreadId, runId: child.runs[0]!.id },
          targetRunId: parent.runs[0]!.id,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalItem, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          id: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
          result: null,
          completedAt: null,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, id: taskId, status: "running" },
      });
      assert.equal(originalItem.type, "subagent");
      if (originalItem.type !== "subagent") return;
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...originalItem,
          id: itemId,
          nodeId: taskId,
          subagentId: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
        },
      });
      const runAtStart = child.runs[0]!;
      const childRunStatus =
        childState === "running" || childState === "queued" || childState === "waiting"
          ? childState
          : childState === "bound"
            ? "running"
            : "completed";
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: { ...runAtStart, status: "running", delegatedTaskId: taskId },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        taskId,
      );
      // A terminal write based on the attempt's start snapshot loses a later steer binding.
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: {
          ...runAtStart,
          status: childRunStatus,
          completedAt: childRunStatus === "completed" ? now : null,
          ...(childState === "correlated" || childState === "bound"
            ? { delegatedTaskId: taskId }
            : {}),
        },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        childState === "correlated" || childState === "bound" ? taskId : undefined,
      );
      if (childState === "provider-active" || childState === "roster") {
        yield* apply({
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.providerThreads[0]!,
            status: childState === "provider-active" ? "active" : "idle",
            pendingBackgroundTasks:
              childState === "roster" ? [{ taskId: "background-task", kind: "command" }] : [],
          },
        });
      }
      if (childState === "background") {
        yield* apply({
          type: "turn-item.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...originalItem,
            id: TurnItemId.make("item:child-background"),
            threadId: childThreadId,
            runId: runAtStart.id,
            nodeId: runAtStart.rootNodeId,
            type: "command_execution",
            status: "running",
            input: "test background work",
          },
        });
      }
      if (childState === "question") {
        yield* apply({
          type: "runtime-request.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:child-question"),
            nodeId: runAtStart.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      if (childState === "restart") {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* outbox.enqueue([
          {
            id: `effect:restart-continuation:${runAtStart.id}`,
            commandId: CommandId.make("command:child-restart"),
            threadId: childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: runAtStart.id },
          },
        ]);
      }
      yield* apply({
        type: "run.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...parent.runs[0]!, status: "completed", completedAt: now },
      });
      if (type === "run.interrupt") {
        const run = parent.runs[0]!;
        yield* apply({
          type: "provider-turn.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("provider-turn:orphan-parent"),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* apply({
          type: "run-attempt.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...parent.attempts[0]!, status: "completed", completedAt: now },
        });
        yield* apply({
          type: "node.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...parent.nodes.find((node) => node.id === run.rootNodeId)!,
            status: "completed",
            completedAt: now,
          },
        });
      }
      if (childState === "archived") {
        yield* apply({
          type: "thread.archived",
          threadId: childThreadId,
          occurredAt: now,
          payload: { ...child.thread, archivedAt: now },
        });
      }
      const childBeforeStop = yield* orchestrator.getThreadProjection(childThreadId);
      assert.lengthOf(
        ((yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []).filter(
          (task) => task.kind === "subagent",
        ),
        1,
      );
      const stop = {
        commandId: CommandId.make(`stop-orphan:${childState}`),
        threadId: parentThreadId,
      };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: parent.runs.at(-1)!.id, holdQueue: true }
          : type === "subagent.stop"
            ? { ...stop, type, runId: original.runId!, subagentId: taskId }
            : { ...stop, type },
      );
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      // The Lineage stop of one subagent leaves the parent's watches alone.
      assert.lengthOf(
        (after.thread.pullRequests ?? []).filter((link) => link.watch !== undefined),
        type === "subagent.stop" ? 1 : 0,
      );
      // A task with a bound run, live or ended, keeps its settlement path.
      const expected =
        childState === "bound" || childState === "correlated"
          ? "running"
          : type === "subagent.stop" || childState === "idle" || childState === "archived"
            ? "cancelled"
            : "running";
      assert.equal(after.subagents.find((task) => task.id === taskId)?.status, expected);
      assert.equal(after.nodes.find((node) => node.id === taskId)?.status, expected);
      assert.equal(after.turnItems.find((item) => item.id === itemId)?.status, expected);
      assert.equal(
        after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        type === "subagent.stop" && expected === "running" ? undefined : "disposed",
      );
      assert.equal(
        after.subagents.find((task) => task.id === original.id)?.result,
        "Original result",
      );
      assert.deepEqual(yield* orchestrator.getThreadProjection(childThreadId), childBeforeStop);
      if (expected === "cancelled") {
        assert.lengthOf(
          (
            (yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []
          ).filter((task) => task.kind === "subagent"),
          0,
        );
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop-orphan-again:${childState}`),
          threadId: parentThreadId,
        });
        const repeated = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(repeated.subagents.find((task) => task.id === taskId)?.status, "cancelled");
        assert.deepEqual(repeated.messages, after.messages);
        assert.deepEqual(repeated.contextTransfers, after.contextTransfers);
        if (type === "subagent.stop") {
          // A client that missed the cancel, such as one resumed from an older cache, still
          // shows the task as running. Its Stop gets the ended task back.
          const eventStore = yield* EventStore.EventStoreV2;
          const afterSequence = yield* eventStore.latestSequence({ threadId: parentThreadId });
          yield* orchestrator.dispatch({
            ...stop,
            commandId: CommandId.make(`stop-orphan-stale-client:${childState}`),
            type,
            runId: original.runId!,
            subagentId: taskId,
          });
          const resent = yield* eventStore
            .read({ threadId: parentThreadId, afterSequence })
            .pipe(Stream.runCollect);
          assert.deepEqual(
            resent.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload.status] : [],
            ),
            ["cancelled"],
          );
        }
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop still stops the thread when a delegated child cannot be read", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:unreadable-child-parent");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "unreadable child");
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = '{"obsolete":true}'
      WHERE thread_id = ${childThreadId}
    `;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop:unreadable-child"),
      threadId: parentThreadId,
      runId: (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!.id,
      holdQueue: true,
    });
    assert.deepEqual(yield* threadState(parentThreadId), { runs: ["interrupted"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["run.interrupt", "thread.stop"] as const)(
  "%s Stop ends watches, holds queues, and stops the delegated tasks under the thread",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child task");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(childThreadId, 2))));
      const grandchildThreadId = yield* delegate(childThreadId, "grandchild task");
      yield* send(childThreadId, "child follow-up", "queue_after_active");

      const now = yield* DateTime.now;
      const firstRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:stop-parent:first-run-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: firstRun.id,
        occurredAt: now,
        payload: { ...firstRun, status: "completed", completedAt: now },
      });
      yield* send(parentThreadId, "second", "start_immediately");
      const secondRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;

      const stopCommandId = CommandId.make("stop-parent");
      yield* orchestrator.dispatch(
        type === "thread.stop"
          ? { type, commandId: stopCommandId, threadId: parentThreadId }
          : {
              type,
              commandId: stopCommandId,
              threadId: parentThreadId,
              runId: secondRun.id,
              holdQueue: true,
            },
      );

      assert.deepEqual(yield* threadState(parentThreadId), {
        runs: ["completed", "interrupted"],
        watched: [],
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents[0]?.completionDelivery?.state, "disposed");
      const effects = yield* sql<{ readonly effect_type: string }>`
      SELECT effect_type FROM orchestration_v2_effect_outbox WHERE command_id = ${stopCommandId}
    `;
      assert.include(
        effects.map((row) => row.effect_type),
        "delegated-tasks.stop",
      );

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual(yield* threadState(childThreadId), {
        runs: ["interrupted", "queued:held"],
        watched: [],
      });
      assert.deepEqual((yield* threadState(grandchildThreadId)).runs, ["interrupted"]);

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted", "queued:held"]);
      // The walk stops each level itself, so the child stops it sends queue no walk of their own.
      const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
      assert.deepEqual(
        walks.map((row) => row.command_id),
        [stopCommandId],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a repeated Stop that changes nothing still stops the delegated tasks", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:stop-again");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "first", "start_immediately");
    yield* delegate(parentThreadId, "stop-again child");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-again:run-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:first"),
      threadId: parentThreadId,
    });

    // The first Stop already disposed the delivery and ended the watch, so this one writes no
    // events, like Stop on a thread an older server stopped without stopping its children.
    const again = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:second"),
      threadId: parentThreadId,
    });
    assert.lengthOf(again.storedEvents, 0);
    const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
    assert.deepEqual(
      walks.map((row) => row.command_id),
      ["stop-again:first", "stop-again:second"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "%s cancels buffered wakes and preserves durable queued messages",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:stop-buffered:${type}`);
      yield* createWatchingThread(threadId, 5);
      yield* send(threadId, "active", "start_immediately");
      yield* send(threadId, "user follow-up", "queue_after_active");
      for (const creationSource of ["provider", "server"] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`notification:${type}:${creationSource}`),
          threadId,
          messageId: MessageId.make(`notification:${type}:${creationSource}`),
          text: "Background activity updated",
          attachments: [],
          createdBy: "agent",
          creationSource,
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const buffered = before.runs.find((run) =>
        before.messages.some(
          (message) => message.id === run.userMessageId && message.creationSource === "provider",
        ),
      )!;
      const stop = { commandId: CommandId.make(`stop:${type}`), threadId };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: before.runs[0]!.id, holdQueue: true }
          : { ...stop, type },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.runs.find((run) => run.id === buffered.id)?.status, "cancelled");
      assert.equal(
        stopped.attempts.find((attempt) => attempt.runId === buffered.id)?.status,
        "cancelled",
      );
      assert.equal(
        stopped.nodes.find((node) => node.id === buffered.rootNodeId)?.status,
        "cancelled",
      );
      assert.deepEqual(
        stopped.runs.filter((run) => run.status === "queued").map((run) => run.queueHeld),
        [true, true],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message the user sends after Stop releases the held queue; an agent's does not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-release");
    const agentSend = (text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`agent-send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "queued before the stop", "queue_after_active");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-release"),
      threadId,
    });
    assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted", "queued:held"]);

    // An agent's message starts on the idle thread, but the hold is the user's.
    yield* agentSend("agent nudge");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "starting",
    ]);
    const nudge = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-release:nudge-completed"),
      type: "run.updated",
      threadId,
      runId: nudge.id,
      occurredAt: now,
      payload: { ...nudge, status: "completed", completedAt: now },
    });

    // A scheduled task the user created is not the user coming back.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("scheduled-send"),
      threadId,
      messageId: MessageId.make(`message:${threadId}:scheduled`),
      text: "Nightly check",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
    });
    const scheduled = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "completed",
      "starting",
    ]);
    yield* projections.apply({
      id: EventId.make("event:stop-release:scheduled-completed"),
      type: "run.updated",
      threadId,
      runId: scheduled.id,
      occurredAt: now,
      payload: { ...scheduled, status: "completed", completedAt: now },
    });

    // The user is back: the held message follows their run, and a wake that
    // queues behind it is not held by the old Stop.
    yield* send(threadId, "back", "start_immediately");
    yield* agentSend("task finished");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued",
      "completed",
      "completed",
      "starting",
      "queued",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an agent's auto send queues behind a run that is still stopping instead of steering it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("thread:stop-mcp-send");
      yield* createWatchingThread(threadId, 6);
      yield* send(threadId, "active", "start_immediately");
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerSessionId = ProviderSessionId.make("session:stop-mcp-send");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:session"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: { ...initial.providerThreads[0]!, providerSessionId },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:running"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:stop-mcp-send"),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* send(threadId, "queued before the stop", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-mcp-send"),
        threadId,
      });
      assert.deepEqual((yield* threadState(threadId)).runs, ["running", "queued:held"]);

      const result = yield* threads.sendToThread({
        projectId: ProjectId.make("project:thread-stop"),
        commandId: CommandId.make("command:stop-mcp-send"),
        threadId,
        messageId: MessageId.make("message:stop-mcp-send"),
        text: "Follow up after Stop",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(result.delivery, "queued");
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "running",
        "queued:held",
        "queued:held",
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "thread.stop ends an idle thread's watches and accepts a thread with nothing to stop",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:stop-idle");
      yield* createWatchingThread(threadId, 3);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-idle"),
        threadId,
      });
      assert.deepEqual(yield* threadState(threadId), { runs: [], watched: [] });

      const again = yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-idle-again"),
        threadId,
      });
      assert.lengthOf(again.storedEvents, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "a completed watch records whether it ended through Stop (%s)",
  (stopped) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`thread:watch-completion:${stopped}`);
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "watch", "start_immediately");
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const completedRun = {
        ...run,
        providerThreadId: run.providerThreadId ?? ProviderThreadId.make("provider-thread:watch"),
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:watch-completed"),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: completedRun,
      });
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);

      yield* orchestrator.dispatch(
        stopped
          ? { type: "thread.stop", commandId: CommandId.make("stop-watch"), threadId }
          : {
              type: "thread.pull-request.watch",
              commandId: CommandId.make("finish-watch"),
              threadId,
              ...pullRequest(7),
              watching: false,
            },
      );
      const shell = yield* projections.getThreadShell(threadId);
      const snapshot = (yield* projections.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const memoryShell = ProjectionStore.threadShellFromProjection(
        yield* orchestrator.getThreadProjection(threadId),
      );
      for (const result of [shell, snapshot, memoryShell]) {
        assert.equal(result?.status, "completed");
        assert.isEmpty(result?.pendingBackgroundTasks ?? []);
        assert.equal(result?.latestRunStopRequested, stopped);
      }

      yield* send(threadId, "next", "start_immediately");
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a run Stop reached cannot delegate or start a watch, even after it ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-barrier");
    yield* createWatchingThread(threadId, 4);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = { ...(yield* orchestrator.getThreadProjection(threadId)).runs[0]!, startedAt: now };
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running" },
    });
    yield* send(threadId, "queued", "queue_after_active");
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-queued"),
      threadId,
      runId: queued.id,
    });
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupt-request"),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:stop-barrier:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId: run.providerThreadId!,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stop",
      },
    });

    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegate(threadId, "late task"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));

    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupted"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "interrupted", completedAt: now },
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["interrupted", "cancelled"],
      watched: [4],
    });

    for (const watching of [false, true]) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`manual-watch:${watching}`),
        threadId,
        ...pullRequest(4),
        watching,
      });
    }
    assert.deepEqual((yield* threadState(threadId)).watched, [4]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop keeps a restart continuation of the stopped run from starting", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:stop-restart");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-restart:cancelled"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "cancelled", startedAt: null, completedAt: now },
    });
    const at = DateTime.formatIso(now);
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, created_at, updated_at
      ) VALUES (
        ${`effect:restart-continuation:${run.id}`}, 'command:restart', ${threadId},
        'provider-runtime.continue',
        ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: run.id })},
        'pending', 0, ${at}, ${at}, ${at}
      )
    `;

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-restart"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("restart-continuation"),
      threadId,
      messageId: MessageId.make("message:restart-continuation"),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: run.id,
    });
    assert.deepEqual(yield* threadState(threadId), { runs: ["cancelled"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "a successful %s blocks a newer restart continuation when completion timestamps tie",
  (stopType) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:stop-resumed-queue");
      yield* createWatchingThread(threadId, 12);
      yield* send(threadId, "first", "start_immediately");
      yield* send(threadId, "queued", "queue_after_active");
      const now = yield* DateTime.now;
      const [first, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.isDefined(first);
      assert.isDefined(queued);
      for (const run of [first!, queued!]) {
        yield* projections.apply({
          id: EventId.make(`event:stop-resumed-queue:hold:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            run.id === first!.id
              ? { ...run, status: "completed", completedAt: now }
              : { ...run, queueHeld: true },
        });
      }
      yield* send(threadId, "restart source", "start_immediately");
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* projections.apply({
        id: EventId.make("event:stop-resumed-queue:restart-cancelled"),
        type: "run.updated",
        threadId,
        runId: source.id,
        occurredAt: now,
        payload: { ...source, status: "cancelled", startedAt: now, completedAt: now },
      });
      const at = DateTime.formatIso(now);
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          attempt_count, available_at, created_at, updated_at
        ) VALUES (
          ${`effect:restart-continuation:${source.id}`}, 'command:restart', ${threadId},
          'provider-runtime.continue',
          ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: source.id })},
          'pending', 0, ${at}, ${at}, ${at}
        )
      `;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-older-queue"),
        threadId,
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === queued!.id,
        )?.status,
        "starting",
      );
      yield* orchestrator.dispatch(
        stopType === "thread.stop"
          ? { type: "thread.stop", commandId: CommandId.make("stop-resumed-queue"), threadId }
          : {
              type: "run.interrupt",
              commandId: CommandId.make("stop-resumed-queue"),
              threadId,
              runId: queued!.id,
              holdQueue: true,
            },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      const interrupted = stopped.runs.find((run) => run.id === queued!.id)!;
      assert.equal(interrupted.status, "interrupted");
      assert.equal(DateTime.toEpochMillis(interrupted.completedAt!), DateTime.toEpochMillis(now));
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-after-stop"),
        threadId,
        messageId: MessageId.make("message:restart-after-stop"),
        text: "Continue.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: source.id,
      });
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["completed", "cancelled", "interrupted"],
        watched: [],
      });
    }).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(TestClock.layer())))),
);

it.effect.each([
  { ending: "cancelled", question: "resolved" },
  { ending: "interrupted", question: "resolved" },
  { ending: "completed", question: "pending" },
  { ending: "failed", question: "pending" },
] as const)(
  "a $ending delegated task leaves its async question $question",
  ({ ending, question }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:stop-question-parent:${ending}`);
      yield* createWatchingThread(parentThreadId, 20);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, `question task ${ending}`);
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).nodes.find(
          (node) => node.id === childRun.rootNodeId,
        )?.runId,
        childRun.id,
      );
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-question:request"),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:stop-question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const request = Effect.map(
        orchestrator.getThreadProjection(childThreadId),
        (projection) => projection.runtimeRequests[0],
      );

      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, "pending");
      if (ending === "interrupted") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-question-child"),
          threadId: childThreadId,
        });
      } else {
        yield* projections.apply({
          id: EventId.make(`event:stop-question:${ending}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: ending, startedAt: now, completedAt: now },
        });
      }
      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, question);
      assert.equal((yield* request)?.decision, question === "resolved" ? "cancel" : undefined);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a delegated task that cannot be stopped fails the walk after its siblings stop", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentThreadId = ThreadId.make("thread:stop-partial");
    yield* createWatchingThread(parentThreadId, 6);
    yield* send(parentThreadId, "work", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "stoppable task");
    const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-partial:missing-task"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: task.runId!,
      nodeId: NodeId.make("node:stop-partial:missing"),
      providerInstanceId: instanceId,
      occurredAt: yield* DateTime.now,
      payload: {
        ...task,
        id: NodeId.make("node:stop-partial:missing"),
        childThreadId: ThreadId.make("thread:stop-partial:missing"),
        startedAt: DateTime.subtract(task.startedAt!, { hours: 1 }),
      },
    });

    const walked = yield* Effect.exit(
      threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("stop-partial"),
      }),
    );
    assert.isTrue(Exit.isFailure(walked));
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop marks a turn it cannot interrupt so a late agent watch is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-lost-session");
    yield* createWatchingThread(threadId, 11);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:stop-lost-session"),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-lost-session"),
      threadId,
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 12))));
    assert.deepEqual(yield* threadState(threadId), { runs: ["running"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ...(["missing session", "completed", "failed", "cancelled"] as const).map((providerState) => ({
    providerState,
    driver: CLAUDE_PROVIDER,
  })),
  { providerState: "cancelled" as const, driver: ProviderDriverKind.make("omp") },
  { providerState: "cancelled" as const, driver: ProviderDriverKind.make("omlx") },
])(
  "a native child Stop only settles a confirmed $driver $providerState outcome and preserves its owner and sibling",
  ({ providerState, driver }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:native-child-stop");
      yield* createWatchingThread(threadId, 20);
      yield* send(threadId, "owner", "start_immediately");
      yield* delegate(threadId, "native-child-fixture");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const now = yield* DateTime.now;
      const subagent = {
        ...before.subagents[0]!,
        origin: "provider_native" as const,
        driver,
        providerInstanceId: ProviderInstanceId.make(driver),
        nativeTaskRef: {
          driver,
          nativeId: "claude-task",
          strength: "strong" as const,
        },
        status: "running" as const,
        startedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:agent"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: now,
        payload: subagent,
      });
      const sibling = {
        ...subagent,
        id: NodeId.make("node:native-stop-sibling"),
        childThreadId: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:sibling"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: sibling.id,
        occurredAt: now,
        payload: sibling,
      });
      const item = before.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === subagent.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:item"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...item, status: "running", completedAt: null },
      });
      const childRoot = {
        ...before.nodes.find((node) => node.id === run.rootNodeId)!,
        id: NodeId.make("node:native-stop-child-root"),
        threadId: subagent.childThreadId!,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-root"),
        type: "node.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: childRoot,
      });
      const childTurnId = ProviderTurnId.make("turn:native-stop-child");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-turn"),
        type: "provider-turn.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: {
          id: childTurnId,
          providerThreadId: ProviderThreadId.make("provider-thread:native-stop-child"),
          nodeId: childRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const providerThread = before.providerThreads.find(
        (thread) => thread.id === run.providerThreadId,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          driver,
          providerInstanceId: ProviderInstanceId.make(driver),
          providerSessionId: ProviderSessionId.make("session:native-child-stop"),
        },
      });
      const providerTurnId = ProviderTurnId.make("turn:native-child-stop");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:owner-completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      yield* send(threadId, "queued", "queue_after_active");
      const stateBefore = yield* threadState(threadId);
      const eventStore = yield* EventStore.EventStoreV2;
      const afterSequence = yield* eventStore.latestSequence({ threadId });
      const confirmedStatus =
        providerState === "completed" || providerState === "failed" || providerState === "cancelled"
          ? providerState
          : null;
      const confirmedOutcome =
        confirmedStatus === null
          ? undefined
          : { status: confirmedStatus, completedAt: now, result: "Actual provider outcome" };
      const commandId = CommandId.make("stop-native-child");
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId,
        threadId,
        runId: run.id,
        subagentId: subagent.id,
      });
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      const effects = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}
    `;
      assert.equal(effects.length, 1);
      assert.deepEqual(JSON.parse(effects[0]!.payload_json), {
        type: "provider-turn.interrupt",
        providerSessionId: "session:native-child-stop",
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, nativeTaskId: "claude-task" },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents[0]?.status,
        "running",
      );
      const unrelated = yield* Effect.exit(
        orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("stop-unknown-child"),
          threadId,
          runId: run.id,
          subagentId: NodeId.make("unknown-child"),
        }),
      );
      assert.isTrue(Exit.isFailure(unrelated));
      yield* TestClock.adjust("1 second");
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE command_id != ${commandId}`;
      if (providerState === "missing session") {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
      } else {
        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("repair-native-child"),
          threadId,
          providerThreadId: providerThread.id,
          providerTurnId,
          subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome! },
        });
      }
      const settled = yield* orchestrator.getThreadProjection(threadId);
      const cancelled = settled.subagents.find((task) => task.id === subagent.id)!;
      if (confirmedOutcome === undefined) {
        const events = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
        assert.isFalse(
          events.some(
            ({ event }) =>
              (event.type === "subagent.updated" ||
                event.type === "node.updated" ||
                event.type === "turn-item.updated") &&
              ["completed", "failed", "cancelled", "interrupted"].includes(event.payload.status),
          ),
        );
        assert.equal(cancelled.status, "running");
        assert.equal(
          (yield* orchestrator.getThreadProjection(childRoot.threadId)).nodes.find(
            (node) => node.id === childRoot.id,
          )?.status,
          "running",
        );
        assert.deepEqual(yield* threadState(threadId), stateBefore);
        return;
      }

      const repaired = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
      const terminal = repaired.flatMap(({ event }) =>
        (event.type === "subagent.updated" ||
          event.type === "node.updated" ||
          event.type === "turn-item.updated") &&
        event.payload.status === confirmedStatus
          ? [event]
          : [],
      );
      assert.deepEqual(terminal.map((event) => event.type).sort(), [
        "node.updated",
        "subagent.updated",
        "turn-item.updated",
      ]);
      for (const event of terminal) {
        assert.equal(event.nodeId, subagent.id);
        assert.equal(
          DateTime.toEpochMillis(event.payload.completedAt!),
          DateTime.toEpochMillis(confirmedOutcome!.completedAt),
        );
        if (event.type === "subagent.updated" || event.type === "turn-item.updated") {
          assert.isDefined(event.payload.updatedAt);
        }
      }

      assert.equal(cancelled.status, confirmedStatus);
      assert.isNotNull(cancelled.completedAt);
      assert.equal(
        DateTime.toEpochMillis(cancelled.completedAt!),
        DateTime.toEpochMillis(confirmedOutcome!.completedAt),
      );
      assert.equal(cancelled.result, confirmedOutcome!.result);
      assert.equal(
        settled.turnItems.find((candidate) => candidate.id === item.id)?.status,
        confirmedStatus,
      );
      const child = yield* orchestrator.getThreadProjection(childRoot.threadId);
      assert.equal(child.nodes.find((node) => node.id === childRoot.id)?.status, confirmedStatus);
      assert.equal(
        child.providerTurns.find((turn) => turn.id === childTurnId)?.status,
        confirmedStatus,
      );
      assert.isNotNull(child.nodes.find((node) => node.id === childRoot.id)?.completedAt);
      assert.equal(settled.subagents.find((task) => task.id === sibling.id)?.status, "running");
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      yield* TestClock.adjust("1 second");
      const resumedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:resume"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: resumedAt,
        payload: { ...cancelled, status: "running", startedAt: resumedAt, completedAt: null },
      });
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("old-stop-after-resume"),
        threadId,
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === subagent.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an unanswered Stop is flagged until Force stop ends the run with its own reason", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:force-stop");
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const started = yield* orchestrator.getThreadProjection(threadId);
    const run = started.runs[0]!;
    const providerThreadId = run.providerThreadId!;
    const providerTurnId = ProviderTurnId.make("provider-turn:force-stop");
    const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
      projections.apply({
        ...event,
        id: EventId.make(`event:force-stop:${event.type}`),
        threadId,
      } as OrchestrationV2DomainEvent);
    const attempt = started.attempts[0]!;
    const attemptId = attempt.id;
    yield* apply({
      type: "run.updated",
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now, activeAttemptId: attemptId },
    });
    yield* apply({
      type: "run-attempt.updated",
      occurredAt: now,
      payload: { ...attempt, status: "running", startedAt: now },
    });
    yield* apply({
      type: "provider-turn.updated",
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: run.rootNodeId!,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* apply({
      type: "turn-item.updated",
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:force-stop:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stopped by user",
      },
    });
    const target = { threadId, providerThreadId, providerTurnId };
    const request = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
      projection.turnItems.find((item) => item.type === "run_interrupt_request"),
    );

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:unresponsive"),
    });
    const flagged = yield* request;
    assert.isTrue(
      flagged?.type === "run_interrupt_request" && flagged.unresponsiveAt !== undefined,
    );
    assert.deepEqual((yield* threadState(threadId)).runs, ["running"]);

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.background-work.settle",
      commandId: CommandId.make("force-stop:settle"),
      reason: "Force stopped by user",
    });
    const settled = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      settled.runs.map((candidate) => candidate.status),
      ["interrupted"],
    );
    const result = settled.turnItems.find((item) => item.type === "run_interrupt_result");
    assert.equal(
      result?.type === "run_interrupt_result" ? result.message : undefined,
      "Force stopped by user",
    );

    // A provider confirming late changes nothing once the run has ended.
    const late = yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:late-unresponsive"),
    });
    assert.lengthOf(late.storedEvents, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["Stop", "Force stop"] as const)(
  "%s ends a running run whose provider turn already completed",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:stop-completed-turn");
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "go", "start_immediately");
      const now = yield* DateTime.now;
      const started = yield* orchestrator.getThreadProjection(threadId);
      const run = started.runs[0]!;
      const attempt = started.attempts[0]!;
      const providerThreadId = run.providerThreadId!;
      const providerTurnId = ProviderTurnId.make("provider-turn:stop-completed-turn");
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:stop-completed-turn:${event.type}`),
          threadId,
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "run.updated",
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now, activeAttemptId: attempt.id },
      });
      yield* apply({
        type: "run-attempt.updated",
        occurredAt: now,
        payload: { ...attempt, status: "completed", startedAt: now, completedAt: now },
      });
      yield* apply({
        type: "provider-turn.updated",
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: run.rootNodeId!,
          runAttemptId: attempt.id,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      // The provider session was already released.
      yield* apply({
        type: "provider-thread.updated",
        occurredAt: now,
        payload: {
          ...started.providerThreads.find((thread) => thread.id === providerThreadId)!,
          providerSessionId: ProviderSessionId.make("session:gone"),
        },
      });
      yield* send(threadId, "follow", "queue_after_active");

      if (action === "Stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-completed-turn"),
          threadId,
        });
      } else {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.forceStopThread({ threadId });
      }
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.notEqual(stopped.runs[0]?.status, "running", "the stopped run is still running");
      assert.deepInclude(stopped.attempts[0], { status: "completed", completedAt: now });
      assert.isTrue(
        stopped.turnItems.some((item) => item.type === "run_interrupt_result"),
        "the stopped run has no interrupt result",
      );
    }).pipe(Effect.provide(layerTest)),
);

// A finished delegated child whose native subagent the provider never reported ending,
// with no open turn item, and a nested native subagent on that agent's own thread.
it.effect(
  "Stop settles a delegated row whose finished child still records a running native subagent",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:held-row");
      yield* createWatchingThread(parentThreadId, 30);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "held child");
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const childRun = child.runs[0]!;
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const now = yield* DateTime.now;
      const nativeThreadId = ThreadId.make("thread:held-row-native");
      const nestedThreadId = ThreadId.make("thread:held-row-nested");
      yield* createWatchingThread(nativeThreadId, 31);
      yield* createWatchingThread(nestedThreadId, 32);
      const nativeProviderThreadId = ProviderThreadId.make("provider-thread:held-row-native");
      const runningRoot = (threadId: ThreadId, id: NodeId) => ({
        ...child.nodes.find((node) => node.id === childRun.rootNodeId)!,
        id,
        rootNodeId: id,
        threadId,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      });
      const nativeRoot = runningRoot(nativeThreadId, NodeId.make("node:held-row-native-root"));
      const nestedRoot = runningRoot(nestedThreadId, NodeId.make("node:held-row-nested-root"));
      for (const root of [nativeRoot, nestedRoot]) {
        yield* projections.apply({
          id: EventId.make(`event:held-row:${root.id}`),
          type: "node.updated",
          threadId: root.threadId,
          nodeId: root.id,
          occurredAt: now,
          payload: root,
        });
      }
      yield* projections.apply({
        id: EventId.make("event:held-row:native-turn"),
        type: "provider-turn.updated",
        threadId: nativeThreadId,
        nodeId: nativeRoot.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("turn:held-row-native"),
          providerThreadId: nativeProviderThreadId,
          nodeId: nativeRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const native = {
        ...task,
        id: NodeId.make("node:held-row-native"),
        threadId: childThreadId,
        runId: childRun.id,
        parentNodeId: childRun.rootNodeId!,
        origin: "provider_native" as const,
        providerThreadId: nativeProviderThreadId,
        childThreadId: nativeThreadId,
        status: "running" as const,
        completionDelivery: undefined,
      };
      yield* projections.apply({
        id: EventId.make("event:held-row:native"),
        type: "subagent.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: native,
      });
      yield* projections.apply({
        id: EventId.make("event:held-row:nested"),
        type: "subagent.updated",
        threadId: nativeThreadId,
        occurredAt: now,
        payload: {
          ...native,
          id: NodeId.make("node:held-row-nested"),
          threadId: nativeThreadId,
          runId: null,
          parentNodeId: nativeRoot.id,
          childThreadId: nestedThreadId,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:held-row:child-completed"),
        type: "run.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: { ...childRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
        "running",
      );
      const statuses = Effect.gen(function* () {
        const nativeAfter = yield* orchestrator.getThreadProjection(nativeThreadId);
        const nestedAfter = yield* orchestrator.getThreadProjection(nestedThreadId);
        return {
          row: (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
          native: (yield* orchestrator.getThreadProjection(childThreadId)).subagents.find(
            (subagent) => subagent.id === native.id,
          )?.status,
          nativeRoot: nativeAfter.nodes.find((node) => node.id === nativeRoot.id)?.status,
          nested: nativeAfter.subagents[0]?.status,
          nestedRoot: nestedAfter.nodes.find((node) => node.id === nestedRoot.id)?.status,
        };
      });

      // The row's Stop: the parent's task, then the child thread.
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId: CommandId.make("held-row:stop-task"),
        threadId: parentThreadId,
        runId: task.runId!,
        subagentId: task.id,
      });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("held-row:stop-child"),
        threadId: childThreadId,
      });
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* worker.drain();
      assert.deepEqual(yield* statuses, {
        row: "completed",
        native: "interrupted",
        nativeRoot: "interrupted",
        nested: "interrupted",
        nestedRoot: "interrupted",
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { followUp: "started its turn", startedBeforeRelease: true },
  { followUp: "was promoted", startedBeforeRelease: false },
  { followUp: "switched provider instance", startedBeforeRelease: true, switchesInstance: true },
  { followUp: "has fresh context", startedBeforeRelease: true, freshContext: true },
  { followUp: "was promoted on Pi Durable", startedBeforeRelease: false, durable: true },
  {
    followUp: "was promoted after switching from Pi Durable",
    startedBeforeRelease: false,
    mixed: true,
  },
  {
    followUp: "was promoted with file-backed SQLite",
    startedBeforeRelease: false,
    fileBacked: true,
  },
  {
    followUp: "was promoted with a Pi Durable child binding",
    startedBeforeRelease: false,
    durableChild: true,
  },
])(
  "Force stop keeps only the session of a queued follow-up that $followUp",
  ({
    startedBeforeRelease,
    switchesInstance = false,
    freshContext = false,
    durable = false,
    mixed = false,
    fileBacked = false,
    durableChild = false,
  }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-force-stop-follow-up");
      const driver = durable ? PI_DURABLE_DRIVER : adapter.driver;
      const reactionGate = yield* Deferred.make<void>();
      const delayReaction = durable || mixed || fileBacked;
      const boundaries = new Map<string, PiDurableUnitBoundary>();
      const owner = { epoch: "00000000-0000-4000-8000-000000000001", controllerGeneration: 1 };
      const databasePath = fileBacked
        ? yield* FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.makeTempDirectoryScoped()),
            Effect.map((dir) => `${dir}/force-stop.sqlite`),
            Effect.provide(NodeServices.layer),
          )
        : undefined;
      const persistence =
        databasePath === undefined
          ? layerDatabase
          : SqlitePersistence.layerFromPath(databasePath).pipe(Layer.provide(NodeServices.layer));
      const sql = Context.get(yield* Layer.build(persistence), SqlClient.SqlClient);
      const database = Layer.succeed(SqlClient.SqlClient, sql);
      const selection = durable
        ? { instanceId: ProviderInstanceId.make("durable-work"), model: "fixture/model" }
        : modelSelection;
      const otherInstanceId = ProviderInstanceId.make("codex-other");
      const eventQueues = new Map<
        ProviderSessionId,
        Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>
      >();
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const interrupted: Array<ProviderAdapter.ProviderAdapterV2InterruptInput> = [];
      let opened = 0;
      let childBinding: OrchestrationV2ProviderThread | undefined;
      let protectedSlotReads = 0;
      // Fresh context on a one-thread-per-session provider puts the follow-up on its own session.
      // The session itself reports shared threads so fresh-context cleanup leaves the stopped
      // run's session to Force stop, as pending background work would.
      const adapterCapabilities = freshContext
        ? {
            ...CodexProviderCapabilitiesV2,
            sessions: {
              ...CodexProviderCapabilitiesV2.sessions,
              supportsMultipleProviderThreadsPerSession: false,
            },
          }
        : CodexProviderCapabilitiesV2;
      const liveAdapter = (
        instanceId: ProviderInstanceId,
      ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
        ...adapter,
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(adapterCapabilities),
        openSession: (input) =>
          Effect.gen(function* () {
            opened += 1;

            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            eventQueues.set(input.providerSessionId, events);
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: selection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.gen(function* () {
                  let nativeId = `native-thread-${instanceId}`;
                  if (driver === PI_DURABLE_DRIVER) {
                    const rows = yield* sql<{
                      readonly storage_id: string;
                      readonly conversation_id: number;
                    }>`
                SELECT storage_id, conversation_id FROM orchestration_v2_pi_durable_deliveries
                WHERE thread_id = ${threadId} AND instance_id = ${instanceId} AND operation = 'start'
                ORDER BY rowid DESC LIMIT 1
              `.pipe(Effect.orDie);
                    if (rows[0] !== undefined) {
                      nativeId = `${rows[0].storage_id}#${rows[0].conversation_id}`;
                    }
                  }
                  return {
                    id: ProviderThreadId.make(
                      `provider-thread:${input.providerSessionId}:${threadId}`,
                    ),
                    driver: driver,
                    providerInstanceId: instanceId,
                    providerSessionId: input.providerSessionId,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    nativeThreadRef: {
                      driver: driver,
                      nativeId,
                      strength: "strong",
                    },
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  } satisfies OrchestrationV2ProviderThread;
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
                  const turnUpdatedEvent: ProviderAdapter.ProviderAdapterV2Event = {
                    type: "provider_turn.updated",
                    driver: driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver: driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  };
                  if (
                    turn.piDurableDelivery !== undefined &&
                    turn.deliveryRequestId !== undefined
                  ) {
                    const rows = yield* sql<{
                      readonly storage_id: string;
                      readonly conversation_id: number;
                    }>`
                SELECT storage_id, conversation_id FROM orchestration_v2_pi_durable_deliveries
                WHERE effect_id = ${turn.deliveryRequestId}
              `.pipe(Effect.orDie);
                    const binding = {
                      storageId: rows[0]!.storage_id,
                      conversationId: rows[0]!.conversation_id,
                    };
                    const identity = {
                      deliveryId: turn.deliveryRequestId,
                      runId: turn.runId,
                      attemptId: turn.attemptId,
                      providerTurnId,
                      messageId: turn.message.messageId,
                    };
                    const fingerprint = "0".repeat(64);
                    const envelope: PiDurablePreparedDelivery = {
                      version: 1,
                      operation: "start",
                      binding,
                      input: { mode: "start", identity, text: turn.message.text },
                      fingerprint,
                      workspace: cwd,
                      checkpointScopeId: turn.piDurableCheckpointScopeId!,
                      permissionRevision: "1".repeat(64),
                      attachmentIds: [],
                    };
                    yield* turn.piDurableDelivery.authorize(owner, envelope);
                    const boundary: PiDurableUnitBoundary = {
                      version: 1,
                      effectId: turn.deliveryRequestId,
                      binding,
                      owner,
                      sourceId: `admit:${turn.attemptId}`,
                      digest: "2".repeat(64),
                      from: null,
                      to: { token: `admitted:${turn.attemptId}`, rawEntry: 1, revision: 1 },
                    };
                    boundaries.set(turn.attemptId, boundary);
                    yield* Queue.offer(events, {
                      type: "pi_durable.unit",
                      driver: driver,
                      threadId: turn.threadId,
                      runId: turn.runId,
                      attemptId: turn.attemptId,
                      boundary,
                      proof: {
                        version: 1,
                        kind: "admission",
                        identity,
                        binding,
                        fingerprint,
                        revision: 1,
                        receipt: {
                          id: 1,
                          identity,
                          mode: "start",
                          status: "placed",
                          entry: 1,
                          afterEntry: 1,
                        },
                      },
                      events: [turnUpdatedEvent],
                      acknowledge: (res) => {
                        assert.equal(res, "committed");
                      },
                    });
                    return;
                  }
                  yield* Queue.offer(events, turnUpdatedEvent);
                }),
              ...(durable ? { forceStopTurn: () => Effect.succeed(true) } : {}),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: (interrupt) => Effect.sync(() => interrupted.push(interrupt)),
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      });
      // The settlement promotes the follow-up; optionally its turn starts before Force stop releases.
      const layerSessionsStartingFollowUpFirst = Layer.effect(
        ProviderSessionManager.ProviderSessionManagerV2,
        Effect.gen(function* () {
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          return ProviderSessionManager.ProviderSessionManagerV2.of({
            ...sessions,
            releaseUnlessBusy: (input) =>
              Effect.gen(function* () {
                if (startedBeforeRelease) yield* worker.drain().pipe(Effect.orDie);
                if (delayReaction) {
                  const keep = yield* input.keepIf!;
                  yield* Deferred.succeed(reactionGate, undefined);
                  assert.isTrue(
                    keep,
                    "Force stop would release the follow-up's session while the terminal reaction was blocked",
                  );
                }
                return yield* sessions.releaseUnlessBusy(input);
              }),
          });
        }),
      );
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provide(layerSessionsStartingFollowUpFirst),
        Layer.provideMerge(
          Layer.mergeAll(
            database,
            ProjectionStore.layer.pipe(Layer.provide(database)),
            EventStore.layer.pipe(Layer.provide(database)),
            EffectOutbox.layer.pipe(Layer.provide(database)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-force-stop-follow-up" },
              ProviderAdapterRegistry.layerFromAdapters([
                liveAdapter(selection.instanceId),
                liveAdapter(otherInstanceId),
              ]),
              {
                databaseLayer: database,
                runEffectWorker: false,
                wrapProjectionStore: (store) => ({
                  ...store,
                  getThreadRecords: (threadId, fields, filter) =>
                    store.getThreadRecords(threadId, fields, filter).pipe(
                      Effect.map((records) => {
                        if (childBinding === undefined || !("providerThreads" in records)) {
                          return records;
                        }
                        const bindings =
                          records.providerThreads as ReadonlyArray<OrchestrationV2ProviderThread>;
                        return { ...records, providerThreads: [...bindings, childBinding] };
                      }),
                    ),
                }),
                wrapEventSink: (sink) => ({
                  ...sink,
                  pendingPiDurableProtectedSteerSlots: (threadId) =>
                    Effect.sync(() => {
                      if (childBinding !== undefined) protectedSlotReads++;
                    }).pipe(Effect.andThen(sink.pendingPiDurableProtectedSteerSlots(threadId))),
                  stream: (input) =>
                    sink
                      .stream(input)
                      .pipe(
                        Stream.tap(({ event }) =>
                          delayReaction &&
                          input?.eventType === "run.updated" &&
                          event.type === "run.updated" &&
                          event.payload.status === "interrupted"
                            ? Deferred.await(reactionGate)
                            : Effect.void,
                        ),
                      ),
                }),
              },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(database))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("thread:force-stop-follow-up");
        const runningTurn = orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:force-stop-follow-up"),
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Force stop follow-up",
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const firstRunning = yield* runningTurn;
        yield* send(threadId, "first", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(firstRunning);
        if (durableChild) {
          childBinding = {
            ...started[0]!.providerThread,
            id: ProviderThreadId.make("provider-thread:pi-child"),
            driver: PI_DURABLE_DRIVER,
            providerInstanceId: ProviderInstanceId.make("pi-child"),
            providerSessionId: null,
            appThreadId: ThreadId.make("thread:pi-child"),
          };
        }
        if (mixed) {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const binding = started[0]!.providerThread;
          const now = yield* DateTime.now;
          yield* projections.apply({
            id: EventId.make("event:previous-pi-binding"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...binding,
              id: ProviderThreadId.make("provider-thread:previous-pi-binding"),
              driver: PI_DURABLE_DRIVER,
              providerInstanceId: ProviderInstanceId.make("previous-pi"),
              providerSessionId: null,
              nativeThreadRef: {
                driver: PI_DURABLE_DRIVER,
                nativeId: "previous#1",
                strength: "strong",
              },
              status: "idle",
            },
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:force-stop-follow-up"),
          threadId,
          messageId: MessageId.make("message:force-stop-follow-up"),
          text: "follow-up",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...(switchesInstance
            ? { modelSelection: { ...modelSelection, instanceId: otherInstanceId } }
            : {}),
          ...(freshContext ? { freshContext } : {}),
          createdBy: "user",
          creationSource: "web",
        });

        const result = yield* threads.forceStopThread({ threadId });
        yield* worker.drain();
        if (durableChild) {
          assert.equal(
            protectedSlotReads,
            0,
            "A child's binding enabled protected reads for its parent",
          );
        }

        assert.deepEqual(
          started.map((turn) => turn.runOrdinal),
          [1, 2],
          "the queued follow-up did not start its turn",
        );
        assert.equal(
          opened,
          switchesInstance || freshContext ? 2 : 1,
          "Force stop tore down the session the follow-up was promoted onto",
        );
        const [stopped, followUp] = [started[0]!, started[1]!];
        const providerSessionId = followUp.providerThread.providerSessionId!;
        assert.equal(
          yield* sessions.isLive(stopped.providerThread.providerSessionId!),
          !switchesInstance && !freshContext,
          "Force stop kept the stopped run's session for a follow-up on another session",
        );
        assert.isFalse(
          interrupted.some((interrupt) =>
            String(interrupt.providerTurnId).includes(followUp.attemptId),
          ),
          "Force stop of the first run interrupted the follow-up's turn",
        );
        assert.isTrue(
          yield* sessions.isLive(providerSessionId),
          "Force stop of the first run released the session the follow-up's turn is running on",
        );
        assert.deepEqual(
          result,
          { outcome: "released", sharedWithThreadIds: [] },
          "Force stop detached the thread the follow-up runs on as if its session were shared",
        );

        // The first run's provider never confirms the stop; the follow-up's turn ends normally.
        const terminal = {
          type: "turn.terminal",
          driver,
          providerThreadId: followUp.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${followUp.attemptId}`),
          runOrdinal: followUp.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        } as const;
        const events = eventQueues.get(providerSessionId)!;
        if (durable) {
          const boundary = boundaries.get(followUp.attemptId)!;
          const acknowledged = yield* Deferred.make<string>();
          yield* Queue.offer(events, {
            type: "pi_durable.unit",
            driver,
            threadId,
            runId: followUp.runId,
            attemptId: followUp.attemptId,
            boundary: {
              ...boundary,
              sourceId: `terminal:${followUp.attemptId}`,
              digest: "3".repeat(64),
              from: boundary.to,
              to: { token: `terminal:${followUp.attemptId}`, rawEntry: 2, revision: 2 },
            },
            terminal: true,
            events: [terminal],
            acknowledge: (result) => Deferred.doneUnsafe(acknowledged, Effect.succeed(result)),
          });
          assert.equal(yield* Deferred.await(acknowledged), "committed");
        } else {
          yield* Queue.offer(events, terminal);
        }
        yield* worker.drain();
        yield* TestClock.adjust("31 minutes");
        assert.isFalse(
          yield* sessions.isLive(providerSessionId),
          "the stopped run's unconfirmed turn kept the session from going idle",
        );
      }).pipe(Effect.provide(layerLive));
    }),
);

const tasksEnvId = EnvironmentId.make("env:thread-stop-tasks");
const tasksKey = (n: number) => n.toString(16).padStart(64, "0") as ThreadTaskKey;
const tasksUuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as ThreadTaskRequestId;

const buildTasksFixtureWork = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const stopStore = yield* ThreadTaskStopStore;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const owner = { environmentId: tasksEnvId, threadId };
    const candidates: Array<ThreadTaskCandidate> = [];
    const rows: Array<ThreadTaskActiveWork["rows"][number]> = [];
    let keyCounter = 1;

    for (const run of projection.runs) {
      if (run.status !== "queued") continue;
      const message = projection.messages.find((m) => m.id === run.userMessageId);
      const origin =
        message?.delegatedCompletion !== undefined
          ? ("delegatedCompletion" as const)
          : message?.creationSource === "provider" && message.notification !== undefined
            ? ("providerNotification" as const)
            : message?.scheduledTaskId !== undefined
              ? ("scheduled" as const)
              : message?.createdBy === "agent"
                ? ("agent" as const)
                : message?.creationSource === "server"
                  ? ("server" as const)
                  : ("human" as const);
      const qgOpt = yield* stopStore.getRunQueueGeneration({ threadId, runId: run.id });
      const queueGeneration = Option.getOrElse(qgOpt, () => "");
      const fence = {
        kind: "queue" as const,
        runId: run.id,
        messageId: run.userMessageId,
        attemptId: run.activeAttemptId,
        queueGeneration,
        origin,
        held: run.queueHeld === true,
      };
      const expectedGeneration = computeThreadTaskGeneration({
        destinationEnvironmentId: tasksEnvId,
        threadId,
        action: "removeQueued",
        fence,
      });
      const rowKey = tasksKey(keyCounter++);
      const selection = {
        kind: "row" as const,
        action: "removeQueued" as const,
        locator: { kind: "run" as const, runId: run.id },
        expectedGeneration,
      };
      candidates.push({ rowKey, owner, kind: "row", selection, fence });
      rows.push({
        key: rowKey,
        kind: "queue",
        status: run.queueHeld === true ? "held" : "waiting",
        origin,
        ordinal: run.ordinal,
        ...(run.queuePosition !== undefined ? { queuePosition: run.queuePosition } : {}),
        requestedAt: run.requestedAt,
        control: selection,
      });
    }

    for (const link of projection.thread.pullRequests ?? []) {
      if (link.watch?.watchGeneration === undefined) continue;
      const key = { host: link.host, repository: link.repository, number: link.number };
      const fence = {
        kind: "watch" as const,
        key,
        watchGeneration: link.watch.watchGeneration,
      };
      const expectedGeneration = computeThreadTaskGeneration({
        destinationEnvironmentId: tasksEnvId,
        threadId,
        action: "unwatch",
        fence,
      });
      const rowKey = tasksKey(keyCounter++);
      const selection = {
        kind: "row" as const,
        action: "unwatch" as const,
        locator: { kind: "watch" as const, ...key },
        expectedGeneration,
      };
      candidates.push({ rowKey, owner, kind: "row", selection, fence });
      rows.push({
        key: rowKey,
        kind: "watch",
        control: selection,
      });
    }

    return {
      owner,
      ownerAvailability: "complete",
      sources: [],
      rows,
      candidates,
      backgroundOwners: [],
    } satisfies ThreadTaskActiveWork;
  });

const makeTasksStopLayer = (policy?: ThreadTasksPolicy) => {
  const layerTasksFixture = Layer.effect(
    ThreadTasksService,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const stopStore = yield* ThreadTaskStopStore;
      return ThreadTasksService.of({
        readLocal: ({ owner }) =>
          buildTasksFixtureWork(owner.threadId).pipe(
            Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
            Effect.provideService(ThreadTaskStopStore, stopStore),
            Effect.orDie,
          ),
        readSnapshot: () => Effect.die("unused"),
        subscribe: () => Stream.empty,
      });
    }),
  );
  const policyLayer =
    policy === undefined ? Layer.empty : Layer.succeed(ThreadTasksPolicyService, policy);
  const overrideLayer = Layer.fresh(layerThreadTaskStopService).pipe(
    Layer.provide(Layer.mergeAll(layerTasksFixture, policyLayer)),
    Layer.provide(layerTest),
  );
  return Layer.merge(layerTest, overrideLayer);
};

it.effect.each([
  { stopAllQueuePolicy: "hold", allowTrustedOperatorTasksStopAll: false },
  { stopAllQueuePolicy: "clear", allowTrustedOperatorTasksStopAll: false },
  { stopAllQueuePolicy: "hold", allowTrustedOperatorTasksStopAll: true },
  { stopAllQueuePolicy: "clear", allowTrustedOperatorTasksStopAll: true },
] as const)(
  "Tasks Stop all resolves $stopAllQueuePolicy/$allowTrustedOperatorTasksStopAll, rejects stale policy stamps, and preserves late provider wakes",
  (policy) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const taskStop = yield* ThreadTaskStopService;
      const threadId = ThreadId.make(
        `thread:tasks-stop-all:${policy.stopAllQueuePolicy}:${policy.allowTrustedOperatorTasksStopAll}`,
      );
      const owner = { environmentId: tasksEnvId, threadId };
      const ordinaryAuthority: ThreadTasksAuthority = {
        audience: "ordinary",
        sessionId: AuthSessionId.make("sess:ord"),
        principal: "ordinary-op",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const teamAuthority: ThreadTasksAuthority = {
        audience: "trusted-operator",
        sessionId: AuthSessionId.make("sess:team"),
        principal: "team-op",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      yield* createWatchingThread(threadId, 41);
      yield* send(threadId, "active", "start_immediately");
      // Class 2: buffered provider notification
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`notif:${threadId}`),
        threadId,
        messageId: MessageId.make(`notif:${threadId}`),
        text: "Provider notice",
        attachments: [],
        createdBy: "agent",
        creationSource: "provider",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Provider notice",
        },
        dispatchMode: { type: "queue_after_active" },
      });
      // Class 3: scheduled run
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`sched:${threadId}`),
        threadId,
        messageId: MessageId.make(`sched:${threadId}`),
        text: "Scheduled check",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("sched:1"),
        dispatchMode: { type: "queue_after_active" },
      });
      // Class 4: human queued run + already-held human queued run
      yield* send(threadId, "human-waiting", "queue_after_active");
      yield* send(threadId, "human-held", "queue_after_active");
      const beforeHold = yield* orchestrator.getThreadProjection(threadId);
      const heldRun = beforeHold.runs.at(-1)!;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* projections.apply({
        id: EventId.make(`hold:${threadId}`),
        type: "run.updated",
        threadId,
        runId: heldRun.id,
        occurredAt: yield* DateTime.now,
        payload: { ...heldRun, queueHeld: true },
      });

      const work = yield* buildTasksFixtureWork(threadId);

      // Verify Team Host trusted-operator plan obeys policy switch point and always holds.
      const teamPlan = planThreadTasksStopAll({
        owner,
        audience: "trusted-operator",
        work,
        policy,
      });
      if (!policy.allowTrustedOperatorTasksStopAll) {
        assert.strictEqual(teamPlan.kind, "denied");
        const deniedRes = yield* taskStop.apply({
          owner,
          authority: teamAuthority,
          request: {
            threadId,
            requestId: tasksUuid(101),
            selection: { kind: "all", actionSetStamp: "0".repeat(64) },
          },
        });
        assert.strictEqual(deniedRes.receipt.totals.refused, 1);
      } else {
        if (teamPlan.kind !== "ready") return assert.fail("expected ready team plan");
        assert.strictEqual(teamPlan.queuePolicy, "hold");
        // Team Host Stop all excludes PR watches and already-held durable entries.
        assert.isFalse(
          teamPlan.targets.some(
            (t) => t.candidate.kind === "row" && t.candidate.selection.action === "unwatch",
          ),
        );
        assert.isFalse(
          teamPlan.targets.some(
            (t) =>
              t.candidate.kind === "row" &&
              t.candidate.fence.kind === "queue" &&
              t.candidate.fence.runId === heldRun.id,
          ),
        );
      }

      // A stamp computed under the opposite queue policy must be rejected as stale_action_set.
      const oppositePolicy: ThreadTasksPolicy = {
        ...policy,
        stopAllQueuePolicy: policy.stopAllQueuePolicy === "hold" ? "clear" : "hold",
      };
      const oppositePlan = planThreadTasksStopAll({
        owner,
        audience: "ordinary",
        work,
        policy: oppositePolicy,
      });
      if (oppositePlan.kind !== "ready") return assert.fail("expected opposite plan");
      const stalePolicyRes = yield* taskStop.apply({
        owner,
        authority: ordinaryAuthority,
        request: {
          threadId,
          requestId: tasksUuid(102),
          selection: { kind: "all", actionSetStamp: oppositePlan.stopAll.actionSetStamp },
        },
      });
      assert.strictEqual(stalePolicyRes.receipt.totals.refused, 1);

      // Execute Stop all under the active policy.
      const activePlan = planThreadTasksStopAll({
        owner,
        audience: "ordinary",
        work,
        policy,
      });
      if (activePlan.kind !== "ready") return assert.fail("expected active plan");
      const applied = yield* taskStop.apply({
        owner,
        authority: ordinaryAuthority,
        request: {
          threadId,
          requestId: tasksUuid(103),
          selection: { kind: "all", actionSetStamp: activePlan.stopAll.actionSetStamp },
        },
      });
      assert.isTrue(applied.receipt.settled);
      assert.strictEqual(applied.receipt.totals.confirmed, activePlan.targets.length);

      const after = yield* orchestrator.getThreadProjection(threadId);
      // Watch was unwatched.
      assert.isUndefined(after.thread.pullRequests?.[0]?.watch);
      assert.isDefined(after.thread.pullRequests?.[0]?.endedWatch);
      // Buffered provider notice (class 2) was cancelled under both policies.
      const notifRun = after.runs.find(
        (r) => r.userMessageId === MessageId.make(`notif:${threadId}`),
      );
      assert.strictEqual(notifRun?.status, "cancelled");

      const schedRun = after.runs.find(
        (r) => r.userMessageId === MessageId.make(`sched:${threadId}`),
      );
      const humanRun = after.runs.find(
        (r) => r.userMessageId === MessageId.make(`message:${threadId}:human-waiting`),
      );
      const afterHeld = after.runs.find((r) => r.id === heldRun.id);
      if (policy.stopAllQueuePolicy === "hold") {
        assert.strictEqual(schedRun?.status, "queued");
        assert.isTrue(schedRun?.queueHeld);
        assert.strictEqual(humanRun?.status, "queued");
        assert.isTrue(humanRun?.queueHeld);
        assert.strictEqual(afterHeld?.status, "queued");
        assert.isTrue(afterHeld?.queueHeld);
      } else {
        assert.strictEqual(schedRun?.status, "cancelled");
        assert.strictEqual(humanRun?.status, "cancelled");
        assert.strictEqual(afterHeld?.status, "cancelled");
      }

      // A late provider wake arriving after Stop all is outside the observed set and still queues.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`late-wake:${threadId}`),
        threadId,
        messageId: MessageId.make(`late-wake:${threadId}`),
        text: "Late provider wake",
        attachments: [],
        createdBy: "agent",
        creationSource: "provider",
        notification: {
          source: { kind: "background_task" },
          outcome: "completed",
          summary: "Late provider wake",
        },
        dispatchMode: { type: "queue_after_active" },
      });
      const withLateWake = yield* orchestrator.getThreadProjection(threadId);
      const lateRun = withLateWake.runs.find(
        (r) => r.userMessageId === MessageId.make(`late-wake:${threadId}`),
      );
      assert.strictEqual(lateRun?.status, "queued");
    }).pipe(Effect.provide(makeTasksStopLayer(policy))),
);

it.effect(
  "Tasks enforces watch replacement generations, queue promotion, same-ID edits, hold/Resume preservation, and scope refusal",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const taskStop = yield* ThreadTaskStopService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:tasks-fences");
      const owner = { environmentId: tasksEnvId, threadId };
      const operator: ThreadTasksAuthority = {
        audience: "ordinary",
        sessionId: AuthSessionId.make("sess:fences"),
        principal: "op-fences",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };
      const readerOnly: ThreadTasksAuthority = {
        ...operator,
        principal: "reader-only",
        scopes: [AuthOrchestrationReadScope],
      };

      yield* createWatchingThread(threadId, 77);
      const work1 = yield* buildTasksFixtureWork(threadId);
      const watchCandidate1 = work1.candidates.find(
        (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
          c.kind === "row" && c.selection.action === "unwatch",
      );
      if (watchCandidate1 === undefined || watchCandidate1.fence.kind !== "watch") {
        return assert.fail("expected watch candidate");
      }
      const oldWatchGen = watchCandidate1.fence.watchGeneration;

      // Scope refusal: read-only scope cannot unwatch; emits zero events.
      const seqBeforeRefusal = yield* orchestrator.getThreadEventSequence(threadId);
      const denied = yield* taskStop.apply({
        owner,
        authority: readerOnly,
        request: {
          threadId,
          requestId: tasksUuid(200),
          selection: watchCandidate1.selection,
        },
      });
      assert.strictEqual(denied.receipt.totals.refused, 1);
      assert.strictEqual(yield* orchestrator.getThreadEventSequence(threadId), seqBeforeRefusal);

      // Exact Unwatch succeeds and moves watch to endedWatch.
      const unwatched = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(201),
          selection: watchCandidate1.selection,
        },
      });
      assert.strictEqual(unwatched.receipt.totals.confirmed, 1);

      // Re-watch produces a fresh watchGeneration; old sync & old Tasks Unwatch are rejected.
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("watch:replacement:77"),
        threadId,
        ...pullRequest(77),
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/77", source: "agent" },
      });
      const replaced = yield* orchestrator.getThreadProjection(threadId);
      const newWatch = replaced.thread.pullRequests?.[0]?.watch;
      assert.isDefined(newWatch?.watchGeneration);
      assert.notStrictEqual(newWatch?.watchGeneration, oldWatchGen);

      // Late PR sync stamped with old watchGeneration is rejected and keeps replacement intact.
      const staleSyncErr = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("sync:stale-old-gen"),
          threadId,
          ...pullRequest(77),
          startedAt: newWatch!.startedAt,
          watchGeneration: oldWatchGen,
          watch: null,
        })
        .pipe(Effect.flip);
      assert.strictEqual(staleSyncErr._tag, "OrchestratorDispatchError");
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.pullRequests?.[0]?.watch
          ?.watchGeneration,
        newWatch?.watchGeneration,
      );

      // Stale Tasks Unwatch with old generation is refused without touching replacement watch.
      const staleUnwatch = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(202),
          selection: watchCandidate1.selection,
        },
      });
      assert.strictEqual(staleUnwatch.receipt.totals.refused, 1);
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.pullRequests?.[0]?.watch
          ?.watchGeneration,
        newWatch?.watchGeneration,
      );

      // Queued message edit at the same messageId rotates queue_generation -> old Remove refused.
      yield* send(threadId, "first-active", "start_immediately");
      yield* send(threadId, "editable-queued", "queue_after_active");
      yield* send(threadId, "holdable-queued", "queue_after_active");
      const workQueued = yield* buildTasksFixtureWork(threadId);
      const queuedRows = workQueued.candidates.filter(
        (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
          c.kind === "row" && c.selection.action === "removeQueued",
      );
      assert.strictEqual(queuedRows.length, 2);
      const editableCandidate = queuedRows[0]!;
      const holdableCandidate = queuedRows[1]!;
      if (
        editableCandidate.selection.locator.kind !== "run" ||
        holdableCandidate.selection.locator.kind !== "run"
      ) {
        return assert.fail("expected run locators");
      }

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit:same-id"),
        threadId,
        runId: editableCandidate.selection.locator.runId,
        text: "edited text at same message id",
      });
      const staleAfterEdit = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(203),
          selection: editableCandidate.selection,
        },
      });
      assert.strictEqual(staleAfterEdit.receipt.totals.refused, 1);
      const pageEdit = yield* taskStop.read({
        owner,
        authority: operator,
        request: { threadId, page: { kind: "targets", operationId: tasksUuid(203) } },
      });
      if (pageEdit.kind !== "targets") return assert.fail("expected targets page");
      assert.deepStrictEqual(pageEdit.targets[0]?.outcome, {
        state: "refused",
        reason: "stale_generation",
      });

      // Hold preserves individual removeQueued generation but invalidates aggregate Stop all stamp.
      const preHoldStopAll = planThreadTasksStopAll({
        owner,
        audience: "ordinary",
        work: yield* buildTasksFixtureWork(threadId),
      });
      if (preHoldStopAll.kind !== "ready") return assert.fail("expected preHoldStopAll");
      const holdRunId = holdableCandidate.selection.locator.runId;
      const holdRunObj = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (r) => r.id === holdRunId,
      )!;
      yield* projections.apply({
        id: EventId.make("hold:preserve-gen"),
        type: "run.updated",
        threadId,
        runId: holdRunId,
        occurredAt: yield* DateTime.now,
        payload: { ...holdRunObj, queueHeld: true },
      });
      // Pre-hold aggregate stamp is now stale.
      const stalePostHoldAll = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(204),
          selection: { kind: "all", actionSetStamp: preHoldStopAll.stopAll.actionSetStamp },
        },
      });
      assert.strictEqual(stalePostHoldAll.receipt.totals.refused, 1);

      // Resume queue releases hold cleanly; pre-hold individual generation STILL removes the row!
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume:holdable"),
        threadId,
      });
      assert.isFalse(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find((r) => r.id === holdRunId)
          ?.queueHeld === true,
      );
      const removedWithPreHoldGen = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(205),
          selection: holdableCandidate.selection,
        },
      });
      assert.strictEqual(removedWithPreHoldGen.receipt.totals.confirmed, 1);

      // A second independent removeQueued with the exact proved generation returns truthful ended: cancelled.
      const secondRemove = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(207),
          selection: holdableCandidate.selection,
        },
      });
      assert.strictEqual(secondRemove.receipt.totals.ended, 1);
      const secondRemovePage = yield* taskStop.read({
        owner,
        authority: operator,
        request: { threadId, page: { kind: "targets", operationId: tasksUuid(207) } },
      });
      if (secondRemovePage.kind !== "targets") return assert.fail("expected targets page");
      assert.deepStrictEqual(secondRemovePage.targets[0]?.outcome, {
        state: "ended",
        terminalStatus: "cancelled",
      });

      // A mismatched generation against the same cancelled run MUST return stale_generation, not ended.
      const wrongGenRemove = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(208),
          selection: {
            ...holdableCandidate.selection,
            expectedGeneration: "1".repeat(64) as ThreadTaskGeneration,
          },
        },
      });
      assert.strictEqual(wrongGenRemove.receipt.totals.refused, 1);
      const wrongGenRemovePage = yield* taskStop.read({
        owner,
        authority: operator,
        request: { threadId, page: { kind: "targets", operationId: tasksUuid(208) } },
      });
      if (wrongGenRemovePage.kind !== "targets") return assert.fail("expected targets page");
      assert.deepStrictEqual(wrongGenRemovePage.targets[0]?.outcome, {
        state: "refused",
        reason: "stale_generation",
      });

      // Promotion to starting/running yields ended: promoted for the exact current generation,
      // while a stale pre-edit generation (G1) MUST return refused: stale_generation.
      const editableRunId = editableCandidate.selection.locator.runId;
      const workBeforePromote = yield* buildTasksFixtureWork(threadId);
      const editedCandidate = workBeforePromote.candidates.find(
        (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
          c.kind === "row" &&
          c.selection.action === "removeQueued" &&
          c.selection.locator.kind === "run" &&
          c.selection.locator.runId === editableRunId,
      );
      if (editedCandidate === undefined || editedCandidate.selection.locator.kind !== "run") {
        return assert.fail("expected edited candidate");
      }
      const promotedRunId = editedCandidate.selection.locator.runId;
      const promotedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (r) => r.id === promotedRunId,
      )!;
      yield* projections.apply({
        id: EventId.make("promote:editable"),
        type: "run.updated",
        threadId,
        runId: promotedRun.id,
        occurredAt: yield* DateTime.now,
        payload: { ...promotedRun, status: "running", queuePosition: null },
      });
      const promotedRes = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(206),
          selection: editedCandidate.selection,
        },
      });
      assert.strictEqual(promotedRes.receipt.totals.ended, 1);
      const promotedPage = yield* taskStop.read({
        owner,
        authority: operator,
        request: { threadId, page: { kind: "targets", operationId: tasksUuid(206) } },
      });
      if (promotedPage.kind !== "targets") return assert.fail("expected targets page");
      assert.deepStrictEqual(promotedPage.targets[0]?.outcome, {
        state: "ended",
        terminalStatus: "promoted",
      });

      const stalePromotedRes = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(209),
          selection: editableCandidate.selection,
        },
      });
      assert.strictEqual(stalePromotedRes.receipt.totals.refused, 1);
      const stalePromotedPage = yield* taskStop.read({
        owner,
        authority: operator,
        request: { threadId, page: { kind: "targets", operationId: tasksUuid(209) } },
      });
      if (stalePromotedPage.kind !== "targets") return assert.fail("expected targets page");
      assert.deepStrictEqual(stalePromotedPage.targets[0]?.outcome, {
        state: "refused",
        reason: "stale_generation",
      });

      // Edit at same messageId (G1 -> G2) then cancel G2: stale G1 returns stale_generation,
      // while a second independent request with G2 still returns truthful ended: cancelled.
      yield* send(threadId, "editable-then-cancelled", "queue_after_active");
      const workEditCancel0 = yield* buildTasksFixtureWork(threadId);
      const editCancelG1 = workEditCancel0.candidates.find(
        (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
          c.kind === "row" && c.selection.action === "removeQueued",
      );
      if (editCancelG1 === undefined || editCancelG1.selection.locator.kind !== "run") {
        return assert.fail("expected editCancelG1");
      }
      const editCancelRunId = editCancelG1.selection.locator.runId;
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit:before-cancel"),
        threadId,
        runId: editCancelRunId,
        text: "edited text before cancel",
      });
      const workEditCancel1 = yield* buildTasksFixtureWork(threadId);
      const editCancelG2 = workEditCancel1.candidates.find(
        (c): c is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
          c.kind === "row" &&
          c.selection.action === "removeQueued" &&
          c.selection.locator.kind === "run" &&
          c.selection.locator.runId === editCancelRunId,
      );
      if (editCancelG2 === undefined) return assert.fail("expected editCancelG2");
      const cancelG2 = yield* taskStop.apply({
        owner,
        authority: operator,
        request: { threadId, requestId: tasksUuid(210), selection: editCancelG2.selection },
      });
      assert.strictEqual(cancelG2.receipt.totals.confirmed, 1);

      const staleCancelG1 = yield* taskStop.apply({
        owner,
        authority: operator,
        request: { threadId, requestId: tasksUuid(211), selection: editCancelG1.selection },
      });
      assert.strictEqual(staleCancelG1.receipt.totals.refused, 1);
      const staleCancelG1Page = yield* taskStop.read({
        owner,
        authority: operator,
        request: { threadId, page: { kind: "targets", operationId: tasksUuid(211) } },
      });
      if (staleCancelG1Page.kind !== "targets") return assert.fail("expected targets page");
      assert.deepStrictEqual(staleCancelG1Page.targets[0]?.outcome, {
        state: "refused",
        reason: "stale_generation",
      });

      const secondCancelG2 = yield* taskStop.apply({
        owner,
        authority: operator,
        request: { threadId, requestId: tasksUuid(212), selection: editCancelG2.selection },
      });
      assert.strictEqual(secondCancelG2.receipt.totals.ended, 1);
      const secondCancelG2Page = yield* taskStop.read({
        owner,
        authority: operator,
        request: { threadId, page: { kind: "targets", operationId: tasksUuid(212) } },
      });
      if (secondCancelG2Page.kind !== "targets") return assert.fail("expected targets page");
      assert.deepStrictEqual(secondCancelG2Page.targets[0]?.outcome, {
        state: "ended",
        terminalStatus: "cancelled",
      });

      // Unproved run (interruptTurn/forceStop) and terminal subagent selections MUST return
      // stale_generation instead of reporting bare-ID terminal status.
      for (const [reqNum, action] of [
        [213, "interruptTurn"] as const,
        [214, "forceStop"] as const,
      ]) {
        const unprovedRunRes = yield* taskStop.apply({
          owner,
          authority: operator,
          request: {
            threadId,
            requestId: tasksUuid(reqNum),
            selection: {
              kind: "row",
              action,
              locator: { kind: "run", runId: holdRunId },
              expectedGeneration: "2".repeat(64) as ThreadTaskGeneration,
            },
          },
        });
        assert.strictEqual(unprovedRunRes.receipt.totals.refused, 1);
        const page = yield* taskStop.read({
          owner,
          authority: operator,
          request: { threadId, page: { kind: "targets", operationId: tasksUuid(reqNum) } },
        });
        if (page.kind !== "targets") return assert.fail("expected targets page");
        assert.deepStrictEqual(page.targets[0]?.outcome, {
          state: "refused",
          reason: "stale_generation",
        });
      }

      const activeRunForDel = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("delegate:unproved-historical"),
        parentThreadId: threadId,
        parentRunId: activeRunForDel.id,
        parentNodeId: activeRunForDel.rootNodeId!,
        task: "Finish cleanly",
        title: "Finish cleanly",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const delTask = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
      const delChildId = delTask.childThreadId!;
      const delChildRun = (yield* orchestrator.getThreadProjection(delChildId)).runs[0]!;
      const delNow = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("del-hist-answer"),
            type: "message.updated",
            threadId: delChildId,
            runId: delChildRun.id,
            occurredAt: delNow,
            payload: {
              id: MessageId.make("msg:del-hist-answer"),
              threadId: delChildId,
              runId: delChildRun.id,
              nodeId: null,
              role: "assistant",
              text: "Done",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: delNow,
              updatedAt: delNow,
            },
          },
          {
            id: EventId.make("del-hist-run-done"),
            type: "run.updated",
            threadId: delChildId,
            runId: delChildRun.id,
            occurredAt: delNow,
            payload: {
              ...delChildRun,
              status: "completed",
              startedAt: delNow,
              completedAt: delNow,
            },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const unprovedSubagent = yield* taskStop.apply({
        owner,
        authority: operator,
        request: {
          threadId,
          requestId: tasksUuid(215),
          selection: {
            kind: "row",
            action: "removeQueuedDelegate",
            locator: { kind: "subagent", taskId: delTask.id },
            expectedGeneration: "3".repeat(64) as ThreadTaskGeneration,
          },
        },
      });
      assert.strictEqual(unprovedSubagent.receipt.totals.refused, 1);
      const unprovedSubagentPage = yield* taskStop.read({
        owner,
        authority: operator,
        request: { threadId, page: { kind: "targets", operationId: tasksUuid(215) } },
      });
      if (unprovedSubagentPage.kind !== "targets") return assert.fail("expected targets page");
      assert.deepStrictEqual(unprovedSubagentPage.targets[0]?.outcome, {
        state: "refused",
        reason: "stale_generation",
      });
    }).pipe(Effect.provide(makeTasksStopLayer())),
);

it.effect.each(["ordinary", "trusted-operator"] as const)(
  "Tasks Stop all hold (%s) survives natural foreground completion while automatic holds still release, and releases on Resume, user send, or explicit start",
  (audience) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const taskStop = yield* ThreadTaskStopService;

      const admitRunToRunning = (threadId: ThreadId, runIndex: number) =>
        Effect.gen(function* () {
          const { runs, attempts } = yield* orchestrator.getThreadProjection(threadId);
          const run = runs[runIndex]!;
          const attempt = attempts.find((entry) => entry.id === run.activeAttemptId)!;
          while (true) {
            const claimed = yield* outbox.claimNext({ workerId: `admit:${threadId}` });
            if (Option.isNone(claimed)) break;
            if (
              claimed.value.request.type === "provider-turn.start" &&
              claimed.value.request.runId === run.id
            ) {
              break;
            }
          }
          const now = yield* DateTime.now;
          const res = yield* eventSink.writeIfRunCurrent({
            threadId,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: EventId.make(`run-running:${threadId}:${run.id}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "running", startedAt: now },
              },
              {
                id: EventId.make(`attempt-running:${threadId}:${attempt.id}`),
                type: "run-attempt.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...attempt, status: "running", startedAt: now },
              },
            ],
          });
          assert.isTrue(res.committed);
          return { run, attempt };
        });

      const completeRunningRun = (threadId: ThreadId, runIndex: number) =>
        Effect.gen(function* () {
          const { runs, attempts } = yield* orchestrator.getThreadProjection(threadId);
          const run = runs[runIndex]!;
          const attempt = attempts.find((entry) => entry.id === run.activeAttemptId)!;
          const now = yield* DateTime.now;
          const res = yield* eventSink.writeIfRunCurrent({
            threadId,
            runId: run.id,
            activeAttemptId: attempt.id,
            expectedStatus: "running",
            events: [
              {
                id: EventId.make(`attempt-completed:${threadId}:${attempt.id}`),
                type: "run-attempt.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...attempt, status: "completed", completedAt: now },
              },
              {
                id: EventId.make(`run-completed:${threadId}:${run.id}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
            ],
          });
          assert.isTrue(res.committed);
        });

      const threadId = ThreadId.make(`thread:tasks-hold-provenance:${audience}`);
      const owner = { environmentId: tasksEnvId, threadId };
      const authority: ThreadTasksAuthority = {
        audience,
        sessionId: AuthSessionId.make(`sess:hold:${audience}`),
        principal: `op:${audience}`,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      yield* createWatchingThread(threadId, 88);
      yield* send(threadId, "foreground", "start_immediately");
      yield* admitRunToRunning(threadId, 0);

      // Queue one scheduled run that receives a baseline automatic hold (via queueHeld: true, no reason),
      // and a second scheduled run that starts unheld and is held by Tasks Stop all.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`sched-auto:${audience}`),
        threadId,
        messageId: MessageId.make(`sched-auto:${audience}`),
        text: "Auto-held scheduled check",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("sched:auto"),
        dispatchMode: { type: "queue_after_active" },
      });
      // Establish a baseline automatic hold via existing legacy thread.stop? No, foreground is running;
      // simulate automatic recovery hold on sched-auto (absent queueHoldReason = automatic hold).
      const beforeAutoHold = yield* orchestrator.getThreadProjection(threadId);
      const autoHeldRun = beforeAutoHold.runs[1]!;
      yield* eventSink.writeIfRunCurrent({
        threadId,
        runId: autoHeldRun.id,
        activeAttemptId: autoHeldRun.activeAttemptId!,
        expectedStatus: "queued",
        events: [
          {
            id: EventId.make(`auto-hold:${audience}`),
            type: "run.updated",
            threadId,
            runId: autoHeldRun.id,
            occurredAt: yield* DateTime.now,
            payload: { ...autoHeldRun, queueHeld: true },
          },
        ],
      });

      // Second scheduled run arrives unheld, then Tasks Stop all holds it.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`sched-tasks:${audience}`),
        threadId,
        messageId: MessageId.make(`sched-tasks:${audience}`),
        text: "Tasks-held scheduled check",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make("sched:tasks"),
        dispatchMode: { type: "queue_after_active" },
      });
      // Unhold sched-tasks (which inherited queueHeld from autoHeldRun) so Stop all actively holds it.
      const beforeUnhold = yield* orchestrator.getThreadProjection(threadId);
      const tasksHeldRun = beforeUnhold.runs[2]!;
      yield* eventSink.writeIfRunCurrent({
        threadId,
        runId: tasksHeldRun.id,
        activeAttemptId: tasksHeldRun.activeAttemptId!,
        expectedStatus: "queued",
        events: [
          {
            id: EventId.make(`unhold-tasks:${audience}`),
            type: "run.updated",
            threadId,
            runId: tasksHeldRun.id,
            occurredAt: yield* DateTime.now,
            payload: { ...tasksHeldRun, queueHeld: false },
          },
        ],
      });

      const work = yield* buildTasksFixtureWork(threadId);
      const plan = planThreadTasksStopAll({ owner, audience, work });
      if (plan.kind !== "ready") return assert.fail("expected ready Stop all plan");
      const applied = yield* taskStop.apply({
        owner,
        authority,
        request: {
          threadId,
          requestId: tasksUuid(audience === "ordinary" ? 301 : 302),
          selection: { kind: "all", actionSetStamp: plan.stopAll.actionSetStamp },
        },
      });
      assert.isTrue(applied.receipt.settled);
      assert.isAtLeast(applied.receipt.totals.confirmed, 1);

      const afterStopAll = yield* orchestrator.getThreadProjection(threadId);
      const heldByTasks = afterStopAll.runs.find((r) => r.id === tasksHeldRun.id);
      assert.isTrue(heldByTasks?.queueHeld);
      assert.strictEqual(heldByTasks?.queueHoldReason, "tasks_stop");

      // Natural foreground completion runs releaseUnattendedHolds + startNextQueuedRun.
      // Baseline automatic hold (autoHeldRun) MUST release and start;
      // Tasks Stop all hold (tasksHeldRun) MUST stay queued and held!
      const afterSeq = yield* eventSink.latestSequence();
      yield* completeRunningRun(threadId, 0);
      const autoStarted = yield* eventSink
        .stream({ afterSequence: afterSeq, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === autoHeldRun.id &&
              event.payload.status === "starting",
          ),
          Stream.runHead,
        );
      assert.isTrue(Option.isSome(autoStarted));

      const afterAutoRelease = yield* orchestrator.getThreadProjection(threadId);
      const tasksAfterNatural = afterAutoRelease.runs.find((r) => r.id === tasksHeldRun.id);
      assert.strictEqual(tasksAfterNatural?.status, "queued");
      assert.isTrue(tasksAfterNatural?.queueHeld);
      assert.strictEqual(tasksAfterNatural?.queueHoldReason, "tasks_stop");

      // While autoHeldRun is running, an agent send queues behind the held queue without releasing tasksHeldRun.
      yield* admitRunToRunning(threadId, 1);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`agent-msg:${audience}`),
        threadId,
        messageId: MessageId.make(`agent-msg:${audience}`),
        text: "Agent follow-up",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        dispatchMode: { type: "queue_after_active" },
      });
      const afterAgentMsg = yield* orchestrator.getThreadProjection(threadId);
      const agentRun = afterAgentMsg.runs[3]!;
      const tasksAfterAgent = afterAgentMsg.runs.find((r) => r.id === tasksHeldRun.id);
      assert.strictEqual(tasksAfterAgent?.status, "queued");
      assert.isTrue(tasksAfterAgent?.queueHeld);
      assert.strictEqual(tasksAfterAgent?.queueHoldReason, "tasks_stop");

      // Completing autoHeldRun releases the automatically-held agent message, while tasksHeldRun stays held!
      const afterAutoSeq = yield* eventSink.latestSequence();
      yield* completeRunningRun(threadId, 1);
      const agentStarted = yield* eventSink
        .stream({ afterSequence: afterAutoSeq, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === agentRun.id &&
              event.payload.status === "starting",
          ),
          Stream.runHead,
        );
      assert.isTrue(Option.isSome(agentStarted));
      yield* admitRunToRunning(threadId, 3);
      yield* completeRunningRun(threadId, 3);
      const beforeResume = yield* orchestrator.getThreadProjection(threadId);
      const tasksBeforeResume = beforeResume.runs.find((r) => r.id === tasksHeldRun.id);
      assert.strictEqual(tasksBeforeResume?.status, "queued");
      assert.isTrue(tasksBeforeResume?.queueHeld);
      assert.strictEqual(tasksBeforeResume?.queueHoldReason, "tasks_stop");

      // 1. queue.resume releases the tasks_stop hold and clears queueHoldReason.
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`resume-tasks:${audience}`),
        threadId,
      });
      const afterResume = yield* orchestrator.getThreadProjection(threadId);
      const tasksAfterResume = afterResume.runs.find((r) => r.id === tasksHeldRun.id);
      assert.strictEqual(tasksAfterResume?.status, "starting");
      assert.isFalse(tasksAfterResume?.queueHeld === true);
      assert.isUndefined(tasksAfterResume?.queueHoldReason);

      // 2. Ordinary user client send releases a tasks_stop hold, while explicit queued-run.start
      // releases only the explicitly started entry among multiple tasks_stop holds.
      const threadId2 = ThreadId.make(`thread:tasks-hold-explicit-start:${audience}`);
      yield* createWatchingThread(threadId2, 89);
      yield* send(threadId2, "fg2", "start_immediately");
      yield* admitRunToRunning(threadId2, 0);
      yield* send(threadId2, "queued-a", "queue_after_active");
      yield* send(threadId2, "queued-b", "queue_after_active");
      const work2 = yield* buildTasksFixtureWork(threadId2);
      const plan2 = planThreadTasksStopAll({
        owner: { environmentId: tasksEnvId, threadId: threadId2 },
        audience,
        work: work2,
      });
      if (plan2.kind !== "ready") return assert.fail("expected ready plan2");
      yield* taskStop.apply({
        owner: { environmentId: tasksEnvId, threadId: threadId2 },
        authority,
        request: {
          threadId: threadId2,
          requestId: tasksUuid(audience === "ordinary" ? 303 : 304),
          selection: { kind: "all", actionSetStamp: plan2.stopAll.actionSetStamp },
        },
      });
      yield* completeRunningRun(threadId2, 0);
      const beforeExplicitStart = yield* orchestrator.getThreadProjection(threadId2);
      const runA = beforeExplicitStart.runs[1]!;
      const runB = beforeExplicitStart.runs[2]!;
      assert.strictEqual(runA.queueHoldReason, "tasks_stop");
      assert.strictEqual(runB.queueHoldReason, "tasks_stop");

      // Explicit queued-run.start of runA releases and starts runA, while runB stays tasks_stop-held!
      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`explicit-start:${audience}`),
        threadId: threadId2,
        runId: runA.id,
      });
      const afterExplicitStart = yield* orchestrator.getThreadProjection(threadId2);
      const runAAfter = afterExplicitStart.runs.find((r) => r.id === runA.id);
      const runBAfter = afterExplicitStart.runs.find((r) => r.id === runB.id);
      assert.strictEqual(runAAfter?.status, "starting");
      assert.isFalse(runAAfter?.queueHeld === true);
      assert.isUndefined(runAAfter?.queueHoldReason);
      assert.strictEqual(runBAfter?.status, "queued");
      assert.isTrue(runBAfter?.queueHeld);
      assert.strictEqual(runBAfter?.queueHoldReason, "tasks_stop");

      // Ordinary user client send releases remaining runB hold and clears queueHoldReason.
      yield* send(threadId2, "human-release", "queue_after_active");
      const afterUserSend = yield* orchestrator.getThreadProjection(threadId2);
      const runBAfterUserSend = afterUserSend.runs.find((r) => r.id === runB.id);
      assert.isFalse(runBAfterUserSend?.queueHeld === true);
      assert.isUndefined(runBAfterUserSend?.queueHoldReason);
    }).pipe(Effect.provide(makeTasksStopLayer())),
);

it.effect(
  "queued-run.start emits queueHeld: false events for unheld and automatic siblings while excluding unrelated explicit Tasks holds",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const stopStore = yield* ThreadTaskStopStore;
      const tasksEnvId = EnvironmentId.make("env:tasks-stop-test");
      const projectId = ProjectId.make("project:tasks-stop-test");
      const authority: ThreadTasksAuthority = {
        audience: "ordinary",
        sessionId: AuthSessionId.make("sess:queued-start-siblings"),
        principal: "op:queued-start",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      };

      // 1. Ordinary thread with NO Tasks Stop and two unheld queued runs:
      //    queued-run.start writes run.updated(queueHeld: false) for BOTH selected and unheld sibling.
      const ordinaryTid = ThreadId.make("thread:queued-start-ordinary-siblings");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:queued-start-ordinary"),
        threadId: ordinaryTid,
        projectId,
        title: "Ordinary queued start",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:ord-fg"),
        threadId: ordinaryTid,
        messageId: MessageId.make("msg:ord-fg"),
        text: "fg",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:ord-q1"),
        threadId: ordinaryTid,
        messageId: MessageId.make("msg:ord-q1"),
        text: "q1",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:ord-q2"),
        threadId: ordinaryTid,
        messageId: MessageId.make("msg:ord-q2"),
        text: "q2",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const ordBefore = yield* orchestrator.getThreadProjection(ordinaryTid);
      const ordFg = ordBefore.runs[0]!;
      const ordQ1 = ordBefore.runs[1]!;
      const ordQ2 = ordBefore.runs[2]!;
      assert.isUndefined(ordQ1.queueHeld);
      assert.isUndefined(ordQ2.queueHeld);
      // End foreground run through runtime-reconcile so neither queued sibling is auto-promoted yet.
      const now1 = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:ord-fg"),
        events: [
          {
            id: EventId.make("ord-fg-interrupted"),
            type: "run.updated",
            threadId: ordinaryTid,
            runId: ordFg.id,
            occurredAt: now1,
            payload: { ...ordFg, status: "interrupted", completedAt: now1 },
          },
        ],
      });

      const ordStartCmd = CommandId.make("queued-start:ordinary-q1");
      const ordDispatch = yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: ordStartCmd,
        threadId: ordinaryTid,
        runId: ordQ1.id,
      });
      const ordReleased = ordDispatch.storedEvents
        .filter((stored) => stored.event.type === "run.updated")
        .map((stored) =>
          stored.event.type === "run.updated"
            ? ([stored.event.payload.id, stored.event.payload.queueHeld] as const)
            : null,
        )
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      assert.deepStrictEqual(ordReleased, [
        [ordQ1.id, false],
        [ordQ2.id, false],
      ]);
      const ordAfter = yield* orchestrator.getThreadProjection(ordinaryTid);
      assert.strictEqual(ordAfter.runs.find((r) => r.id === ordQ2.id)?.queueHeld, false);

      // 2. Mixed thread: selected Tasks-held run + unheld sibling + automatically held sibling +
      //    unrelated explicit Tasks-held sibling. Only the unrelated explicit hold is excluded.
      const mixedTid = ThreadId.make("thread:queued-start-mixed-siblings");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:queued-start-mixed"),
        threadId: mixedTid,
        projectId,
        title: "Mixed queued start",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:mix-fg"),
        threadId: mixedTid,
        messageId: MessageId.make("msg:mix-fg"),
        text: "fg",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      // Admit foreground run to running so Stop all holds the queued entries cleanly.
      const mixProj0 = yield* orchestrator.getThreadProjection(mixedTid);
      const mixFg = mixProj0.runs[0]!;
      const mixFgAtt = mixProj0.attempts.find((a) => a.id === mixFg.activeAttemptId)!;
      const nowMix = yield* DateTime.now;
      const mixAdmit = yield* eventSink.writeIfRunCurrent({
        threadId: mixedTid,
        runId: mixFg.id,
        activeAttemptId: mixFgAtt.id,
        expectedStatus: "starting",
        events: [
          {
            id: EventId.make("mix-fg-pturn"),
            type: "provider-turn.updated",
            threadId: mixedTid,
            runId: mixFg.id,
            occurredAt: nowMix,
            payload: {
              id: ProviderTurnId.make("pturn:mix-fg"),
              providerThreadId: mixFg.providerThreadId!,
              nodeId: mixFg.rootNodeId!,
              runAttemptId: mixFgAtt.id,
              nativeTurnRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: "native:mix-fg",
                strength: "strong",
              },
              ordinal: 1,
              status: "running",
              startedAt: nowMix,
              completedAt: null,
            },
          },
          {
            id: EventId.make("mix-fg-att"),
            type: "run-attempt.updated",
            threadId: mixedTid,
            runId: mixFg.id,
            occurredAt: nowMix,
            payload: {
              ...mixFgAtt,
              status: "running",
              providerTurnId: ProviderTurnId.make("pturn:mix-fg"),
              startedAt: nowMix,
            },
          },
          {
            id: EventId.make("mix-fg-run"),
            type: "run.updated",
            threadId: mixedTid,
            runId: mixFg.id,
            occurredAt: nowMix,
            payload: { ...mixFg, status: "running", startedAt: nowMix },
          },
        ],
      });
      assert.isTrue(mixAdmit.committed);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:mix-sel"),
        threadId: mixedTid,
        messageId: MessageId.make("msg:mix-sel"),
        text: "selected-tasks-held",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:mix-tasks"),
        threadId: mixedTid,
        messageId: MessageId.make("msg:mix-tasks"),
        text: "other-tasks-held",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      const mixBeforeHold = yield* orchestrator.getThreadProjection(mixedTid);
      const mixSel = mixBeforeHold.runs[1]!;
      const mixTasks = mixBeforeHold.runs[2]!;
      const owner = { environmentId: tasksEnvId, threadId: mixedTid };
      const buildQueueCand = (run: (typeof mixBeforeHold.runs)[number], idx: number) =>
        Effect.gen(function* () {
          const qg = Option.getOrElse(
            yield* stopStore.getRunQueueGeneration({ threadId: mixedTid, runId: run.id }),
            () => "",
          );
          const fence = {
            kind: "queue" as const,
            runId: run.id,
            messageId: run.userMessageId,
            attemptId: run.activeAttemptId,
            queueGeneration: qg,
            origin: "human" as const,
            held: run.queueHeld === true,
          };
          const rowKey = idx.toString(16).padStart(64, "0") as ThreadTaskKey;
          const selection = {
            kind: "row" as const,
            action: "removeQueued" as const,
            locator: { kind: "run" as const, runId: run.id },
            expectedGeneration: computeThreadTaskGeneration({
              destinationEnvironmentId: tasksEnvId,
              threadId: mixedTid,
              action: "removeQueued",
              fence,
            }),
          };
          return {
            row: {
              key: rowKey,
              kind: "queue" as const,
              status: "waiting" as const,
              origin: "human" as const,
              ordinal: run.ordinal,
              requestedAt: run.requestedAt,
              control: selection,
            },
            candidate: { rowKey, owner, kind: "row" as const, selection, fence },
          };
        });
      const c1 = yield* buildQueueCand(mixSel, 1);
      const c2 = yield* buildQueueCand(mixTasks, 2);
      const mixWork: ThreadTaskActiveWork = {
        owner,
        ownerAvailability: "complete",
        sources: [],
        backgroundOwners: [],
        rows: [c1.row, c2.row],
        candidates: [c1.candidate, c2.candidate],
      };
      const mixPlan = planThreadTasksStopAll({ owner, audience: "ordinary", work: mixWork });
      if (mixPlan.kind !== "ready") return assert.fail("expected ready mixPlan");
      const mixService = yield* ThreadTaskStopService.pipe(
        Effect.provide(
          Layer.fresh(layerThreadTaskStopService).pipe(
            Layer.provide(
              Layer.succeed(ThreadTasksService, {
                readLocal: () => Effect.succeed(mixWork),
                readSnapshot: () => Effect.die("unused"),
                subscribe: () => Stream.empty,
              }),
            ),
          ),
        ),
      );
      yield* mixService.apply({
        owner,
        authority,
        request: {
          threadId: mixedTid,
          requestId: ThreadTaskRequestId.make("00000000-0000-4000-8000-000000007701"),
          selection: { kind: "all", actionSetStamp: mixPlan.stopAll.actionSetStamp },
        },
      });

      // Add two siblings that inherit the automatic hold, then release one in the fixture.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:mix-auto"),
        threadId: mixedTid,
        messageId: MessageId.make("msg:mix-auto"),
        text: "auto-held-sibling",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:mix-unheld"),
        threadId: mixedTid,
        messageId: MessageId.make("msg:mix-unheld"),
        text: "unheld-sibling",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const mixProjBeforeStart = yield* orchestrator.getThreadProjection(mixedTid);
      const mixAuto = mixProjBeforeStart.runs[3]!;
      const mixUnheld = mixProjBeforeStart.runs[4]!;
      assert.strictEqual(mixAuto.queueHeld, true);
      assert.strictEqual(mixAuto.queueHoldReason, "automatic");
      // Release mixUnheld and end mixFg via runtime-reconcile so all four queued runs are present.
      const nowMix2 = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:mix-setup"),
        events: [
          {
            id: EventId.make("mix-unheld-clear"),
            type: "run.updated",
            threadId: mixedTid,
            runId: mixUnheld.id,
            occurredAt: nowMix2,
            payload: { ...mixUnheld, queueHeld: undefined, queueHoldReason: undefined },
          },
          {
            id: EventId.make("mix-fg-end"),
            type: "run.updated",
            threadId: mixedTid,
            runId: mixFg.id,
            occurredAt: nowMix2,
            payload: { ...mixFg, status: "interrupted", completedAt: nowMix2 },
          },
        ],
      });

      const mixStartCmd = CommandId.make("queued-start:mixed-sel");
      const mixDispatch = yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: mixStartCmd,
        threadId: mixedTid,
        runId: mixSel.id,
      });
      const mixReleased = mixDispatch.storedEvents
        .filter((stored) => stored.event.type === "run.updated")
        .map((stored) =>
          stored.event.type === "run.updated"
            ? ([
                stored.event.payload.id,
                stored.event.payload.queueHeld,
                stored.event.payload.queueHoldReason,
              ] as const)
            : null,
        )
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      assert.deepStrictEqual(mixReleased, [
        [mixSel.id, false, undefined],
        [mixAuto.id, false, undefined],
        [mixUnheld.id, false, undefined],
      ]);
      const mixAfter = yield* orchestrator.getThreadProjection(mixedTid);
      const mixTasksAfter = mixAfter.runs.find((r) => r.id === mixTasks.id);
      assert.strictEqual(mixTasksAfter?.status, "queued");
      assert.strictEqual(mixTasksAfter?.queueHeld, true);
      assert.strictEqual(mixTasksAfter?.queueHoldReason, "tasks_stop");
      assert.strictEqual(mixAfter.runs.find((r) => r.id === mixAuto.id)?.queueHeld, false);
      assert.strictEqual(mixAfter.runs.find((r) => r.id === mixUnheld.id)?.queueHeld, false);
    }).pipe(Effect.provide(makeTasksStopLayer())),
);

const startRemoteStopParent = Effect.fn("ThreadStopTest.startRemoteStopParent")(function* (
  threadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* createThread(threadId);
  yield* send(threadId, "delegate", "start_immediately");
  const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
  assert(run?.rootNodeId);
  yield* orchestrator.dispatch({
    type: "delegated_task.remote.request",
    commandId: CommandId.make(`delegate:${threadId}`),
    parentThreadId: threadId,
    parentRunId: run.id,
    parentNodeId: run.rootNodeId,
    task: "remote child",
    driver: ProviderDriverKind.make("codex"),
    modelSelection,
    remoteChild: {
      environmentId: EnvironmentId.make("env:guarded-stop"),
      threadId: ThreadId.make("thread:remote-child"),
      runId: RunId.make("run:remote-child"),
      label: "Peer",
      title: "Child",
    },
  });
  return run;
});

it.effect.each([
  ["queued run", "mixed"],
  ["provider-native subagent", "mixed"],
  ["limit recovery", "mixed"],
  ["pending link request", "mixed"],
  ["restart continuation", "mixed"],
  ["pull request watch", "mixed"],
  ["finished local child", "remote"],
] as const)("classifies a guarded Stop with %s as %s", ([work, expected]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:guarded-classifier");
    const run = yield* startRemoteStopParent(threadId);
    if (work === "queued run") yield* send(threadId, "queued", "queue_after_active");
    const localChild =
      work === "finished local child" ? yield* delegate(threadId, "finished local") : undefined;
    const before = yield* orchestrator.getThreadProjection(threadId);
    const now = yield* DateTime.now;
    const event = { threadId, occurredAt: now };
    yield* projections.apply({
      ...event,
      id: EventId.make("event:guarded-parent-ended"),
      type: "run.updated",
      payload: { ...run, status: "completed", completedAt: now },
    });

    switch (work) {
      case "provider-native subagent": {
        const [remote] = before.subagents;
        assert(remote);
        yield* projections.apply({
          ...event,
          id: EventId.make("event:guarded-provider-native"),
          type: "subagent.updated",
          payload: {
            ...remote,
            id: NodeId.make("node:guarded-provider-native"),
            origin: "provider_native",
            status: "running",
            remoteChild: undefined,
          },
        });
        break;
      }
      case "limit recovery":
        yield* projections.apply({
          ...event,
          id: EventId.make("event:guarded-limit-recovery"),
          type: "thread.metadata-updated",
          payload: {
            ...before.thread,
            limitRecovery: {
              runId: run.id,
              resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
              autoResume: true,
            },
          },
        });
        break;
      case "pending link request":
        yield* projections.apply({
          ...event,
          id: EventId.make("event:guarded-link-request"),
          type: "turn-item.updated",
          payload: {
            id: TurnItemId.make("item:guarded-link-request"),
            threadId,
            runId: run.id,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: "Link request",
            type: "link_request",
            status: "waiting",
            linkStatus: "pending",
            reason: "Link an environment",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        });
        break;
      case "restart continuation": {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const idle = yield* orchestrator.getThreadProjection(threadId);
        yield* outbox.enqueue([
          {
            id: "effect:guarded-restart-continuation",
            commandId: CommandId.make("command:guarded-restart-continuation"),
            threadId,
            request: { type: "provider-runtime.continue", sourceRunId: run.id },
          },
        ]);
        assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), idle);
        const session = {
          sessionId: AuthSessionId.make("composer-feedback"),
          subject: "test-operator",
          method: "bearer-access-token",
          scopes: [AuthOrchestrationOperateScope],
        } as const;
        const service = yield* RemoteComposerStop.RemoteComposerStopService.pipe(
          Effect.provide(
            RemoteComposerStop.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(RemoteComposerStopWorker)({
                    environmentId: EnvironmentId.make("env:guarded-stop"),
                    bootId: "test",
                    canIssue: () => true,
                    parentModesAllowed: () => true,
                    authorize: () =>
                      Effect.succeed({
                        ...session,
                        issuedAt: now,
                        expiresAt: DateTime.add(now, { hours: 1 }),
                        lastConnectedAt: null,
                        revokedAt: null,
                        teamEnrollmentId: null,
                        teamId: null,
                        teamApprovalId: null,
                        proofKeyThumbprint: null,
                        client: {
                          label: null,
                          deviceType: "desktop",
                          ipAddress: null,
                          userAgent: null,
                          os: null,
                          browser: null,
                        },
                      }),
                  }),
                  Layer.mock(SessionStore.SessionStore)({
                    cookieName: "composer-feedback-test",
                    legacyCookieName: undefined,
                    streamChanges: Stream.empty,
                  }),
                  Layer.mock(TeamHostEnrollments.TeamHostEnrollments)({ changes: Stream.empty }),
                  Layer.mock(PeerLinks.PeerLinks)({}),
                ),
              ),
            ),
          ),
        );
        const input = {
          threadId,
          commandId: CommandId.make("command:guarded-continuation-feedback"),
          type: "thread.stop",
          remoteStopMode: "guarded",
        } as const;
        const sequence = yield* orchestrator.getThreadEventSequence(threadId);
        assert.deepEqual(yield* service.dispatch(input, session), { sequence });
        assert.deepEqual(yield* service.subscribe(input, session).pipe(Stream.runCollect), [
          {
            version: 1,
            threadId,
            commandId: input.commandId,
            settled: true,
            presentationState: "unverified",
            audience: "ordinary",
            entries: [{ presentationState: "unverified", reason: "local_work" }],
          },
        ]);
        assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), idle);
        assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
        return;
      }
      case "pull request watch":
        yield* watch(threadId, 87);
        break;
      case "finished local child": {
        const task = before.subagents.find((candidate) => candidate.childThreadId === localChild);
        assert(task);
        yield* projections.apply({
          ...event,
          id: EventId.make("event:guarded-local-child-ended"),
          type: "subagent.updated",
          payload: {
            ...task,
            status: "completed",
            result: "Done",
            completedAt: now,
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          },
        });
        const item = before.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === task.id,
        );
        assert(item?.type === "subagent");
        yield* projections.apply({
          ...event,
          id: EventId.make("event:guarded-local-item-ended"),
          type: "turn-item.updated",
          payload: { ...item, status: "completed", result: "Done" },
        });
        break;
      }
      case "queued run":
        assert.isTrue(before.runs.some((run) => run.status === "queued"));
        break;
    }

    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const receipt = yield* orchestrator.dispatchGuardedRemoteComposerStop({
      threadId,
      commandId: CommandId.make("command:guarded-classifier"),
      capture: (plan) =>
        Effect.sync(() => {
          assert.equal(plan.kind, expected);
          if (plan.kind === "remote") assert.lengthOf(plan.targets, 1);
          return Effect.void;
        }),
    });
    assert.equal(receipt.sequence, sequence);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("keeps a protected mailbox delivery when a remote Stop is confirmed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:guarded-mailbox");
    const run = yield* startRemoteStopParent(threadId);
    const [task] = (yield* orchestrator.getThreadProjection(threadId)).subagents;
    assert(task?.remoteChild?.runId && run.activeAttemptId);
    const now = yield* DateTime.now;
    const messageId = MessageId.make("message:protected-completion");
    const effectId = "effect:protected-completion";
    yield* projections.apply({
      id: EventId.make("event:guarded-mailbox-cohort"),
      threadId,
      occurredAt: now,
      type: "run.updated",
      payload: {
        ...run,
        status: "completed",
        completedAt: now,
        delegatedCompletion: {
          disposition: "open",
          nextGeneration: 2,
          delivery: { generation: 1, messageId, taskIds: [task.id] },
        },
      },
    });
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:protected-completion"),
        threadId,
        request: {
          type: "provider-turn.steer",
          messageId,
          providerThreadId: ProviderThreadId.make("provider-thread:protected-completion"),
          providerTurnId: ProviderTurnId.make("provider-turn:protected-completion"),
        },
      },
    ]);
    yield* sql`
      INSERT INTO orchestration_v2_pi_durable_deliveries
        (effect_id, operation, thread_id, instance_id, run_id, attempt_id, message_id, storage_id, conversation_id)
      VALUES (${effectId}, 'steer', ${threadId}, ${instanceId}, ${run.id}, ${run.activeAttemptId},
        ${messageId}, 'fixture-storage', 1)
    `;
    const before = yield* orchestrator.getThreadProjection(threadId);
    const steer = Option.getOrThrow(yield* outbox.firstSteer(threadId, messageId));
    const delivery = yield* sink.getPiDurableDelivery(effectId);
    assert.equal(delivery?.operation, "steer");

    const committed = yield* orchestrator.commitConfirmedRemoteComposerStop({
      parentThreadId: threadId,
      binding: {
        taskId: task.id,
        environmentId: task.remoteChild.environmentId,
        threadId: task.remoteChild.threadId,
        runId: task.remoteChild.runId,
      },
      commandId: CommandId.make("command:guarded-mailbox-confirmed"),
      writeSettled: Effect.die("A protected delivery must prevent confirmed settlement"),
    });
    assert.isFalse(committed);
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(after.subagents, before.subagents);
    assert.deepEqual(after.runs, before.runs);
    assert.deepEqual(Option.getOrThrow(yield* outbox.firstSteer(threadId, messageId)), steer);
    assert.deepEqual(yield* sink.getPiDurableDelivery(effectId), delivery);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "commits an eventless guarded Stop only once and rolls back its receipt on a failed write",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:guarded-stop");
      yield* startRemoteStopParent(threadId);

      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const commandId = CommandId.make("stop:guarded-mixed");
      const sequence = yield* orchestrator.getThreadEventSequence(threadId);
      const writeError = new ThreadTasksError({ reason: "unavailable" });
      let writes = 0;
      const capture = (plan: Orchestrator.RemoteComposerStopPlan) => {
        assert.equal(plan.kind, "mixed");
        return Effect.succeed(
          Effect.sync(() => {
            writes += 1;
          }),
        );
      };
      const failed = yield* Effect.exit(
        orchestrator.dispatchGuardedRemoteComposerStop({
          threadId,
          commandId,
          capture: () => Effect.succeed(Effect.fail(writeError)),
        }),
      );
      assert(Exit.isFailure(failed));
      assert(Option.isNone(yield* receipts.getByCommandId(commandId)));

      const dispatch = orchestrator.dispatchGuardedRemoteComposerStop({
        threadId,
        commandId,
        capture,
      });
      assert.equal((yield* dispatch).sequence, sequence);
      assert.equal((yield* dispatch).sequence, sequence);
      assert.equal(writes, 1);
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);

      const legacy = yield* Effect.exit(
        orchestrator.dispatch({
          type: "thread.stop",
          threadId,
          commandId,
        }),
      );
      assert(Exit.isFailure(legacy));
    }).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(NodeServices.layer)))),
);
