import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitResult,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import { instanceId, layerOrchestration, projectId } from "./testkit/realOrchestratorTools.ts";

const startThread = Effect.fnUntraced(function* (name: string) {
  const threadId = ThreadId.make(`thread:${name}`);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId,
    title: name,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    initialMessage: { messageId: MessageId.make(`message:${name}`), text: name, attachments: [] },
    createdBy: "user",
    creationSource: "web",
  });
  const { runs } = yield* orchestrator.getThreadProjection(threadId);
  return { threadId, run: runs[0]! };
});

/** Every notice the caller holds once the first one is committed. */
const delivered = Effect.fnUntraced(function* (callerId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.streamStoredEventsFrom({ threadId: callerId }).pipe(
    Stream.filter(({ event }) => event.type === "message.updated"),
    Stream.drop(1),
    Stream.runHead,
  );
  const { messages } = yield* orchestrator.getThreadProjection(callerId);
  return messages.slice(1).map(({ text }) => text);
});

/** The service as one server run has it, with what the linked machine answers to a wait. */
const server = (
  answer: Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure> = Effect.never,
) =>
  LaunchNotices.layer.pipe(
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({ waitForThread: () => answer })),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:here")),
      }),
    ),
    Layer.fresh,
  );

const layer = Layer.merge(
  layerOrchestration,
  SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
);

it.layer(layer)("launch notices", (it) => {
  it.effect("tells the caller once when a launch here ends", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller");
      const { threadId, run } = yield* startThread("launched");
      yield* Effect.gen(function* () {
        const notices = yield* LaunchNotices.LaunchNotices;
        const notice = { callerId, environmentId: null, threadId, projectId, runId: run.id };
        yield* notices.watch({ ...notice, link: "[launched](t3-thread://launched)" });
        yield* notices.watch({ ...notice, link: "[launched](t3-thread://launched)" });
        const completedAt = DateTime.makeUnsafe(1);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("launched:completed"),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: completedAt,
              payload: { ...run, status: "completed", completedAt },
            },
          ],
        });
        assert.deepEqual(yield* delivered(callerId), [
          `The thread you launched, [launched](t3-thread://launched), ended: completed. Read it with t3_thread_read threadId ${threadId}.`,
        ]);
      }).pipe(Effect.provide(server()));
    }),
  );

  it.effect("a restart keeps waiting for a linked environment, even one out of reach", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller-of-laptop");
      const threadId = ThreadId.make("thread:laptop");
      const runId = RunId.make("run:laptop");
      const waiting = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* (yield* LaunchNotices.LaunchNotices).watch({
          callerId,
          environmentId: EnvironmentId.make("environment:laptop"),
          threadId,
          projectId,
          runId,
          link: null,
        });
        yield* Deferred.await(waiting);
      }).pipe(
        Effect.provide(
          server(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))),
        ),
      );

      const refused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* Deferred.await(refused);
        yield* TestClock.adjust("2 seconds");
        const [text, ...others] = yield* delivered(callerId);
        assert.include(text, "ended: completed");
        assert.include(text, "environmentId environment:laptop");
        assert.deepEqual(others, []);
      }).pipe(
        Effect.provide(
          server(
            Effect.gen(function* () {
              if (yield* Deferred.succeed(refused, undefined))
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The linked environment did not answer.",
                });
              return { threadId, runId, status: "completed", timedOut: false } as const;
            }),
          ),
        ),
      );
    }),
  );
});
