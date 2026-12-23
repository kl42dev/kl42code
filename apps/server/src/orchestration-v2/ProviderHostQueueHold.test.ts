import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  CheckpointId,
  CheckpointRef,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
  type ThreadTaskKey,
  type ThreadTaskRequestId,
  TurnItemId,
} from "@t3tools/contracts";
import type {
  PiDurableDeliveryProof,
  PiDurablePreparedDelivery,
  PiDurableUnitBoundary,
} from "@t3tools/contracts/piDurableHost";
import {
  makePiDurableSessionRuntime,
  piDurableLinkedStartKey,
  PI_DURABLE_DRIVER,
} from "@t3tools/provider-pi-durable/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { OrchestrationEffectWorkerV2 } from "./EffectWorker.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { PeerAdmissionContext } from "./PeerAdmissionContext.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  type InsertThreadTaskStopTargetInput,
  ThreadTaskStopStore,
} from "./ThreadTaskStopStore.ts";

const instanceId = ProviderInstanceId.make("durable-work");
const codexInstanceId = ProviderInstanceId.make("codex");
const noProviderOperation = () => Effect.die("Provider activity is recorded by the test fixture");
const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
  {
    instanceId,
    driver: PI_DURABLE_DRIVER,
    getCapabilities: () => Effect.succeed(makePiDurableSessionRuntime.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: ({ providerSessionId, modelSelection }) =>
      Effect.map(DateTime.now, (now) => ({
        instanceId,
        driver: PI_DURABLE_DRIVER,
        providerSessionId,
        providerSession: {
          id: providerSessionId,
          driver: PI_DURABLE_DRIVER,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/fixture",
          model: modelSelection.model,
          capabilities: makePiDurableSessionRuntime.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.never,
        ensureThread: noProviderOperation,
        resumeThread: noProviderOperation,
        startTurn: noProviderOperation,
        steerTurn: noProviderOperation,
        interruptTurn: noProviderOperation,
        respondToRuntimeRequest: noProviderOperation,
        readThreadSnapshot: noProviderOperation,
        rollbackThread: noProviderOperation,
        forkThread: noProviderOperation,
      })),
  },
  {
    instanceId: codexInstanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: noProviderOperation,
  },
]);
const layerOrchestration = (db: SqlClient.SqlClient) =>
  ProviderReplayHarness.layerWithRegistry({ name: "managed-host-queue-hold" }, layerRegistry, {
    databaseLayer: Layer.succeed(SqlClient.SqlClient, db),
    runEffectWorker: false,
  });
const layerQueue = ProviderReplayHarness.layerWithRegistry(
  { name: "managed-host-queue-hold" },
  layerRegistry,
  { runEffectWorker: false },
);

