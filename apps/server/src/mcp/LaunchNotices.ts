import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { forkParked } from "../serverActivation.ts";

const NOTICE_WAIT = Duration.hours(24);
/** Past any notice of the launch, with a day to spare. */
const ATTEMPT_KEPT = Duration.hours(48);
const REMOTE_WAIT_MS = 45_000;
const remoteRetry = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

export interface LaunchNotice {
  readonly callerId: ThreadId;
  /** The linked environment the thread runs in; null when it runs here. */
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly link: string | null;
  /** When the launch was first made. A replayed launch passes the same time. */
  readonly launchedAt: DateTime.Utc;
}

/** One launch sent to a linked environment, the same for each retry. */
export interface LaunchAttempt {
  readonly requestNamespace: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly clientRequestId: string;
}

interface StoredNotice extends Omit<LaunchNotice, "launchedAt"> {
  readonly expiresAt: string;
}

/**
 * For `notifyOnCompletion`: sends one message to the caller if the launch's first run and the work
 * it delegated end within 24 hours of the launch. Pending notices are stored, so a restart waits
 * for them again. Still best effort: a wait that fails for good drops its notice.
 */
export class LaunchNotices extends Context.Service<
  LaunchNotices,
  {
    /**
     * Returns once the notice is stored. Asking again for the same run joins the wait that is
     * already there. A launch whose deadline has passed is not waited for.
     */
    readonly watch: (notice: LaunchNotice) => Effect.Effect<void>;
    /** When the launch was first sent, which is now unless it is a retry. None if not stored. */
    readonly recordAttempt: (attempt: LaunchAttempt) => Effect.Effect<Option.Option<DateTime.Utc>>;
    /** Returns once no notice is being waited for. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/mcp/LaunchNotices") {}

const noticeKey = (notice: Omit<LaunchNotice, "launchedAt">) =>
  `${notice.environmentId ?? "here"}:${notice.threadId}:${notice.runId}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Waits end with this service, before the services they read, so a shutdown keeps their rows.
  const waits = yield* FiberSet.make<void, never>();
  // A key is owned from the store of its row to its deletion, both under the key's lock, so every
  // stored row has a wait and no wait deletes the row of another.
  const locks = yield* KeyedLock.make<string>();
  const owned = new Set<string>();

  const readCaller = (callerId: ThreadId) =>
    threads
      .getThreadShell(callerId)
      .pipe(
        Effect.map((caller) =>
          caller === null || caller.deletedAt !== null || caller.archivedAt !== null
            ? undefined
            : caller,
        ),
      );

  /** How the launch ended, or undefined when nobody is to be told. */
  const awaitEnd = Effect.fn("LaunchNotices.awaitEnd")(function* (
    notice: StoredNotice,
    remaining: Duration.Duration,
  ) {
    const wait = {
      threadId: notice.threadId,
      runId: notice.runId,
      untilDelegatedWorkSettled: true,
    };
    if (notice.environmentId === null) {
      const result = yield* threads.waitForThread({
        ...wait,
        projectId: notice.projectId,
        timeoutMs: Duration.toMillis(remaining),
      });
      const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
      return run == null ? undefined : runOutcome(run);
    }
    const caller = yield* readCaller(notice.callerId);
    if (caller === undefined) return undefined;
    const waited = yield* forwarding
      .waitForThread(
        {
          environmentId: hereId,
          requestNamespace: `launch-notice:${notice.callerId}`,
          thread: {
            threadId: notice.callerId,
            providerSessionId: `launch-notice:${notice.threadId}`,
            providerInstanceId: caller.providerInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        notice.environmentId,
        { ...wait, timeoutMs: REMOTE_WAIT_MS },
      )
      .pipe(
        Effect.repeat({
          while: ({ timedOut }) => timedOut,
          schedule: Schedule.spaced("1 second"),
        }),
        // Every other code is a refusal no retry changes. This one is also how a machine that is
        // restarting or out of reach reads.
        Effect.retry({
          schedule: remoteRetry,
          while: (error) => error.code === "orchestration_error",
        }),
      );
    return waited.resultRun?.status ?? waited.status;
  });

  const deliver = Effect.fn("LaunchNotices.deliver")(function* (notice: StoredNotice) {
    const deadline = DateTime.makeUnsafe(notice.expiresAt);
    const remaining = DateTime.distance(yield* DateTime.now, deadline);
    if (Duration.toMillis(remaining) <= 0) return;
    // Bounds the reads too: one held past the deadline must not wake the caller.
    const status = Option.getOrUndefined(
      yield* awaitEnd(notice, remaining).pipe(
        Effect.flatMap((ended) =>
          Effect.map(readCaller(notice.callerId), (caller) =>
            caller === undefined ? undefined : ended,
          ),
        ),
        Effect.timeoutOption(remaining),
      ),
    );
    if (status === undefined || DateTime.isGreaterThanOrEqualTo(yield* DateTime.now, deadline))
      return;
    const { environmentId, threadId } = notice;
    // Stable ids make a second delivery of the same notice a replay.
    const key = noticeKey(notice);
    const where = environmentId === null ? "" : ` environmentId ${environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: notice.callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you launched, ${notice.link ?? threadId}, ended: ${status}. Read it with t3_thread_read threadId ${threadId}${where}.`,
      notification: {
        source: { kind: "system" },
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const retire = (key: string) =>
    locks.withLock(
      key,
      sql`DELETE FROM orchestration_v2_launch_notices WHERE notice_key = ${key}`.pipe(
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(Effect.sync(() => owned.delete(key))),
      ),
    );

  const start = (notice: StoredNotice) => {
    const key = noticeKey(notice);
    owned.add(key);
    return deliver(notice).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("A launch notice was dropped", {
              threadId: notice.threadId,
              cause,
            }),
      ),
      Effect.andThen(retire(key)),
      (wait) => FiberSet.run(waits, wait),
      Effect.asVoid,
    );
  };

  /** Runs `claim` for a key without a wait. A caller that is cut off cannot leave a row without one. */
  const claimUnowned = <E>(key: string, claim: Effect.Effect<void, E>) =>
    locks.withLock(
      key,
      Effect.uninterruptible(Effect.suspend(() => (owned.has(key) ? Effect.void : claim))),
    );

  const store = Effect.fn("LaunchNotices.store")(function* (notice: StoredNotice) {
    const [stored] = yield* sql<{ readonly expires_at: string }>`
      INSERT INTO orchestration_v2_launch_notices (
        notice_key, caller_thread_id, environment_id, thread_id, project_id, run_id, link,
        expires_at
      ) VALUES (
        ${noticeKey(notice)}, ${notice.callerId}, ${notice.environmentId}, ${notice.threadId},
        ${notice.projectId}, ${notice.runId}, ${notice.link}, ${notice.expiresAt}
      )
      -- Changes nothing, so the row returned keeps its first deadline.
      ON CONFLICT (notice_key) DO UPDATE SET notice_key = excluded.notice_key
      RETURNING expires_at
    `;
    return stored?.expires_at ?? notice.expiresAt;
  });

  const watch: LaunchNotices["Service"]["watch"] = Effect.fn("LaunchNotices.watch")(function* ({
    launchedAt,
    ...notice
  }) {
    const deadline = DateTime.addDuration(launchedAt, NOTICE_WAIT);
    if (DateTime.isGreaterThanOrEqualTo(yield* DateTime.now, deadline)) return;
    const expiresAt = DateTime.formatIso(deadline);
    yield* claimUnowned(
      noticeKey(notice),
      store({ ...notice, expiresAt }).pipe(
        // The launch already happened, so it is not failed for this; only a restart loses the notice.
        Effect.catchCause((cause) =>
          Effect.logWarning("A launch notice was not stored", { cause }).pipe(Effect.as(expiresAt)),
        ),
        Effect.flatMap((stored) => start({ ...notice, expiresAt: stored })),
      ),
    );
  });

  /** Read again under the lock: a wait started meanwhile may have ended and deleted the row. */
  const resume = (key: string) =>
    claimUnowned(
      key,
      sql<StoredNotice>`
        SELECT caller_thread_id AS "callerId", environment_id AS "environmentId",
          thread_id AS "threadId", project_id AS "projectId", run_id AS "runId", link,
          expires_at AS "expiresAt"
        FROM orchestration_v2_launch_notices WHERE notice_key = ${key}
      `.pipe(Effect.flatMap(([notice]) => (notice === undefined ? Effect.void : start(notice)))),
    );

  const recordAttempt: LaunchNotices["Service"]["recordAttempt"] = Effect.fn(
    "LaunchNotices.recordAttempt",
  )(
    function* ({ requestNamespace, environmentId, projectId, clientRequestId }) {
      const key = [requestNamespace, environmentId, projectId ?? "", clientRequestId].join("\n");
      yield* sql`
        INSERT OR IGNORE INTO orchestration_v2_launch_attempts (attempt_key, first_attempt_at)
        VALUES (${key}, ${DateTime.formatIso(yield* DateTime.now)})
      `;
      const [first] = yield* sql<{ readonly first_attempt_at: string }>`
        SELECT first_attempt_at FROM orchestration_v2_launch_attempts WHERE attempt_key = ${key}
      `;
      return Option.flatMap(Option.fromNullishOr(first), ({ first_attempt_at }) =>
        DateTime.make(first_attempt_at),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("A launch attempt was not stored", { cause }).pipe(
        Effect.as(Option.none()),
      ),
    ),
  );

  const resumeStored = Effect.fn("LaunchNotices.resumeStored")(
    function* () {
      const now = yield* DateTime.now;
      yield* sql`
        DELETE FROM orchestration_v2_launch_notices WHERE expires_at <= ${DateTime.formatIso(now)}
      `;
      yield* sql`
        DELETE FROM orchestration_v2_launch_attempts
        WHERE first_attempt_at <= ${DateTime.formatIso(DateTime.subtractDuration(now, ATTEMPT_KEPT))}
      `;
      const pending = yield* sql<{ readonly notice_key: string }>`
        SELECT notice_key FROM orchestration_v2_launch_notices
      `;
      yield* Effect.forEach(pending, ({ notice_key }) => resume(notice_key), { discard: true });
    },
    Effect.ignoreCause({ log: true }),
  );

  yield* forkParked(resumeStored());

  return LaunchNotices.of({ watch, recordAttempt, drain: FiberSet.awaitEmpty(waits) });
});

export const layer = Layer.effect(LaunchNotices, make);
