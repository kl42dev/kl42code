import { assert, describe, it } from "@effect/vitest";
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
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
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
type Answer = Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
const server = (answer: Answer | ((threadId: ThreadId) => Answer) = Effect.never) =>
  LaunchNotices.layer.pipe(
    Layer.provide(
      Layer.mock(PeerForwarding.PeerForwarding)({
        waitForThread: (_scope, _environmentId, { threadId }) =>
          Effect.isEffect(answer) ? answer : answer(threadId),
      }),
    ),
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

const laptop = EnvironmentId.make("environment:laptop");
const laptopNotice = (callerId: ThreadId, name: string, launchedAt = 0) => ({
  callerId,
  environmentId: laptop,
  threadId: ThreadId.make(`thread:${name}`),
  projectId,
  runId: RunId.make(`run:${name}`),
  link: null,
  launchedAt: DateTime.makeUnsafe(launchedAt),
});
const completed = (notice: ReturnType<typeof laptopNotice>) =>
  ({
    threadId: notice.threadId,
    runId: notice.runId,
    status: "completed",
    timedOut: false,
  }) as const;
const storedNotices = (callerId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly expires_at: string;
    }>`SELECT expires_at FROM orchestration_v2_launch_notices WHERE caller_thread_id = ${callerId}`;
  });
/** One server run that ends once `waiting` holds, as a restart ends it: with its waits cut. */
const runUntilWaiting = Effect.fnUntraced(function* (notice: ReturnType<typeof laptopNotice>) {
  const waiting = yield* Deferred.make<void>();
  yield* Effect.gen(function* () {
    yield* (yield* LaunchNotices.LaunchNotices).watch(notice);
    yield* Deferred.await(waiting);
  }).pipe(
    Effect.provide(server(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)))),
  );
});
const messageCount = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    Effect.map(orchestrator.getThreadProjection(threadId), ({ messages }) => messages.length),
  );

