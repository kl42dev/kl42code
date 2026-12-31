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
  RuntimeRequestId,
  ThreadId,
  ThreadTaskKey,
  ThreadTaskRequestId,
  TurnItemId,
  type ContextPolicyAttachment,
  type ContextPolicyBinding,
  OrchestrationV2ThreadProjectionJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";

import * as Sqlite from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ThreadTaskStopStore from "./ThreadTaskStopStore.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import {
  piDurablePresentationFixtures,
  piDurablePresentationNotice,
} from "./testkit/PiDurableRecoveryPresentationFixtures.ts";
import {
  projectDomainEventForWire,
  projectStoredEventForWire,
  projectThreadProjectionForWire,
} from "./WireProjection.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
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
  Layer.provideMerge(Sqlite.layerMemory),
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
  "runs retirement work only for an accepted project deletion in its outer transaction",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const events = yield* EventStore.EventStoreV2;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const projectId = ProjectId.make("project-with-retirement");
      const now = DateTime.makeUnsafe("2026-12-01T10:00:00Z");
      const timestamp = DateTime.formatIso(now);
      const createId = CommandId.make("create-for-retirement");
      const deleteId = CommandId.make("delete-with-retirement");
      const base = {
        aggregateKind: "project" as const,
        aggregateId: projectId,
        occurredAt: timestamp,
        causationEventId: null,
        metadata: {},
      };
      yield* sink.commitProjectCommand({
        commandId: createId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: {
          ...base,
          commandId: createId,
          eventId: EventId.make("project-created-for-retirement"),
          correlationId: createId,
          type: "project.created",
          payload: {
            projectId,
            title: "Retirement",
            workspaceRoot: "/workspace/retirement",
            defaultModelSelection: null,
            scripts: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
      });
      const input = {
        commandId: deleteId,
        projectId,
        commandType: "project.delete",
        acceptedAt: now,
        event: {
          ...base,
          commandId: deleteId,
          eventId: EventId.make("project-deleted-with-retirement"),
          correlationId: deleteId,
          type: "project.deleted" as const,
          payload: { projectId, deletedAt: timestamp },
        },
      };
      yield* sql`CREATE TABLE fixture_retirement (id TEXT PRIMARY KEY)`;
      yield* sql`INSERT INTO fixture_retirement VALUES (${projectId})`;
      let callbacks = 0;
      const retirement = Effect.gen(function* () {
        assert.isTrue(Option.isSome(yield* Effect.serviceOption(sql.transactionService)));
        yield* sql`DELETE FROM fixture_retirement WHERE id = ${projectId}`;
        yield* sql.afterCommit(
          Effect.sync(() => {
            callbacks++;
          }),
        );
      });
      using publish = vi.spyOn(events, "publishCommitted");
      publish.mockImplementation(() =>
        Effect.gen(function* () {
          assert.isTrue(Option.isNone(yield* Effect.serviceOption(sql.transactionService)));
          assert.deepEqual(yield* sql`SELECT id FROM fixture_retirement`, []);
          assert.equal(callbacks, 1);
        }).pipe(Effect.orDie),
      );

      const refused = yield* sink
        .commitProjectCommand({
          ...input,
          retireProjectSkills: retirement.pipe(
            Effect.andThen(Effect.fail("cut before project COMMIT")),
          ),
        })
        .pipe(Effect.result);
      assert.equal(refused._tag, "Failure");
      assert.isNull(Option.getOrThrow(yield* projects.get(projectId)).deletedAt);
      assert.isTrue(Option.isNone(yield* receipts.getProjectByCommandId(deleteId)));
      assert.deepEqual(yield* sql`SELECT id FROM fixture_retirement`, [{ id: projectId }]);
      assert.equal(callbacks, 0);
      assert.equal(publish.mock.calls.length, 0);

      const deleteCommand = sink.commitProjectCommand({
        ...input,
        retireProjectSkills: retirement,
      });
      const nestedSql = yield* sql.withTransaction(deleteCommand).pipe(Effect.result);
      const nestedBatch = yield* sink.withProviderBatch(deleteCommand).pipe(Effect.result);
      for (const nested of [nestedSql, nestedBatch]) {
        assert.equal(nested._tag, "Failure");
        if (nested._tag === "Failure")
          assert.instanceOf(nested.failure, EventSink.EventSinkWriteError);
      }
      assert.isTrue(Option.isNone(yield* receipts.getProjectByCommandId(deleteId)));
      assert.deepEqual(yield* sql`SELECT id FROM fixture_retirement`, [{ id: projectId }]);

      const committed = yield* deleteCommand;
      assert.isTrue(committed.committed);
      assert.equal(publish.mock.calls.length, 1);
      assert.equal(callbacks, 1);
      assert.isNotNull(
        Option.getOrThrow(yield* projects.get(projectId, { includeDeleted: true })).deletedAt,
      );
      assert.deepEqual(yield* deleteCommand, { committed: false, receipt: committed.receipt });
      assert.equal(publish.mock.calls.length, 1);
      assert.equal(callbacks, 1);
    }).pipe(Effect.provide(sharedLayer)),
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