const create = (threadId: ThreadId) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:managed-host-queue-hold"),
    title: "Managed host queue",
    modelSelection: { instanceId, model: "fixture/model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  }) satisfies OrchestrationV2ServerCommand;

const message = (threadId: ThreadId, text: string) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`command:${text}`),
    threadId,
    messageId: MessageId.make(`message:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  }) satisfies OrchestrationV2ServerCommand;

const stoppedThread = ThreadId.make("thread:stopped");
const otherThread = ThreadId.make("thread:other");
const newThread = ThreadId.make("thread:new");
const resumedThread = ThreadId.make("thread:after-resume");

const deliveries = {
  schedule: {
    ...message(stoppedThread, "scheduled-after-stop"),
    creationSource: "server",
    scheduledTaskId: ScheduledTaskId.make("scheduled:after-stop"),
  },
  agent: {
    ...message(otherThread, "agent-after-stop"),
    createdBy: "agent",
    creationSource: "mcp",
  },
  delegated: {
    ...message(newThread, "delegated-after-stop"),
    createdBy: "agent",
    creationSource: "server",
    dispatchMode: { type: "queue_after_active" },
    notification: {
      source: { kind: "delegated_task", taskIds: [NodeId.make("task:finished")] },
      outcome: "completed",
      summary: "Delegated task finished",
    },
  },
} as const satisfies Record<string, OrchestrationV2ServerCommand>;

const stopThread = Effect.fn("test.stopThread")(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch(create(stoppedThread));
  yield* orchestrator.dispatch(message(stoppedThread, "first"));
  yield* orchestrator.dispatch({
    ...message(stoppedThread, "queued-before-stop"),
    dispatchMode: { type: "queue_after_active" },
  });
  yield* orchestrator.dispatch({
    type: "thread.stop",
    commandId: CommandId.make("stop-thread"),
    threadId: stoppedThread,
  });
});

const assertHeld = Effect.fn("test.assertHeld")(function* (
  delivery: Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const { runs } = yield* orchestrator.getThreadProjection(delivery.threadId);
  const run = runs.find((run) => run.userMessageId === delivery.messageId);
  assert.deepEqual([run?.status, run?.queueHeld], ["queued", true]);
  const effects = yield* outbox.listByCommandId(delivery.commandId);
  assert.notInclude(
    effects.map((effect) => effect.request.type),
    "provider-turn.start",
  );
});

it.effect.each([
  ["schedule", "queued-run.start"],
  ["agent", "queue.resume"],
  ["delegated", "message"],
] as const)("holds a %s delivery across restart until a client uses %s", ([source, action]) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const delivery = deliveries[source];
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* stopThread();
      yield* orchestrator.dispatch(create(otherThread));
      yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
      const beforeRestart = {
        ...deliveries.schedule,
        commandId: CommandId.make("scheduled-before-restart"),
        messageId: MessageId.make("scheduled-before-restart"),
      };
      yield* orchestrator.dispatch(beforeRestart);
      yield* assertHeld(beforeRestart);
    }).pipe(Effect.provide(layerOrchestration(db)));

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.resumeQueuedRuns;
      if (delivery.threadId === newThread) yield* orchestrator.dispatch(create(newThread));
      yield* orchestrator.dispatch(delivery);
      yield* assertHeld(delivery);

      if (action === "message") {
        yield* orchestrator.dispatch(message(newThread, "client-resumes-host"));
      } else if (action === "queue.resume") {
        yield* orchestrator.dispatch({
          type: action,
          commandId: CommandId.make("resume-host-queue"),
          threadId: otherThread,
        });
      } else {
        const { runs } = yield* orchestrator.getThreadProjection(stoppedThread);
        yield* orchestrator.dispatch({
          type: action,
          commandId: CommandId.make("start-held-run"),
          threadId: stoppedThread,
          runId: runs[1]!.id,
        });
      }
    }).pipe(Effect.provide(layerOrchestration(db)));

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch(create(resumedThread));
      yield* orchestrator.dispatch({
        ...deliveries.agent,
        commandId: CommandId.make("agent-after-resume"),
        messageId: MessageId.make("agent-after-resume"),
        threadId: resumedThread,
      });
      const { runs } = yield* orchestrator.getThreadProjection(resumedThread);
      assert.equal(runs[0]?.status, "starting");
    }).pipe(Effect.provide(layerOrchestration(db)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps automation behind a held Pi Durable run without an instance hold", () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* stopThread().pipe(Effect.provide(layerOrchestration(db)));
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch(deliveries.schedule);
      yield* assertHeld(deliveries.schedule);
    }).pipe(Effect.provide(layerOrchestration(db)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  ["pending", "queue.resume"],
  ["claimed", "queue.resume"],
  ["pending", "queued-run.start"],
] as const)(
  "uses the queued start path for a %s start rewound by whole-host Stop and released by %s",
  ([start, type]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sink = yield* EventSinkV2;
      const initial = message(stoppedThread, "start-before-host-stop");
      yield* orchestrator.dispatch(create(stoppedThread));
      yield* orchestrator.dispatch(initial);
      const before = yield* runFor(initial);
      assert.equal(before.status, "starting");
      const original = yield* startEffectFor(initial.commandId);
      const reserved = yield* sink.getPiDurableDelivery(original.id);
      assert.isDefined(reserved?.creation);
      const oldClaim = start === "claimed" ? yield* claimStart(before.id) : undefined;
      const staleSend =
        oldClaim === undefined ? undefined : (yield* prepareFixtureStart(before, oldClaim)).grant;
      const cancellation =
        oldClaim === undefined
          ? undefined
          : yield* outbox
              .awaitCancellation(oldClaim.id)
              .pipe(Effect.forkChild({ startImmediately: true }));

      yield* orchestrator.withProviderQueuesHeld(
        instanceId,
        Effect.gen(function* () {
          assert.include(yield* runFor(initial), { status: "queued", queueHeld: true });
          yield* assertRetiredStart(original.id);
          assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
        }),
      );
      if (cancellation !== undefined) yield* Fiber.join(cancellation);
      const release = { commandId: CommandId.make("release-rewound-run"), threadId: stoppedThread };
      yield* orchestrator.dispatch(
        type === "queue.resume" ? { ...release, type } : { ...release, type, runId: before.id },
      );

      const resumed = yield* runFor(initial);
      assert.include(resumed, {
        status: "starting",
        activeAttemptId: before.activeAttemptId,
        ordinal: before.ordinal,
      });
      const next = yield* claimStart(before.id);
      assert.notEqual(next.id, original.id);
      assert.equal(next.attemptCount, 1);
      const current = yield* sink.getPiDurableDelivery(next.id);
      assert.isDefined(current?.creation);
      assert.equal(current.fence, null);
      assert.notEqual(current.binding.storageId, reserved.binding.storageId);
      assert.notEqual(current.creation.creationId, reserved.creation.creationId);
      if (staleSend !== undefined) {
        assert.isFalse(
          (yield* sink.writeIfRunCurrent({
            threadId: stoppedThread,
            runId: before.id,
            activeAttemptId: reserved.attemptId,
            expectedStatus: "starting",
            piDurableSend: staleSend,
            events: [],
          })).committed,
        );
      }
    }).pipe(Effect.provide(layerQueue)),
);

it.effect.each(["thread.stop", "queued-run.cancel"] as const)(
  "%s leaves the start retired when it stops or cancels the run",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const initial = message(stoppedThread, "start-before-thread-stop");
      yield* orchestrator.dispatch(create(stoppedThread));
      yield* orchestrator.dispatch(initial);
      const original = yield* startEffectFor(initial.commandId);
      const command = {
        commandId: CommandId.make("stop-original-thread-start"),
        threadId: stoppedThread,
      };
      if (action === "queued-run.cancel") {
        yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
        yield* orchestrator.dispatch({
          ...command,
          type: action,
          runId: (yield* runFor(initial)).id,
        });
      } else {
        yield* orchestrator.dispatch({ ...command, type: action });
      }
      assert.equal(
        (yield* runFor(initial)).status,
        action === "thread.stop" ? "interrupted" : "cancelled",
      );
      yield* assertRetiredStart(original.id);
    }).pipe(Effect.provide(layerQueue)),
);

it.effect.each(["unfenced", "recovery-fenced"] as const)(
  "Tasks cancelStart preserves Pi Durable bookkeeping for a reservation that is %s",
  (reservation) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const initial = message(stoppedThread, "tasks-cancel-start");
      yield* orchestrator.dispatch(create(stoppedThread));
      yield* orchestrator.dispatch(initial);
      const run = yield* runFor(initial);
      const start = yield* startEffectFor(initial.commandId);
      assert.isNotNull(run.activeAttemptId);
      const fenced = reservation === "recovery-fenced";
      if (fenced) yield* outbox.reconcileAfterProcessLoss;
      const delivery = yield* sink.getPiDurableDelivery(start.id);
      assert.isDefined(delivery);
      assert.include(delivery, { phase: "reserved", fence: fenced ? "recovery" : null });

      const result = yield* stopTaskRuns(stoppedThread, "row", [
        {
          ordinal: 0,
          rowKey: "a".repeat(64) as ThreadTaskKey,
          targetAction: "cancelStart",
          disposition: "apply",
          fence: {
            kind: "initialStart",
            runId: run.id,
            attemptId: run.activeAttemptId,
            effectId: start.id,
          },
          coalesceKey: null,
          payloadJson: null,
        },
      ]);

      assert.equal(result.status, fenced ? "stale_refused" : "committed");
      if (result.status === "thread_deleted") return assert.fail("Expected a Tasks receipt");
      assert.deepEqual(
        result.receipt.targets[0]?.outcome,
        fenced
          ? { state: "refused", reason: "stale_generation" }
          : { state: "confirmed", disposition: "cancelled" },
      );
      if (!fenced) {
        assert.equal((yield* runFor(initial)).status, "interrupted");
        yield* assertRetiredStart(start.id);
        return;
      }

      assert.equal((yield* runFor(initial)).status, "starting");
      assert.include(Option.getOrThrow(yield* outbox.get(start.id)), {
        status: "pending",
        attemptCount: 0,
      });
      assert.include(yield* sink.getPiDurableDelivery(start.id), {
        phase: "reserved",
        fence: "recovery",
      });
      assert.isFalse(
        yield* outbox.cancelPendingById({
          effectId: start.id,
          threadId: stoppedThread,
          runId: run.id,
          reason: "Generic cancellation cannot take a Pi Durable reservation",
        }),
      );
      assert.isTrue(
        yield* sink.releasePiDurableDelivery({
          effectId: start.id,
          binding: delivery.binding,
          owner: { epoch: "00000000-0000-4000-8000-000000000099", controllerGeneration: 1 },
          proof: { kind: "never-authorized" },
        }),
      );
    }).pipe(Effect.provide(layerQueue)),
);

const stopTaskRuns = Effect.fn("test.stopTaskRuns")(function* (
  threadId: ThreadId,
  selectionKind: "row" | "all",
  targets: ReadonlyArray<Orchestrator.ThreadTaskStopPlanTargetInput>,
  requestId = "00000000-0000-4000-8000-000000000001" as ThreadTaskRequestId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const store = yield* ThreadTaskStopStore;
  const write = (
    receiptTargets: ReadonlyArray<InsertThreadTaskStopTargetInput>,
    reason?: "stale_action_set" | "stale_generation",
  ) =>
    store.insertOperationInTransaction({
      operationId: requestId,
      threadId,
      operationKind: "tasks",
      selectionKind,
      requestMethod: "applyThreadTaskAction",
      destinationEnvironmentId: EnvironmentId.make("fixture-environment"),
      principal: "fixture-operator",
      audience: "ordinary",
      canonicalRequestDigest: "a".repeat(64),
      operationRefusalReason: reason ?? null,
      targets: receiptTargets,
    });
  return yield* orchestrator.commitThreadTaskStopPlan({
    threadId,
    requestId,
    getRunQueueGeneration: store.getRunQueueGeneration,
    getRunStartEffectIds: store.getRunStartEffectIds,
    beforePlan: Effect.succeed({ kind: "execute", selectionKind, targets }),
    writeReceipt: ({ outcomes }) => write(outcomes),
    writeStaleRefusal: ({ reason }) =>
      write(
        targets.map(({ ordinal, rowKey, targetAction }) => ({
          ordinal,
          rowKey,
          action: targetAction,
          targetKind: "sync",
          outcome: { state: "refused", reason },
        })),
        reason,
      ),
  });
});

const runFor = Effect.fn("test.runFor")(function* (
  delivery: Pick<ReturnType<typeof message>, "threadId" | "messageId">,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runs } = yield* orchestrator.getThreadProjection(delivery.threadId);
  const run = runs.find(({ userMessageId }) => userMessageId === delivery.messageId);
  assert.isDefined(run);
  return run;
});

const startEffectFor = Effect.fn("test.startEffectFor")(function* (commandId: CommandId) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const start = (yield* outbox.listByCommandId(commandId)).find(
    ({ request }) => request.type === "provider-turn.start",
  );
  assert.isDefined(start);
  return start;
});

const taskQueueTarget = Effect.fn("test.taskQueueTarget")(function* (
  run: OrchestrationV2Run,
  disposition: "apply" | "hold",
  ordinal = 0,
) {
  const store = yield* ThreadTaskStopStore;
  return {
    ordinal,
    rowKey: String(ordinal + 1).repeat(64) as ThreadTaskKey,
    targetAction: "removeQueued",
    disposition,
    fence: {
      kind: "queue",
      runId: run.id,
      attemptId: run.activeAttemptId,
      messageId: run.userMessageId,
      queueGeneration: Option.getOrThrow(
        yield* store.getRunQueueGeneration({ threadId: run.threadId, runId: run.id }),
      ),
      origin: "human",
      held: run.queueHeld === true,
    },
    coalesceKey: null,
    payloadJson: null,
  } satisfies Orchestrator.ThreadTaskStopPlanTargetInput;
});

const reservePromotedSteer = Effect.fn("test.reservePromotedSteer")(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sink = yield* EventSinkV2;
  yield* orchestrator.dispatch(create(stoppedThread));
  const initial = message(stoppedThread, "tasks-steer-source");
  yield* orchestrator.dispatch(initial);
  const source = yield* runFor(initial);
  const start = yield* claimStart(source.id);
  const { finish } = yield* useFixtureReceipt(source, start, null, true, "interrupted");
  const admitted = yield* sink.getPiDurableDelivery(start.id);
  assert.isDefined(admitted?.owner);

  const followUp = message(stoppedThread, "tasks-promoted-follow-up");
  yield* orchestrator.dispatch({ ...followUp, dispatchMode: { type: "queue_after_active" } });
  const queued = yield* runFor(followUp);
  yield* orchestrator.dispatch({
    type: "queued-message.promote-to-steer",
    commandId: CommandId.make("tasks-reserve-promotion"),
    threadId: stoppedThread,
    targetRunId: source.id,
    queuedRunId: queued.id,
  });
  const steer = Option.getOrThrow(yield* outbox.firstSteer(stoppedThread, followUp.messageId));
  const claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
  assert.equal(claimed.id, steer.id);
  return {
    followUp,
    source,
    finish,
    queued,
    owner: admitted.owner,
    claim: { effectId: steer.id, workerId, attemptCount: claimed.attemptCount },
  };
});

it.effect("refuses Tasks row removal on a pending protected steer slot", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSinkV2;
    const { followUp, queued, owner, claim } = yield* reservePromotedSteer();
    const result = yield* stopTaskRuns(stoppedThread, "row", [
      yield* taskQueueTarget(queued, "apply"),
    ]);
    if (result.status === "thread_deleted") return assert.fail("Expected a Tasks receipt");
    assert.equal(result.status, "stale_refused");
    assert.deepEqual(result.receipt.targets[0]?.outcome, {
      state: "refused",
      reason: "stale_generation",
    });
    assert.equal((yield* runFor(followUp)).status, "queued");
    assert.isTrue(yield* sink.authorizePiDurableProtectedSteer(claim, owner));
    const state = yield* sink.getPiDurableProtectedSteer(claim.effectId);
    assert.isDefined(state?.delivery.envelope);
    const { identity } = state.request;
    assert.isTrue(
      yield* orchestrator.commitProtectedSteer(stoppedThread, owner, {
        version: 1,
        kind: "admission",
        identity,
        binding: state.delivery.binding,
        fingerprint: state.delivery.envelope.fingerprint,
        revision: 2,
        receipt: { id: 2, identity, mode: "steer", status: "placed", entry: 2, afterEntry: 1 },
      }),
    );
    assert.deepEqual(yield* sink.pendingPiDurableProtectedSteerSlots(stoppedThread), []);
  }).pipe(Effect.provide(layerQueue)),
);

it.effect.each(["admitted", "recovery-fenced"] as const)(
  "Stop all holds the promoted entry and interrupts the predecessor with an %s steer",
  (phase) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const { followUp, queued, source, finish, owner, claim } = yield* reservePromotedSteer();
      const sibling = message(stoppedThread, "tasks-queued-sibling");
      yield* orchestrator.dispatch({ ...sibling, dispatchMode: { type: "queue_after_active" } });
      const siblingRun = yield* runFor(sibling);
      assert.isTrue(yield* sink.authorizePiDurableProtectedSteer(claim, owner));
      const state = yield* sink.getPiDurableProtectedSteer(claim.effectId);
      assert.isDefined(state?.delivery.envelope);
      const { identity } = state.request;
      const proof = {
        version: 1,
        identity,
        binding: state.delivery.binding,
        fingerprint: state.delivery.envelope.fingerprint,
      } as const;
      const admitted = {
        ...proof,
        kind: "admission",
        revision: 1,
        receipt: { id: 2, identity, mode: "steer", status: "queued", afterEntry: 1 },
      } as const;
      if (phase === "admitted") {
        assert.isTrue(yield* orchestrator.commitProtectedSteer(stoppedThread, owner, admitted));
      } else {
        yield* outbox.reconcileAfterProcessLoss;
        assert.equal((yield* sink.getPiDurableDelivery(claim.effectId))?.fence, "recovery");
      }
      const interrupt = {
        ordinal: 2,
        rowKey: "3".repeat(64) as ThreadTaskKey,
        targetAction: "interruptTurn",
        disposition: "apply",
        fence: {
          kind: "provider",
          capture: {
            threadId: stoppedThread,
            providerThreadId: source.providerThreadId!,
            loadedProviderThreadId: source.providerThreadId!,
            providerSessionId: ProviderSessionId.make("fixture-session"),
            continuationGeneration: "runtime",
            toolsIncarnation: 1,
            loadedCacheKey: "binding",
            native: {
              action: "interruptTurn",
              runId: source.id,
              attemptId: source.activeAttemptId!,
              providerTurnId: ProviderTurnId.make(identity.providerTurnId),
              providerInstanceId: instanceId,
              routeIncarnation: "incarnation",
              nativeThreadId: "native-thread",
              nativeTurnId: identity.providerTurnId,
            },
          },
        },
        coalesceKey: null,
        payloadJson: null,
      } satisfies Orchestrator.ThreadTaskStopPlanTargetInput;
      const result = yield* stopTaskRuns(stoppedThread, "all", [
        yield* taskQueueTarget(queued, "hold"),
        yield* taskQueueTarget(siblingRun, "hold", 1),
        interrupt,
      ]);
      assert.equal(result.status, "committed");
      if (result.status === "thread_deleted") return assert.fail("Expected a Tasks receipt");
      assert.deepEqual(
        result.receipt.targets.map(({ outcome }) => outcome),
        [
          { state: "confirmed", disposition: "held" },
          { state: "confirmed", disposition: "held" },
          { state: "accepted" },
        ],
      );
      const held = { status: "queued", queueHeld: true, queueHoldReason: "tasks_stop" } as const;
      assert.include(yield* runFor(followUp), held);
      assert.include(yield* runFor(sibling), held);
      const second = yield* stopTaskRuns(
        stoppedThread,
        "all",
        [interrupt],
        "00000000-0000-4000-8000-000000000002" as ThreadTaskRequestId,
      );
      assert.equal(second.status, "committed");

      const earlyResume = yield* Effect.exit(
        orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume-before-steer-settles"),
          threadId: stoppedThread,
        }),
      );
      assert.equal(earlyResume._tag, "Failure");
      assert.include(yield* runFor(followUp), held);
      assert.include(yield* runFor(sibling), held);

      if (phase === "recovery-fenced") {
        assert.isTrue(yield* orchestrator.commitProtectedSteer(stoppedThread, owner, admitted));
      }
      assert.equal(yield* finish, "committed");
      assert.isTrue(
        yield* orchestrator.commitProtectedSteer(stoppedThread, owner, {
          ...proof,
          kind: "declined",
          revision: 2,
          reason: "aborted",
        }),
      );
      assert.deepEqual(yield* sink.pendingPiDurableProtectedSteerSlots(stoppedThread), []);
      assert.include(yield* runFor(followUp), held);
      assert.equal(
        (yield* orchestrator.getThreadProjection(stoppedThread)).runs.find(
          ({ id }) => id === source.id,
        )?.status,
        "interrupted",
      );
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("tasks-resume-after-steer"),
        threadId: stoppedThread,
      });
      assert.equal((yield* runFor(followUp)).status, "starting");
      assert.equal((yield* runFor(sibling)).status, "queued");
    }).pipe(Effect.provide(layerQueue)),
);

it.effect("refuses a sibling slash command that would move a protected queue slot", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSinkV2;
    const { followUp, queued, source, claim, owner } = yield* reservePromotedSteer();
    const compact = message(stoppedThread, "/compact");
    yield* orchestrator.dispatch({ ...compact, dispatchMode: { type: "queue_after_active" } });
    const sibling = yield* runFor(compact);
    const result = yield* Effect.exit(
      orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote-sibling-compact"),
        threadId: stoppedThread,
        queuedRunId: sibling.id,
        targetRunId: source.id,
      }),
    );
    assert.equal(result._tag, "Failure");
    assert.equal((yield* runFor(followUp)).queuePosition, queued.queuePosition);
    assert.equal((yield* runFor(compact)).queuePosition, sibling.queuePosition);
    assert.isTrue(yield* sink.authorizePiDurableProtectedSteer(claim, owner));
  }).pipe(Effect.provide(layerQueue)),
);

it.effect.each(["Tasks-held", "cancelled", "reordered", "edited"] as const)(
  "settles a promoted steer without authorizing it when its queue entry is already %s",
  (entry) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const { followUp, queued, owner, claim } = yield* reservePromotedSteer();
      const now = yield* DateTime.now;
      const changed: Partial<OrchestrationV2Run> =
        entry === "Tasks-held"
          ? { queueHeld: true, queueHoldReason: "tasks_stop" }
          : entry === "cancelled"
            ? { status: "cancelled", queuePosition: null, completedAt: now }
            : entry === "reordered"
              ? { queuePosition: (queued.queuePosition ?? queued.ordinal) + 1 }
              : {};
      const projection = yield* orchestrator.getThreadProjection(stoppedThread);
      const queuedMessage = projection.messages.find(({ id }) => id === followUp.messageId);
      assert.isDefined(queuedMessage);
      yield* sink.write({
        events: [
          entry === "edited"
            ? {
                id: EventId.make("legacy-queue-message-edit"),
                type: "message.updated",
                threadId: stoppedThread,
                runId: queued.id,
                occurredAt: now,
                payload: { ...queuedMessage, text: "Edited queued prompt", updatedAt: now },
              }
            : {
                id: EventId.make("legacy-queue-slot-update"),
                type: "run.updated",
                threadId: stoppedThread,
                runId: queued.id,
                providerInstanceId: queued.providerInstanceId,
                occurredAt: now,
                payload: { ...queued, ...changed },
              },
        ],
      });

      assert.isFalse(yield* sink.authorizePiDurableProtectedSteer(claim, owner));
      assert.isTrue(yield* orchestrator.sealUnsentProtectedSteer(stoppedThread, claim));
      assert.deepEqual(yield* sink.pendingPiDurableProtectedSteerSlots(stoppedThread), []);
      assert.deepInclude(yield* runFor(followUp), changed);
      assert.include(Option.getOrThrow(yield* outbox.get(claim.effectId)), { status: "succeeded" });
    }).pipe(Effect.provide(layerQueue)),
);

it.effect.each([
  { cause: "rescue", rescueHeld: true, status: "queued" },
  { cause: "automatic", rescueHeld: false, status: "cancelled" },
])("attributes a legacy $cause hold when a promoted steer is withdrawn", ({ rescueHeld, status }) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      const { queued, followUp, claim, owner } = yield* reservePromotedSteer();
      assert.isTrue(yield* sink.authorizePiDurableProtectedSteer(claim, owner));
      const state = yield* sink.getPiDurableProtectedSteer(claim.effectId);
      assert.isDefined(state?.delivery.envelope);
      if (rescueHeld) {
        yield* db`
          INSERT INTO orchestration_v2_context_rescue_threads (thread_id, queue_held, receipt_id)
          VALUES (${stoppedThread}, 1, 'legacy-receipt')
        `;
      }
      yield* sink.write({
        events: [
          {
            id: EventId.make("legacy-bare-held-follow-up"),
            type: "run.updated",
            threadId: stoppedThread,
            runId: queued.id,
            occurredAt: yield* DateTime.now,
            payload: { ...queued, queueHeld: true },
          },
        ],
      });

      assert.isTrue(
        yield* orchestrator.commitProtectedSteer(stoppedThread, owner, {
          version: 1,
          kind: "declined",
          reason: "aborted",
          revision: 2,
          identity: state.request.identity,
          binding: state.delivery.binding,
          fingerprint: state.delivery.envelope.fingerprint,
        }),
      );
      assert.equal((yield* runFor(followUp)).status, status);
    }).pipe(Effect.provide(layerOrchestration(db)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const workerId = "queue-hold-fixture";
const claimStart = Effect.fn("test.claimStart")(function* (runId: RunId) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const availableAt = yield* outbox.nextClaimableAt();
  const next = yield* outbox.claimNext({ workerId });
  assert.deepEqual(
    [Option.isSome(availableAt), Option.isSome(next)],
    [true, true],
    "the start must be visible and claimable by the worker",
  );
  const claimed = Option.getOrThrow(next);
  assert.deepEqual(claimed.request, { type: "provider-turn.start", runId });
  return claimed;
});

const assertRetiredStart = Effect.fn("test.assertRetiredStart")(function* (effectId: string) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sink = yield* EventSinkV2;
  assert.include(Option.getOrThrow(yield* outbox.get(effectId)), {
    status: "cancelled",
    leaseOwner: null,
  });
  assert.include(yield* sink.getPiDurableDelivery(effectId), { phase: "declined", fence: null });
});

const prepareFixtureStart = Effect.fn("test.prepareFixtureStart")(function* (
  run: OrchestrationV2Run,
  effect: EffectOutbox.OrchestrationEffectV2,
  currentRunOnly = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSinkV2;
  const { providerThreads, attempts, nodes } = yield* orchestrator.getThreadProjection(
    run.threadId,
  );
  const thread = providerThreads.find(({ id }) => id === run.providerThreadId)!;
  const attempt = attempts.find(({ id }) => id === run.activeAttemptId)!;
  const node = nodes.find(({ id }) => id === run.rootNodeId)!;
  const reservation = yield* sink.getPiDurableDelivery(effect.id);
  assert.isDefined(reservation);
  const { binding } = reservation;
  const turnId = ProviderTurnId.make(`turn:${run.id}`);
  const owner = { epoch: "00000000-0000-4000-8000-000000000001", controllerGeneration: 1 };
  const identity = {
    deliveryId: effect.id,
    runId: run.id,
    attemptId: attempt.id,
    providerTurnId: turnId,
    messageId: run.userMessageId,
  };
  const envelope: PiDurablePreparedDelivery = {
    ...(currentRunOnly ? { currentRunOnly: true as const } : {}),
    version: 1,
    operation: "start",
    binding,
    input: { mode: "start", identity, text: "Fixture input" },
    fingerprint: "0".repeat(64),
    workspace: "/fixture",
    checkpointScopeId: node.checkpointScopeId!,
    permissionRevision: "1".repeat(64),
    attachmentIds: [],
  };
  const grant = {
    claim: { effectId: effect.id, workerId, attemptCount: effect.attemptCount },
    owner,
    envelope,
  };
  return { thread, attempt, node, grant, turnId };
});

const useFixtureReceipt = Effect.fn("test.useFixtureReceipt")(function* (
  run: OrchestrationV2Run,
  effect: EffectOutbox.OrchestrationEffectV2,
  providerSessionId: ProviderSessionId | null = null,
  currentRunOnly = false,
  terminalStatus: "completed" | "failed" | "interrupted" = "completed",
  failureCode: "no_model" | "turn_limit" | "model_error" = "no_model",
  checkpointPending = false,
  alreadyAuthorized = false,
) {
  const sink = yield* EventSinkV2;
  const { thread, attempt, node, grant, turnId } = yield* prepareFixtureStart(
    run,
    effect,
    currentRunOnly,
  );
  const { envelope, owner } = grant;
  const {
    binding,
    fingerprint,
    input: { identity },
  } = envelope;
  const nativeThreadId = `${binding.storageId}#${binding.conversationId}`;
  const now = yield* DateTime.now;
  const base = {
    threadId: run.threadId,
    runId: run.id,
    providerInstanceId: instanceId,
    occurredAt: now,
  };
  const lifecycleEvents = (
    status: "running" | "completed" | "failed" | "interrupted",
  ): OrchestrationV2DomainEvent[] => {
    const completedAt = status === "running" ? null : now;
    return [
      {
        ...base,
        id: EventId.make(`${run.id}:${status}:run`),
        type: "run.updated",
        payload: {
          ...run,
          status: checkpointPending && status === "completed" ? "waiting" : status,
          startedAt: now,
          completedAt: checkpointPending && status === "completed" ? null : completedAt,
        },
      },
      {
        ...base,
        id: EventId.make(`${run.id}:${status}:attempt`),
        type: "run-attempt.updated",
        payload: { ...attempt, nativeThreadId, status, startedAt: now, completedAt },
      },
      {
        ...base,
        id: EventId.make(`${run.id}:${status}:node`),
        type: "node.updated",
        payload: { ...node, status, startedAt: now, completedAt },
      },
    ];
  };
  assert.isTrue(
    (yield* sink.writeIfRunCurrent({
      threadId: run.threadId,
      runId: run.id,
      activeAttemptId: attempt.id,
      expectedStatus: "starting",
      ...(alreadyAuthorized ? {} : { piDurableSend: grant }),
      events: [
        ...lifecycleEvents("running"),
        {
          ...base,
          id: EventId.make(`${run.id}:bound`),
          type: "provider-thread.updated",
          payload: {
            ...thread,
            providerSessionId,
            nativeThreadRef: {
              driver: PI_DURABLE_DRIVER,
              nativeId: nativeThreadId,
              strength: "strong",
            },
            status: "active",
            firstRunOrdinal: thread.firstRunOrdinal ?? run.ordinal,
            lastRunOrdinal: run.ordinal,
            updatedAt: now,
          },
        },
      ],
    })).committed,
  );
  const boundary: PiDurableUnitBoundary = {
    version: 1,
    effectId: effect.id,
    binding,
    owner,
    sourceId: "fixture-admission",
    digest: "2".repeat(64),
    from: null,
    to: { token: "admitted", rawEntry: 1, revision: 1 },
  };
  const turn = {
    id: turnId,
    providerThreadId: thread.id,
    nodeId: node.id,
    runAttemptId: attempt.id,
    nativeTurnRef: null,
    ordinal: run.ordinal,
    status: "running" as const,
    startedAt: now,
    completedAt: null,
  };
  assert.equal(
    yield* sink.commitPiDurableUnit(
      {
        boundary,
        proof: {
          version: 1,
          kind: "admission",
          identity,
          binding,
          fingerprint,
          revision: 1,
          receipt: { id: 1, identity, mode: "start", status: "placed", entry: 1, afterEntry: 1 },
        },
      },
      sink.write({
        events: [
          {
            ...base,
            id: EventId.make(`${run.id}:admitted`),
            type: "provider-turn.updated",
            payload: turn,
          },
        ],
      }),
    ),
    "committed",
  );
  const finish = sink.commitPiDurableUnit(
    {
      boundary: {
        ...boundary,
        sourceId: "fixture-terminal",
        digest: "3".repeat(64),
        from: boundary.to,
        to: { token: "terminal", rawEntry: 2, revision: 2 },
      },
      terminal: true,
    },
    sink.writeWithEffects({
      events: [
        ...lifecycleEvents(terminalStatus),
        {
          ...base,
          id: EventId.make(`${run.id}:finished`),
          type: "provider-turn.updated",
          payload: { ...turn, status: terminalStatus, completedAt: now },
        },
        ...(terminalStatus === "failed"
          ? [
              {
                ...base,
                id: EventId.make(`${run.id}:start-failure`),
                type: "turn-item.updated" as const,
                payload: {
                  id: TurnItemId.make(`${run.id}:error-item`),
                  threadId: run.threadId,
                  runId: run.id,
                  nodeId: node.id,
                  providerThreadId: thread.id,
                  providerTurnId: turnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  type: "error" as const,
                  status: "failed" as const,
                  title: "Run failed",
                  failure: {
                    class:
                      failureCode === "no_model"
                        ? ("validation_error" as const)
                        : ("provider_error" as const),
                    code: failureCode,
                    message: "The fixture run failed.",
                    retryable: false,
                  },
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ]
          : []),
      ],
      effects: checkpointPending
        ? [
            {
              id: `effect:checkpoint.capture:${run.id}`,
              commandId: CommandId.make(`checkpoint:${run.id}`),
              threadId: run.threadId,
              request: {
                type: "checkpoint.capture",
                runId: run.id,
                scopeId: node.checkpointScopeId!,
              },
            },
          ]
        : [],
    }),
  );
  const checkpointId = CheckpointId.make(`checkpoint:${run.id}`);
  const completeCheckpoint = sink.writeIfRunCurrent({
    threadId: run.threadId,
    runId: run.id,
    activeAttemptId: attempt.id,
    expectedStatus: "waiting",
    events: [
      {
        ...base,
        id: EventId.make(`${run.id}:checkpoint`),
        type: "checkpoint.captured",
        payload: {
          id: checkpointId,
          threadId: run.threadId,
          scopeId: node.checkpointScopeId!,
          runId: run.id,
          nodeId: node.id,
          parentCheckpointId: null,
          ordinalWithinScope: 1,
          appRunOrdinal: run.ordinal,
          ref: CheckpointRef.make(`refs/t3/${checkpointId}`),
          status: "ready",
          files: [],
          capturedAt: now,
        },
      },
      {
        ...base,
        id: EventId.make(`${run.id}:completed-with-checkpoint`),
        type: "run.updated",
        payload: { ...run, status: "completed", checkpointId, startedAt: now, completedAt: now },
      },
    ],
  });
  return { binding, finish, completeCheckpoint };
});

it.effect.each([[instanceId], [codexInstanceId]] as const)(
  "claims a fresh %s message after whole-host Stop rewinds the first run",
  ([nextInstanceId]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const initial = message(stoppedThread, "start-before-stop");
      yield* orchestrator.dispatch(create(stoppedThread));
      yield* orchestrator.dispatch(initial);
      const original = yield* startEffectFor(initial.commandId);
      yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
      assert.include(yield* runFor(initial), { status: "queued", queueHeld: true });

      const fresh = message(stoppedThread, "fresh-after-stop");
      yield* orchestrator.dispatch({
        ...fresh,
        modelSelection: { instanceId: nextInstanceId, model: "fixture/model" },
      });

      const run = yield* runFor(fresh);
      assert.include(run, { status: "starting", providerInstanceId: nextInstanceId });
      const claimed = yield* claimStart(run.id);
      assert.equal(claimed.protectedPiDurable === true, nextInstanceId === instanceId);
      assert.include(yield* runFor(initial), {
        status: "queued",
        queueHeld: nextInstanceId !== instanceId,
      });
      yield* assertRetiredStart(original.id);
    }).pipe(Effect.provide(layerQueue)),
);

