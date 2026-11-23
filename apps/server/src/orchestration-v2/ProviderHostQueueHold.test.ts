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
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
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