const makeBindingWatermarkFixture = (now: DateTime.Utc) => {
  const threadId = ThreadId.make("binding-watermark-thread");
  const providerInstanceId = ProviderInstanceId.make("claudeAgent");
  const driver = ProviderDriverKind.make("claudeAgent");
  const modelSelection = { instanceId: providerInstanceId, model: "claude-sonnet-4-6" };
  const attachment: ContextPolicyAttachment = {
    providerSessionId: ProviderSessionId.make("watermark-session"),
    providerThreadId: ProviderThreadId.make("watermark-provider-thread"),
    nativeThreadId: "watermark-native-thread",
    generation: "watermark-generation",
  };
  const binding = {
    key: { source: "baseline" },
    basis: { modelSelection, windowTokens: 200_000 },
    attachment,
    result: { status: "applied", target: { mode: "threshold", atTokens: 100_000 } },
  } as const satisfies ContextPolicyBinding;
  const launchBinding = (epoch: number): ContextPolicyBinding => ({
    ...binding,
    epoch,
    claudeLaunch: { state: "retained", modelSelection: null, thresholdTokens: null },
  });
  const threadCreated: OrchestrationV2DomainEvent = {
    id: EventId.make("watermark-thread-created"),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      id: threadId,
      projectId: ProjectId.make("watermark-project"),
      title: "Binding watermark",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection,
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
    },
  };
  const attached = {
    id: EventId.make("launch-session-attached"),
    type: "provider-session.attached",
    threadId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id: attachment.providerSessionId,
      driver,
      providerInstanceId,
      status: "ready",
      cwd: "/workspace",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilitiesV2,
      extensionStatuses: [],
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  } as const satisfies OrchestrationV2DomainEvent;
  const detached = {
    id: EventId.make("launch-session-detached"),
    type: "provider-session.detached",
    threadId,
    occurredAt: now,
    payload: { providerSessionId: attachment.providerSessionId, detachedAt: now },
  } as const satisfies OrchestrationV2DomainEvent;
  const snapshot = (input: {
    readonly id: string;
    readonly epoch?: number;
    readonly status?: "active" | "idle";
    readonly lastRunOrdinal?: number;
    readonly withBinding?: boolean;
  }): OrchestrationV2DomainEvent => ({
    id: EventId.make(input.id),
    type: "provider-thread.updated",
    threadId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id: attachment.providerThreadId,
      driver,
      providerInstanceId,
      providerSessionId: attachment.providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: attachment.nativeThreadId, strength: "strong" },
      nativeConversationHeadRef: null,
      status: input.status ?? "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: input.lastRunOrdinal ?? 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      goal: null,
      ...(input.withBinding === false
        ? {}
        : {
            contextPolicyBinding: {
              ...binding,
              ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
            },
          }),
      createdAt: now,
      updatedAt: now,
    },
  });
  return { threadId, attachment, threadCreated, snapshot, attached, detached, launchBinding };
};