it.effect("starts a second queued run first and resumes the rewound run on its new binding", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSinkV2;
    const initial = message(stoppedThread, "first-start-before-stop");
    const next = message(stoppedThread, "select-second-queued-run");
    yield* orchestrator.dispatch(create(stoppedThread));
    yield* orchestrator.dispatch(initial);
    const first = yield* runFor(initial);
    const original = yield* startEffectFor(initial.commandId);
    const abandoned = yield* sink.getPiDurableDelivery(original.id);
    assert.isDefined(abandoned?.creation);
    yield* orchestrator.dispatch({
      ...next,
      freshContext: true,
      dispatchMode: { type: "queue_after_active" },
    });
    yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);

    yield* orchestrator.dispatch({
      type: "queued-run.start",
      commandId: CommandId.make("select-second"),
      threadId: stoppedThread,
      runId: (yield* runFor(next)).id,
    });
    const second = yield* runFor(next);
    assert.equal(second.status, "starting");
    assert.include(yield* runFor(initial), { status: "queued", queueHeld: false });
    const { binding, finish } = yield* useFixtureReceipt(second, yield* claimStart(second.id));
    assert.notDeepEqual(binding, abandoned.binding);
    assert.equal(yield* finish, "committed");

    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume-first"),
      threadId: stoppedThread,
    });
    const resumed = yield* runFor(initial);
    assert.include(resumed, {
      id: first.id,
      activeAttemptId: first.activeAttemptId,
      status: "starting",
      providerThreadId: second.providerThreadId,
    });
    assert.isAbove(resumed.ordinal, second.ordinal);
    const claimed = yield* claimStart(resumed.id);
    const delivery = yield* sink.getPiDurableDelivery(claimed.id);
    assert.notEqual(claimed.id, original.id);
    assert.deepEqual(delivery?.binding, binding);
    assert.isUndefined(delivery?.creation);
    yield* assertRetiredStart(original.id);
  }).pipe(Effect.provide(layerQueue)),
);

