import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  ThreadTaskKey,
  ThreadTaskRequestId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadTaskStopStore from "./ThreadTaskStopStore.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(Sqlite.layerMemory),
);

const sharedStoresLayer = Layer.mergeAll(
  CommandReceiptStore.layer,
  EffectOutbox.layer,
  EventStore.layer,
  ProjectionStore.layer,
  ProjectStore.layer,
  TurnItemPositionStore.layer,
  ThreadViewers.layer,
  ThreadTaskStopStore.ThreadTaskStopStore.layer,
);
const sharedLayer = EventSink.layerFromStores.pipe(
  Layer.provideMerge(sharedStoresLayer),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("persists caller-normalized session and error events and user prose verbatim", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("sink-scrub-thread");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Scrub direct writes",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    const session: OrchestrationV2ProviderSession = {
      id: ProviderSessionId.make("session:sink-scrub"),
      driver: ProviderDriverKind.make("pi"),
      providerInstanceId,
      status: "ready",
      cwd: "/tmp",
      model: "gpt-5",
      capabilities: CodexProviderCapabilitiesV2,
      extensionStatuses: [{ key: "ext:1", text: "Ext data:image/png;base64,U0lOS0VYVA==" }],
      createdAt: now,
      updatedAt: now,
      lastError: "Err data:image/png;base64,U0lOS0VSUg==",
    };
    const queuedError: OrchestrationV2TurnItem = {
      id: TurnItemId.make("turn-item:queued-error"),
      threadId,
      runId: RunId.make("run:queued"),
      nodeId: NodeId.make("node:queued"),
      providerThreadId: ProviderThreadId.make("pt:queued"),
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "failed",
      title: "Queued provider could not start",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "error",
      failure: {
        class: "unknown",
        message: "Queued failure data:image/png;base64,UVVFVUVEQ0FOQVJZ",
        code: "queued_start_failed",
        retryable: null,
      },
    };
    const userSteerNotice: OrchestrationV2TurnItem = {
      id: TurnItemId.make("turn-item:unread-steer"),
      threadId,
      runId: RunId.make("run:queued"),
      nodeId: NodeId.make("node:queued"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: "Steer delivery not confirmed",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "system_notice",
      message: 'Resend it if needed: "data:image/png;base64,VVNFUlBST1NF"',
    };

    yield* sink.writeWithEffects({
      events: [
        {
          id: EventId.make("evt:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        {
          id: EventId.make("evt:session"),
          type: "provider-session.updated",
          threadId,
          driver: session.driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        },
        {
          id: EventId.make("evt:queued-error"),
          type: "turn-item.updated",
          threadId,
          runId: queuedError.runId!,
          nodeId: queuedError.nodeId!,
          providerInstanceId,
          occurredAt: now,
          payload: queuedError,
        },
        {
          id: EventId.make("evt:user-steer"),
          type: "turn-item.updated",
          threadId,
          runId: userSteerNotice.runId!,
          nodeId: userSteerNotice.nodeId!,
          providerInstanceId,
          occurredAt: now,
          payload: userSteerNotice,
        },
      ],
      effects: [],
    });

    const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
    const storedJson = JSON.stringify(Array.from(stored, (entry) => entry.event));
    assert.deepEqual(
      ["U0lOS0VYVA==", "U0lOS0VSUg==", "UVVFVUVEQ0FOQVJZ", "VVNFUlBST1NF"].map((canary) =>
        storedJson.includes(canary),
      ),
      [true, true, true, true],
    );

    const storedEvents = Array.from(stored, (entry) => entry.event);
    const storedSession = storedEvents.find((entry) => entry.type === "provider-session.updated");
    assert.equal(
      storedSession?.type === "provider-session.updated" ? storedSession.payload.lastError : null,
      session.lastError,
    );
    assert.deepEqual(
      storedSession?.type === "provider-session.updated"
        ? storedSession.payload.extensionStatuses
        : null,
      session.extensionStatuses,
    );

    const projection = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    const projectedError = projection.turnItems.find((entry) => entry.id === queuedError.id);
    assert.equal(
      projectedError?.type === "error" ? projectedError.failure.message : null,
      queuedError.failure.message,
    );
    const projectedNotice = projection.turnItems.find((entry) => entry.id === userSteerNotice.id);
    assert.equal(
      projectedNotice?.type === "system_notice" ? projectedNotice.message : null,
      userSteerNotice.message,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "commitThreadTaskStop runs pending-only initial start CAS, rolls back whole set on miss, and allows event-free receipts",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const stopStore = yield* ThreadTaskStopStore.ThreadTaskStopStore;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("task-stop-cas-thread");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const providerThreadId = ProviderThreadId.make("pt-cas");

      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project"),
        title: "CAS Thread",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThreadId,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
      };
      const makeStartingRun = (
        ordinal: number,
      ): {
        readonly run: OrchestrationV2Run;
        readonly attempt: OrchestrationV2RunAttempt;
        readonly effectId: string;
      } => {
        const runId = RunId.make(`run-${ordinal}`);
        const attemptId = RunAttemptId.make(`attempt-${ordinal}`);
        const rootNodeId = NodeId.make(`node-${ordinal}`);
        return {
          run: {
            id: runId,
            threadId,
            ordinal,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
            providerThreadId,
            rootNodeId,
            activeAttemptId: attemptId,
            userMessageId: MessageId.make(`msg-${ordinal}`),
            status: "starting",
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
          attempt: {
            id: attemptId,
            runId,
            attemptOrdinal: 1,
            rootNodeId,
            providerInstanceId,
            providerThreadId,
            providerTurnId: null,
            reason: "initial",
            status: "pending",
            startedAt: null,
            completedAt: null,
          },
          effectId: `effect:start:${ordinal}`,
        };
      };

      const s1 = makeStartingRun(1);
      const s2 = makeStartingRun(2);
      const s3 = makeStartingRun(3);

      yield* sink.writeWithEffects({
        events: [
          {
            id: EventId.make("cas-thread-created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
          ...[s1, s2, s3].flatMap((entry, idx) => [
            {
              id: EventId.make(`cas-run-${idx}`),
              type: "run.created" as const,
              threadId,
              runId: entry.run.id,
              nodeId: entry.run.rootNodeId!,
              providerInstanceId,
              occurredAt: now,
              payload: entry.run,
            },
            {
              id: EventId.make(`cas-attempt-${idx}`),
              type: "run-attempt.created" as const,
              threadId,
              runId: entry.run.id,
              nodeId: entry.run.rootNodeId!,
              providerInstanceId,
              occurredAt: now,
              payload: entry.attempt,
            },
          ]),
        ],
        effects: [s1, s2, s3].map((entry) => ({
          id: entry.effectId,
          commandId: CommandId.make(`cmd:${entry.effectId}`),
          threadId,
          request: { type: "provider-turn.start" as const, runId: entry.run.id },
        })),
      });

      // 1. Retried start (attempt_count >= 1) is rejected by cancelPendingById.
      const claimedForRetry = yield* outbox.claimNext({ workerId: "worker-retry" });
      if (Option.isNone(claimedForRetry)) return assert.fail("expected s1 claimed");
      assert.strictEqual(claimedForRetry.value.id, s1.effectId);
      assert.isTrue(
        yield* outbox.retry({
          effectId: s1.effectId,
          workerId: "worker-retry",
          error: "transient",
          delayMs: 0,
        }),
      );
      assert.isFalse(
        yield* outbox.cancelPendingById({
          effectId: s1.effectId,
          threadId,
          runId: s1.run.id,
          reason: "retried start should not cancel",
        }),
      );

      // 2. Partial CAS miss (s2 matches, s1 misses because attempt_count = 1) rolls back EVERYTHING.
      const seqBeforeRollback = yield* eventStore.latestSequence({ threadId });
      const opRollback = "00000000-0000-4000-8000-000000000701" as ThreadTaskRequestId;
      const rollbackResult = yield* sink.commitThreadTaskStop({
        threadId,
        commandId: CommandId.make(`tasks-stop:${opRollback}`),
        events: [
          {
            id: EventId.make("cas-should-rollback"),
            type: "run.updated",
            threadId,
            runId: s2.run.id,
            nodeId: s2.run.rootNodeId!,
            providerInstanceId,
            occurredAt: now,
            payload: { ...s2.run, status: "interrupted", completedAt: now },
          },
        ],
        cancelPendingStarts: [
          {
            effectId: s2.effectId,
            runId: s2.run.id,
            attemptId: s2.attempt.id,
            reason: "stop all",
          },
          {
            effectId: s1.effectId,
            runId: s1.run.id,
            attemptId: s1.attempt.id,
            reason: "stop all",
          },
        ],
        writeReceipt: stopStore.insertOperationInTransaction({
          operationId: opRollback,
          threadId,
          operationKind: "tasks",
          selectionKind: "all",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: EnvironmentId.make("env-local"),
          principal: "op",
          audience: "ordinary",
          canonicalRequestDigest: "a".repeat(64),
          targets: [
            {
              ordinal: 0,
              rowKey: "1".repeat(64) as ThreadTaskKey,
              action: "cancelStart",
              targetKind: "sync",
              outcome: { state: "confirmed", disposition: "cancelled" },
            },
          ],
        }),
      });
      assert.strictEqual(rollbackResult.status, "start_cas_missed");
      if (rollbackResult.status === "start_cas_missed") {
        assert.strictEqual(rollbackResult.missedEffectId, s1.effectId);
      }
      // Earlier matched s2 effect must still be pending, sequence unchanged, and receipt absent.
      const s2AfterRollback = yield* outbox.get(s2.effectId);
      assert.strictEqual(Option.getOrUndefined(s2AfterRollback)?.status, "pending");
      assert.strictEqual(yield* eventStore.latestSequence({ threadId }), seqBeforeRollback);
      assert.isTrue(Option.isNone(yield* stopStore.getOperation(opRollback)));

      // 3. Winning CAS cancels s2 cleanly and prevents later worker claim.
      const opWin = "00000000-0000-4000-8000-000000000702" as ThreadTaskRequestId;
      const winResult = yield* sink.commitThreadTaskStop({
        threadId,
        commandId: CommandId.make(`tasks-stop:${opWin}`),
        events: [
          {
            id: EventId.make("cas-win-run"),
            type: "run.updated",
            threadId,
            runId: s2.run.id,
            nodeId: s2.run.rootNodeId!,
            providerInstanceId,
            occurredAt: now,
            payload: { ...s2.run, status: "interrupted", completedAt: now },
          },
        ],
        cancelPendingStarts: [
          {
            effectId: s2.effectId,
            runId: s2.run.id,
            attemptId: s2.attempt.id,
            reason: "cancelled before start",
          },
        ],
        writeReceipt: stopStore.insertOperationInTransaction({
          operationId: opWin,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: EnvironmentId.make("env-local"),
          principal: "op",
          audience: "ordinary",
          canonicalRequestDigest: "b".repeat(64),
          targets: [
            {
              ordinal: 0,
              rowKey: "2".repeat(64) as ThreadTaskKey,
              action: "cancelStart",
              targetKind: "sync",
              outcome: { state: "confirmed", disposition: "cancelled" },
            },
          ],
        }),
      });
      assert.strictEqual(winResult.status, "committed");
      assert.strictEqual(
        Option.getOrUndefined(yield* outbox.get(s2.effectId))?.status,
        "cancelled",
      );
      assert.isTrue(Option.isSome(yield* stopStore.getOperation(opWin)));

      // 4. Event-free receipt commit writes receipt without advancing orchestration sequence.
      const seqBeforeEventFree = yield* eventStore.latestSequence({ threadId });
      const opEventFree = "00000000-0000-4000-8000-000000000703" as ThreadTaskRequestId;
      const eventFreeResult = yield* sink.commitThreadTaskStop({
        threadId,
        commandId: CommandId.make(`tasks-stop:${opEventFree}`),
        events: [],
        cancelPendingStarts: [],
        writeReceipt: stopStore.insertOperationInTransaction({
          operationId: opEventFree,
          threadId,
          operationKind: "tasks",
          selectionKind: "row",
          requestMethod: "applyThreadTaskAction",
          destinationEnvironmentId: EnvironmentId.make("env-local"),
          principal: "op",
          audience: "ordinary",
          canonicalRequestDigest: "c".repeat(64),
          targets: [
            {
              ordinal: 0,
              rowKey: "3".repeat(64) as ThreadTaskKey,
              action: "interruptTurn",
              targetKind: "provider",
              outcome: { state: "accepted" },
            },
          ],
        }),
      });
      assert.strictEqual(eventFreeResult.status, "committed");
      assert.strictEqual(yield* eventStore.latestSequence({ threadId }), seqBeforeEventFree);
      assert.isTrue(Option.isSome(yield* stopStore.getOperation(opEventFree)));
    }).pipe(Effect.provide(sharedLayer)),
);