describe("launch notices", () => {
  it.effect("tells the caller once when a launch here ends", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller");
      const { threadId, run } = yield* startThread("launched");
      yield* Effect.gen(function* () {
        const notices = yield* LaunchNotices.LaunchNotices;
        const notice = {
          callerId,
          environmentId: null,
          threadId,
          projectId,
          runId: run.id,
          launchedAt: run.requestedAt,
        };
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
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a restart keeps waiting for a linked environment, even one out of reach", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller-of-laptop");
      const notice = laptopNotice(callerId, "laptop");
      yield* runUntilWaiting(notice);
      assert.lengthOf(yield* storedNotices(callerId), 1, "a shutdown keeps the notice");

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
              return completed(notice);
            }),
          ),
        ),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a notice ends with its deadline, whether the server ran or not", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller-past-deadline");
      const notice = laptopNotice(callerId, "laptop-late");
      yield* runUntilWaiting(notice);
      // Half a minute left: the launch ends after it, so no message may follow.
      yield* TestClock.adjust("23 hours");
      yield* TestClock.adjust("3570 seconds");
      const waiting = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* Deferred.await(waiting);
        yield* TestClock.adjust("31 seconds");
        yield* (yield* LaunchNotices.LaunchNotices).drain;
      }).pipe(
        Effect.provide(
          server(
            Deferred.succeed(waiting, undefined).pipe(
              Effect.andThen(Effect.sleep("31 seconds")),
              Effect.as(completed(notice)),
            ),
          ),
        ),
      );
      assert.equal(yield* messageCount(callerId), 1);
      assert.deepEqual(yield* storedNotices(callerId), []);

      const offline = laptopNotice(callerId, "laptop-offline", yield* Clock.currentTimeMillis);
      yield* runUntilWaiting(offline);
      yield* TestClock.adjust("1 hour");
      const next = laptopNotice(callerId, "laptop-next", yield* Clock.currentTimeMillis);
      yield* runUntilWaiting(next);
      yield* TestClock.adjust("23 hours");
      const asked: Array<ThreadId> = [];
      const answered = yield* Deferred.make<void>();
      yield* Deferred.await(answered).pipe(
        Effect.provide(
          server((threadId) =>
            Effect.sync(() => asked.push(threadId)).pipe(
              Effect.andThen(
                threadId === next.threadId
                  ? Deferred.succeed(answered, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.succeed(completed(offline)),
              ),
            ),
          ),
        ),
      );
      assert.deepEqual(asked, [next.threadId]);
      assert.equal(yield* messageCount(callerId), 1);
      assert.lengthOf(yield* storedNotices(callerId), 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("no read that outlasts the deadline wakes the caller", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller-held");
      const { threadId, run } = yield* startThread("launched-held");
      const elsewhere = laptopNotice(callerId, "laptop-held");
      const local = {
        ...elsewhere,
        environmentId: null,
        threadId,
        runId: run.id,
        launchedAt: run.requestedAt,
      };
      let waits = 0;
      for (const notice of [elsewhere, local]) {
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const hold = Deferred.succeed(held, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        yield* Effect.gen(function* () {
          const notices = yield* LaunchNotices.LaunchNotices;
          yield* notices.watch(notice);
          yield* Deferred.await(held);
          yield* TestClock.adjust("25 hours");
          yield* Deferred.succeed(release, undefined);
          yield* notices.drain;
        }).pipe(
          Effect.provide(
            server(
              Effect.sync(() => {
                waits += 1;
                return completed(elsewhere);
              }),
            ).pipe(
              Layer.provide(
                Layer.effect(
                  ThreadManagement.ThreadManagementService,
                  Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
                    ...threads,
                    getThreadShell: (id: ThreadId) =>
                      notice === elsewhere
                        ? Effect.andThen(hold, threads.getThreadShell(id))
                        : threads.getThreadShell(id),
                    // The last read of a wait that timed out can find the run ended after all.
                    waitForThread: () =>
                      Effect.as(hold, {
                        threadId,
                        run: { ...run, status: "completed" as const },
                        timedOut: false,
                      }),
                  })),
                ),
              ),
            ),
          ),
        );
        local.launchedAt = yield* DateTime.now;
      }
      assert.equal(waits, 0);
      assert.equal(yield* messageCount(callerId), 1);
      assert.deepEqual(yield* storedNotices(callerId), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a launch replayed after its deadline starts no new wait", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller-replay");
      const notice = laptopNotice(callerId, "laptop-replay");
      const waiting = yield* Deferred.make<void>();
      let waits = 0;
      yield* Effect.gen(function* () {
        const notices = yield* LaunchNotices.LaunchNotices;
        yield* notices.watch(notice);
        yield* Deferred.await(waiting);
        yield* TestClock.adjust("25 hours");
        yield* notices.drain;
        yield* notices.watch(notice);
        yield* notices.drain;
      }).pipe(
        Effect.provide(
          server(
            Effect.suspend(() => {
              waits += 1;
              return waits === 1
                ? Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never)
                : Effect.succeed(completed(notice));
            }),
          ),
        ),
      );
      assert.equal(waits, 1);
      assert.equal(yield* messageCount(callerId), 1);
      assert.deepEqual(yield* storedNotices(callerId), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asking again while a wait is being retired leaves no notice without one", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller-retired");
      const notice = laptopNotice(callerId, "laptop-retired");
      const sql = yield* SqlClient.SqlClient;
      const deleted = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const pausing = new Proxy(sql, {
        apply: (target, self, args) => {
          const statement: Effect.Effect<unknown> = Reflect.apply(target, self, args);
          return Array.isArray(args[0]) &&
            args[0]
              .join("")
              .includes("DELETE FROM orchestration_v2_launch_notices WHERE notice_key")
            ? Effect.tap(statement, () =>
                Effect.andThen(Deferred.succeed(deleted, undefined), Deferred.await(resume)),
              )
            : statement;
        },
      });
      let waits = 0;
      yield* Effect.gen(function* () {
        const notices = yield* LaunchNotices.LaunchNotices;
        yield* notices.watch(notice);
        yield* Deferred.await(deleted);
        const again = yield* Effect.forkChild(notices.watch(notice), { startImmediately: true });
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(again);
        yield* notices.drain;
      }).pipe(
        Effect.provide(
          server(
            Effect.sync(() => {
              waits += 1;
              return completed(notice);
            }),
          ).pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, pausing))),
        ),
      );
      assert.deepEqual(yield* storedNotices(callerId), []);
      assert.equal(waits, 2, "the second request got a wait of its own");
      assert.equal(yield* messageCount(callerId), 2, "a second delivery is a replay");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("remembers when a remote launch was first tried, for two days", () =>
    Effect.gen(function* () {
      const attempt = {
        requestNamespace: "provider-session:one",
        environmentId: laptop,
        projectId,
        clientRequestId: "key",
      };
      const others = [
        { ...attempt, requestNamespace: "provider-session:two" },
        { ...attempt, environmentId: EnvironmentId.make("environment:desk") },
        { ...attempt, projectId: undefined },
        { ...attempt, clientRequestId: "other" },
      ];
      const record = (tried: typeof attempt | (typeof others)[number]) =>
        Effect.map(
          Effect.flatMap(LaunchNotices.LaunchNotices, (notices) => notices.recordAttempt(tried)),
          (at) => Option.getOrThrow(Option.map(at, DateTime.toEpochMillis)),
        );
      const hour = 3_600_000;
      assert.equal(yield* record(attempt).pipe(Effect.provide(server())), 0);
      yield* TestClock.adjust("47 hours");
      yield* Effect.gen(function* () {
        assert.equal(yield* record(attempt), 0);
        for (const other of others) assert.equal(yield* record(other), 47 * hour);
      }).pipe(Effect.provide(server()));
      yield* TestClock.adjust("2 hours");
      const { threadId: callerId } = yield* startThread("caller-of-attempts");
      // A stored notice is resumed after the clean-up, so its wait shows that the clean-up is done.
      const notice = laptopNotice(callerId, "laptop-attempts", yield* Clock.currentTimeMillis);
      yield* runUntilWaiting(notice);
      const resumed = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* Deferred.await(resumed);
        assert.equal(yield* record(attempt), 49 * hour);
        assert.equal(yield* record(others[0]!), 47 * hour);
      }).pipe(
        Effect.provide(server(Effect.andThen(Deferred.succeed(resumed, undefined), Effect.never))),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asking again shares one wait and its deadline, also after a restart", () =>
    Effect.gen(function* () {
      const { threadId: callerId } = yield* startThread("caller-again");
      const notice = laptopNotice(callerId, "laptop-again");
      yield* runUntilWaiting(notice);
      const [first] = yield* storedNotices(callerId);
      yield* TestClock.adjust("1 hour");
      let waits = 0;
      const waiting = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const notices = yield* LaunchNotices.LaunchNotices;
        yield* Effect.all([notices.watch(notice), notices.watch(notice)], {
          concurrency: "unbounded",
        });
        yield* Deferred.await(waiting);
        yield* notices.watch(notice);
        // Another notice's wait starting shows that none is left to start for this one.
        const other = laptopNotice(callerId, "laptop-other");
        yield* notices.watch(other);
        yield* Deferred.await(answer);
        assert.equal(waits, 1);
        assert.deepInclude(yield* storedNotices(callerId), first);
      }).pipe(
        Effect.provide(
          server((threadId) =>
            threadId === notice.threadId
              ? Effect.sync(() => (waits += 1)).pipe(
                  Effect.andThen(Deferred.succeed(waiting, undefined)),
                  Effect.andThen(Effect.never),
                )
              : Deferred.succeed(answer, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      );
      assert.lengthOf(yield* storedNotices(callerId), 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a deleted caller or launch ends the notice without a message", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const remove = (threadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`delete:${threadId}`),
          threadId,
        });
      const { threadId: callerId } = yield* startThread("caller-of-deleted");
      const { threadId: goneCaller } = yield* startThread("deleted-caller");
      const { threadId, run } = yield* startThread("deleted-launch");
      const elsewhere = laptopNotice(goneCaller, "laptop-of-deleted");
      const waiting = yield* Deferred.make<void>();
      const end = yield* Deferred.make<void>();
      const service = yield* Layer.build(
        server(
          Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(Deferred.await(end)),
            Effect.as(completed(elsewhere)),
          ),
        ),
      );
      const notices = Context.get(service, LaunchNotices.LaunchNotices);
      yield* notices.watch(elsewhere);
      yield* notices.watch({
        callerId,
        environmentId: null,
        threadId,
        projectId,
        runId: run.id,
        link: null,
        launchedAt: run.requestedAt,
      });
      yield* Deferred.await(waiting);
      yield* remove(goneCaller);
      yield* remove(threadId);
      yield* Deferred.succeed(end, undefined);
      yield* notices.drain;
      assert.deepEqual([yield* messageCount(callerId), yield* messageCount(goneCaller)], [1, 1]);
      assert.deepEqual(
        [...(yield* storedNotices(callerId)), ...(yield* storedNotices(goneCaller))],
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