it.effect("starts the linked follow-up on the original conversation after a fresh turn", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSinkV2;
    const initial = message(stoppedThread, "original-conversation");
    yield* orchestrator.dispatch(create(stoppedThread));
    yield* orchestrator.dispatch(initial);
    const first = yield* runFor(initial);
    const original = yield* useFixtureReceipt(first, yield* claimStart(first.id), null, true);
    assert.equal(yield* original.finish, "committed");

    const fresh = { ...message(stoppedThread, "fresh-conversation"), freshContext: true };
    yield* orchestrator.dispatch(fresh);
    const second = yield* runFor(fresh);
    const other = yield* useFixtureReceipt(second, yield* claimStart(second.id));
    assert.notDeepEqual(other.binding, original.binding);
    assert.equal(yield* other.finish, "committed");

    const steer = {
      ...message(stoppedThread, "stale-original-conversation"),
      dispatchMode: { type: "steer_active", targetRunId: first.id },
    } as const;
    yield* orchestrator.dispatch(steer);
    yield* orchestrator.resumeQueuedRuns;
    const followUp = yield* runFor(steer);
    assert.include(followUp, { status: "starting", providerThreadId: first.providerThreadId });
    const effect = yield* claimStart(followUp.id);
    const delivery = yield* sink.getPiDurableDelivery(effect.id);
    assert.deepEqual(delivery?.binding, original.binding);
    assert.isUndefined(delivery?.creation);
  }).pipe(Effect.provide(layerQueue)),
);

it.effect("omits peer admission from a local steer queued after the protected start ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const sessionId = AuthSessionId.make("linked-session");
    const parentEnvironmentId = EnvironmentId.make("linked-environment");
    const parentThreadId = ThreadId.make("linked-parent");
    yield* orchestrator.dispatch({
      ...create(stoppedThread),
      linkOrigin: { sessionId, label: "Peer", access: "full-access" },
      delegatedFrom: {
        environmentId: parentEnvironmentId,
        threadId: parentThreadId,
        title: "Parent",
      },
    });
    const initial = message(stoppedThread, "protected-start");
    yield* orchestrator.dispatch(initial);
    const source = yield* runFor(initial);
    const { finish } = yield* useFixtureReceipt(source, yield* claimStart(source.id), null, true);
    assert.equal(yield* finish, "committed");
    assert.equal((yield* runFor(initial)).status, "completed");

    const steer = message(stoppedThread, "local-steer");
    yield* orchestrator
      .dispatch({
        ...steer,
        deliveryIntent: "steer",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(
        Effect.provideService(PeerAdmissionContext, {
          parentEnvironmentId,
          parentThreadId,
          sessionId,
          kind: "follow_up",
          threadId: stoppedThread,
          messageId: steer.messageId,
        }),
      );
    const run = yield* runFor(steer);
    assert.include(run, { providerThreadId: source.providerThreadId, status: "queued" });
    const metadata = yield* sql<{ readonly admission: string | null }>`
      SELECT json_extract(metadata_json, '$.peerAdmission') AS admission
      FROM orchestration_events
      WHERE command_id = ${steer.commandId} AND event_type = 'run.created'
    `;
    assert.deepEqual(metadata, [{ admission: null }]);
  }).pipe(Effect.provide(Layer.merge(layerQueue, SqlitePersistence.layerMemory))),
);

it.effect.each(["resume", "newer Stop", "cancel", "Tasks hold", "Tasks cancel"] as const)(
  "reconciles an explicit queue selection after %s",
  (action) =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const planStarted = yield* Deferred.make<void>();
      let cut = false;
      const layerCut = ProviderReplayHarness.layerWithRegistry(
        { name: "managed-host-queue-selection-cut" },
        layerRegistry,
        {
          databaseLayer: Layer.succeed(SqlClient.SqlClient, db),
          runEffectWorker: false,
          wrapProjectionStore: (store) => ({
            ...store,
            canStartQueuedRun: (threadId) =>
              cut
                ? Deferred.succeed(planStarted, undefined).pipe(Effect.andThen(Effect.never))
                : store.canStartQueuedRun(threadId),
          }),
        },
      );
      const head = message(stoppedThread, "selected-queue-head");
      const selected = message(stoppedThread, "selected-queue-second");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const original = message(stoppedThread, "selected-queue-original");
          yield* orchestrator.dispatch(create(stoppedThread));
          yield* orchestrator.dispatch(original);
          const source = yield* runFor(original);
          const admitted = yield* useFixtureReceipt(
            source,
            yield* claimStart(source.id),
            null,
            true,
          );
          for (const queued of [head, selected]) {
            yield* orchestrator.dispatch({
              ...queued,
              dispatchMode: { type: "queue_after_active" },
            });
          }
          yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
          assert.equal(yield* admitted.finish, "committed");
          yield* orchestrator.dispatch({
            ...message(stoppedThread, "selected-queue-link"),
            dispatchMode: { type: "steer_active", targetRunId: source.id },
          });
          yield* orchestrator.resumeQueuedRuns;
          const selectedRun = yield* runFor(selected);
          cut = true;
          const dispatch = yield* Effect.forkScoped(
            orchestrator.dispatch({
              type: "queued-run.start",
              commandId: CommandId.make("select-durable-queue-second"),
              threadId: stoppedThread,
              runId: selectedRun.id,
            }),
          );
          yield* Deferred.await(planStarted);
          yield* Fiber.interrupt(dispatch);
        }).pipe(Effect.provide(layerCut)),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        if (action === "Tasks hold" || action === "Tasks cancel") {
          const run = yield* runFor(selected);
          const hold = action === "Tasks hold";
          const targets = hold ? [yield* taskQueueTarget(yield* runFor(head), "hold")] : [];
          targets.push(yield* taskQueueTarget(run, hold ? "hold" : "apply", targets.length));
          const result = yield* stopTaskRuns(stoppedThread, hold ? "all" : "row", targets);
          assert.equal(result.status, "committed");
          assert.include(
            yield* runFor(selected),
            hold ? { status: "queued", queueHoldReason: "tasks_stop" } : { status: "cancelled" },
          );
          if (hold) {
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("resume-after-tasks-hold"),
              threadId: stoppedThread,
            });
            assert.equal((yield* runFor(head)).status, "starting");
            assert.equal((yield* runFor(selected)).status, "queued");
          }
          const [selection] = yield* db<{ readonly pending: number }>`
            SELECT pending FROM orchestration_v2_pi_durable_queue_selections
            WHERE thread_id = ${stoppedThread} AND run_id = ${run.id}
          `;
          assert.equal(selection?.pending, 0);
          return;
        }
        if (action === "cancel") {
          const run = yield* runFor(selected);
          yield* orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("cancel-ordinary-queue-selection"),
            threadId: stoppedThread,
            runId: run.id,
          });
          assert.equal((yield* runFor(selected)).status, "cancelled");
          const [selection] = yield* db<{ readonly pending: number }>`
            SELECT pending FROM orchestration_v2_pi_durable_queue_selections
            WHERE thread_id = ${stoppedThread} AND run_id = ${run.id}
          `;
          assert.equal(selection?.pending, 0);
          assert.equal((yield* runFor(head)).status, "queued");
          return;
        }
        if (action === "newer Stop") {
          yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
          assert.isTrue(
            (yield* orchestrator.dispatch({
              type: "queued-run.start",
              commandId: CommandId.make("select-durable-queue-second"),
              threadId: stoppedThread,
              runId: (yield* runFor(selected)).id,
            })).replayed,
          );
          assert.include(yield* runFor(selected), { status: "queued", queueHeld: true });
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume-after-newer-stop"),
            threadId: stoppedThread,
          });
          assert.include(yield* runFor(head), { status: "starting" });
          assert.include(yield* runFor(selected), { status: "queued" });
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        assert.include(yield* runFor(selected), { status: "starting" });
        assert.include(yield* runFor(head), { status: "queued" });
      }).pipe(Effect.provide(layerOrchestration(db)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["missing workspace", "newer Stop"] as const)(
  "does not spend the automatic allowance before authorization after %s",
  (cut) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const worktreePath = yield* fs.makeTempDirectoryScoped({ prefix: "pi-linked-worktree-" });
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* OrchestrationEffectWorkerV2;
        const initial = message(stoppedThread, "worktree-original");
        yield* orchestrator.dispatch({ ...create(stoppedThread), worktreePath });
        yield* orchestrator.dispatch(initial);
        const target = yield* runFor(initial);
        const original = yield* useFixtureReceipt(
          target,
          yield* claimStart(target.id),
          null,
          true,
          "failed",
          "turn_limit",
        );
        assert.equal(yield* original.finish, "committed");
        const steer = {
          ...message(stoppedThread, "worktree-linked"),
          dispatchMode: { type: "steer_active", targetRunId: target.id },
        } as const;
        yield* orchestrator.dispatch(steer);
        yield* orchestrator.resumeQueuedRuns;
        const followUp = yield* runFor(steer);
        const start = yield* startEffectFor(
          CommandId.make(`command:system:start-queued:${followUp.id}`),
        );

        assert.equal(followUp.status, "starting");
        if (cut === "newer Stop") {
          // Stop commits the instance hold before it acquires the thread lock for its rewind.
          yield* sink.holdProviderHostQueue(instanceId);
        } else {
          yield* fs.remove(worktreePath, { recursive: true });
        }
        yield* worker.drain();
        assert.deepEqual(
          yield* sql`SELECT effect_id FROM orchestration_v2_pi_durable_steer_allowances`,
          [],
        );
        if (cut === "newer Stop") {
          assert.include(yield* runFor(steer), {
            id: followUp.id,
            activeAttemptId: followUp.activeAttemptId,
            status: "queued",
            queueHeld: true,
          });
          yield* assertRetiredStart(start.id);
          return;
        }
        const blocker = yield* sink.getPiDurableLinkedReadiness(
          followUp.id,
          followUp.activeAttemptId!,
        );
        assert.deepEqual(blocker, {
          effectId: start.id,
          revision: 1,
          reason: "workspace-unavailable",
        });
        const delivery = yield* sink.getPiDurableDelivery(start.id);
        assert.include(delivery, { phase: "reserved", fence: "recovery", envelope: undefined });
        assert.include(Option.getOrThrow(yield* outbox.get(start.id)), {
          status: "pending",
          attemptCount: 1,
        });
        const release = {
          effectId: start.id,
          binding: original.binding,
          owner: { epoch: "00000000-0000-4000-8000-000000000002", controllerGeneration: 1 },
          proof: { kind: "never-authorized" as const },
        };
        assert.isFalse(yield* sink.releasePiDurableDelivery(release));
        assert.isFalse(
          yield* sink.releasePiDurableDelivery({ ...release, verifiedReadinessRevision: 2 }),
        );
        yield* fs.makeDirectory(worktreePath);
        assert.isTrue(
          yield* sink.releasePiDurableDelivery({ ...release, verifiedReadinessRevision: 1 }),
        );
        assert.isUndefined(
          yield* sink.getPiDurableLinkedReadiness(followUp.id, followUp.activeAttemptId!),
        );
        assert.equal((yield* sink.getPiDurableDelivery(start.id))?.fence, null);
      }).pipe(Effect.provide(Layer.merge(layerOrchestration(sql), NodeServices.layer)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["credential-unavailable", "model-unavailable"] as const)(
  "records a checked %s start blocker before authorizing a linked send",
  (reason) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      yield* orchestrator.dispatch(create(stoppedThread));
      const original = message(stoppedThread, "readiness-parent");
      yield* orchestrator.dispatch(original);
      const source = yield* runFor(original);
      const { finish } = yield* useFixtureReceipt(source, yield* claimStart(source.id), null, true);
      assert.equal(yield* finish, "committed");
      const steer = {
        ...message(stoppedThread, "readiness-new-route"),
        dispatchMode: { type: "steer_active", targetRunId: source.id },
      } as const;
      yield* orchestrator.dispatch(steer);
      yield* orchestrator.resumeQueuedRuns;
      const linked = yield* runFor(steer);
      const effect = yield* claimStart(linked.id);
      assert.isTrue(
        yield* sink.parkPiDurableLinkedStart(
          { effectId: effect.id, attemptCount: effect.attemptCount, workerId },
          reason,
        ),
      );
      assert.deepEqual(
        yield* sink.getPiDurableLinkedReadiness(linked.id, linked.activeAttemptId!),
        { effectId: effect.id, reason, revision: 1 },
      );
      assert.include(yield* sink.getPiDurableDelivery(effect.id), {
        phase: "reserved",
        fence: "recovery",
        envelope: undefined,
      });
    }).pipe(Effect.provide(layerQueue)),
);