it.effect("reads the committed policy owner from the projection after eviction", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const { threadId, threadCreated } = makeBindingWatermarkFixture(now);
    yield* sink.write({ events: [threadCreated] });
    const thread = yield* projections.getThread(threadId);
    using readThread = vi.spyOn(projections, "getThread");

    assert.isUndefined(yield* sink.readThreadContextPolicy(threadId));
    const commandId = CommandId.make("set-owner-policy");
    const contextPolicy = { mode: "off" } as const;
    yield* sink.commitCommand({
      commandId,
      commandType: "thread.context-policy.set",
      threadId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("owner-policy-set"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: { ...thread, contextPolicy, contextPolicyRevision: commandId },
        },
      ],
    });

    const deletedThreadId = (index: number) => ThreadId.make(`owner-deleted-${index}`);
    yield* sink.commitCommand({
      commandId: CommandId.make("delete-policy-owners"),
      commandType: "thread.delete",
      threadId: deletedThreadId(0),
      acceptedAt: now,
      effects: [],
      events: Array.from({ length: 4097 }, (_, index) => {
        const id = deletedThreadId(index);
        return {
          id: EventId.make(`owner-deletion-${index}`),
          type: "thread.deleted",
          threadId: id,
          occurredAt: now,
          payload: {
            ...thread,
            id,
            lineage: { ...thread.lineage, rootThreadId: id },
            deletedAt: now,
          },
        };
      }),
    });

    assert.isNull(yield* sink.readThreadContextPolicy(deletedThreadId(1)));
    assert.lengthOf(readThread.mock.calls, 0);
    assert.isNull(yield* sink.readThreadContextPolicy(deletedThreadId(0)));
    assert.deepInclude(yield* sink.readThreadContextPolicy(threadId), {
      projectId: thread.projectId,
      contextPolicy,
      contextPolicyRevision: commandId,
    });
    assert.deepEqual(readThread.mock.calls, [[deletedThreadId(0)], [threadId]]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps the binding epoch watermark on the stored row across rebinds, unbound writes, unrelated invalidations, and replay",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const now = yield* DateTime.now;
      const { threadId, attachment, threadCreated, snapshot } = makeBindingWatermarkFixture(now);
      const projected = () =>
        projections
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map((records) =>
              records.providerThreads.find((entry) => entry.id === attachment.providerThreadId),
            ),
          );

      yield* sink.write({ events: [threadCreated] });

      // 1. Stale write before a fresh rebind contributes its other fields without restoring the cleared binding.
      const delayedEpoch1BeforeRebind = snapshot({
        id: "evt-delayed-1-before-rebind",
        epoch: 1,
        status: "idle",
        lastRunOrdinal: 2,
      });
      yield* sink.write({
        events: [snapshot({ id: "evt-orig-1", epoch: 1, status: "active", lastRunOrdinal: 1 })],
      });
      const [cleared1] = yield* sink.invalidateContextPolicyBinding({
        eventId: EventId.make("evt-clear-1"),
        threadId,
        attachment,
        throughEpoch: 1,
        occurredAt: now,
      });
      assert.equal(
        cleared1?.event.type === "provider-thread.updated"
          ? cleared1.event.preserveActiveProviderThread
          : undefined,
        true,
      );
      assert.isUndefined((yield* projected())?.contextPolicyBinding);

      // An unbound update between clear and stale write must not wipe the stored epoch watermark.
      yield* sink.write({
        events: [
          snapshot({
            id: "evt-unbound-between",
            withBinding: false,
            status: "idle",
            lastRunOrdinal: 1,
          }),
        ],
      });
      yield* sink.write({ events: [delayedEpoch1BeforeRebind] });
      const afterStaleBeforeRebind = yield* projected();
      assert.isUndefined(afterStaleBeforeRebind?.contextPolicyBinding);
      assert.equal(afterStaleBeforeRebind?.status, "idle");
      assert.equal(afterStaleBeforeRebind?.lastRunOrdinal, 2);

      // 2. Stale write after a fresh rebind contributes its other fields and leaves the newer binding intact.
      yield* sink.write({
        events: [snapshot({ id: "evt-rebind-2", epoch: 2, status: "active", lastRunOrdinal: 2 })],
      });
      assert.equal((yield* projected())?.contextPolicyBinding?.epoch, 2);
      yield* sink.write({
        events: [
          snapshot({
            id: "evt-delayed-1-after-rebind",
            epoch: 1,
            status: "idle",
            lastRunOrdinal: 3,
          }),
        ],
      });
      const afterStaleAfterRebind = yield* projected();
      assert.equal(afterStaleAfterRebind?.contextPolicyBinding?.epoch, 2);
      assert.equal(afterStaleAfterRebind?.status, "idle");
      assert.equal(afterStaleAfterRebind?.lastRunOrdinal, 3);

      // 3. Stale writer held across 4,096 unrelated invalidations stays blocked (no FIFO eviction).
      const heldEpoch3 = snapshot({
        id: "evt-delayed-3",
        epoch: 3,
        status: "idle",
        lastRunOrdinal: 4,
      });
      yield* sink.write({
        events: [snapshot({ id: "evt-orig-3", epoch: 3, status: "active", lastRunOrdinal: 3 })],
      });
      yield* sink.invalidateContextPolicyBinding({
        eventId: EventId.make("evt-clear-3"),
        threadId,
        attachment,
        throughEpoch: 3,
        occurredAt: now,
      });
      for (let index = 0; index < 4_096; index += 1) {
        yield* sink.invalidateContextPolicyBinding({
          eventId: EventId.make(`evt-unrelated-clear-${index}`),
          threadId,
          attachment: {
            providerSessionId: ProviderSessionId.make(`other-session-${index}`),
            providerThreadId: ProviderThreadId.make(`other-provider-thread-${index}`),
            nativeThreadId: `other-native-thread-${index}`,
            generation: `other-generation-${index}`,
          },
          throughEpoch: 1,
          occurredAt: now,
        });
      }
      yield* sink.write({ events: [heldEpoch3] });
      const afterManyUnrelated = yield* projected();
      assert.isUndefined(afterManyUnrelated?.contextPolicyBinding);
      assert.equal(afterManyUnrelated?.lastRunOrdinal, 4);

      // 4. Rebuilding the projection from stored events preserves the row watermark.
      yield* replay.rebuild;
      yield* sink.write({
        events: [snapshot({ id: "evt-delayed-3-after-replay", epoch: 3, lastRunOrdinal: 5 })],
      });
      const afterReplayStale = yield* projected();
      assert.isUndefined(afterReplayStale?.contextPolicyBinding);
      assert.equal(afterReplayStale?.lastRunOrdinal, 5);

      // 5. Wire projection strips the server-internal watermark before delivery.
      const wireCleared = projectDomainEventForWire(cleared1!.event);
      assert.isUndefined(
        wireCleared.type === "provider-thread.updated"
          ? wireCleared.contextPolicyBindingEpoch
          : "unexpected",
      );

      // 6. An older row with NULL context_policy_binding_epoch_json still derives its floor from its stored binding.
      const sql = yield* SqlClient.SqlClient;
      yield* sink.write({
        events: [snapshot({ id: "evt-rebind-4", epoch: 4, status: "active", lastRunOrdinal: 6 })],
      });
      yield* sql`
        UPDATE orchestration_v2_projection_provider_threads
        SET context_policy_binding_epoch_json = NULL
        WHERE provider_thread_id = ${attachment.providerThreadId}
      `;
      yield* sink.write({
        events: [snapshot({ id: "evt-stale-against-legacy-row", epoch: 2, lastRunOrdinal: 7 })],
      });
      const afterLegacyCheck = yield* projected();
      assert.equal(afterLegacyCheck?.contextPolicyBinding?.epoch, 4);
      assert.equal(afterLegacyCheck?.lastRunOrdinal, 7);

      // 7. Other providers' rows without a context policy leave the epoch column NULL.
      const codexInstanceId = ProviderInstanceId.make("codex");
      const codexDriver = ProviderDriverKind.make("codex");
      const codexProviderThreadId = ProviderThreadId.make("codex-provider-thread");
      yield* sink.write({
        events: [
          {
            id: EventId.make("evt-codex-thread-update"),
            type: "provider-thread.updated",
            threadId,
            driver: codexDriver,
            providerInstanceId: codexInstanceId,
            occurredAt: now,
            payload: {
              id: codexProviderThreadId,
              driver: codexDriver,
              providerInstanceId: codexInstanceId,
              providerSessionId: ProviderSessionId.make("codex-session"),
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: codexDriver,
                nativeId: "codex-native",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [],
              contextUsage: null,
              nativeMetadata: null,
              goal: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      const codexEpochRows = yield* sql<{
        readonly context_policy_binding_epoch_json: string | null;
      }>`
        SELECT context_policy_binding_epoch_json
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${codexProviderThreadId}
      `;
      assert.deepEqual(codexEpochRows, [{ context_policy_binding_epoch_json: null }]);

      // 8. A leading unbound update followed by a stale bound snapshot inside one ordered
      // EventSink.write batch produces the same unbound state and epoch floor as separate writes.
      yield* sink.write({
        events: [
          snapshot({ id: "evt-batch-rebind-2", epoch: 5, status: "active", lastRunOrdinal: 8 }),
        ],
      });
      const batched = yield* sink.write({
        events: [
          snapshot({
            id: "evt-batch-leading-unbound",
            withBinding: false,
            status: "idle",
            lastRunOrdinal: 8,
          }),
          snapshot({
            id: "evt-batch-trailing-stale",
            epoch: 4,
            status: "idle",
            lastRunOrdinal: 9,
          }),
        ],
      });
      assert.isUndefined(
        batched[0]?.event.type === "provider-thread.updated"
          ? batched[0].event.payload.contextPolicyBinding
          : "unexpected",
      );
      assert.isUndefined(
        batched[1]?.event.type === "provider-thread.updated"
          ? batched[1].event.payload.contextPolicyBinding
          : "unexpected",
      );
      const afterBatchedUnboundAndStale = yield* projected();
      assert.isUndefined(afterBatchedUnboundAndStale?.contextPolicyBinding);
      assert.equal(afterBatchedUnboundAndStale?.lastRunOrdinal, 9);

      // The epoch-5 floor remains distinct from the absent binding after the batch.
      yield* sink.write({
        events: [
          snapshot({
            id: "evt-after-batch-still-stale",
            epoch: 4,
            status: "idle",
            lastRunOrdinal: 10,
          }),
        ],
      });
      assert.isUndefined((yield* projected())?.contextPolicyBinding);

      // Separate writes produce the exact same unbound result.
      yield* sink.write({
        events: [
          snapshot({
            id: "evt-separate-rebind-6",
            epoch: 6,
            status: "active",
            lastRunOrdinal: 11,
          }),
        ],
      });
      yield* sink.write({
        events: [
          snapshot({
            id: "evt-separate-unbound",
            withBinding: false,
            status: "idle",
            lastRunOrdinal: 11,
          }),
        ],
      });
      yield* sink.write({
        events: [
          snapshot({
            id: "evt-separate-stale-5",
            epoch: 5,
            status: "idle",
            lastRunOrdinal: 12,
          }),
        ],
      });
      assert.isUndefined((yield* projected())?.contextPolicyBinding);

      // A leading unbound update followed by a newer epoch in the same batch still binds.
      yield* sink.write({
        events: [
          snapshot({
            id: "evt-batch-unbound-then-fresh-0",
            withBinding: false,
            status: "idle",
            lastRunOrdinal: 12,
          }),
          snapshot({
            id: "evt-batch-unbound-then-fresh-7",
            epoch: 7,
            status: "active",
            lastRunOrdinal: 13,
          }),
        ],
      });
      assert.equal((yield* projected())?.contextPolicyBinding?.epoch, 7);
    }).pipe(
      Effect.provide(
        ProjectionReplay.layer.pipe(
          Layer.provideMerge(EventSink.layer),
          Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
          Layer.provideMerge(Sqlite.layerMemory),
        ),
      ),
    ),
);

it.effect("keeps the invalidated binding epoch watermark across a server restart", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-eventsink-restart-",
    });
    const dbPath = path.join(directory, "statev2.sqlite");
    const now = yield* DateTime.now;
    const { threadId, attachment, threadCreated, snapshot } = makeBindingWatermarkFixture(now);

    const makeRuntimeLayer = () =>
      EventSink.layer.pipe(
        Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
        Layer.provide(Sqlite.layerFromPath(dbPath)),
      );

    const delayedAfterRestart = snapshot({
      id: "evt-stale-after-restart",
      epoch: 1,
      status: "idle",
      lastRunOrdinal: 2,
    });

    // Process 1: write epoch 1, then invalidate epoch 1.
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events: [threadCreated] });
      yield* sink.write({
        events: [snapshot({ id: "evt-before-restart", epoch: 1, status: "active" })],
      });
      yield* sink.invalidateContextPolicyBinding({
        eventId: EventId.make("evt-clear-before-restart"),
        threadId,
        attachment,
        throughEpoch: 1,
        occurredAt: now,
      });
    }).pipe(Effect.provide(makeRuntimeLayer()));

    // Process 2 (fresh EventSink / ProjectionStore over the same SQLite database): stale epoch-1 write stays blocked.
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* sink.write({ events: [delayedAfterRestart] });
      const row = (yield* projections.getThreadRecords(threadId, [
        "providerThreads",
      ])).providerThreads.find((entry) => entry.id === attachment.providerThreadId);
      assert.isUndefined(row?.contextPolicyBinding);
      assert.equal(row?.status, "idle");
      assert.equal(row?.lastRunOrdinal, 2);

      // A newer epoch still binds after the restart.
      yield* sink.write({
        events: [snapshot({ id: "evt-rebind-after-restart", epoch: 2, status: "idle" })],
      });
      const rebound = (yield* projections.getThreadRecords(threadId, [
        "providerThreads",
      ])).providerThreads.find((entry) => entry.id === attachment.providerThreadId);
      assert.equal(rebound?.contextPolicyBinding?.epoch, 2);
    }).pipe(Effect.provide(makeRuntimeLayer()));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each(["no window", "invalidation", "detach"] as const)(
  "counts SQL statements across an ordinary Claude turn after %s",
  (cause) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const { threadId, threadCreated, attachment, attached, detached, launchBinding, snapshot } =
        makeBindingWatermarkFixture(now);
      yield* sink.write({
        events: [
          threadCreated,
          ...(cause === "no window" ? [] : [attached]),
          snapshot({ id: "ordinary-idle", withBinding: false }),
        ],
      });
      if (cause !== "no window") {
        const applied = yield* sink.updateClaudeLaunchBinding({
          eventId: EventId.make("ordinary-previous-launch"),
          threadId,
          binding: launchBinding(1),
          occurredAt: now,
        });
        assert.lengthOf(applied, 1);
        if (cause === "detach") {
          yield* sink.write({ events: [detached] });
        } else {
          const cleared = yield* sink.invalidateContextPolicyBinding({
            eventId: EventId.make("ordinary-launch-invalidated"),
            threadId,
            attachment,
            throughEpoch: 1,
            occurredAt: now,
          });
          assert.lengthOf(cleared, 1);
        }
      }

      const counts: Array<{ phase: string; statements: number; transactionControls: number }> = [];
      for (const [phase, status] of [
        ["start", "active"],
        ["update", "active"],
        ["settlement", "idle"],
      ] as const) {
        let statements = 0;
        let transactionControls = 0;
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const operation = span.attributes.get("db.operation.name");
              if (operation === "BEGIN" || operation === "COMMIT") transactionControls += 1;
            };
            return span;
          },
        });
        yield* sink
          .write({
            events: [snapshot({ id: `ordinary-${phase}`, withBinding: false, status })],
          })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              Effect.sync(() => {
                statements += 1;
                return statement;
              }),
            ),
            Effect.withTracer(tracer),
          );
        counts.push({ phase, statements, transactionControls });
      }

      assert.deepEqual(counts, [
        { phase: "start", statements: cause === "detach" ? 8 : 7, transactionControls: 2 },
        { phase: "update", statements: 7, transactionControls: 2 },
        { phase: "settlement", statements: 7, transactionControls: 2 },
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps a binding written while an earlier clear awaits its post-commit work", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const { threadId, attachment, threadCreated, attached, launchBinding, snapshot } =
      makeBindingWatermarkFixture(now);
    yield* sink.write({
      events: [threadCreated, attached, snapshot({ id: "two-writer-row", withBinding: false })],
    });
    const write = (eventId: string, binding: ContextPolicyBinding) =>
      sink.updateClaudeLaunchBinding({
        eventId: EventId.make(eventId),
        threadId,
        binding,
        occurredAt: now,
      });
    assert.lengthOf(yield* write("two-writer-first-binding", launchBinding(1)), 1);

    const clearCommitted = yield* Deferred.make<void>();
    const releaseFirstWriter = yield* Deferred.make<void>();
    const secondBindingProjected = yield* Deferred.make<void>();
    const first = yield* sink
      .withProviderBatch(
        sql
          .afterCommit(
            Deferred.succeed(clearCommitted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirstWriter)),
            ),
          )
          .pipe(
            Effect.andThen(
              sink.invalidateContextPolicyBinding({
                eventId: EventId.make("two-writer-clear"),
                threadId,
                attachment,
                throughEpoch: 1,
                occurredAt: now,
              }),
            ),
          ),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(clearCommitted);

    const replacement = launchBinding(3);
    const second = yield* sink
      .withProviderBatch(
        write("two-writer-rebind", replacement).pipe(
          Effect.tap(() => Deferred.succeed(secondBindingProjected, undefined)),
        ),
      )
      .pipe(
        Effect.provideService(References.PreventSchedulerYield, true),
        Effect.forkScoped({ startImmediately: true }),
      );
    const projectedBeforeRelease = yield* Deferred.isDone(secondBindingProjected);
    yield* Deferred.succeed(releaseFirstWriter, undefined);
    assert.lengthOf(yield* Fiber.join(first), 1);
    assert.lengthOf(yield* Fiber.join(second), 1);
    assert.isTrue(
      projectedBeforeRelease,
      "the second writer can project before the first publishes",
    );

    yield* sink.write({ events: [snapshot({ id: "two-writer-snapshot", withBinding: false })] });
    const { providerThreads } = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
    assert.deepEqual(providerThreads[0]?.contextPolicyBinding, replacement);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads through a rolled-back Claude launch add once and then evicts it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const { threadId, threadCreated, attached, launchBinding, snapshot } =
      makeBindingWatermarkFixture(now);
    yield* sink.write({
      events: [
        threadCreated,
        attached,
        snapshot({ id: "rollback-binding-row", withBinding: false }),
      ],
    });
    const rolledBack = yield* sink
      .withProviderBatch(
        Effect.gen(function* () {
          const applied = yield* sink.updateClaudeLaunchBinding({
            eventId: EventId.make("rollback-binding"),
            threadId,
            binding: launchBinding(1),
            occurredAt: now,
          });
          assert.lengthOf(applied, 1);
          return yield* Effect.fail("rollback launch add" as const);
        }),
      )
      .pipe(Effect.flip);
    assert.equal(rolledBack, "rollback launch add");

    const lookups: number[] = [];
    for (const id of ["rollback-binding-first-snapshot", "rollback-binding-next-snapshot"]) {
      let bindingReads = 0;
      yield* sink.write({ events: [snapshot({ id, withBinding: false })] }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            if (
              statement
                .compile()[0]
                .includes("SELECT payload_json, context_policy_binding_epoch_json")
            )
              bindingReads += 1;
            return statement;
          }),
        ),
      );
      lookups.push(bindingReads);
    }
    const { providerThreads } = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
    assert.isUndefined(providerThreads[0]?.contextPolicyBinding);
    assert.deepEqual(lookups, [1, 0]);
  }).pipe(Effect.provide(layer)),
);

