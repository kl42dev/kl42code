import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  ThreadPingError,
  type OrchestrationV2ServerCommand,
  type SpineEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Watches from "./ThreadEventSubscriptionReactor.ts";
import * as Pings from "./ThreadPingService.ts";

const startMs = Date.parse("2027-01-02T12:00:00.000Z");
const projectId = ProjectId.make("project:pings");
const target = ThreadId.make("thread:target");
const sender = ThreadId.make("thread:sender");
const child = ThreadId.make("thread:child");

type Dispatched = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

interface World {
  /** Threads that exist. A parent makes the thread that parent's subagent. */
  readonly threads: Map<ThreadId, { readonly parent?: ThreadId; readonly archived?: boolean }>;
  readonly busy: Set<ThreadId>;
  readonly sent: Array<Dispatched>;
  refuse: boolean;
}

const makeWorld = (): World => ({
  threads: new Map([
    [target, {}],
    [sender, {}],
    [child, { parent: sender }],
  ]),
  busy: new Set(),
  sent: [],
  refuse: false,
});

const layerThreads = (world: World) =>
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.sync(() => {
        const thread = world.threads.get(threadId);
        return thread === undefined
          ? null
          : ({
              id: threadId,
              projectId,
              title: `Title of ${threadId}`,
              status: world.busy.has(threadId) ? "running" : "idle",
              deletedAt: null,
              archivedAt: thread.archived === true ? "2027-01-01T00:00:00.000Z" : null,
              lineage: {
                rootThreadId: thread.parent ?? threadId,
                parentThreadId: thread.parent ?? null,
                relationshipToParent: thread.parent === undefined ? null : "subagent",
              },
            } as never);
      }),
    getThreadRecords: (threadId) =>
      Effect.sync(() => ({ runs: world.busy.has(threadId) ? [{}] : [] }) as never),
    dispatch: (command) =>
      Effect.suspend(() => {
        world.sent.push(command as Dispatched);
        return world.refuse
          ? Effect.fail({ _tag: "Refused" } as never)
          : Effect.succeed({} as never);
      }),
  });

interface Life {
  readonly pings: Pings.ThreadPingService["Service"];
  readonly watches: Watches.ThreadEventSubscriptionReactor["Service"];
  /** Lets the wake window pass and waits for what it sends. */
  readonly settle: Effect.Effect<void>;
}

/** One server life. Every life of a test shares the database. */
const withPings = <A, E, R>(world: World, use: (life: Life) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const pings = yield* Pings.ThreadPingService;
    const watches = yield* Watches.ThreadEventSubscriptionReactor;
    yield* pings.start();
    yield* pings.drain;
    const settle = TestClock.adjust("2 seconds").pipe(Effect.andThen(pings.drain));
    return yield* use({ pings, watches, settle });
  }).pipe(
    Effect.provide(
      Watches.layer.pipe(Layer.provideMerge(Pings.layer), Layer.provide(layerThreads(world))),
    ),
    Effect.scoped,
  );

const layerDatabase = Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layer);
const setClock = TestClock.setTime(startMs);

const fromSender = (why: string, patch: Partial<Pings.PingInsert> = {}): Pings.PingInsert => ({
  threadId: target,
  sourceKind: "thread",
  sourceId: sender,
  who: "Sender",
  why,
  ...patch,
});

