import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const THREAD_PING_WHY_MAX_LENGTH = 500;
export const THREAD_PING_PAYLOAD_MAX_LENGTH = 16_384;
export const THREAD_PING_NOTE_MAX_LENGTH = 1_000;
/** Past this a sender is refused until the thread's pings are worked through. */
export const THREAD_PING_MAX_OPEN = 200;
export const THREAD_EVENT_WATCH_MAX_PER_THREAD = 20;
export const THREAD_EVENT_WATCH_DEFAULT_HOURS = 168;
export const THREAD_EVENT_WATCH_MAX_HOURS = 720;

export const ThreadPingId = TrimmedNonEmptyString.pipe(Schema.brand("ThreadPingId"));
export type ThreadPingId = typeof ThreadPingId.Type;

export const ThreadEventSubscriptionId = TrimmedNonEmptyString.pipe(
  Schema.brand("ThreadEventSubscriptionId"),
);
export type ThreadEventSubscriptionId = typeof ThreadEventSubscriptionId.Type;

export const ThreadPingStatus = Schema.Literals(["open", "resolved", "dismissed"]);
export type ThreadPingStatus = typeof ThreadPingStatus.Type;

/** `watch` and `resolution` pings are made by the server, so a wake for only those is automatic. */
export const ThreadPingSourceKind = Schema.Literals(["thread", "hook", "watch", "resolution"]);
export type ThreadPingSourceKind = typeof ThreadPingSourceKind.Type;

export const ThreadPing = Schema.Struct({
  id: ThreadPingId,
  threadId: ThreadId,
  sourceKind: Schema.Union([ThreadPingSourceKind, Schema.String]),
  /** The sending thread, webhook task or watch. */
  sourceId: Schema.NullOr(Schema.String),
  who: Schema.String,
  why: Schema.String,
  /** The start of the payload; `threadPings.read` returns all of it. */
  payloadPreview: Schema.NullOr(Schema.String),
  payloadBytes: NonNegativeInt,
  status: ThreadPingStatus,
  /** When the thread's agent was told of it. Null while it still owes the thread a wake. */
  deliveredAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
  resolvedBy: Schema.NullOr(Schema.Literals(["agent", "user"])),
  resolutionNote: Schema.NullOr(Schema.String),
});
export type ThreadPing = typeof ThreadPing.Type;

/** The events a thread can wait for in another thread or project. */
export const ThreadEventWatchEvent = Schema.Literals([
  "thread.idle",
  "thread.needs_input",
  "thread.input_resolved",
  "run.completed",
  "run.failed",
  "run.stopped",
]);
export type ThreadEventWatchEvent = typeof ThreadEventWatchEvent.Type;

export const ThreadEventSubscriptionTarget = Schema.Union([
  Schema.Struct({ type: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ type: Schema.Literal("project"), projectId: ProjectId }),
]);
export type ThreadEventSubscriptionTarget = typeof ThreadEventSubscriptionTarget.Type;

export const ThreadEventSubscription = Schema.Struct({
  id: ThreadEventSubscriptionId,
  /** The thread that is woken. */
  threadId: ThreadId,
  target: ThreadEventSubscriptionTarget,
  events: Schema.Array(Schema.Union([ThreadEventWatchEvent, Schema.String])),
  oneShot: Schema.Boolean,
  why: Schema.NullOr(Schema.String),
  fireCount: NonNegativeInt,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type ThreadEventSubscription = typeof ThreadEventSubscription.Type;

/** Why nothing starts a turn in a thread for its pings, watches and webhooks. */
export const ThreadWakePause = Schema.Struct({
  threadId: ThreadId,
  /** `breaker`: the server woke the thread too often with no message from a person in between. */
  reason: Schema.Union([Schema.Literals(["user", "breaker"]), Schema.String]),
  pausedAt: IsoDateTime,
});
export type ThreadWakePause = typeof ThreadWakePause.Type;

/** Open pings and paused threads of the whole environment, then each change. */
export const ThreadPingsEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    pings: Schema.Array(ThreadPing),
    wakePauses: Schema.Array(ThreadWakePause),
  }),
  /** A ping that is no longer open leaves the list. */
  Schema.Struct({ type: Schema.Literal("upserted"), ping: ThreadPing }),
  Schema.Struct({ type: Schema.Literal("removed"), pingId: ThreadPingId }),
  Schema.Struct({
    type: Schema.Literal("wakes"),
    threadId: ThreadId,
    pause: Schema.NullOr(ThreadWakePause),
  }),
]);
export type ThreadPingsEvent = typeof ThreadPingsEvent.Type;

export const ThreadPingIdInput = Schema.Struct({ pingId: ThreadPingId });
export type ThreadPingIdInput = typeof ThreadPingIdInput.Type;

export const ThreadPingReadResult = Schema.Struct({
  ping: ThreadPing,
  payload: Schema.NullOr(Schema.String),
});
export type ThreadPingReadResult = typeof ThreadPingReadResult.Type;

export const ThreadPingThreadInput = Schema.Struct({ threadId: ThreadId });
export type ThreadPingThreadInput = typeof ThreadPingThreadInput.Type;