it.effect("uses one automatic linked start for consecutive turn-limit failures", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const initial = message(stoppedThread, "turn-limit-original");
    yield* orchestrator.dispatch(create(stoppedThread));
    yield* orchestrator.dispatch(initial);
    const target = yield* runFor(initial);
    const original = yield* useFixtureReceipt(
      target,
      yield* claimStart(target.id),
      null,
      true,
      "failed",
      "turn_limit",
    );
    assert.equal(yield* original.finish, "committed");
    const steer = {
      ...message(stoppedThread, "turn-limit-first-steer"),
      dispatchMode: { type: "steer_active", targetRunId: target.id },
    } as const;
    yield* orchestrator.dispatch(steer);
    yield* orchestrator.resumeQueuedRuns;
    const followUp = yield* runFor(steer);
    assert.equal(followUp.status, "starting");
    const effect = yield* claimStart(followUp.id);
    const { grant } = yield* prepareFixtureStart(followUp, effect, true);
    assert.isFalse(
      (yield* sink.writeIfRunCurrent({
        threadId: followUp.threadId,
        runId: followUp.id,
        activeAttemptId: followUp.activeAttemptId!,
        expectedStatus: "starting",
        piDurableSend: { ...grant, claim: { ...grant.claim, attemptCount: 0 } },
        events: [],
      })).committed,
    );
    assert.equal(yield* original.finish, "duplicate");

    const exhausted = yield* useFixtureReceipt(
      followUp,
      effect,
      null,
      true,
      "failed",
      "turn_limit",
    );
    assert.equal(yield* exhausted.finish, "committed");
    const next = {
      ...message(stoppedThread, "turn-limit-second-steer"),
      dispatchMode: { type: "steer_active", targetRunId: followUp.id },
    } as const;
    yield* orchestrator.dispatch(next);
    yield* orchestrator.resumeQueuedRuns;
    const blocked = yield* runFor(next);
    assert.include(blocked, { status: "queued", queueHeld: true });
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("allowance-explicit-resume"),
      threadId: stoppedThread,
    });
    assert.equal((yield* runFor(next)).status, "starting");
    const explicit = yield* claimStart(blocked.id);
    const continued = yield* useFixtureReceipt(
      yield* runFor(next),
      explicit,
      null,
      true,
      "failed",
      "turn_limit",
    );
    assert.equal(yield* continued.finish, "committed");
    const afterRelease = {
      ...message(stoppedThread, "turn-limit-after-resume"),
      dispatchMode: { type: "steer_active", targetRunId: blocked.id },
    } as const;
    yield* orchestrator.dispatch(afterRelease);
    yield* orchestrator.resumeQueuedRuns;
    const succeeding = yield* runFor(afterRelease);
    assert.equal(succeeding.status, "starting");
    const succeedingEffect = yield* claimStart(succeeding.id);
    const successful = yield* useFixtureReceipt(
      succeeding,
      succeedingEffect,
      null,
      true,
      "completed",
      "no_model",
      true,
    );
    assert.equal(yield* successful.finish, "committed");
    assert.equal((yield* runFor(afterRelease)).status, "waiting");
    const capture = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
    assert.equal(capture.request.type, "checkpoint.capture");
    assert.isTrue((yield* successful.completeCheckpoint).committed);
    assert.isTrue(yield* outbox.succeed({ effectId: capture.id, workerId }));
    const later = message(stoppedThread, "turn-limit-after-success");
    yield* orchestrator.dispatch(later);
    const laterRun = yield* runFor(later);
    const failed = yield* useFixtureReceipt(
      laterRun,
      yield* claimStart(laterRun.id),
      null,
      true,
      "failed",
      "turn_limit",
    );
    assert.equal(yield* failed.finish, "committed");
    const afterSuccess = {
      ...message(stoppedThread, "steer-after-success-reset"),
      dispatchMode: { type: "steer_active", targetRunId: laterRun.id },
    } as const;
    yield* orchestrator.dispatch(afterSuccess);
    yield* orchestrator.resumeQueuedRuns;
    assert.equal((yield* runFor(afterSuccess)).status, "starting");
  }).pipe(Effect.provide(layerQueue)),
);

it.effect.each([
  "queue.resume",
  "queued-run.start",
  "fresh user",
  "fresh context",
  "success",
] as const)("checks a spent allowance on %s after a Stop", (action) =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const allowance = () => sql`SELECT run_id, stop_sequence
        FROM orchestration_v2_pi_durable_steer_allowances WHERE thread_id = ${stoppedThread}`;
      yield* orchestrator.dispatch(create(stoppedThread));
      const original = message(stoppedThread, "allowance-source");
      yield* orchestrator.dispatch(original);
      const source = yield* runFor(original);
      const failed = yield* useFixtureReceipt(
        source,
        yield* claimStart(source.id),
        null,
        true,
        "failed",
        "turn_limit",
      );
      assert.equal(yield* failed.finish, "committed");
      const steer = {
        ...message(stoppedThread, "allowance-automatic"),
        dispatchMode: { type: "steer_active", targetRunId: source.id },
      } as const;
      yield* orchestrator.dispatch(steer);
      yield* orchestrator.resumeQueuedRuns;
      const automatic = yield* runFor(steer);
      const claim = yield* claimStart(automatic.id);
      const consumed = yield* useFixtureReceipt(
        automatic,
        claim,
        null,
        true,
        "failed",
        "turn_limit",
      );
      assert.equal(yield* consumed.finish, "committed");
      const spent = [{ run_id: automatic.id, stop_sequence: 0 }];
      assert.deepEqual(yield* allowance(), spent);

      if (action === "queue.resume" || action === "queued-run.start") {
        yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
        const ordinary = {
          ...message(stoppedThread, "allowance-ordinary-queued"),
          creationSource: "server",
          scheduledTaskId: ScheduledTaskId.make("allowance-ordinary-queued"),
        } as const;
        yield* orchestrator.dispatch(ordinary);
        const queued = yield* runFor(ordinary);
        assert.include(queued, { status: "queued", queueHeld: true });
        const release = {
          commandId: CommandId.make("allowance-release"),
          threadId: stoppedThread,
        };
        yield* orchestrator.dispatch(
          action === "queue.resume"
            ? { ...release, type: action }
            : { ...release, type: action, runId: queued.id },
        );
      } else if (action === "fresh user" || action === "fresh context") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("allowance-stop"),
          threadId: stoppedThread,
        });
        assert.deepEqual(yield* allowance(), spent);
        const next = {
          ...message(stoppedThread, "allowance-fresh"),
          ...(action === "fresh context" ? { freshContext: true } : {}),
        };
        yield* orchestrator.dispatch(next);
        if (action === "fresh context") {
          assert.notEqual((yield* runFor(next)).providerThreadId, automatic.providerThreadId);
        }
      } else {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("allowance-stop"),
          threadId: stoppedThread,
        });
        const next = {
          ...message(stoppedThread, "allowance-post-stop-success"),
          createdBy: "agent",
          creationSource: "provider",
        } as const;
        yield* orchestrator.dispatch(next);
        const run = yield* runFor(next);
        assert.deepEqual(yield* allowance(), spent);
        const successful = yield* useFixtureReceipt(run, yield* claimStart(run.id), null, true);
        assert.equal(yield* successful.finish, "committed");
      }
      assert.deepEqual(yield* allowance(), action === "fresh context" ? spent : []);
    }).pipe(Effect.provide(layerOrchestration(db)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["queue_after_active", "auto-while-starting"] as const)(
  "preserves a spent automatic allowance when %s queues behind an active automatic start",
  (mode) =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const allowance = () => sql`SELECT run_id, stop_sequence
          FROM orchestration_v2_pi_durable_steer_allowances WHERE thread_id = ${stoppedThread}`;
        yield* orchestrator.dispatch(create(stoppedThread));
        const original = message(stoppedThread, `allowance-queue-source-${mode}`);
        yield* orchestrator.dispatch(original);
        const source = yield* runFor(original);
        const failed = yield* useFixtureReceipt(
          source,
          yield* claimStart(source.id),
          null,
          true,
          "failed",
          "turn_limit",
        );
        assert.equal(yield* failed.finish, "committed");
        const firstSteer = {
          ...message(stoppedThread, `allowance-queue-automatic-${mode}`),
          dispatchMode: { type: "steer_active", targetRunId: source.id },
        } as const;
        yield* orchestrator.dispatch(firstSteer);
        yield* orchestrator.resumeQueuedRuns;
        const automatic = yield* runFor(firstSteer);
        assert.equal(automatic.status, "starting");
        const claim = yield* claimStart(automatic.id);
        const spent = [{ run_id: automatic.id, stop_sequence: 0 }];

        const queued =
          mode === "queue_after_active"
            ? ({
                ...message(stoppedThread, `allowance-queue-user-${mode}`),
                dispatchMode: { type: "queue_after_active" },
              } as const)
            : ({
                ...message(stoppedThread, `allowance-queue-user-${mode}`),
                deliveryIntent: "auto",
              } as const);

        if (mode === "auto-while-starting") {
          const { grant, attempt } = yield* prepareFixtureStart(automatic, claim, true);
          assert.isTrue(
            (yield* sink.writeIfRunCurrent({
              threadId: automatic.threadId,
              runId: automatic.id,
              activeAttemptId: attempt.id,
              expectedStatus: "starting",
              piDurableSend: grant,
              events: [],
            })).committed,
          );
          assert.equal((yield* runFor(firstSteer)).status, "starting");
          assert.deepEqual(yield* allowance(), spent);
          yield* orchestrator.dispatch(queued);
        }
        const consumed = yield* useFixtureReceipt(
          automatic,
          claim,
          null,
          true,
          "failed",
          "turn_limit",
          false,
          mode === "auto-while-starting",
        );
        if (mode === "queue_after_active") {
          assert.equal((yield* runFor(firstSteer)).status, "running");
          assert.deepEqual(yield* allowance(), spent);
          yield* orchestrator.dispatch(queued);
        }

        const queuedRun = yield* runFor(queued);
        assert.equal(queuedRun.status, "queued");
        assert.isUndefined(queuedRun.queueHeld);
        assert.deepEqual(yield* allowance(), spent);

        assert.equal(yield* consumed.finish, "committed");
        const secondSteer = {
          ...message(stoppedThread, `allowance-queue-second-steer-${mode}`),
          dispatchMode: { type: "steer_active", targetRunId: automatic.id },
        } as const;
        yield* orchestrator.dispatch(secondSteer);
        yield* orchestrator.resumeQueuedRuns;

        assert.deepEqual(yield* allowance(), spent);
        assert.include(yield* runFor(queued), { status: "queued", queueHeld: true });
        assert.include(yield* runFor(secondSteer), { status: "queued", queueHeld: true });
      }).pipe(Effect.provide(layerOrchestration(db)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const sendAfterUnsettle = Effect.fn("test.sendAfterUnsettle")(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.unsettle",
    commandId: CommandId.make("unsettle-after-cancelling-rewound-run"),
    threadId: stoppedThread,
    reason: "user",
  });
  const fresh = message(stoppedThread, "new-message-after-cancel");
  yield* orchestrator.dispatch(fresh);
  const run = yield* runFor(fresh);
  assert.equal(run.status, "starting");
  yield* claimStart(run.id);
});

it.effect.each(["thread.settle", "thread.stop"] as const)(
  "%s leaves no start outstanding after cancelling a rewound notification",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const initial = message(stoppedThread, "buffered-notification-before-stop");
      yield* orchestrator.dispatch(create(stoppedThread));
      yield* orchestrator.dispatch({
        ...initial,
        createdBy: "agent",
        creationSource: "provider",
        dispatchMode: { type: "queue_after_active" },
        notification: deliveries.delegated.notification,
      });
      const original = yield* startEffectFor(initial.commandId);
      yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
      assert.include(yield* runFor(initial), { status: "queued", queueHeld: true });

      yield* orchestrator.dispatch({
        type,
        commandId: CommandId.make("cancel-buffered-run"),
        threadId: stoppedThread,
      });

      assert.equal((yield* runFor(initial)).status, "cancelled");
      yield* assertRetiredStart(original.id);
      yield* sendAfterUnsettle();
    }).pipe(Effect.provide(layerQueue)),
);

it.effect("promotion to Steer cancels the rewound run without leaving its start outstanding", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const initial = message(stoppedThread, "rewound-before-promotion");
    yield* orchestrator.dispatch(create(stoppedThread));
    yield* orchestrator.dispatch(initial);
    const original = yield* startEffectFor(initial.commandId);
    yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);

    const targetMessage = message(stoppedThread, "target-for-promotion");
    yield* orchestrator.dispatch(targetMessage);
    const target = yield* runFor(targetMessage);
    const start = yield* claimStart(target.id);
    const { providerSessionId } = yield* sessions.open({
      threadId: stoppedThread,
      providerSessionId: ProviderSessionId.make("session:promotion"),
      modelSelection: target.modelSelection,
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
    });
    const { finish } = yield* useFixtureReceipt(target, start, providerSessionId);
    const queued = yield* runFor(initial);
    yield* orchestrator.dispatch({
      type: "queued-message.promote-to-steer",
      commandId: CommandId.make("promote-rewound-run"),
      threadId: stoppedThread,
      queuedRunId: queued.id,
      targetRunId: target.id,
    });

    assert.equal(
      (yield* orchestrator.getThreadProjection(stoppedThread)).runs.find(
        ({ id }) => id === queued.id,
      )?.status,
      "cancelled",
    );
    yield* assertRetiredStart(original.id);
    const steer = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
    assert.include(steer.request, { type: "provider-turn.steer", messageId: initial.messageId });
    assert.isTrue(yield* outbox.succeed({ effectId: steer.id, workerId }));
    assert.equal(yield* finish, "committed");
    yield* sendAfterUnsettle();
  }).pipe(Effect.provide(layerQueue)),
);

it.effect("commits a local never-authorized seal and rejects a different queue slot", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const initial = message(stoppedThread, "local-seal-predecessor");
    const followUp = {
      ...message(stoppedThread, "local-seal-successor"),
      createdBy: "agent",
      creationSource: "mcp",

      dispatchMode: { type: "queue_after_active" },
    } as const;
    yield* orchestrator.dispatch(create(stoppedThread));
    yield* orchestrator.dispatch(initial);
    const predecessor = yield* runFor(initial);
    const start = yield* claimStart(predecessor.id);
    const { binding, finish } = yield* useFixtureReceipt(predecessor, start);
    yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
    yield* orchestrator.dispatch(followUp);
    const queued = yield* runFor(followUp);
    assert.equal(yield* finish, "committed");
    const original = yield* sink.getPiDurableDelivery(start.id);
    assert.isDefined(original?.envelope);
    const source = original.envelope.input.identity;
    const effectId = "effect:local-seal";
    const linkedStartKey = piDurableLinkedStartKey(effectId);
    const proof = {
      version: 1,
      kind: "steer-seal",
      reason: "never-authorized",
      revision: 1,
      identity: { ...source, deliveryId: effectId, messageId: followUp.messageId },
      binding,
      fingerprint: "4".repeat(64),
      linkedStartKey,
    } as const;
    const handoff = {
      version: 1,
      steerEffectId: effectId,
      linkedStartKey,
      binding,
      runId: queued.id,
      attemptId: queued.activeAttemptId!,
      rootNodeId: queued.rootNodeId!,
      messageId: queued.userMessageId,
      queueOrdinal: queued.queuePosition ?? queued.ordinal,
      held: true,
    } as const;
    const commandId = CommandId.make("command:local-seal");
    const acceptedAt = yield* DateTime.now;
    const write = (queueOrdinal: number) =>
      sink.commitCommand({
        commandId,
        threadId: stoppedThread,
        commandType: "message.dispatch",
        acceptedAt,
        events: [],
        effects: [
          {
            id: effectId,
            commandId,
            threadId: stoppedThread,
            request: {
              type: "provider-turn.steer",
              providerSessionId: ProviderSessionId.make("local-seal-session"),
              providerThreadId: predecessor.providerThreadId!,
              providerTurnId: ProviderTurnId.make(source.providerTurnId),
              messageId: followUp.messageId,
            },
            piDurableLocalHandoff: {
              sourceEffectId: start.id,
              proof,
              handoff: { ...handoff, queueOrdinal },
            },
          },
        ],
      });
    assert.isTrue(
      Option.isSome(yield* Effect.flip(write(handoff.queueOrdinal + 1)).pipe(Effect.option)),
    );
    assert.isTrue(Option.isNone(yield* outbox.get(effectId)));
    assert.isTrue((yield* write(handoff.queueOrdinal)).committed);
    assert.isFalse((yield* write(handoff.queueOrdinal)).committed);
    assert.include(Option.getOrThrow(yield* outbox.get(effectId)), {
      status: "succeeded",
      attemptCount: 0,
    });
    const sealed = yield* sink.getPiDurableDelivery(effectId);
    assert.equal(sealed?.phase, "terminal");
    assert.isUndefined(sealed?.owner);
    assert.isUndefined(sealed?.envelope);
    assert.deepEqual(sealed?.proof, proof);
    assert.deepEqual(yield* sink.getPiDurableLinkedSteerSeal(queued.id, handoff.attemptId), proof);
  }).pipe(Effect.provide(layerQueue)),
);

