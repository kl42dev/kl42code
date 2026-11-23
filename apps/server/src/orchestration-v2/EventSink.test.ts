import { assert, it } from "@effect/vitest";
import {
  CommandId,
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
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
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

it.effect("scrubs direct-written provider session and error events while keeping user prose", () =>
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
      capabilities: {
        turns: {
          supportsLiveSteering: false,
          supportsNativeCompaction: false,
          supportsNativeGoals: false,
          exposesNativeTurnId: false,
        },
        threads: {
          supportsNativeFork: false,
          supportsNativeRollback: false,
          supportsResumeAfterRestart: false,
          canForkWhileSourceRunning: false,
        },
        approvals: {
          supportsCommandApproval: false,
          supportsFileChangeApproval: false,
          supportsUserInput: false,
        },
        checkpointing: { providerCanRollbackConversation: false },
        media: { supportsImageAttachments: false, supportsFileAttachments: false },
      },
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
      ["U0lOS0VYVA==", "U0lOS0VSUg==", "UVVFVUVEQ0FOQVJZ"].map((canary) =>
        storedJson.includes(canary),
      ),
      [false, false, false],
    );
    assert.isTrue(storedJson.includes("VVNFUlBST1NF"));

    const projection = yield* projections.getThreadRecords(threadId, [
      "providerSessions",
      "turnItems",
    ]);
    const projectedSession = projection.providerSessions.find((entry) => entry.id === session.id);
    assert.equal(projectedSession?.lastError, "Err [image omitted]");
    assert.deepEqual(projectedSession?.extensionStatuses, [
      { key: "ext:1", text: "Ext [image omitted]" },
    ]);
    const projectedError = projection.turnItems.find((entry) => entry.id === queuedError.id);
    assert.equal(
      projectedError?.type === "error" ? projectedError.failure.message : null,
      "Queued failure [image omitted]",
    );
    const projectedNotice = projection.turnItems.find((entry) => entry.id === userSteerNotice.id);
    assert.equal(
      projectedNotice?.type === "system_notice" ? projectedNotice.message : null,
      userSteerNotice.message,
    );
  }).pipe(Effect.provide(layer)),
);