export const ThreadPingListResult = Schema.Struct({ pings: Schema.Array(ThreadPing) });
export type ThreadPingListResult = typeof ThreadPingListResult.Type;

export const ThreadPingUpdateInput = Schema.Struct({
  pingId: ThreadPingId,
  /** `reopen` puts a closed ping back, and the thread is woken for it again. */
  action: Schema.Literals(["resolve", "dismiss", "reopen"]),
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(THREAD_PING_NOTE_MAX_LENGTH))),
});
export type ThreadPingUpdateInput = typeof ThreadPingUpdateInput.Type;

export const ThreadPingMutationResult = Schema.Struct({ ping: ThreadPing });
export type ThreadPingMutationResult = typeof ThreadPingMutationResult.Type;

export const ThreadWakesSetPausedInput = Schema.Struct({
  threadId: ThreadId,
  paused: Schema.Boolean,
});
export type ThreadWakesSetPausedInput = typeof ThreadWakesSetPausedInput.Type;

export const ThreadWakesSetPausedResult = Schema.Struct({
  pause: Schema.NullOr(ThreadWakePause),
});
export type ThreadWakesSetPausedResult = typeof ThreadWakesSetPausedResult.Type;

export const ThreadEventSubscriptionListResult = Schema.Struct({
  subscriptions: Schema.Array(ThreadEventSubscription),
});
export type ThreadEventSubscriptionListResult = typeof ThreadEventSubscriptionListResult.Type;

export const ThreadEventSubscriptionIdInput = Schema.Struct({
  subscriptionId: ThreadEventSubscriptionId,
});
export type ThreadEventSubscriptionIdInput = typeof ThreadEventSubscriptionIdInput.Type;

export class ThreadPingError extends Schema.TaggedError<ThreadPingError>()("ThreadPingError", {
  reason: Schema.Literals([
    "not_found",
    "thread_missing",
    "invalid_target",
    "limit_reached",
    "already_closed",
    "storage",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const ThreadPingMcpInput = Schema.Struct({
  action: Schema.Literals(["send", "list", "read", "acknowledge", "resolve", "dismiss"]),
  threadId: Schema.optional(ThreadId.annotate({ description: "`send`: the thread to ping." })),
  why: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_PING_WHY_MAX_LENGTH)).annotate({
      description: "`send`: what you need, in a line or two.",
    }),
  ),
  payload: Schema.optional(
    Schema.String.check(Schema.isMaxLength(THREAD_PING_PAYLOAD_MAX_LENGTH)).annotate({
      description: "`send`: details, read on demand.",
    }),
  ),
  notifyOnResolve: Schema.optional(
    Schema.Boolean.annotate({ description: "`send`: ping you when it is closed." }),
  ),
  pingId: Schema.optional(ThreadPingId.annotate({ description: "All but `send` and `list`." })),
  note: Schema.optional(
    Schema.String.check(Schema.isMaxLength(THREAD_PING_NOTE_MAX_LENGTH)).annotate({
      description: "`resolve`, `dismiss`: the outcome, for whoever sent it.",
    }),
  ),
});
export type ThreadPingMcpInput = typeof ThreadPingMcpInput.Type;

export const ThreadPingMcpResult = Schema.Struct({
  ping: Schema.optional(ThreadPing),
  payload: Schema.optional(Schema.NullOr(Schema.String)),
  pings: Schema.optional(Schema.Array(ThreadPing)),
  /** Open pings `list` left out. */
  omittedCount: Schema.optional(NonNegativeInt),
  /** `send` repeated a ping that is already stored. */
  duplicate: Schema.optional(Schema.Boolean),
});
export type ThreadPingMcpResult = typeof ThreadPingMcpResult.Type;

export const ThreadEventWatchMcpInput = Schema.Struct({
  action: Schema.Literals(["add", "list", "remove"]),
  threadId: Schema.optional(ThreadId.annotate({ description: "`add`: the thread to watch." })),
  projectId: Schema.optional(
    ProjectId.annotate({ description: "`add`: or every thread of a project." }),
  ),
  events: Schema.optional(Schema.Array(ThreadEventWatchEvent).check(Schema.isMinLength(1))),
  lasting: Schema.optional(
    Schema.Boolean.annotate({ description: "Keep it after the first event. Default false." }),
  ),
  expiresInHours: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(THREAD_EVENT_WATCH_MAX_HOURS)).annotate({
      description: "Default 168.",
    }),
  ),
  why: Schema.optional(
    Schema.String.check(Schema.isMaxLength(THREAD_PING_WHY_MAX_LENGTH)).annotate({
      description: "`add`: shown with the ping.",
    }),
  ),
  watchId: Schema.optional(ThreadEventSubscriptionId.annotate({ description: "`remove`." })),
});
export type ThreadEventWatchMcpInput = typeof ThreadEventWatchMcpInput.Type;

export const ThreadEventWatchMcpResult = Schema.Struct({
  watch: Schema.optional(ThreadEventSubscription),
  /** `add`: the thread's status now. The event may have happened before the watch existed. */
  targetStatus: Schema.optional(Schema.NullOr(Schema.String)),
  watches: Schema.optional(Schema.Array(ThreadEventSubscription)),
});
export type ThreadEventWatchMcpResult = typeof ThreadEventWatchMcpResult.Type;