it.effect.each(["recheck-first", "run-update-first"] as const)(
  "holds the older ordinary run and starts the linked follow-up on turn-limit failure (%s)",
  (order) =>
    Effect.gen(function* () {
      const blocked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fixture = ProviderReplayHarness.layerWithRegistry(
        { name: `durable-queue-${order}` },
        layerRegistry,
        {
          runEffectWorker: false,
          wrapEventSink: (sink) =>
            order === "recheck-first"
              ? {
                  ...sink,
                  stream: (input) =>
                    sink
                      .stream(input)
                      .pipe(
                        Stream.tap(({ event }) =>
                          input?.eventType === "run.updated" &&
                          event.type === "run.updated" &&
                          event.payload.status === "failed"
                            ? Deferred.succeed(blocked, undefined).pipe(
                                Effect.andThen(Deferred.await(release)),
                              )
                            : Effect.void,
                        ),
                      ),
                }
              : {
                  ...sink,
                  piDurableQueueRechecks: sink.piDurableQueueRechecks.pipe(
                    Stream.tap(() =>
                      Deferred.succeed(blocked, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                      ),
                    ),
                  ),
                },
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* orchestrator.dispatch(create(stoppedThread));
        const original = message(stoppedThread, `ordering-source-${order}`);
        yield* orchestrator.dispatch(original);
        const parent = yield* runFor(original);
        const { finish } = yield* useFixtureReceipt(
          parent,
          yield* claimStart(parent.id),
          null,
          true,
          "failed",
          "turn_limit",
        );
        const older = {
          ...message(stoppedThread, `ordering-older-ordinary-${order}`),
          dispatchMode: { type: "queue_after_active" },
        } as const;
        yield* orchestrator.dispatch(older);
        const steer = {
          ...message(stoppedThread, `ordering-linked-${order}`),
          dispatchMode: { type: "steer_active", targetRunId: parent.id },
        } as const;
        yield* orchestrator.dispatch(steer);
        const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
        const reserved = (yield* sink.getPiDurableProtectedSteer(claim.id))!;
        const owner = reserved.source.owner!;
        assert.isTrue(
          yield* sink.authorizePiDurableProtectedSteer(
            { effectId: claim.id, attemptCount: claim.attemptCount, workerId },
            owner,
          ),
        );
        const delivery = (yield* sink.getPiDurableDelivery(claim.id))!;
        assert.isTrue(
          yield* orchestrator.commitProtectedSteer(stoppedThread, owner, {
            version: 1,
            kind: "steer-seal",
            reason: "idle",
            revision: 1,
            binding: delivery.binding,
            identity: reserved.request.identity,
            fingerprint: delivery.envelope!.fingerprint,
            linkedStartKey: piDurableLinkedStartKey(claim.id),
          }),
        );
        const linked = yield* runFor(steer);
        const startedByRunUpdate =
          order === "run-update-first"
            ? yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.id === linked.id &&
                    event.payload.status === "starting",
                ),
                Stream.runHead,
                Effect.forkScoped({ startImmediately: true }),
              )
            : undefined;
        assert.equal(yield* finish, "committed");
        yield* Deferred.await(blocked);
        if (order === "recheck-first") {
          yield* orchestrator.resumeQueuedRuns;
        } else {
          assert.isTrue(Option.isSome(yield* Fiber.join(startedByRunUpdate!)));
        }
        assert.isFalse(yield* Deferred.isDone(release));
        assert.include(yield* runFor(older), { status: "queued", queueHeld: true });
        assert.equal((yield* runFor(steer)).status, "starting");
        yield* Deferred.succeed(release, undefined);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(fixture));
    }),
);

it.effect.each([true, false])(
  "passes an older hold only when the same failure caused it (%s)",
  (causal) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      yield* orchestrator.dispatch(create(stoppedThread));
      const original = message(stoppedThread, "causal-hold-source");
      yield* orchestrator.dispatch(original);
      const parent = yield* runFor(original);
      const { finish } = yield* useFixtureReceipt(
        parent,
        yield* claimStart(parent.id),
        null,
        true,
        "failed",
        "turn_limit",
      );
      const older = {
        ...message(stoppedThread, "causal-hold-older"),
        dispatchMode: { type: "queue_after_active" },
      } as const;
      yield* orchestrator.dispatch(older);
      const queued = yield* runFor(older);
      if (!causal) {
        yield* sink.write({
          events: [
            {
              id: EventId.make("legacy-hold"),
              type: "run.updated",
              threadId: stoppedThread,
              runId: queued.id,
              occurredAt: yield* DateTime.now,
              payload: { ...queued, queueHeld: true },
            },
          ],
        });
      }
      const held = causal
        ? yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === queued.id &&
                event.payload.queueHeld === true,
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
        : undefined;
      assert.equal(yield* finish, "committed");
      if (held !== undefined) yield* Fiber.join(held);
      const steer = {
        ...message(stoppedThread, "causal-hold-follow-up"),
        dispatchMode: { type: "steer_active", targetRunId: parent.id },
      } as const;
      yield* orchestrator.dispatch(steer);
      yield* orchestrator.resumeQueuedRuns;
      assert.include(yield* runFor(older), { status: "queued", queueHeld: true });
      assert.equal((yield* runFor(steer)).status, causal ? "starting" : "queued");
    }).pipe(Effect.provide(layerQueue)),
);

it.effect(
  "holds an ordinary queued run ahead of a linked follow-up on a non-turn-limit failure",
  () =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        yield* orchestrator.dispatch(create(stoppedThread));
        const original = message(stoppedThread, "model-error-source");
        yield* orchestrator.dispatch(original);
        const parent = yield* runFor(original);
        const { finish } = yield* useFixtureReceipt(
          parent,
          yield* claimStart(parent.id),
          null,
          true,
          "failed",
          "model_error",
        );
        const older = {
          ...message(stoppedThread, "model-error-older-ordinary"),
          dispatchMode: { type: "queue_after_active" },
        } as const;
        yield* orchestrator.dispatch(older);
        const steer = {
          ...message(stoppedThread, "model-error-linked-follow-up"),
          dispatchMode: { type: "steer_active", targetRunId: parent.id },
        } as const;
        yield* orchestrator.dispatch(steer);
        const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
        const reserved = (yield* sink.getPiDurableProtectedSteer(claim.id))!;
        const owner = reserved.source.owner!;
        assert.isTrue(
          yield* sink.authorizePiDurableProtectedSteer(
            { effectId: claim.id, attemptCount: claim.attemptCount, workerId },
            owner,
          ),
        );
        const delivery = (yield* sink.getPiDurableDelivery(claim.id))!;
        assert.isTrue(
          yield* orchestrator.commitProtectedSteer(stoppedThread, owner, {
            version: 1,
            kind: "steer-seal",
            reason: "idle",
            revision: 1,
            binding: delivery.binding,
            identity: reserved.request.identity,
            fingerprint: delivery.envelope!.fingerprint,
            linkedStartKey: piDurableLinkedStartKey(claim.id),
          }),
        );

        const linked = yield* runFor(steer);
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:model-error-linked-tasks-hold"),
              type: "run.updated",
              threadId: stoppedThread,
              runId: linked.id,
              occurredAt: yield* DateTime.now,
              payload: { ...linked, queueHeld: true, queueHoldReason: "tasks_stop" },
            },
          ],
        });
        assert.equal(yield* finish, "committed");
        yield* orchestrator.resumeQueuedRuns;

        const olderRun = yield* runFor(older);
        const linkedRun = yield* runFor(steer);
        assert.include(linkedRun, { status: "queued", queueHeld: true });
        assert.sameMembers([...(linkedRun.queueHoldReasons ?? [])], ["automatic", "tasks_stop"]);
        assert.include(olderRun, {
          status: "queued",
          queueHeld: true,
          queueHoldReason: "automatic",
        });
        const holds = yield* sql<{
          readonly run_id: string;
          readonly predecessor_run_id: string;
          readonly predecessor_attempt_id: string;
        }>`
          SELECT run_id, predecessor_run_id, predecessor_attempt_id
          FROM orchestration_v2_pi_durable_failure_queue_holds
          WHERE thread_id = ${stoppedThread}
        `;
        assert.deepEqual(holds, [
          {
            run_id: olderRun.id,
            predecessor_run_id: parent.id,
            predecessor_attempt_id: parent.activeAttemptId!,
          },
        ]);
        assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
      }).pipe(Effect.provide(layerOrchestration(db)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([false, true])(
  "keeps linked Cancel scoped after the start claim (authorized: %s)",
  (authorized) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* orchestrator.dispatch(create(stoppedThread));
      const original = message(stoppedThread, "cancel-claim-target");
      yield* orchestrator.dispatch(original);
      const parent = yield* runFor(original);
      const { finish } = yield* useFixtureReceipt(parent, yield* claimStart(parent.id), null, true);
      assert.equal(yield* finish, "committed");
      const steer = {
        ...message(stoppedThread, "cancel-claimed-start"),
        dispatchMode: { type: "steer_active", targetRunId: parent.id },
      } as const;
      yield* orchestrator.dispatch(steer);
      yield* orchestrator.resumeQueuedRuns;
      const queued = yield* runFor(steer);
      const effect = yield* claimStart(queued.id);
      if (authorized) {
        const { grant, attempt } = yield* prepareFixtureStart(queued, effect, true);
        assert.isTrue(
          (yield* sink.writeIfRunCurrent({
            threadId: stoppedThread,
            runId: queued.id,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            piDurableSend: grant,
            events: [],
          })).committed,
        );
      }
      const commandId = CommandId.make("cancel-protected-start-claim");
      const cancel = orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId,
        threadId: stoppedThread,
        runId: queued.id,
      });
      if (authorized) {
        assert.match(String(yield* Effect.flip(cancel)), /Failed to dispatch|cannot be cancelled/);
        assert.equal((yield* runFor(steer)).status, "starting");
        assert.equal((yield* sink.getPiDurableDelivery(effect.id))?.phase, "may-have-sent");
      } else {
        yield* cancel;
        assert.equal((yield* runFor(steer)).status, "cancelled");
        assert.equal(Option.getOrThrow(yield* outbox.get(effect.id)).status, "cancelled");
        assert.include(
          yield* sink.getPiDurableLinkedSteerSeal(queued.id, queued.activeAttemptId!),
          { kind: "steer-seal" },
        );
      }
      assert.equal((yield* runFor(original)).status, "completed");
      assert.isEmpty(yield* outbox.listByCommandId(commandId));
    }).pipe(Effect.provide(layerQueue)),
);

it.effect("reserves a protected chat steer without a live provider session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* orchestrator.dispatch(create(stoppedThread));
    const original = message(stoppedThread, "reconnecting-original");
    yield* orchestrator.dispatch(original);
    const parent = yield* runFor(original);
    const start = yield* claimStart(parent.id);
    const { finish } = yield* useFixtureReceipt(parent, start, null, true, "failed", "no_model");
    const steer = {
      ...message(stoppedThread, "reconnecting-steer"),
      deliveryIntent: "steer",
      dispatchMode: { type: "start_immediately" },
    } as const;
    yield* orchestrator.dispatch(steer);
    const waiting = {
      ...message(stoppedThread, "reconnecting-queued"),
      dispatchMode: { type: "queue_after_active" },
    } as const;
    yield* orchestrator.dispatch(waiting);
    const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
    const state = yield* sink.getPiDurableProtectedSteer(claim.id);
    assert.equal(state?.source.effectId, start.id);
    assert.equal(state?.request.identity.messageId, steer.messageId);
    assert.equal(state?.disposition, null);
    assert.equal(state?.followUp.queueOrdinal, 1);
    assert.equal((yield* runFor(waiting)).queuePosition, 2);
    const projection = yield* orchestrator.getThreadProjection(stoppedThread);
    assert.isFalse(projection.runs.some((run) => run.userMessageId === steer.messageId));
    assert.include(
      projection.messages.find(({ id }) => id === steer.messageId),
      { runId: parent.id },
    );
    yield* orchestrator.dispatch({
      ...steer,
      commandId: CommandId.make("reconnecting-steer-replay"),
    });
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
    const owner = state!.source.owner!;
    assert.isTrue(
      yield* sink.authorizePiDurableProtectedSteer(
        { effectId: claim.id, workerId, attemptCount: claim.attemptCount },
        owner,
      ),
    );
    const sent = (yield* sink.getPiDurableDelivery(claim.id))!;
    const seal = {
      version: 1,
      kind: "steer-seal",
      reason: "idle",
      revision: 1,
      binding: sent.binding,
      identity: state!.request.identity,
      fingerprint: sent.envelope!.fingerprint,
      linkedStartKey: piDurableLinkedStartKey(claim.id),
    } as const;
    assert.isTrue(yield* orchestrator.commitProtectedSteer(stoppedThread, owner, seal));
    assert.isTrue(yield* orchestrator.commitProtectedSteer(stoppedThread, owner, seal));
    assert.include(yield* runFor(steer), {
      id: state!.followUp.runId,
      status: "queued",
      queuePosition: 1,
    });
    assert.deepEqual(
      yield* sink.getPiDurableLinkedSteerSeal(state!.followUp.runId, state!.followUp.attemptId),
      seal,
    );
    const after = yield* orchestrator.getThreadProjection(stoppedThread);
    assert.deepEqual(
      after.messages.filter(({ id }) => id === steer.messageId).map(({ runId }) => runId),
      [state!.followUp.runId],
    );
    assert.equal(yield* finish, "committed");
    assert.include(yield* runFor(steer), { status: "queued", queueHeld: true });
  }).pipe(Effect.provide(layerQueue)),
);