it.effect("preserves the live Claude binding when the aborted rebind's session detaches", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const { threadId, threadCreated, attached, detached, launchBinding, snapshot } =
      makeBindingWatermarkFixture(now);
    const liveRow = snapshot({ id: "live-binding-row", withBinding: false });
    assert(liveRow.type === "provider-thread.updated");
    yield* sink.write({ events: [threadCreated, attached, liveRow] });
    const liveBinding = launchBinding(1);
    const write = (eventId: string, binding: ContextPolicyBinding) =>
      sink.updateClaudeLaunchBinding({
        eventId: EventId.make(eventId),
        threadId,
        binding,
        occurredAt: now,
      });
    const storedBinding = projections
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(
        Effect.map(
          ({ providerThreads }) =>
            providerThreads.find((row) => row.id === liveRow.payload.id)?.contextPolicyBinding,
        ),
      );
    assert.lengthOf(yield* write("live-launch-binding", liveBinding), 1);

    const abortedSessionId = ProviderSessionId.make("watermark-aborted-session");
    const abortedBinding = {
      ...launchBinding(2),
      attachment: {
        ...liveBinding.attachment,
        providerSessionId: abortedSessionId,
        generation: "watermark-aborted-generation",
      },
    };
    const rolledBack = yield* sink
      .withProviderBatch(
        Effect.gen(function* () {
          yield* sink.write({
            events: [
              {
                ...attached,
                id: EventId.make("aborted-session-attached"),
                payload: { ...attached.payload, id: abortedSessionId },
              },
              {
                ...liveRow,
                id: EventId.make("aborted-binding-row"),
                payload: { ...liveRow.payload, providerSessionId: abortedSessionId },
              },
            ],
          });
          assert.lengthOf(yield* write("aborted-launch-rebind", abortedBinding), 1);
          assert.deepEqual(yield* storedBinding, abortedBinding);
          return yield* Effect.fail("rollback launch rebind" as const);
        }),
      )
      .pipe(Effect.flip);
    assert.equal(rolledBack, "rollback launch rebind");

    yield* sink.write({
      events: [
        {
          ...detached,
          id: EventId.make("aborted-session-detached"),
          payload: { ...detached.payload, providerSessionId: abortedSessionId },
        },
      ],
    });
    assert.deepEqual(yield* storedBinding, liveBinding);
    yield* sink.write({
      events: [snapshot({ id: "live-binding-next-snapshot", withBinding: false })],
    });
    assert.deepEqual(yield* storedBinding, liveBinding);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "preserves live Claude launch evidence through snapshots and fences it on exit or detach",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const { threadId, attachment, threadCreated, attached, detached, launchBinding, snapshot } =
        makeBindingWatermarkFixture(now);
      const original = snapshot({ id: "launch-row", epoch: 5, status: "active" });
      assert(original.type === "provider-thread.updated");
      const binding = launchBinding(5);
      const projected = () =>
        projections
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map((records) =>
              records.providerThreads.find((row) => row.id === attachment.providerThreadId),
            ),
          );
      yield* sink.write({
        events: [
          threadCreated,
          attached,
          snapshot({ id: "launch-unbound", withBinding: false, status: "active" }),
        ],
      });
      const write = (eventId: string, value: typeof binding) =>
        sink.updateClaudeLaunchBinding({
          eventId: EventId.make(eventId),
          threadId,
          binding: value,
          occurredAt: now,
        });
      const [bound] = yield* sink.withProviderBatch(
        Effect.gen(function* () {
          const bound = yield* write("launch-confirmed", binding);
          yield* sink.write({
            events: [snapshot({ id: "launch-same-transaction", withBinding: false })],
          });
          return bound;
        }),
      );
      assert(bound?.event.type === "provider-thread.updated");
      assert.isTrue(bound.event.preserveActiveProviderThread);
      assert.deepEqual((yield* projected())?.contextPolicyBinding, binding);
      const omitted = snapshot({ id: "launch-omitted", withBinding: false, lastRunOrdinal: 2 });
      yield* sink.write({
        events: [omitted, snapshot({ id: "launch-old", epoch: 3, lastRunOrdinal: 3 })],
      });
      const current = yield* projected();
      assert.deepEqual(current?.contextPolicyBinding, binding);
      assert.equal(current?.lastRunOrdinal, 3);
      yield* sink.invalidateContextPolicyBinding({
        eventId: EventId.make("launch-exit"),
        threadId,
        attachment,
        throughEpoch: 5,
        occurredAt: now,
      });
      assert.isUndefined((yield* projected())?.contextPolicyBinding);
      assert.deepEqual(yield* write("launch-late", binding), []);
      yield* write("launch-rebind", { ...binding, epoch: 6 });
      assert.equal((yield* projected())?.contextPolicyBinding?.epoch, 6);
      yield* sink.write({
        events: [detached, snapshot({ id: "launch-after-detach", withBinding: false })],
      });
      assert.isUndefined((yield* projected())?.contextPolicyBinding);
      assert.deepEqual(yield* write("launch-detached-late", { ...binding, epoch: 7 }), []);
      yield* sink.write({ events: [{ ...attached, id: EventId.make("launch-new-generation") }] });
      const rebound = {
        ...binding,
        attachment: { ...attachment, generation: "new-generation" },
        epoch: 1,
      };
      yield* write("launch-fresh-generation", rebound);
      assert.deepEqual((yield* projected())?.contextPolicyBinding, rebound);
      yield* sink.write({
        events: [
          {
            ...original,
            id: EventId.make("launch-full-row-from-another-query"),
            payload: { ...original.payload, contextPolicyBinding: { ...binding, epoch: 50 } },
          },
        ],
      });
      assert.deepEqual((yield* projected())?.contextPolicyBinding, rebound);
      const newer = snapshot({ id: "launch-replaced-by-newer-binding", epoch: 2 });
      assert(newer.type === "provider-thread.updated");
      const newerBinding = {
        ...newer.payload.contextPolicyBinding!,
        attachment: rebound.attachment,
      };
      yield* sink.write({
        events: [{ ...newer, payload: { ...newer.payload, contextPolicyBinding: newerBinding } }],
      });
      assert.deepEqual((yield* projected())?.contextPolicyBinding, newerBinding);
      yield* sink.invalidateContextPolicyBinding({
        eventId: EventId.make("old-launch-invalidated-after-replacement"),
        threadId,
        attachment: rebound.attachment,
        throughEpoch: 1,
        occurredAt: now,
      });
      assert.deepEqual((yield* projected())?.contextPolicyBinding, newerBinding);
      yield* write("launch-rebound-after-ordinary-replacement", { ...rebound, epoch: 3 });
      assert.equal((yield* projected())?.contextPolicyBinding?.epoch, 3);
      yield* sink.write({
        events: [
          {
            ...attached,
            id: EventId.make("launch-retired-on-restart"),
            type: "provider-session.updated",
            payload: { ...attached.payload, status: "stopped" },
          },
        ],
      });
      assert.isUndefined((yield* projected())?.contextPolicyBinding);
      assert.deepEqual(yield* write("launch-after-server-stop", { ...rebound, epoch: 4 }), []);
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

      const failedOperation = ThreadTaskRequestId.make("00000000-0000-4000-8000-000000000704");
      const receiptFailure = yield* sink
        .commitThreadTaskStop({
          threadId,
          commandId: CommandId.make("composer-receipt-write-failure"),
          events: [
            {
              id: EventId.make("composer-rollback"),
              type: "run.updated",
              threadId,
              runId: s3.run.id,
              occurredAt: now,
              payload: { ...s3.run, status: "interrupted", completedAt: now },
            },
          ],
          cancelPendingStarts: [
            {
              effectId: s3.effectId,
              runId: s3.run.id,
              attemptId: s3.attempt.id,
              reason: "fixture",
            },
          ],
          verifyAuthorized: Effect.succeed(true),
          beforeMutation: Effect.undefined,
          writeReceipt: stopStore
            .insertOperationInTransaction({
              operationId: failedOperation,
              threadId: ThreadId.make(`peer-receive:${threadId}`),
              operationKind: "composer",
              selectionKind: "row",
              requestMethod: "composer.stop.receive.v3",
              destinationEnvironmentId: EnvironmentId.make("env-local"),
              principal: "peer",
              audience: "linked",
              canonicalRequestDigest: "a".repeat(64),
              targets: [
                {
                  ordinal: 0,
                  rowKey: ThreadTaskKey.make("1".repeat(64)),
                  action: "cancelRemoteDelegateStart",
                  targetKind: "sync",
                  outcome: { state: "confirmed", disposition: "cancelled" },
                },
              ],
            })
            .pipe(Effect.andThen(Effect.fail("failed to write receipt"))),
        })
        .pipe(Effect.flip);
      assert.equal(receiptFailure, "failed to write receipt");
      assert.isTrue(Option.isNone(yield* stopStore.getOperation(failedOperation)));
      assert.equal(Option.getOrThrow(yield* outbox.get(s3.effectId)).status, "pending");
      const projected = yield* ProjectionStore.ProjectionStoreV2.use((store) =>
        store.getThreadRecords(threadId, ["runs"], { runIds: [s3.run.id] }),
      );
      assert.equal(projected.runs[0]?.status, "starting");

      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_pi_durable_protected_steers
          (effect_id, thread_id, message_id, source_effect_id, text, follow_run_id,
            follow_attempt_id, follow_root_node_id, queue_ordinal, promoted, stop_sequence)
        VALUES ('slot', ${threadId}, ${s3.run.userMessageId}, 'start', 'fixture',
          ${s3.run.id}, ${s3.attempt.id}, ${s3.attempt.rootNodeId}, 3, 1, 0)
      `;
      const occupied = yield* sink.commitThreadTaskStop({
        threadId,
        commandId: CommandId.make("composer-occupied-slot"),
        events: [],
        cancelPendingStarts: [],
        queueMutations: [{ runId: s3.run.id }],
        guardQueueSlots: true,
        verifyAuthorized: Effect.succeed(true),
        beforeMutation: Effect.undefined,
        writeReceipt: Effect.die("A protected slot must refuse before the receipt"),
      });
      assert.equal(occupied.status, "queue_cas_missed");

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

it.effect(
  "routes selective lifecycle waits by type without waking on child transcript events while keeping viewers and turn-item streams thread-scoped",
  () =>
    Effect.gen(function* () {
      let counting = false;
      let postCommit = false;
      let rawTranscriptReads = 0;
      let rawOtherThreadReads = 0;
      let expectedWatermarks = 4;
      let watermarksSeen = 0;
      let watermarksReady = yield* Deferred.make<void>();
      const childId = ThreadId.make("thread:routing-child");
      const otherId = ThreadId.make("thread:routing-other");

      const instrumentedEventStore = Layer.effect(
        EventStore.EventStoreV2,
        Effect.gen(function* () {
          const inner = yield* EventStore.EventStoreV2;
          return {
            ...inner,
            latestSequence: (input) =>
              inner.latestSequence(input).pipe(
                Effect.tap(() =>
                  Effect.suspend(() => {
                    watermarksSeen += 1;
                    return watermarksSeen === expectedWatermarks
                      ? Deferred.succeed(watermarksReady, undefined).pipe(Effect.asVoid)
                      : Effect.void;
                  }),
                ),
              ),
            publishCommitted: (events) =>
              inner.publishCommitted(events).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    postCommit = true;
                  }),
                ),
              ),
            append: (input) =>
              Effect.sync(() => {
                postCommit = false;
              }).pipe(
                Effect.andThen(inner.append(input)),
                Effect.map((stored) =>
                  stored.map(
                    (item) =>
                      new Proxy(item, {
                        get(target, prop, receiver) {
                          if (counting && postCommit && prop === "sequence") {
                            if (
                              target.event.threadId === childId &&
                              target.event.type === "turn-item.updated"
                            ) {
                              rawTranscriptReads += 1;
                            }
                            if (target.event.threadId === otherId) {
                              rawOtherThreadReads += 1;
                            }
                          }
                          return Reflect.get(target, prop, receiver);
                        },
                      }) as OrchestrationV2StoredEvent,
                  ),
                ),
              ),
          };
        }),
      ).pipe(Layer.provide(EventStore.layer));

      const routingLayer = EventSink.layerFromStores.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            CommandReceiptStore.layer,
            EffectOutbox.layer,
            instrumentedEventStore,
            ProjectionStore.layer,
            ProjectStore.layer,
            TurnItemPositionStore.layer,
            ThreadViewers.layer,
          ),
        ),
        Layer.provideMerge(Sqlite.layerMemory),
      );

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = DateTime.makeUnsafe("2026-12-31T12:00:00.000Z");
        const instanceId = ProviderInstanceId.make("codex");
        const driver = ProviderDriverKind.make("codex");
        const selection = { instanceId, model: "gpt-5.4" };
        const makeThread = (id: ThreadId): OrchestrationV2AppThread => ({
          createdBy: "user",
          creationSource: "web",
          id,
          projectId: ProjectId.make("project:routing"),
          title: id,
          providerInstanceId: instanceId,
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        });
        const created = yield* sink.write({
          events: [
            {
              id: EventId.make("ev:routing:create:child"),
              type: "thread.created",
              threadId: childId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: makeThread(childId),
            },
            {
              id: EventId.make("ev:routing:create:other"),
              type: "thread.created",
              threadId: otherId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: makeThread(otherId),
            },
          ],
        });
        const afterCreate = created.at(-1)!.sequence;

        // 1. MCP wait mix: four bounded typed child streams must never wake on child transcript events.
        const waitTypes = [
          "run.updated",
          "subagent.updated",
          "provider-thread.updated",
          "runtime-request.updated",
        ] as const;
        watermarksSeen = 0;
        expectedWatermarks = waitTypes.length;
        watermarksReady = yield* Deferred.make<void>();
        const waitFibers = yield* Effect.forEach(waitTypes, (eventType) =>
          sink
            .stream({ threadId: childId, afterSequence: afterCreate, eventType, bounded: true })
            .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped),
        );
        yield* Deferred.await(watermarksReady);

        const makeTranscriptItem = (
          threadId: ThreadId,
          index: number,
        ): OrchestrationV2DomainEvent => ({
          id: EventId.make(`ev:routing:item:${threadId}:${index}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:routing:${threadId}:${index}`),
            type: "reasoning",
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index,
            status: "running",
            title: `thought ${index}`,
            text: `step ${index}`,
            streaming: true,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        });

        counting = true;
        yield* sink.write({
          events: Array.from({ length: 128 }, (_, i) => makeTranscriptItem(childId, i + 1)),
        });

        const makeRun = (threadId: ThreadId, suffix: string): OrchestrationV2Run => ({
          id: RunId.make(`run:routing:${threadId}:${suffix}`),
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection: selection,
          providerThreadId: null,
          userMessageId: MessageId.make(`msg:routing:${threadId}:${suffix}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          queuePosition: null,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        });
        const lifecycle = yield* sink.write({
          events: [
            // Foreign-thread lifecycle event must be filtered out by threadId.
            {
              id: EventId.make("ev:routing:other-run"),
              type: "run.updated",
              threadId: otherId,
              runId: RunId.make(`run:routing:${otherId}:1`),
              occurredAt: now,
              payload: makeRun(otherId, "1"),
            },
            {
              id: EventId.make("ev:routing:child-run"),
              type: "run.updated",
              threadId: childId,
              runId: RunId.make(`run:routing:${childId}:1`),
              occurredAt: now,
              payload: makeRun(childId, "1"),
            },
            {
              id: EventId.make("ev:routing:child-subagent"),
              type: "subagent.updated",
              threadId: childId,
              occurredAt: now,
              payload: {
                id: NodeId.make("node:routing:subagent"),
                threadId: childId,
                runId: RunId.make(`run:routing:${childId}:1`),
                parentNodeId: NodeId.make("node:routing:root"),
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "work",
                title: "sub",
                model: null,
                status: "completed",
                result: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("ev:routing:child-pthread"),
              type: "provider-thread.updated",
              threadId: childId,
              occurredAt: now,
              payload: {
                id: ProviderThreadId.make("pthread:routing:child"),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: null,
                appThreadId: childId,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("ev:routing:child-request"),
              type: "runtime-request.updated",
              threadId: childId,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make("req:routing:child"),
                nodeId: NodeId.make("node:routing:root"),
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
        const received = yield* Effect.forEach(waitFibers, Fiber.join);
        counting = false;
        assert.strictEqual(rawTranscriptReads, 0);
        assert.deepEqual(
          received.map((chunk) => Array.from(chunk).map((stored) => stored.event.id)),
          [
            [lifecycle[1]!.event.id],
            [lifecycle[2]!.event.id],
            [lifecycle[3]!.event.id],
            [lifecycle[4]!.event.id],
          ],
        );

        // 2. Untyped viewers and turn-item.updated streams share the thread channel, ignore other
        // threads, survive viewer close, and lose/double nothing across close and reopen.
        const afterLifecycle = lifecycle.at(-1)!.sequence;
        const viewerScope = yield* Scope.make();
        const commandScope = yield* Scope.make();
        watermarksSeen = 0;
        expectedWatermarks = 2;
        watermarksReady = yield* Deferred.make<void>();
        const viewerFiber = yield* sink
          .stream({ threadId: childId, afterSequence: afterLifecycle, bounded: true })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkIn(viewerScope));
        const commandFiber = yield* sink
          .stream({
            threadId: childId,
            afterSequence: afterLifecycle,
            eventType: "turn-item.updated",
          })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkIn(commandScope));
        yield* Deferred.await(watermarksReady);

        rawOtherThreadReads = 0;
        counting = true;
        yield* sink.write({
          events: Array.from({ length: 16 }, (_, i) => makeTranscriptItem(otherId, i + 1)),
        });
        // Include a child run.updated alongside item 200 so the eventType filter behind the
        // thread channel is exercised (viewer gets both, commandFiber gets only turn-item.updated).
        const [childRunOnThread, firstChildItem] = yield* sink.write({
          events: [
            {
              id: EventId.make("ev:routing:child-run-thread-filter"),
              type: "run.updated",
              threadId: childId,
              runId: RunId.make(`run:routing:${childId}:2`),
              occurredAt: now,
              payload: { ...makeRun(childId, "2"), ordinal: 2 },
            },
            makeTranscriptItem(childId, 200),
          ],
        });
        const viewerEvents = Array.from(yield* Fiber.join(viewerFiber));
        assert.strictEqual(rawOtherThreadReads, 0);
        assert.deepEqual(
          viewerEvents.map((stored) => stored.sequence),
          [childRunOnThread!.sequence, firstChildItem!.sequence],
        );

        // Close viewer while turn-item.updated stream stays subscribed on the same thread.
        yield* Scope.close(viewerScope, Exit.void);
        const [secondChildItem] = yield* sink.write({
          events: [makeTranscriptItem(childId, 201)],
        });
        const commandEvents = Array.from(yield* Fiber.join(commandFiber));
        counting = false;
        assert.deepEqual(
          commandEvents.map((stored) => stored.sequence),
          [firstChildItem!.sequence, secondChildItem!.sequence],
        );

        // Close last thread-channel subscriber, write while closed, then reopen and verify handoff.
        yield* Scope.close(commandScope, Exit.void);
        const [whileClosed] = yield* sink.write({
          events: [makeTranscriptItem(childId, 202)],
        });
        watermarksSeen = 0;
        expectedWatermarks = 1;
        watermarksReady = yield* Deferred.make<void>();
        const reopenedFiber = yield* sink
          .stream({ threadId: childId, afterSequence: secondChildItem!.sequence, bounded: true })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped);
        yield* Deferred.await(watermarksReady);
        const [afterReopen] = yield* sink.write({
          events: [makeTranscriptItem(childId, 203)],
        });
        const reopenedEvents = Array.from(yield* Fiber.join(reopenedFiber));
        assert.deepEqual(
          reopenedEvents.map((stored) => stored.sequence),
          [whileClosed!.sequence, afterReopen!.sequence],
        );
      }).pipe(Effect.provide(routingLayer));
    }),
);
