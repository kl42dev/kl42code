import {
  ProjectId,
  THREAD_EVENT_WATCH_DEFAULT_HOURS,
  THREAD_EVENT_WATCH_MAX_PER_THREAD,
  ThreadEventSubscriptionId,
  ThreadId,
  ThreadPingError,
  type SpineEvent,
  type ThreadEventSubscription,
  type ThreadEventSubscriptionTarget,
  type ThreadEventWatchEvent,
  type ThreadPing,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ThreadPings from "./ThreadPingService.ts";

/** A watch that is not one-shot ends itself here, so a forgotten one cannot wake for ever. */
const WATCH_MAX_FIRES = 100;
/** The wake for pings that only the server made. A lasting watch does not fire for its runs. */
export const AUTOMATIC_WAKE_MESSAGE_PREFIX = "message:thread-ping:auto:";

interface SubscriptionRow {
  readonly subscription_id: string;
  readonly subscriber_thread_id: string;
  readonly target_thread_id: string | null;
  readonly target_project_id: string | null;
  readonly events_json: string;
  readonly one_shot: number;
  readonly why: string | null;
  readonly fire_count: number;
  readonly created_at: string;
  readonly expires_at: string;
}

const EventsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeEvents = Schema.encodeSync(EventsJson);
const decodeEvents = Schema.decodeUnknownOption(EventsJson);
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const eventsOf = (row: SubscriptionRow) =>
  Option.getOrElse(decodeEvents(row.events_json), () => []);

const subscriptionOf = (row: SubscriptionRow): ThreadEventSubscription => ({
  id: ThreadEventSubscriptionId.make(row.subscription_id),
  threadId: ThreadId.make(row.subscriber_thread_id),
  target:
    row.target_thread_id !== null
      ? { type: "thread", threadId: ThreadId.make(row.target_thread_id) }
      : { type: "project", projectId: ProjectId.make(row.target_project_id!) },
  events: eventsOf(row),
  oneShot: row.one_shot === 1,
  why: row.why,
  fireCount: row.fire_count,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

const storageError = (cause: unknown) =>
  new ThreadPingError({ reason: "storage", message: "Could not read or save watches.", cause });
const isPingError = Schema.is(ThreadPingError);
const mapStorage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => (isPingError(cause) ? cause : storageError(cause))));

/** Run ends are what a launch notice already reports; a question is not. */
const LAUNCH_NOTICE_EVENTS: ReadonlySet<string> = new Set([
  "thread.idle",
  "run.completed",
  "run.failed",
  "run.stopped",
]);

export interface WatchAddInput {
  /** The thread that is woken. */
  readonly threadId: ThreadId;
  readonly target: ThreadEventSubscriptionTarget;
  readonly events: ReadonlyArray<ThreadEventWatchEvent>;
  readonly oneShot?: boolean | undefined;
  readonly expiresInHours?: number | undefined;
  readonly why?: string | undefined;
}

export interface MatchInput {
  readonly event: SpineEvent;
  readonly isSubagent: boolean;
  /** The run behind the event was started by a wake for server-made pings only. */
  readonly automatic: boolean;
}

/**
 * Watches: a thread asks to be pinged when another thread, or any thread of a project, changes
 * state. They have no delivery of their own; a match stores a ping for the watcher.
 */
export class ThreadEventSubscriptionReactor extends Context.Service<
  ThreadEventSubscriptionReactor,
  {
    /** `targetStatus` is read after the watch is stored: the event may already have happened. */
    readonly add: (input: WatchAddInput) => Effect.Effect<
      {
        readonly subscription: ThreadEventSubscription;
        readonly targetStatus: string | null;
      },
      ThreadPingError
    >;
    readonly list: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadEventSubscription>, ThreadPingError>;
    /** `ownerThreadId` limits the removal to that thread's own watches. */
    readonly remove: (input: {
      readonly subscriptionId: ThreadEventSubscriptionId;
      readonly ownerThreadId?: ThreadId | undefined;
    }) => Effect.Effect<void, ThreadPingError>;
    /** Stores a ping per matching watch, in the caller's transaction. Announce what it returns. */
    readonly match: (
      input: MatchInput,
    ) => Effect.Effect<ReadonlyArray<ThreadPing>, SqlError.SqlError>;
    /** The watched thread is gone or archived: its watchers each get one last ping. */
    readonly endForTarget: (threadId: ThreadId) => Effect.Effect<void, ThreadPingError>;
    /** Ends expired watches, each with one last ping. */
    readonly sweep: Effect.Effect<void, ThreadPingError>;
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ThreadPingError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/threadPings/ThreadEventSubscriptionReactor") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const pings = yield* ThreadPings.ThreadPingService;
  const random = yield* SecureRandom.SecureRandom;

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const add: ThreadEventSubscriptionReactor["Service"]["add"] = Effect.fn(
    "ThreadEventSubscriptionReactor.add",
  )(function* (input) {
    const { target } = input;
    if (target.type === "thread") {
      const shell = yield* threads.getThreadShell(target.threadId);
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
        return yield* new ThreadPingError({
          reason: "thread_missing",
          message: `Thread ${target.threadId} was not found here, or it is archived. A thread in a linked environment cannot be watched yet; launch it with notifyOnCompletion.`,
        });
      }
      if (target.threadId === input.threadId) {
        return yield* new ThreadPingError({
          reason: "invalid_target",
          message: "A thread cannot watch itself.",
        });
      }
      if (shell.lineage.parentThreadId === input.threadId) {
        return yield* new ThreadPingError({
          reason: "invalid_target",
          message: "Your own delegates already wake you when they finish or ask.",
        });
      }
    } else {
      const found = yield* sql`
        SELECT 1 FROM projection_projects
        WHERE project_id = ${target.projectId} AND deleted_at IS NULL
      `;
      if (found.length === 0) {
        return yield* new ThreadPingError({
          reason: "thread_missing",
          message: `Project ${target.projectId} was not found here.`,
        });
      }
    }
    const now = yield* DateTime.now;
    const id = `evw_${(yield* Effect.orDie(random.ulid)).toLowerCase()}`;
    const [row] = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [owned] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM thread_event_subscriptions
          WHERE subscriber_thread_id = ${input.threadId}
        `;
        if ((owned?.count ?? 0) >= THREAD_EVENT_WATCH_MAX_PER_THREAD) {
          return yield* new ThreadPingError({
            reason: "limit_reached",
            message: `A thread can have at most ${THREAD_EVENT_WATCH_MAX_PER_THREAD} watches. Remove one first.`,
          });
        }
        return yield* sql<SubscriptionRow>`
          INSERT INTO thread_event_subscriptions ${sql.insert({
            subscription_id: id,
            subscriber_thread_id: input.threadId,
            target_thread_id: target.type === "thread" ? target.threadId : null,
            target_project_id: target.type === "project" ? target.projectId : null,
            events_json: encodeEvents(input.events),
            one_shot: input.oneShot === false ? 0 : 1,
            why: input.why?.replace(/\s+/g, " ").trim() || null,
            created_at: DateTime.formatIso(now),
            expires_at: DateTime.formatIso(
              DateTime.add(now, {
                hours: input.expiresInHours ?? THREAD_EVENT_WATCH_DEFAULT_HOURS,
              }),
            ),
          })} RETURNING *
        `;
      }),
    );
    const status =
      target.type === "thread"
        ? ((yield* threads.getThreadShell(target.threadId))?.status ?? null)
        : null;
    return { subscription: subscriptionOf(row!), targetStatus: status };
  }, mapStorage);

  const insertPing = (
    row: SubscriptionRow,
    who: string,
    why: string,
    key: string,
    payload?: string,
  ) =>
    pings.insert({
      threadId: ThreadId.make(row.subscriber_thread_id),
      sourceKind: "watch",
      sourceId: row.subscription_id,
      who,
      why: row.why === null ? why : `${why} (${row.why})`,
      idempotencyKey: `${row.subscription_id}:${key}`,
      payload,
    });

  const hasLaunchNotice = (row: SubscriptionRow, event: SpineEvent, now: string) =>
    LAUNCH_NOTICE_EVENTS.has(event.event)
      ? sql`
          SELECT 1 FROM orchestration_v2_launch_notices
          WHERE caller_thread_id = ${row.subscriber_thread_id} AND thread_id = ${event.threadId}
            AND environment_id IS NULL AND expires_at > ${now}
        `.pipe(Effect.map((rows) => rows.length > 0))
      : Effect.succeed(false);

  const match: ThreadEventSubscriptionReactor["Service"]["match"] = Effect.fn(
    "ThreadEventSubscriptionReactor.match",
  )(function* ({ event, isSubagent, automatic }) {
    const now = yield* nowIso;
    const rows = yield* sql<SubscriptionRow>`
      SELECT * FROM thread_event_subscriptions
      WHERE (target_thread_id = ${event.threadId} OR target_project_id = ${event.projectId})
        AND expires_at > ${now}
    `;
    const added: Array<ThreadPing> = [];
    for (const row of rows) {
      const lasting = row.one_shot === 0;
      if (
        !eventsOf(row).some((listed) => listed === event.event) ||
        // A thread that watches its own project would otherwise wake itself for ever.
        row.subscriber_thread_id === event.threadId ||
        // Its parent is already told by the delegation itself.
        row.subscriber_thread_id === event.parentThreadId ||
        (row.target_project_id !== null && isSubagent) ||
        // Two threads with lasting watches on one project would wake each other without end.
        (lasting && automatic) ||
        (yield* hasLaunchNotice(row, event, now))
      ) {
        continue;
      }
      let ended = "";
      if (lasting) {
        const [fired] = yield* sql<{ readonly fire_count: number }>`
          UPDATE thread_event_subscriptions SET fire_count = fire_count + 1
          WHERE subscription_id = ${row.subscription_id} RETURNING fire_count
        `;
        if ((fired?.fire_count ?? 0) >= WATCH_MAX_FIRES) {
          yield* sql`
            DELETE FROM thread_event_subscriptions WHERE subscription_id = ${row.subscription_id}
          `;
          ended = ` This watch ended after ${WATCH_MAX_FIRES} events.`;
        }
      } else {
        // Deleted with the ping it causes, so a one-shot watch cannot fire twice.
        const taken = yield* sql`
          DELETE FROM thread_event_subscriptions
          WHERE subscription_id = ${row.subscription_id} RETURNING subscription_id
        `;
        if (taken.length === 0) continue;
      }
      const outcome = event.outcome === undefined ? "" : ` (${event.outcome})`;
      const result = yield* insertPing(
        row,
        event.title,
        `${event.event}${outcome} in thread ${event.threadId}.${ended}`,
        event.eventId,
        encodeEvent(event),
      );
      // The event happened, so a one-shot watch stays spent: it could not fire for it later.
      if (result === "full") {
        yield* Effect.logWarning("A watch fired for a thread with no room for its ping", {
          threadId: row.subscriber_thread_id,
          event: event.event,
        });
      } else if (!result.duplicate) added.push(result.ping);
    }
    return added;
  });

  const endWatches = Effect.fn("ThreadEventSubscriptionReactor.endWatches")(function* (
    rows: ReadonlyArray<SubscriptionRow>,
    why: string,
  ) {
    const added = yield* Effect.forEach(rows, (row) =>
      insertPing(row, "Watch", `Watch ended: ${why}`, "ended"),
    );
    yield* pings.announce(
      added.flatMap((result) => (result === "full" || result.duplicate ? [] : [result.ping])),
    );
  });

  const endForTarget: ThreadEventSubscriptionReactor["Service"]["endForTarget"] = Effect.fn(
    "ThreadEventSubscriptionReactor.endForTarget",
  )(function* (threadId) {
    const rows = yield* sql<SubscriptionRow>`
      DELETE FROM thread_event_subscriptions WHERE target_thread_id = ${threadId} RETURNING *
    `;
    yield* endWatches(rows, `thread ${threadId} was archived or deleted.`);
  }, mapStorage);

  const sweep = Effect.gen(function* () {
    const rows = yield* sql<SubscriptionRow>`
      DELETE FROM thread_event_subscriptions WHERE expires_at <= ${yield* nowIso} RETURNING *
    `;
    yield* endWatches(rows, "it expired before any event happened.");
  }).pipe(mapStorage, Effect.withSpan("ThreadEventSubscriptionReactor.sweep"));

  return ThreadEventSubscriptionReactor.of({
    add,
    list: Effect.fn("ThreadEventSubscriptionReactor.list")(function* (threadId) {
      const rows = yield* sql<SubscriptionRow>`
        SELECT * FROM thread_event_subscriptions WHERE subscriber_thread_id = ${threadId}
        ORDER BY created_at, subscription_id
      `;
      return rows.map(subscriptionOf);
    }, mapStorage),
    remove: Effect.fn("ThreadEventSubscriptionReactor.remove")(function* ({
      subscriptionId,
      ownerThreadId,
    }) {
      const removed = yield* sql`
        DELETE FROM thread_event_subscriptions
        WHERE subscription_id = ${subscriptionId}
          AND ${ownerThreadId === undefined ? sql`1 = 1` : sql`subscriber_thread_id = ${ownerThreadId}`}
        RETURNING subscription_id
      `;
      if (removed.length > 0) return;
      return yield* new ThreadPingError({
        reason: "not_found",
        message: "This watch no longer exists. It may have fired already.",
      });
    }, mapStorage),
    match,
    endForTarget,
    sweep,
    deleteForThread: Effect.fn("ThreadEventSubscriptionReactor.deleteForThread")(
      function* (threadId) {
        // Its own watches go silently: nobody is left to tell.
        yield* sql`
        DELETE FROM thread_event_subscriptions WHERE subscriber_thread_id = ${threadId}
      `.pipe(mapStorage);
        yield* endForTarget(threadId);
      },
    ),
    start: Effect.fn("ThreadEventSubscriptionReactor.start")(function* () {
      yield* forkParked(
        sweep.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Ending expired watches failed", { cause }),
          ),
          Effect.repeat(Schedule.spaced("1 hour")),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(ThreadEventSubscriptionReactor, make);