const reason = <A>(effect: Effect.Effect<A, ThreadPingError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

const writeHumanMessage = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text)
      VALUES (${`message:${now}`}, ${threadId}, 'user', 0, ${now}, ${now},
        ${JSON.stringify({ createdBy: "user" })}, '')
    `;
  });

describe("ThreadPingService", () => {
  it.effect("wakes a free thread once for pings that arrive together", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings, settle }) =>
        Effect.gen(function* () {
          const first = yield* pings.create(
            fromSender("Review @src/auth.ts please", { idempotencyKey: "k1" }),
          );
          yield* pings.create(fromSender("Second thing", { payload: "details" }));
          const again = yield* pings.create(fromSender("ignored", { idempotencyKey: "k1" }));
          assert.isTrue(again.duplicate);
          assert.equal(again.ping.id, first.ping.id);
          assert.equal(world.sent.length, 0);

          yield* settle;
          assert.equal(world.sent.length, 1);
          const [wake] = world.sent;
          assert.match(wake!.messageId, /^message:thread-ping:ask:dig_/);
          assert.equal(wake!.commandId, `server:thread-ping:${wake!.messageId.split(":").at(-1)}`);
          assert.deepStrictEqual(wake!.dispatchMode, { type: "queue_after_active" });
          assert.equal(wake!.notification?.source.kind, "system");
          assert.include(wake!.text, "You have 2 pings.");
          assert.include(wake!.text, "Second thing");
          // A mention in sender text must not attach a file to the turn.
          assert.notInclude(wake!.text, "@src/auth.ts");

          const listed = yield* pings.listForAgent(target);
          assert.equal(listed.pings.length, 2);
          assert.isTrue(listed.pings.every((ping) => ping.deliveredAt !== null));

          yield* pings.runEnded(target);
          yield* settle;
          assert.equal(world.sent.length, 1);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("holds pings while the thread works and sends them when its run ends", () => {
    const world = makeWorld();
    world.busy.add(target);
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings, settle }) =>
        Effect.gen(function* () {
          yield* pings.create(fromSender("While busy"));
          yield* settle;
          assert.equal(world.sent.length, 0);

          world.busy.delete(target);
          yield* pings.runEnded(target);
          yield* pings.drain;
          assert.equal(world.sent.length, 1);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect(
    "tries a refused wake again under a new id, and an unfinished one under its own",
    () => {
      const world = makeWorld();
      world.refuse = true;
      return Effect.gen(function* () {
        yield* setClock;
        const sql = yield* SqlClient.SqlClient;
        yield* withPings(world, ({ pings, settle }) =>
          Effect.gen(function* () {
            yield* pings.create(fromSender("Refused once"));
            yield* settle;
            world.refuse = false;
            yield* pings.runEnded(target);
            yield* pings.drain;
          }),
        );
        assert.equal(world.sent.length, 2);
        assert.notEqual(world.sent[0]!.commandId, world.sent[1]!.commandId);

        // The server stopped after stamping a digest and before recording that it was sent.
        yield* sql`UPDATE thread_pings SET delivered_at = NULL`;
        yield* withPings(world, () => Effect.void);
        assert.equal(world.sent.length, 3);
        assert.equal(world.sent[2]!.commandId, world.sent[1]!.commandId);
        assert.equal(world.sent[2]!.messageId, world.sent[1]!.messageId);
      }).pipe(Effect.provide(layerDatabase));
    },
  );

  it.effect("lets the first close win, and only a person reopen", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings, settle }) =>
        Effect.gen(function* () {
          const { ping } = yield* pings.create(fromSender("Close me"));
          yield* settle;
          const agent = { type: "agent", threadId: target } as const;
          const stranger = { type: "agent", threadId: child } as const;
          const user = { type: "user" } as const;
          const act = (action: "resolve" | "dismiss" | "reopen", actor: Pings.PingActor) =>
            pings.update({ pingId: ping.id, action, note: "Done in #12", actor });

          assert.equal(yield* reason(act("resolve", stranger)), "not_found");
          const resolved = yield* act("resolve", agent);
          assert.deepStrictEqual(
            [resolved.status, resolved.resolvedBy, resolved.resolutionNote],
            ["resolved", "agent", "Done in #12"],
          );
          assert.equal(yield* reason(act("dismiss", user)), "already_closed");
          assert.equal((yield* act("resolve", user)).resolvedBy, "agent");
          assert.equal((yield* pings.listClosed(target)).pings.length, 1);

          assert.equal(yield* reason(act("reopen", agent)), "not_found");
          const reopened = yield* act("reopen", user);
          assert.deepStrictEqual(
            [reopened.status, reopened.deliveredAt, reopened.resolvedAt],
            ["open", null, null],
          );
          yield* settle;
          assert.equal(world.sent.length, 2);
          assert.notEqual(world.sent[0]!.messageId, world.sent[1]!.messageId);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("tells the sender how its ping ended, once, and asks nothing back", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings, settle }) =>
        Effect.gen(function* () {
          const { ping } = yield* pings.create(fromSender("Tell me", { notifyOnResolve: true }));
          yield* settle;
          yield* pings.update({
            pingId: ping.id,
            action: "dismiss",
            actor: { type: "agent", threadId: target },
          });
          yield* settle;
          const [notice] = (yield* pings.listForAgent(sender)).pings;
          assert.equal(notice!.sourceKind, "resolution");
          assert.include(notice!.why, 'Your ping "Tell me" was dismissed');
          // The wake for it is marked so a lasting watch does not count its run.
          assert.match(world.sent[1]!.messageId, /^message:thread-ping:auto:/);
          assert.equal(world.sent[1]!.threadId, sender);

          yield* pings.update({
            pingId: notice!.id,
            action: "resolve",
            actor: { type: "agent", threadId: sender },
          });
          yield* settle;
          assert.equal((yield* pings.listForAgent(target)).pings.length, 0);
          assert.equal(world.sent.length, 2);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("wakes an idle thread when create runs inside an outer SQL transaction", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setClock;
      yield* withPings(world, ({ pings, settle }) =>
        Effect.gen(function* () {
          const { ping } = yield* sql.withTransaction(
            pings.create({
              threadId: target,
              sourceKind: "hook",
              sourceId: "task-1",
              who: "Alert",
              why: "Check build",
            }),
          );
          yield* settle;
          assert.equal(world.sent.length, 1);
          assert.equal(world.sent[0]!.threadId, target);
          assert.include(world.sent[0]!.text, "Check build");
          const [row] = yield* sql<{ readonly delivered_at: string | null }>`
            SELECT delivered_at FROM thread_pings WHERE ping_id = ${ping.id}
          `;
          assert.isNotNull(row?.delivered_at);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("refuses threads that cannot take a ping, and a full list", () => {
    const world = makeWorld();
    world.threads.set(ThreadId.make("thread:archived"), { archived: true });
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings, watches }) =>
        Effect.gen(function* () {
          const to = (threadId: string) =>
            reason(pings.create(fromSender("x", { threadId: ThreadId.make(threadId) })));
          assert.equal(yield* to("thread:missing"), "thread_missing");
          assert.equal(yield* to("thread:archived"), "thread_missing");
          assert.equal(yield* to(child), "invalid_target");
          assert.equal(yield* to(sender), "invalid_target");

          const closed = yield* pings.create(fromSender("Closed before it filled"));
          yield* pings.update({
            pingId: closed.ping.id,
            action: "resolve",
            actor: { type: "user" },
          });
          yield* Effect.forEach(
            Array.from({ length: 200 }, (_, index) => index),
            (index) => pings.insert(fromSender(`Ping ${index}`, { idempotencyKey: `k${index}` })),
            { discard: true },
          );
          assert.equal(yield* reason(pings.create(fromSender("One too many"))), "limit_reached");
          const listed = yield* pings.listForAgent(target);
          assert.deepStrictEqual([listed.pings.length, listed.omittedCount], [20, 180]);

          // A sender that retries a stored ping is answered, not refused.
          const retried = yield* pings.create(fromSender("Ping 0", { idempotencyKey: "k0" }));
          assert.isTrue(retried.duplicate);
          // Nothing else gets past the limit either: a reopen, a watch, an answer to a ping.
          assert.equal(
            yield* reason(
              pings.update({ pingId: closed.ping.id, action: "reopen", actor: { type: "user" } }),
            ),
            "limit_reached",
          );
          assert.equal(yield* pings.insert(fromSender("Unchecked")), "full");
          yield* watches.add({
            threadId: target,
            target: { type: "thread", threadId: sender },
            events: ["run.completed"],
          });
          const fired = yield* watches.match({
            event: event("full", { threadId: sender }),
            isSubagent: false,
            automatic: false,
          });
          // The event happened, so the one-shot watch is spent even though its ping was dropped.
          assert.deepStrictEqual([fired.length, (yield* watches.list(target)).length], [0, 0]);
          assert.equal((yield* pings.listForAgent(target)).omittedCount, 180);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("drops closed pings after thirty days and keeps open ones", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings }) =>
        Effect.gen(function* () {
          const { ping } = yield* pings.create(fromSender("Old and closed"));
          yield* pings.create(fromSender("Old and open"));
          yield* pings.update({ pingId: ping.id, action: "resolve", actor: { type: "user" } });
        }),
      );
      yield* TestClock.adjust("31 days");
      yield* withPings(world, ({ pings }) =>
        Effect.gen(function* () {
          assert.equal((yield* pings.listClosed(target)).pings.length, 0);
          assert.equal((yield* pings.listForAgent(target)).pings.length, 1);

          // A server that never restarts drops them too, and hides one that is due.
          const sql = yield* SqlClient.SqlClient;
          const closedRows = sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM thread_pings WHERE status <> 'open'
          `.pipe(Effect.map((rows) => rows[0]!.count));
          const { ping } = yield* pings.create(fromSender("Closed while running"));
          yield* pings.update({ pingId: ping.id, action: "dismiss", actor: { type: "user" } });
          yield* TestClock.adjust("30 days");
          yield* TestClock.adjust("30 minutes");
          assert.deepStrictEqual(
            [(yield* pings.listClosed(target)).pings.length, yield* closedRows],
            [0, 1],
          );
          yield* TestClock.adjust("1 hour");
          yield* pings.drain;
          assert.equal(yield* closedRows, 0);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("pauses a thread the server woke ten times in ten minutes, until it is resumed", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings, settle }) =>
        Effect.gen(function* () {
          const wakes = (count: number) =>
            Effect.forEach(Array.from({ length: count }), () =>
              TestClock.adjust("1 second").pipe(Effect.andThen(pings.admitWake(target))),
            );
          assert.isTrue((yield* wakes(10)).every((result) => result === "allowed"));

          // A person who writes in between is steering, so the count starts again.
          yield* TestClock.adjust("1 second");
          yield* writeHumanMessage(target);
          assert.isTrue((yield* wakes(10)).every((result) => result === "allowed"));

          const reported = yield* Effect.forkChild(pings.nextWakePause);
          assert.equal(yield* pings.admitWake(target), "paused");
          assert.equal((yield* Fiber.join(reported)).reason, "breaker");
          assert.equal(yield* pings.admitWake(sender), "allowed");

          // Pings still arrive and stay open; nothing starts a turn for them.
          yield* pings.create(fromSender("While paused"));
          yield* settle;
          assert.equal(world.sent.length, 0);
          // Pausing by hand does not relabel what the breaker did.
          assert.equal(
            (yield* pings.setWakesPaused({ threadId: target, paused: true }))?.reason,
            "breaker",
          );

          assert.isNull(yield* pings.setWakesPaused({ threadId: target, paused: false }));
          yield* pings.drain;
          assert.equal(world.sent.length, 1);

          const paused = yield* pings.setWakesPaused({ threadId: sender, paused: true });
          assert.equal(paused?.reason, "user");
          assert.equal(yield* pings.admitWake(sender), "paused");
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("forgets wakes older than ten minutes", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings }) =>
        Effect.gen(function* () {
          yield* Effect.forEach(Array.from({ length: 10 }), () => pings.admitWake(target));
          yield* TestClock.adjust("11 minutes");
          assert.equal(yield* pings.admitWake(target), "allowed");
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });
});