it.effect.each([false, true])(
  "reclaims a fenced never-sent steer after the checked original terminal with another fence = %s",
  (anotherFence) =>
    Effect.gen(function* () {
      const notifications = yield* Ref.make(0);
      const fixture = ProviderReplayHarness.layerWithRegistry(
        { name: "protected-steer-reclaim-notification" },
        layerRegistry,
        {
          runEffectWorker: false,
          wrapEffectOutbox: (outbox) => ({
            ...outbox,
            notifyAvailable: (count) =>
              outbox
                .notifyAvailable(count)
                .pipe(Effect.andThen(Ref.update(notifications, (total) => total + (count ?? 1)))),
          }),
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch(create(stoppedThread));
        const original = message(stoppedThread, "unreachable-steer-source");
        yield* orchestrator.dispatch(original);
        const parent = yield* runFor(original);
        const { finish } = yield* useFixtureReceipt(
          parent,
          yield* claimStart(parent.id),
          null,
          true,
        );
        const steer = {
          ...message(stoppedThread, "unreachable-steer"),
          dispatchMode: { type: "steer_active", targetRunId: parent.id },
        } as const;
        const uncertain = {
          ...steer,
          ...message(stoppedThread, "uncertain-steer"),
          dispatchMode: steer.dispatchMode,
        };
        const authorized = anotherFence
          ? yield* Effect.gen(function* () {
              yield* orchestrator.dispatch(uncertain);
              const earlier = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
              const claim = { effectId: earlier.id, workerId, attemptCount: earlier.attemptCount };
              const owner = (yield* sink.getPiDurableProtectedSteer(earlier.id))?.source.owner;
              assert.isDefined(owner);
              assert.isTrue(yield* sink.authorizePiDurableProtectedSteer(claim, owner));
              assert.isTrue(yield* outbox.fencePiDurableClaim(claim));
              return earlier.id;
            })
          : undefined;
        yield* orchestrator.dispatch(steer);
        if (anotherFence) yield* outbox.reconcileAfterProcessLoss;
        yield* worker.drain();
        const [pending] = yield* outbox.listByCommandId(steer.commandId);
        assert.include(yield* sink.getPiDurableDelivery(pending!.id), {
          phase: "reserved",
          fence: "recovery",
        });
        const before = yield* Ref.get(notifications);
        assert.equal(yield* finish, "committed");
        if (authorized !== undefined) {
          assert.include(yield* sink.getPiDurableDelivery(pending!.id), {
            phase: "reserved",
            fence: null,
          });
          assert.include(yield* sink.getPiDurableDelivery(authorized), {
            phase: "may-have-sent",
            fence: "recovery",
          });
          assert.equal(yield* Ref.get(notifications), before + 1);
          return;
        }
        const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
        assert.equal(claim.id, pending!.id);
        assert.isTrue(
          yield* orchestrator.sealUnsentProtectedSteer(stoppedThread, {
            effectId: claim.id,
            attemptCount: claim.attemptCount,
            workerId,
          }),
        );
        const linked = yield* runFor(steer);
        assert.include(
          yield* sink.getPiDurableLinkedSteerSeal(linked.id, linked.activeAttemptId!),
          {
            reason: "never-authorized",
          },
        );
      }).pipe(Effect.provide(fixture));
    }),
);

const protectedMailboxCases = [
  "placed",
  "withdrawn",
  "linked",
  "stopping",
  "Tasks cancel linked",
  "Tasks cancel linked start",
] as const;

it.effect.each(protectedMailboxCases)(
  "settles only the proved delegated offer on protected %s",
  (disposition) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* orchestrator.dispatch(create(stoppedThread));
      const original = message(stoppedThread, "delegated-protected-parent");
      yield* orchestrator.dispatch(original);
      const parent = yield* runFor(original);
      const start = yield* claimStart(parent.id);
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const session =
        disposition === "stopping"
          ? yield* sessions.open({
              threadId: stoppedThread,
              providerSessionId: ProviderSessionId.make("session:stopping-delegated"),
              modelSelection: parent.modelSelection,
              runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
            })
          : undefined;
      const { finish } = yield* useFixtureReceipt(
        parent,
        start,
        session?.providerSessionId ?? null,
        true,
      );
      if (disposition === "stopping") {
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop-before-delegated-wake"),
          threadId: stoppedThread,
          runId: parent.id,
          holdQueue: true,
        });
        assert.equal((yield* runFor(original)).status, "running");
      }
      const root = yield* runFor(original);
      const now = yield* DateTime.now;
      const taskId = NodeId.make("delegated-claimed");
      const siblingId = NodeId.make("delegated-pending");
      const wake = message(stoppedThread, "delegated-protected-wake");
      const offer = { generation: 1, messageId: wake.messageId, taskIds: [taskId] };
      const base = {
        threadId: stoppedThread,
        runId: root.id,
        providerInstanceId: instanceId,
        occurredAt: now,
      };
      yield* sink.write({
        events: [
          {
            ...base,
            id: EventId.make("delegated-offer"),
            type: "run.updated",
            payload: {
              ...root,
              delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery: offer },
            },
          },
          ...[taskId, siblingId].map((id) => ({
            ...base,
            id: EventId.make(`event:${id}`),
            type: "subagent.updated" as const,
            nodeId: id,
            driver: PI_DURABLE_DRIVER,
            payload: {
              id,
              threadId: stoppedThread,
              runId: root.id,
              parentNodeId: root.rootNodeId!,
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver: PI_DURABLE_DRIVER,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Fixture",
              title: null,
              model: null,
              completionWake: "always" as const,
              completionDelivery: {
                state: id === taskId ? ("claimed" as const) : ("pending" as const),
                observedByRunId: null,
              },
              status: "completed" as const,
              result: "Done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          })),
        ],
      });
      yield* orchestrator.dispatch({
        ...wake,
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: { parentRunId: root.id, generation: 1, taskIds: [taskId] },
      });
      if (disposition === "stopping") {
        assert.include(yield* runFor(wake), { status: "queued", queueHeld: true });
        const projection = yield* orchestrator.getThreadProjection(stoppedThread);
        assert.equal(
          projection.subagents.find(({ id }) => id === taskId)?.completionDelivery?.state,
          "claimed",
        );
        assert.isEmpty(yield* outbox.listByCommandId(wake.commandId));
        return;
      }
      const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      const reserved = (yield* sink.getPiDurableProtectedSteer(claim.id))!;
      const owner = reserved.source.owner!;
      assert.isTrue(
        yield* sink.authorizePiDurableProtectedSteer(
          { effectId: claim.id, attemptCount: claim.attemptCount, workerId },
          owner,
        ),
      );
      const sent = (yield* sink.getPiDurableDelivery(claim.id))!;
      const common = {
        version: 1,
        identity: reserved.request.identity,
        binding: sent.binding,
        fingerprint: sent.envelope!.fingerprint,
      } as const;
      const queued = {
        ...common,
        kind: "admission",
        revision: 1,
        receipt: {
          id: 2,
          identity: common.identity,
          mode: "steer",
          status: "queued",
          afterEntry: 1,
        },
      } as const;
      assert.isTrue(yield* orchestrator.commitProtectedSteer(stoppedThread, owner, queued));
      const states = Effect.fn("test.delegatedStates")(function* () {
        const projection = yield* orchestrator.getThreadProjection(stoppedThread);
        return [taskId, siblingId].map(
          (id) => projection.subagents.find((task) => task.id === id)?.completionDelivery?.state,
        );
      });
      assert.deepEqual(yield* states(), ["claimed", "pending"]);
      if (disposition === "withdrawn") {
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop-protected-offer"),
          threadId: stoppedThread,
          runId: root.id,
          holdQueue: true,
        });
      }
      const proof: PiDurableDeliveryProof =
        disposition === "placed"
          ? { ...queued, revision: 2, receipt: { ...queued.receipt, status: "placed", entry: 2 } }
          : disposition === "withdrawn"
            ? { ...common, kind: "declined", revision: 2, reason: "aborted" }
            : {
                ...common,
                kind: "steer-seal",
                revision: 2,
                reason: "unplaced",
                linkedStartKey: piDurableLinkedStartKey(claim.id),
              };
      assert.isTrue(yield* orchestrator.commitProtectedSteer(stoppedThread, owner, proof));
      if (disposition === "Tasks cancel linked start") {
        assert.equal(yield* finish, "committed");
        yield* orchestrator.resumeQueuedRuns;
        const linked = yield* runFor(wake);
        assert.equal(linked.status, "starting");
        const store = yield* ThreadTaskStopStore;
        const [effectId] = yield* store.getRunStartEffectIds({
          threadId: stoppedThread,
          runId: linked.id,
        });
        assert.isDefined(effectId);
        const result = yield* stopTaskRuns(stoppedThread, "row", [
          {
            ordinal: 0,
            rowKey: "a".repeat(64) as ThreadTaskKey,
            targetAction: "cancelStart",
            disposition: "apply",
            fence: {
              kind: "initialStart",
              runId: linked.id,
              attemptId: linked.activeAttemptId!,
              effectId,
            },
            coalesceKey: null,
            payloadJson: null,
          },
        ]);
        assert.equal(result.status, "committed");
        assert.equal((yield* runFor(wake)).status, "interrupted");
        yield* assertRetiredStart(effectId);
        assert.deepEqual(yield* states(), ["disposed", "claimed"]);
        const current = yield* runFor(original);
        const next = current.delegatedCompletion?.delivery;
        assert.isDefined(next);
        assert.isNotNull(next);
        assert.equal(next.generation, 2);
        assert.deepEqual(next.taskIds, [siblingId]);
        yield* orchestrator.dispatch({
          ...message(stoppedThread, "delegated-protected-sibling"),
          messageId: next.messageId,
          createdBy: "agent",
          creationSource: "server",
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: {
            parentRunId: root.id,
            generation: next.generation,
            taskIds: next.taskIds,
          },
        });
        yield* orchestrator.dispatch({
          type: "notification.delivery.accept",
          commandId: CommandId.make("accept-protected-sibling"),
          threadId: stoppedThread,
          messageId: next.messageId,
        });
        assert.deepEqual(yield* states(), ["disposed", "delivered"]);
        return;
      }
      if (disposition === "Tasks cancel linked") {
        const linked = yield* runFor(wake);
        const sql = yield* SqlClient.SqlClient;
        const revisions = sql<{ readonly revision: number }>`
          SELECT revision FROM orchestration_v2_pi_durable_queue_rechecks WHERE thread_id = ${stoppedThread}
        `.pipe(Effect.map((rows) => rows[0]?.revision));
        const before = yield* revisions;
        assert.isDefined(before);
        const target = yield* taskQueueTarget(linked, "apply");
        const result = yield* stopTaskRuns(stoppedThread, "row", [
          { ...target, fence: { ...target.fence, origin: "delegatedCompletion" } },
        ]);
        assert.equal(result.status, "committed");
        assert.equal((yield* runFor(wake)).status, "cancelled");
        assert.deepEqual(yield* states(), ["disposed", "claimed"]);
        assert.equal(yield* revisions, before + 1);
        return;
      }
      if (disposition === "linked") {
        assert.deepEqual(yield* states(), ["claimed", "pending"]);
        assert.equal(yield* finish, "committed");
        yield* orchestrator.resumeQueuedRuns;
        const linked = yield* runFor(wake);
        yield* useFixtureReceipt(linked, yield* claimStart(linked.id), null, true);
      }
      assert.deepEqual(yield* states(), [
        disposition === "withdrawn" ? "disposed" : "delivered",
        "claimed",
      ]);
    }).pipe(Effect.provide(Layer.merge(layerQueue, SqlitePersistence.layerMemory))),
);

