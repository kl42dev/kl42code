import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
  OrchestrationV2ThreadProjectionJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  piDurablePresentationFixtures,
  piDurablePresentationNotice,
} from "./testkit/PiDurableRecoveryPresentationFixtures.ts";
import { projectStoredEventForWire, projectThreadProjectionForWire } from "./WireProjection.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(Sqlite.layerMemory),
);
const encodeThreadProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const decodeThreadProjection = Schema.decodeEffect(OrchestrationV2ThreadProjectionJson);
const decodeLegacyNotice = Schema.decodeUnknownEffect(
  Schema.Struct({
    type: Schema.Literal("system_notice"),
    message: Schema.String,
    level: Schema.String,
  }),
);

it.effect(
  "replays recovery notices and a queued steer handoff with their original item identities",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const store = yield* EventStore.EventStoreV2;
      const at = DateTime.makeUnsafe("2026-11-24T00:00:00Z");
      const threadId = ThreadId.make("durable-presentation");
      const instanceId = ProviderInstanceId.make("piDurable_fixture");
      const modelSelection = { instanceId, model: "fixture" };
      const original: OrchestrationV2Run = {
        id: RunId.make("durable-original"),
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("original-input"),
        rootNodeId: null,
        activeAttemptId: RunAttemptId.make("durable-attempt"),
        status: "running",
        requestedAt: at,
        startedAt: at,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const cases = piDurablePresentationFixtures({
        threadId,
        runId: original.id,
        attemptId: RunAttemptId.make("durable-attempt"),
      });
      const base = { threadId, occurredAt: at };
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        title: "Pi Durable recovery presentation",
        projectId: ProjectId.make("durable-project"),
        providerInstanceId: instanceId,
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        deletedAt: null,
        settledAt: null,
        settledOverride: null,
        lastVisitedAt: null,
      };
      const steerMessage: OrchestrationV2ConversationMessage = {
        id: MessageId.make("late-steer-message"),
        threadId,
        runId: original.id,
        nodeId: null,
        role: "user",
        text: "Check the next case.",
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
        createdBy: "user",
        creationSource: "web",
      };
      const steerItem = {
        id: TurnItemId.make("late-steer-item"),
        threadId,
        runId: original.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        title: null,
        status: "completed",
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "user_message",
        messageId: steerMessage.id,
        inputIntent: "steer",
        text: steerMessage.text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      } as const satisfies OrchestrationV2TurnItem;
      const putRun = (id: string, payload: OrchestrationV2Run) => ({
        ...base,
        id: EventId.make(id),
        type: "run.updated" as const,
        payload,
      });
      yield* sink.write({
        events: [
          { ...base, id: EventId.make("created"), type: "thread.created", payload: thread },
          putRun("reconnecting", { ...original, managedHostRecovery: cases.reconnecting.run }),
          { ...base, id: EventId.make("steer"), type: "message.updated", payload: steerMessage },
          {
            ...base,
            id: EventId.make("steer-item"),
            type: "turn-item.updated",
            payload: steerItem,
          },
        ],
      });
      const reconnecting = yield* projections.getThreadSnapshot(threadId);
      assert.deepEqual(
        reconnecting.projection.runs[0]?.managedHostRecovery,
        cases.reconnecting.run,
      );
      const reconnectingShell = yield* projections.getThreadShell(threadId);
      assert.deepEqual(reconnectingShell?.managedHostRecovery, cases.reconnecting.run);
      assert.isNull(reconnectingShell?.activityRunStatus);
      assert.isNull(reconnectingShell?.activityRunStartedAt);
      assert.equal(reconnectingShell?.activeRunId, original.id);
      yield* sink.write({ events: [putRun("reconnected", original)] });
      const connected = yield* projections.getThreadSnapshot(threadId);
      assert.isUndefined(connected.projection.runs[0]?.managedHostRecovery);
      assert.isEmpty(
        connected.projection.turnItems.filter((item) => item.type === "system_notice"),
      );

      // A queued Pi Durable failure hold must not suppress an independently live Codex run in the shell.
      const mixedThreadId = ThreadId.make("mixed-provider-thread");
      const codexInstanceId = ProviderInstanceId.make("codex");
      const codexRun: OrchestrationV2Run = {
        ...original,
        id: RunId.make("running-codex"),
        threadId: mixedThreadId,
        providerInstanceId: codexInstanceId,
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      };
      const queuedPiHold: OrchestrationV2Run = {
        ...original,
        id: RunId.make("queued-pi-hold"),
        threadId: mixedThreadId,
        ordinal: 2,
        activeAttemptId: null,
        startedAt: null,
        status: "queued",
        queueHeld: true,
        managedHostRecovery: { state: "blocked", blocker: "repeated-failure" },
      };
      yield* sink.write({
        events: [
          {
            ...base,
            id: EventId.make("mixed-created"),
            threadId: mixedThreadId,
            type: "thread.created",
            payload: {
              ...thread,
              id: mixedThreadId,
              providerInstanceId: codexInstanceId,
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            },
          },
          {
            ...base,
            id: EventId.make("mixed-codex-running"),
            threadId: mixedThreadId,
            runId: codexRun.id,
            type: "run.updated",
            payload: codexRun,
          },
          {
            ...base,
            id: EventId.make("mixed-pi-queued-hold"),
            threadId: mixedThreadId,
            runId: queuedPiHold.id,
            type: "run.updated",
            payload: queuedPiHold,
          },
        ],
      });
      const mixedShell = yield* projections.getThreadShell(mixedThreadId);
      const mixedProjection = (yield* projections.getThreadSnapshot(mixedThreadId)).projection;
      const mixedInMemoryShell = ProjectionStore.threadShellFromProjection(mixedProjection);
      for (const shell of [mixedShell, mixedInMemoryShell]) {
        assert.equal(shell?.activeRunId, codexRun.id);
        assert.equal(shell?.activityRunStatus, "running");
        assert.isNotNull(shell?.activityRunStartedAt);
        assert.isUndefined(shell?.managedHostRecovery);
      }

      const warning = piDurablePresentationNotice({
        run: original,
        noticeCode: "pi-durable-shell-teardown-unconfirmed",
        itemId: "durable-thread-crashed-launch-warning",
        eventId: "crashed-launch-warning",
        at,
      });
      const followUp: OrchestrationV2Run = {
        ...original,
        id: RunId.make("durable-follow-up"),
        ordinal: 2,
        userMessageId: steerMessage.id,
        activeAttemptId: null,
        startedAt: null,
        status: "queued",
      };
      yield* sink.write({
        events: [
          warning,
          putRun("finished-original", { ...original, status: "completed", completedAt: at }),
          putRun("queued-follow-up", followUp),
          {
            ...base,
            id: EventId.make("move-steer"),
            type: "message.updated",
            payload: { ...steerMessage, runId: followUp.id },
          },
          {
            ...base,
            id: EventId.make("hidden-steer"),
            type: "turn-item.updated",
            payload: {
              ...steerItem,
              runId: followUp.id,
              inputIntent: "queued_turn",
              status: "pending",
            },
          },
        ],
      });
      const queued = yield* projections.getThreadSnapshot(threadId);
      assert.isFalse(
        queued.projection.visibleTurnItems.some((row) => row.item.id === steerItem.id),
      );
      assert.isUndefined(queued.projection.runs.find((run) => run.id === followUp.id)?.queueHeld);

      yield* sink.write({
        events: [
          { ...warning, id: EventId.make("replayed-warning") },
          putRun("started-follow-up", { ...followUp, status: "running", startedAt: at }),
          {
            ...base,
            id: EventId.make("visible-steer"),
            type: "turn-item.updated",
            payload: { ...steerItem, runId: followUp.id, inputIntent: "queued_turn" },
          },
        ],
      });
      const replay = yield* store
        .read({ afterSequence: queued.snapshotSequence, threadId })
        .pipe(Stream.map(projectStoredEventForWire), Stream.runCollect);
      assert.deepEqual(
        replay.flatMap(({ event }) =>
          event.type === "turn-item.updated" ? [event.payload.id] : [],
        ),
        [warning.payload.id, steerItem.id],
      );

      const fresh = (yield* projections.getThreadSnapshot(threadId)).projection;
      const wire = yield* encodeThreadProjection(projectThreadProjectionForWire(fresh));
      const reopened = yield* decodeThreadProjection(wire);
      assert.deepEqual(
        reopened.visibleTurnItems.map(({ item }) => [item.id, item.runId, item.type]),
        [
          [warning.payload.id, original.id, "system_notice"],
          [steerItem.id, followUp.id, "user_message"],
        ],
      );
      assert.deepEqual(
        reopened.messages.filter(({ id }) => id === steerMessage.id).map(({ runId }) => runId),
        [followUp.id],
      );
      const notice = wire.turnItems.find((item) => item.type === "system_notice");
      assert.equal(notice?.noticeCode, warning.payload.noticeCode);
      assert.deepEqual(yield* decodeLegacyNotice(notice), {
        type: "system_notice",
        level: "warning",
        message: warning.payload.message,
      });
    }).pipe(Effect.provide(layer)),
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
