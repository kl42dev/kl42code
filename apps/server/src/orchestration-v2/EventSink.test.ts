import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  RunAttemptId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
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

it.effect("rolls back an interrupted durable unit and skips replay of a committed boundary", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("durable-unit");
    const runId = RunId.make("durable-unit-run");
    const attemptId = RunAttemptId.make("durable-unit-attempt");
    const providerInstanceId = ProviderInstanceId.make("private-pi");
    const effectId = "effect:durable-unit:start";
    const owner = { epoch: "10000000-0000-4000-8000-000000000001", controllerGeneration: 1 };
    const binding = { storageId: "20000000-0000-4000-8000-000000000001", conversationId: 1 };
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Initial",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "fixture" },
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
    const run: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection: thread.modelSelection,
      userMessageId: MessageId.make("durable-unit-message"),
      activeAttemptId: attemptId,
      providerThreadId: null,
      rootNodeId: NodeId.make("durable-unit-root"),
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("create-durable-unit"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        {
          id: EventId.make("start-durable-unit"),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: run,
        },
      ],
    });
    yield* sql`
      INSERT INTO orchestration_v2_pi_durable_deliveries
        (effect_id, operation, thread_id, instance_id, run_id, attempt_id, storage_id,
          conversation_id, phase, owner_epoch, controller_generation)
      VALUES (${effectId}, 'start', ${threadId}, ${providerInstanceId}, ${runId}, ${attemptId},
        ${binding.storageId}, ${binding.conversationId}, 'admitted', ${owner.epoch}, ${owner.controllerGeneration})
    `;
    const input = {
      version: 1,
      effectId,
      binding,
      owner,
      sourceId: "fixture-page:1",
      digest: "a".repeat(64),
      from: null,
      to: { token: "barrier:1", rawEntry: 18, revision: 1 },
      nativeCursor: { epoch: owner.epoch, sequence: 12 },
    } as const;
    const write = sink.writeWithEffects({
      events: [
        {
          id: EventId.make("durable-unit-update"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: { ...thread, title: "Committed" },
        },
      ],
      effects: [
        {
          id: "durable-unit-cleanup",
          commandId: CommandId.make("durable-unit-cleanup"),
          threadId,
          request: { type: "preview.cleanup" },
        },
      ],
    });
    const before = yield* sink.latestSequence({ threadId });
    const cut = yield* sink
      .commitPiDurableUnit(
        { boundary: input },
        write.pipe(Effect.andThen(Effect.fail("fixture cut"))),
      )
      .pipe(Effect.flip);
    assert.equal(cut, "fixture cut");
    assert.equal((yield* projections.getThread(threadId)).title, "Initial");
    assert.equal(yield* sink.latestSequence({ threadId }), before);
    assert.isNull(yield* sink.getPiDurableCursor(effectId, binding));
    assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);

    assert.equal(
      yield* sink.commitPiDurableUnit({ boundary: input, ownedConversations: [2] }, write),
      "committed",
    );
    assert.equal((yield* projections.getThread(threadId)).title, "Committed");
    assert.deepInclude(yield* sink.getPiDurableCursor(effectId, binding), {
      nativeCursor: input.nativeCursor,
    });
    assert.deepEqual(yield* sql`SELECT raw_entry FROM orchestration_v2_pi_durable_cursors`, [
      { raw_entry: 18 },
    ]);
    assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, [
      { effect_id: "durable-unit-cleanup" },
    ]);
    assert.equal(
      yield* sink.commitPiDurableUnit({ boundary: input }, Effect.die("Replay rewrote the unit")),
      "duplicate",
    );
    assert.equal(
      yield* sink.commitPiDurableUnit(
        { boundary: { ...input, digest: "c".repeat(64) } },
        Effect.die("Conflicting replay rewrote the unit"),
      ),
      "conflict",
    );
    assert.equal(
      yield* sink.commitPiDurableUnit(
        {
          boundary: { ...input, owner: { ...owner, controllerGeneration: 2 } },
        },
        Effect.die("Stale owner rewrote the unit"),
      ),
      "conflict",
    );
    const { nativeCursor, ...page } = input;
    const next = {
      ...page,
      sourceId: "fixture-page:2",
      digest: "b".repeat(64),
      from: input.to,
      to: { token: "barrier:2", rawEntry: 36, revision: 2 },
    };
    assert.equal(
      yield* sink.commitPiDurableUnit(
        { boundary: { ...next, nativeCursor: { ...nativeCursor, sequence: 11 } } },
        Effect.die("An older feed position rewrote the unit"),
      ),
      "conflict",
    );
    assert.equal(yield* sink.commitPiDurableUnit({ boundary: next }, Effect.void), "committed");
    assert.deepInclude(yield* sink.getPiDurableCursor(effectId, binding), { nativeCursor });
    assert.deepEqual(yield* sql`SELECT raw_entry FROM orchestration_v2_pi_durable_cursors`, [
      { raw_entry: 36 },
    ]);
    const child = { ...input, binding: { ...binding, conversationId: 2 } };
    const grandchild = { ...input, binding: { ...binding, conversationId: 3 } };
    assert.equal(
      yield* sink.commitPiDurableUnit({ boundary: grandchild }, Effect.void),
      "conflict",
    );
    assert.equal(
      yield* sink.commitPiDurableUnit({ boundary: child, ownedConversations: [3] }, Effect.void),
      "committed",
    );
    assert.equal(
      yield* sink.commitPiDurableUnit({ boundary: grandchild }, Effect.void),
      "committed",
    );
  }).pipe(Effect.provide(layer)),
);