it.effect.each(["placed", "follow-up", "Stop before admission", "Stop after admission"] as const)(
  "settles protected Steer now as %s in its original queue slot",
  (disposition) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sink = yield* EventSinkV2;
      yield* orchestrator.dispatch(create(stoppedThread));
      const original = message(stoppedThread, "promotion-target");
      yield* orchestrator.dispatch(original);
      const parent = yield* runFor(original);
      const start = yield* claimStart(parent.id);
      yield* useFixtureReceipt(parent, start, null, true);
      const [before, selected, after] = yield* Effect.forEach(["Q1", "Q2", "Q3"], (text) =>
        Effect.gen(function* () {
          const queued = {
            ...message(stoppedThread, text),
            dispatchMode: { type: "queue_after_active" },
          } as const;
          yield* orchestrator.dispatch(queued);
          return yield* runFor(queued);
        }),
      );
      const promotion = {
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("protected-promotion"),
        threadId: stoppedThread,
        queuedRunId: selected!.id,
        targetRunId: parent.id,
      } as const;
      yield* orchestrator.dispatch(promotion);
      const claim = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      const reserved = yield* sink.getPiDurableProtectedSteer(claim.id);
      assert.isTrue(reserved?.promoted);
      assert.equal(reserved.followUp.runId, selected!.id);
      assert.equal(reserved.followUp.queueOrdinal, selected!.queuePosition);
      const cutBefore = disposition === "Stop before admission";
      const cutAfter = disposition === "Stop after admission";
      const markStop = orchestrator.dispatch({
        type: "thread.stop",
        threadId: stoppedThread,
        commandId: CommandId.make("stop-during-protected-promotion"),
      });
      const lease = { effectId: claim.id, attemptCount: claim.attemptCount, workerId };
      if (cutBefore) {
        yield* markStop;
        assert.isTrue(yield* orchestrator.sealUnsentProtectedSteer(stoppedThread, lease));
      } else {
        const owner = reserved.source.owner!;
        assert.isTrue(yield* sink.authorizePiDurableProtectedSteer(lease, owner));
        const sent = (yield* sink.getPiDurableDelivery(claim.id))!;
        const common = {
          version: 1,
          revision: 2,
          identity: reserved.request.identity,
          binding: sent.binding,
          fingerprint: sent.envelope!.fingerprint,
        } as const;
        const receipt = { id: 2, identity: common.identity, mode: "steer", afterEntry: 1 } as const;
        if (cutAfter) {
          assert.isTrue(
            yield* orchestrator.commitProtectedSteer(stoppedThread, owner, {
              ...common,
              kind: "admission",
              revision: 1,
              receipt: { ...receipt, status: "queued" },
            }),
          );
          yield* markStop;
        }
        const proof: PiDurableDeliveryProof =
          disposition === "placed"
            ? {
                ...common,
                kind: "admission",
                receipt: {
                  ...receipt,
                  status: "placed",
                  entry: 2,
                },
              }
            : cutAfter
              ? { ...common, kind: "declined", reason: "aborted" }
              : {
                  ...common,
                  kind: "steer-seal",
                  reason: "unplaced",
                  linkedStartKey: piDurableLinkedStartKey(claim.id),
                };
        assert.isTrue(yield* orchestrator.commitProtectedSteer(stoppedThread, owner, proof));
      }
      assert.isTrue((yield* orchestrator.dispatch(promotion)).replayed);
      const projection = yield* orchestrator.getThreadProjection(stoppedThread);
      const run = projection.runs.find(({ id }) => id === selected!.id);
      assert.equal(projection.runs.find(({ id }) => id === before!.id)?.queuePosition, 1);
      assert.equal(projection.runs.find(({ id }) => id === after!.id)?.queuePosition, 3);
      assert.include(
        run,
        cutAfter || disposition === "placed"
          ? { status: "cancelled" }
          : { status: "queued", queuePosition: 2, ...(cutBefore ? { queueHeld: true } : {}) },
      );
      assert.equal(
        projection.messages.find(({ id }) => id === selected!.userMessageId)?.runId,
        cutAfter || disposition === "placed" ? parent.id : selected!.id,
      );
      if (cutAfter) {
        assert.equal((yield* sink.getPiDurableProtectedSteer(claim.id))?.disposition, "withdrawn");
        assert.include(
          projection.turnItems.find(
            (item) =>
              item.type === "user_message" &&
              item.messageId === selected!.userMessageId &&
              item.runId === parent.id,
          ),
          { status: "cancelled" },
        );
      }
    }).pipe(Effect.provide(layerQueue)),
);

it.effect.each(["placed", "withdrawn", "follow-up"] as const)(
  "records a %s disposition after native queue admission while the original run is still active",
  (disposition) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      yield* orchestrator.dispatch(create(stoppedThread));
      const original = message(stoppedThread, "progression-original");
      yield* orchestrator.dispatch(original);
      const parent = yield* runFor(original);
      const source = yield* claimStart(parent.id);
      yield* useFixtureReceipt(parent, source, null, true);
      const admitted = (yield* sink.getPiDurableDelivery(source.id))!;
      const owner = admitted.owner!;
      const reserve = Effect.fn("test.reservePromotion")(function* (text: string) {
        const pending = {
          ...message(stoppedThread, text),
          dispatchMode: { type: "queue_after_active" },
        } as const;
        yield* orchestrator.dispatch(pending);
        const queued = yield* runFor(pending);
        const followUp = {
          runId: queued.id,
          attemptId: queued.activeAttemptId!,
          rootNodeId: queued.rootNodeId!,
          queueOrdinal: queued.queuePosition ?? queued.ordinal,
        };
        const id = `effect:test:protected-steer:${pending.messageId}`;
        yield* sink.writeWithEffects({
          events: [],
          effects: [
            {
              id,
              commandId: pending.commandId,
              threadId: stoppedThread,
              request: {
                type: "provider-turn.steer",
                providerThreadId: parent.providerThreadId!,
                providerTurnId: ProviderTurnId.make(
                  admitted.envelope!.input.identity.providerTurnId,
                ),
                messageId: pending.messageId,
              },
              piDurableProtectedSteer: {
                sourceEffectId: source.id,
                text,
                followUp,
                promoted: true,
              },
            },
          ],
        });
        return { id, pending, followUp };
      });
      const first = yield* reserve("progression-first");
      const second = yield* reserve("progression-second");
      const claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      assert.equal(claimed.id, first.id);
      assert.isTrue(claimed.protectedPiDurable);
      assert.isTrue(
        yield* sink.authorizePiDurableProtectedSteer(
          {
            effectId: first.id,
            attemptCount: claimed.attemptCount,
            workerId,
          },
          owner,
        ),
      );
      const pending = (yield* sink.getPiDurableDelivery(first.id))!;
      const { identity } = pending.envelope!.input;
      const common = {
        version: 1 as const,
        identity,
        binding: pending.binding,
        fingerprint: pending.envelope!.fingerprint,
      };
      const receipt = { id: 2, identity, mode: "steer", afterEntry: 1 } as const;
      assert.equal(
        yield* sink.commitPiDurableProtectedSteer(
          owner,
          {
            ...common,
            kind: "admission",
            revision: 1,
            receipt: { ...receipt, status: "queued" },
          },
          () => Effect.undefined,
        ),
        "committed",
      );
      assert.equal((yield* sink.getPiDurableDelivery(first.id))?.phase, "admitted");
      assert.equal(Option.getOrThrow(yield* outbox.get(first.id)).status, "succeeded");
      assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
      assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
      if (disposition === "withdrawn") {
        yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
      }

      const seal = {
        ...common,
        kind: "steer-seal",
        reason: "unplaced",
        revision: 2,
        linkedStartKey: piDurableLinkedStartKey(first.id),
      } as const;
      const proof: PiDurableDeliveryProof =
        disposition === "follow-up"
          ? seal
          : disposition === "withdrawn"
            ? { ...common, kind: "declined", revision: 2, reason: "aborted" }
            : {
                ...common,
                kind: "admission",
                revision: 2,
                receipt: { ...receipt, status: "placed", entry: 2 },
              };
      const handoff =
        disposition === "follow-up"
          ? {
              version: 1 as const,
              ...first.followUp,
              steerEffectId: first.id,
              linkedStartKey: seal.linkedStartKey,
              binding: pending.binding,
              messageId: first.pending.messageId,
              held: false,
            }
          : undefined;
      const nextController = { ...owner, controllerGeneration: owner.controllerGeneration + 1 };
      const commitWith = (controller: typeof owner) =>
        sink.commitPiDurableProtectedSteer(controller, proof, () => Effect.succeed(handoff));
      assert.equal(
        yield* commitWith({ ...nextController, epoch: "10000000-0000-4000-8000-000000000001" }),
        "conflict",
      );
      assert.equal(yield* commitWith(nextController), "committed");
      assert.equal(yield* commitWith(nextController), "duplicate");
      assert.equal(yield* commitWith(owner), "conflict");
      assert.equal((yield* runFor(original)).status, "running");
      assert.equal((yield* sink.getPiDurableDelivery(first.id))?.phase, "terminal");
      assert.equal(Option.getOrThrow(yield* outbox.get(first.id)).status, "succeeded");
      const [wake] = yield* sql<{ readonly revision: number }>`
        SELECT revision FROM orchestration_v2_pi_durable_queue_rechecks WHERE thread_id = ${stoppedThread}
      `;
      assert.equal(wake?.revision, 1);
      assert.deepEqual(
        yield* sink.getPiDurableLinkedSteerSeal(first.followUp.runId, first.followUp.attemptId),
        handoff === undefined ? undefined : seal,
      );
      const next = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      assert.equal(next.id, second.id);
      if (disposition === "withdrawn") {
        assert.equal(
          yield* sink.sealPiDurableUnsentProtectedSteer(
            { effectId: next.id, attemptCount: next.attemptCount, workerId },
            (_state, proof) =>
              Effect.succeed({
                version: 1,
                ...second.followUp,
                steerEffectId: second.id,
                linkedStartKey: proof.linkedStartKey,
                binding: pending.binding,
                messageId: second.pending.messageId,
                held: true,
              }),
          ),
          "committed",
        );
        const neverSent = yield* sink.getPiDurableDelivery(second.id);
        assert.equal(neverSent?.phase, "terminal");
        assert.isUndefined(neverSent?.envelope);
        assert.include(neverSent?.proof, { kind: "steer-seal", reason: "never-authorized" });
        assert.equal(Option.getOrThrow(yield* outbox.get(second.id)).status, "succeeded");
      }
    }).pipe(Effect.provide(Layer.merge(layerQueue, SqlitePersistence.layerMemory))),
);

it.effect.each([
  { terminalStatus: "completed", stop: true, intent: "target" },
  { terminalStatus: "failed", stop: false, intent: "target" },
  { terminalStatus: "completed", stop: true, intent: "explicit" },
  { terminalStatus: "completed", stop: true, intent: "agent-auto" },
] as const)(
  "holds a stale protected steer after a $terminalStatus predecessor ($intent)",
  ({ terminalStatus, stop, intent }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSinkV2;
      const initial = message(stoppedThread, "stopped-steer-target");
      yield* orchestrator.dispatch(create(stoppedThread));
      yield* orchestrator.dispatch(initial);
      const target = yield* runFor(initial);
      const start = yield* claimStart(target.id);
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const session =
        intent === "agent-auto"
          ? yield* sessions.open({
              threadId: stoppedThread,
              providerSessionId: ProviderSessionId.make("session:agent-steer-after-stop"),
              modelSelection: target.modelSelection,
              runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
            })
          : undefined;
      const receipt = yield* useFixtureReceipt(
        target,
        start,
        session?.providerSessionId ?? null,
        true,
        terminalStatus,
      );
      if (stop) yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
      if (intent !== "agent-auto") assert.equal(yield* receipt.finish, "committed");
      const steer = {
        ...message(stoppedThread, "stale-protected-steer"),
        dispatchMode:
          intent === "target"
            ? ({ type: "steer_active", targetRunId: target.id } as const)
            : ({ type: "start_immediately" } as const),
        ...(intent === "explicit"
          ? ({ deliveryIntent: "steer" } as const)
          : intent === "agent-auto"
            ? ({ deliveryIntent: "auto", createdBy: "agent", creationSource: "mcp" } as const)
            : {}),
      } as const;
      yield* orchestrator.dispatch(steer);
      if (intent === "agent-auto") assert.equal(yield* receipt.finish, "committed");
      yield* orchestrator.resumeQueuedRuns;
      assert.isTrue((yield* orchestrator.dispatch(steer)).replayed);
      const queued = yield* runFor(steer);
      assert.include(queued, { status: "queued", queueHeld: true });
      const seal = yield* sink.getPiDurableLinkedSteerSeal(queued.id, queued.activeAttemptId!);
      assert.equal(seal?.reason, "never-authorized");
      assert.deepEqual(seal?.binding, receipt.binding);
      const sql = yield* SqlClient.SqlClient;
      const [provenance] = yield* sql`
      SELECT predecessor_failed, failure_code, failure_class
      FROM orchestration_v2_pi_durable_steer_handoffs WHERE run_id = ${queued.id}
    `;
      assert.deepEqual(
        provenance,
        terminalStatus === "failed"
          ? { predecessor_failed: 1, failure_code: "no_model", failure_class: "validation_error" }
          : { predecessor_failed: 0, failure_code: null, failure_class: null },
      );
      const promote = {
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote-after-protected-stop"),
        threadId: stoppedThread,
        queuedRunId: queued.id,
        targetRunId: target.id,
      } as const;
      yield* orchestrator.dispatch(promote);
      assert.isTrue((yield* orchestrator.dispatch(promote)).replayed);
      assert.include(yield* runFor(steer), {
        id: queued.id,
        status: "queued",
        queueHeld: true,
        queuePosition: queued.queuePosition,
      });
      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit-protected-follow-up"),
        threadId: stoppedThread,
        runId: queued.id,
        text: "Revised successor text.",
      });
      const original = { ...steer, commandId: CommandId.make("retry-original-protected-steer") };
      yield* orchestrator.dispatch(original);
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      assert.deepEqual(yield* outbox.listByCommandId(original.commandId), []);
      assert.isTrue((yield* orchestrator.dispatch(original)).replayed);
      assert.isTrue(
        Option.isSome(
          yield* Effect.flip(
            orchestrator.dispatch({
              ...original,
              commandId: CommandId.make("conflicting-protected-steer"),
              text: "Different original input.",
            }),
          ).pipe(Effect.option),
        ),
      );
      const projection = yield* orchestrator.getThreadProjection(stoppedThread);
      assert.deepEqual(
        projection.runs.filter((run) => run.userMessageId === steer.messageId).map(({ id }) => id),
        [queued.id],
      );
      assert.equal(
        projection.messages.find(({ id }) => id === steer.messageId)?.text,
        "Revised successor text.",
      );
    }).pipe(Effect.provide(Layer.merge(layerQueue, SqlitePersistence.layerMemory))),
);
