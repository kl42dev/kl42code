import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import {
  makePiDurableSessionRuntime,
  PI_DURABLE_DRIVER,
} from "@t3tools/provider-pi-durable/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("durable-work");
const layerRegistry = ProviderAdapterRegistry.layerSingle({
  instanceId,
  driver: PI_DURABLE_DRIVER,
  getCapabilities: () => Effect.succeed(makePiDurableSessionRuntime.capabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("The outbox is inspected before any provider starts"),
});
const layerOrchestration = (db: SqlClient.SqlClient) =>
  ProviderReplayHarness.layerWithRegistry({ name: "managed-host-queue-hold" }, layerRegistry, {
    databaseLayer: Layer.succeed(SqlClient.SqlClient, db),
    runEffectWorker: false,
  });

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

it.effect.each(["pending", "claimed"] as const)(
  "resumes the original %s start after whole-host Stop",
  (start) =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSinkV2;
        const initial = message(stoppedThread, "start-before-host-stop");
        yield* orchestrator.dispatch(create(stoppedThread));
        yield* orchestrator.dispatch(initial);
        const before = (yield* orchestrator.getThreadProjection(stoppedThread)).runs[0]!;
        assert.equal(before.status, "starting");
        const original = (yield* outbox.listByCommandId(initial.commandId)).find(
          ({ request }) => request.type === "provider-turn.start",
        )!;
        if (start === "claimed") {
          const claimed = yield* outbox.claimNext({ workerId: "before-stop" });
          assert.equal(Option.getOrThrow(claimed).id, original.id);
        }

        const held = yield* orchestrator.withProviderQueuesHeld(
          instanceId,
          Effect.gen(function* () {
            const queued = (yield* orchestrator.getThreadProjection(stoppedThread)).runs[0]!;
            assert.deepEqual([queued.status, queued.queueHeld], ["queued", true]);
            return yield* sink.getPiDurableDelivery(original.id);
          }),
        );
        assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume-original-host-start"),
          threadId: stoppedThread,
        });

        const resumed = (yield* orchestrator.getThreadProjection(stoppedThread)).runs[0]!;
        assert.equal(resumed.status, "starting");
        assert.equal(resumed.activeAttemptId, before.activeAttemptId);
        assert.equal(resumed.ordinal, before.ordinal);
        assert.equal(held?.fence, "stop");
        const next = Option.getOrThrow(yield* outbox.claimNext({ workerId: "after-stop" }));
        assert.equal(next.id, original.id);
        assert.equal(next.attemptCount, start === "claimed" ? 2 : 1);
        const current = yield* sink.getPiDurableDelivery(original.id);
        assert.equal(current?.fence, null);
        assert.deepEqual(current?.creation, held?.creation);
      }).pipe(Effect.provide(layerOrchestration(db)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["thread.stop", "queued-run.cancel"] as const)(
  "%s retires a never-authorized start in the same commit",
  (action) =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSinkV2;
        const initial = message(stoppedThread, "start-before-thread-stop");
        yield* orchestrator.dispatch(create(stoppedThread));
        yield* orchestrator.dispatch(initial);
        const original = (yield* outbox.listByCommandId(initial.commandId)).find(
          ({ request }) => request.type === "provider-turn.start",
        )!;
        const command = {
          commandId: CommandId.make("stop-original-thread-start"),
          threadId: stoppedThread,
        };
        if (action === "queued-run.cancel") {
          yield* orchestrator.withProviderQueuesHeld(instanceId, Effect.void);
          const run = (yield* orchestrator.getThreadProjection(stoppedThread)).runs[0]!;
          yield* orchestrator.dispatch({ ...command, type: action, runId: run.id });
        } else {
          yield* orchestrator.dispatch({ ...command, type: action });
        }
        assert.equal(
          (yield* orchestrator.getThreadProjection(stoppedThread)).runs[0]?.status,
          action === "thread.stop" ? "interrupted" : "cancelled",
        );
        assert.equal(Option.getOrThrow(yield* outbox.get(original.id)).status, "cancelled");
        assert.equal((yield* sink.getPiDurableDelivery(original.id))?.phase, "declined");
      }).pipe(Effect.provide(layerOrchestration(db)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