const event = (id: string, patch: Partial<SpineEvent> = {}): SpineEvent => ({
  eventId: `evt_${id}`,
  event: "run.completed",
  occurredAt: DateTime.formatIso(DateTime.makeUnsafe(startMs)),
  sequence: 7,
  environmentId: EnvironmentId.make("environment:pings"),
  projectId,
  threadId: target,
  parentThreadId: null,
  runId: RunId.make("run:1"),
  title: "Watched thread",
  trigger: "user",
  outcome: "completed",
  ...patch,
});

const seedProject = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Pings', '/tmp/pings', '[]', '2027-01-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z')
  `;
});

describe("ThreadEventSubscriptionReactor", () => {
  it.effect("a watch pings once and is gone, and its wake is marked automatic", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings, watches, settle }) =>
        Effect.gen(function* () {
          const added = yield* watches.add({
            threadId: sender,
            target: { type: "thread", threadId: target },
            events: ["run.completed", "run.failed"],
            why: "then deploy",
          });
          assert.equal(added.targetStatus, "idle");
          assert.isTrue(added.subscription.oneShot);

          const fired = yield* watches.match({
            event: event("1"),
            isSubagent: false,
            automatic: false,
          });
          assert.equal(fired.length, 1);
          assert.deepStrictEqual(
            [fired[0]!.threadId, fired[0]!.sourceKind, fired[0]!.who],
            [sender, "watch", "Watched thread"],
          );
          assert.include(fired[0]!.why, "run.completed (completed) in thread thread:target.");
          assert.include(fired[0]!.why, "then deploy");
          assert.equal((yield* watches.list(sender)).length, 0);
          assert.equal(
            (yield* watches.match({ event: event("2"), isSubagent: false, automatic: false }))
              .length,
            0,
          );

          yield* pings.announce(fired);
          yield* settle;
          assert.match(world.sent[0]!.messageId, /^message:thread-ping:auto:/);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  const onThread = { type: "thread", threadId: target } as const;
  const onProject = { type: "project", projectId } as const;
  it.effect.each([
    ["an event it did not ask for", onThread, true, { event: "thread.idle" }, false, false, 0],
    ["its own thread in a watched project", onProject, true, { threadId: sender }, false, false, 0],
    ["its own delegate", onProject, true, { parentThreadId: sender }, false, false, 0],
    ["a subagent in a watched project", onProject, true, {}, true, false, 0],
    ["a subagent it watches by thread", onThread, true, {}, true, false, 1],
    ["a run its own kind of wake started, when lasting", onProject, false, {}, false, true, 0],
    ["the same run, when it ends after one event", onProject, true, {}, false, true, 1],
    ["another thread in a watched project", onProject, false, {}, false, false, 1],
  ] as const)(
    "counts the pings a watch leaves for %s",
    ([, watched, oneShot, patch, isSubagent, automatic, expected]) => {
      const world = makeWorld();
      return Effect.gen(function* () {
        yield* setClock;
        yield* seedProject;
        yield* withPings(world, ({ watches }) =>
          Effect.gen(function* () {
            yield* watches.add({
              threadId: sender,
              target: watched,
              events: ["run.completed"],
              oneShot,
            });
            const fired = yield* watches.match({
              event: event("1", patch),
              isSubagent,
              automatic,
            });
            assert.equal(fired.length, expected);
          }),
        );
      }).pipe(Effect.provide(layerDatabase));
    },
  );

  it.effect("leaves a launched thread's end to its launch notice, but not its questions", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_launch_notices
          (notice_key, caller_thread_id, thread_id, project_id, run_id, expires_at)
        VALUES ('notice', ${sender}, ${target}, ${projectId}, 'run:1', '2027-01-03T00:00:00.000Z')
      `;
      yield* withPings(world, ({ watches }) =>
        Effect.gen(function* () {
          yield* watches.add({
            threadId: sender,
            target: onThread,
            events: ["run.completed", "thread.needs_input"],
            oneShot: false,
          });
          const match = (id: string, name: SpineEvent["event"]) =>
            watches.match({
              event: event(id, { event: name }),
              isSubagent: false,
              automatic: false,
            });
          assert.equal((yield* match("1", "run.completed")).length, 0);
          assert.equal((yield* match("2", "thread.needs_input")).length, 1);
          // The spine may handle one event twice; the ping is stored once.
          assert.equal((yield* match("2", "thread.needs_input")).length, 0);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("ends a lasting watch after a hundred events and an unused one when it expires", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      const sql = yield* SqlClient.SqlClient;
      yield* withPings(world, ({ pings, watches }) =>
        Effect.gen(function* () {
          yield* watches.add({
            threadId: sender,
            target: onThread,
            events: ["run.completed"],
            oneShot: false,
          });
          yield* sql`UPDATE thread_event_subscriptions SET fire_count = 99`;
          const [last] = yield* watches.match({
            event: event("100"),
            isSubagent: false,
            automatic: false,
          });
          assert.include(last!.why, "This watch ended after 100 events.");
          assert.equal((yield* watches.list(sender)).length, 0);

          yield* watches.add({
            threadId: sender,
            target: onThread,
            events: ["run.failed"],
            expiresInHours: 1,
          });
          yield* TestClock.adjust("2 hours");
          assert.equal(
            (yield* watches.match({
              event: event("late", { event: "run.failed" }),
              isSubagent: false,
              automatic: false,
            })).length,
            0,
          );
          yield* watches.sweep;
          assert.equal((yield* watches.list(sender)).length, 0);
          const whys = (yield* pings.listForAgent(sender)).pings.map((ping) => ping.why);
          assert.equal(whys.filter((why) => why.startsWith("Watch ended: it expired")).length, 1);
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });

  it.effect("refuses watches that could never help, and tells watchers a thread is gone", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      yield* setClock;
      yield* withPings(world, ({ pings, watches }) =>
        Effect.gen(function* () {
          const add = (threadId: ThreadId, watched: ThreadId) =>
            watches.add({
              threadId,
              target: { type: "thread", threadId: watched },
              events: ["thread.idle"],
            });
          assert.equal(yield* reason(add(sender, sender)), "invalid_target");
          assert.equal(yield* reason(add(sender, child)), "invalid_target");
          assert.equal(yield* reason(add(sender, ThreadId.make("thread:none"))), "thread_missing");
          assert.equal(
            yield* reason(
              watches.add({ threadId: sender, target: onProject, events: ["thread.idle"] }),
            ),
            "thread_missing",
          );

          const { subscription } = yield* add(sender, target);
          assert.equal(
            yield* reason(
              watches.remove({ subscriptionId: subscription.id, ownerThreadId: target }),
            ),
            "not_found",
          );
          yield* Effect.forEach(Array.from({ length: 19 }), () => add(sender, target));
          assert.equal(yield* reason(add(sender, target)), "limit_reached");

          yield* add(target, sender);
          yield* watches.deleteForThread(target);
          // Its own watch went silently; the twenty on it each said so once.
          assert.equal((yield* watches.list(target)).length, 0);
          assert.equal((yield* watches.list(sender)).length, 0);
          const listed = yield* pings.listForAgent(sender);
          assert.equal(listed.pings.length + listed.omittedCount, 20);
          assert.include(listed.pings[0]!.why, "Watch ended: thread thread:target was archived");
        }),
      );
    }).pipe(Effect.provide(layerDatabase));
  });
});
