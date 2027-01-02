import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RunStatus,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2StoredEvent,
  RunId,
  SpineEvent,
  ServerSettingsError,
  SpineRunTrigger,
  ThreadId,
  ThreadPing,
  ThreadWakePause,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeRescueRedactor } from "../orchestration-v2/ContextHandoffService.ts";
import { knownRescueCredentials } from "../orchestration-v2/ContextRescueSeeds.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { limitRecoveryCommand } from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as OutboundWebhooks from "../outboundWebhooks/OutboundWebhookService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadEventSubscriptions from "../threadPings/ThreadEventSubscriptionReactor.ts";
import * as ThreadPings from "../threadPings/ThreadPingService.ts";

const SNIPPET_MAX_LENGTH = 500;
const SEEN_DAYS = 30;
/** How long a restart still looks for the end of work that outlived its run. */
const HELD_LOOKBACK_HOURS = 24;
/** Most events are streamed text. Saving the cursor for each would add a write per chunk. */
const CURSOR_SAVE_INTERVAL = 2_000;
const ACTIVE_RUN_STATUSES = ["queued", "preparing", "starting", "running", "waiting"] as const;

type Work =
  | { readonly type: "event"; readonly stored: OrchestrationV2StoredEvent }
  | { readonly type: "recheck"; readonly threadId: ThreadId; readonly sequence: number };

interface Derived {
  readonly key: string;
  readonly isSubagent: boolean;
  /** Its run was started by a wake for pings that only the server made. */
  readonly automatic: boolean;
  readonly event: Omit<SpineEvent, "eventId" | "sequence" | "environmentId">;
}

/**
 * Turns committed orchestration events into the few thread events that someone outside a thread
 * acts on, and hands them to webhooks and to the threads that watch for them. Its cursor is saved with what it hands over, so a restart
 * neither loses a thread event nor repeats one.
 */
export class OrchestrationEventSpine extends Context.Service<
  OrchestrationEventSpine,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Returns once every event committed before the call is handled. Needs a started spine. */
    readonly drain: Effect.Effect<void, EventSink.EventSinkV2Error>;
  }
>()("t3/eventSpine/OrchestrationEventSpine") {}

/** Without the runs a hold keeps queued: nothing starts those until someone releases them. */
const continuesAlone = (run: OrchestrationV2Run) =>
  isActive(run.status) && !(run.status === "queued" && run.queueHeld === true);

const isActive = (status: OrchestrationV2RunStatus) =>
  (ACTIVE_RUN_STATUSES as ReadonlyArray<OrchestrationV2RunStatus>).includes(status);

const outcomeOf = (run: OrchestrationV2Run): "completed" | "failed" | "stopped" | undefined => {
  switch (run.status) {
    case "completed":
    case "failed":
      return run.status;
    case "interrupted":
    case "cancelled":
      return run.startedAt === null ? undefined : "stopped";
    default:
      return undefined;
  }
};

/** A retried setup can end the same run twice before it starts; a started run ends once. */
const endOf = (run: OrchestrationV2Run) =>
  run.startedAt === null && run.completedAt !== null ? DateTime.formatIso(run.completedAt) : "end";

const requestKindOf = (
  request: Pick<OrchestrationV2RuntimeRequest, "kind">,
): "question" | "approval" | undefined => {
  switch (request.kind) {
    case "user_input":
    case "mcp-elicitation":
      return "question";
    case "command":
    case "file-read":
    case "file-change":
    case "permission":
      return "approval";
    // The server answers these itself.
    case "auth_refresh":
    case "dynamic_tool_call":
      return undefined;
  }
};

const isSubagent = (thread: Pick<OrchestrationV2AppThread, "lineage">) =>
  thread.lineage.relationshipToParent === "subagent";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const webhooks = yield* OutboundWebhooks.OutboundWebhookService;
  const pings = yield* ThreadPings.ThreadPingService;
  const watches = yield* ThreadEventSubscriptions.ThreadEventSubscriptionReactor;
  const digest = yield* Digest.Digest;

  const continuations = yield* FiberSet.make<unknown, never>();
  const rechecks = yield* Queue.unbounded<Work>();
  /** Threads whose last run ended while something still held them, so more events matter. */
  const held = new Set<ThreadId>();
  const waiting = new Set<RunId>();
  const drains = new Set<{ readonly sequence: number; readonly done: Deferred.Deferred<void> }>();
  let handledSequence = -1;
  let savedSequence = -1;

  const readStart = Effect.fn("OrchestrationEventSpine.readStart")(function* (
    threadId: ThreadId,
    runId: RunId,
  ): Effect.fn.Return<
    { readonly trigger: SpineRunTrigger; readonly automatic: boolean },
    ProjectionStore.ProjectionStoreV2Error
  > {
    const message = yield* projections.getRunMessage(threadId, runId);
    const automatic =
      message?.id.startsWith(ThreadEventSubscriptions.AUTOMATIC_WAKE_MESSAGE_PREFIX) === true;
    if (message?.scheduledTaskId !== undefined) {
      const webhook = message.id.startsWith(
        `scheduled-task-message:${message.scheduledTaskId}:webhook:`,
      );
      return { trigger: webhook ? "webhook" : "schedule", automatic };
    }
    if (message?.id.startsWith("message:thread-ping:") === true) {
      return { trigger: "ping", automatic };
    }
    return { trigger: message?.createdBy === "user" ? "user" : "agent", automatic };
  });

  const deriveRunEnd = Effect.fn("OrchestrationEventSpine.deriveRunEnd")(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>,
  ) {
    const run = event.payload;
    const outcome = outcomeOf(run);
    if (outcome === undefined) return [];
    const thread = yield* projections.findThread(event.threadId);
    if (thread === null || thread.deletedAt !== null) return [];
    const shell = outcome === "failed" ? yield* projections.getThreadShell(thread.id) : null;
    const errorClass = shell?.latestRunId === run.id ? shell.lastErrorClass : undefined;
    const start = yield* readStart(thread.id, run.id);
    return [
      {
        key: `run:${run.id}:${endOf(run)}`,
        isSubagent: isSubagent(thread),
        automatic: start.automatic,
        event: {
          event: `run.${outcome}`,
          occurredAt: DateTime.formatIso(run.completedAt ?? event.occurredAt),
          projectId: thread.projectId,
          threadId: thread.id,
          parentThreadId: thread.lineage.parentThreadId,
          runId: run.id,
          title: thread.title,
          trigger: start.trigger,
          outcome,
          ...(errorClass == null ? {} : { errorClass }),
        },
      } satisfies Derived,
    ];
  });

  /** Reads what the thread is now, so a replayed event cannot report an idle that has passed. */
  const deriveIdle = Effect.fn("OrchestrationEventSpine.deriveIdle")(function* (
    threadId: ThreadId,
    occurredAt: DateTime.Utc,
    sequence: number,
  ) {
    held.delete(threadId);
    const shell = yield* projections.getThreadShell(threadId);
    if (shell === null || shell.archivedAt !== null || shell.deletedAt !== null) return [];
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ACTIVE_RUN_STATUSES,
      includeLatestExecutedRun: true,
    });
    // The end of an active run asks again.
    if (runs.some(continuesAlone)) return [];
    const run = latestExecutedRun(runs);
    const outcome = run === null ? undefined : outcomeOf(run);
    if (run === null || outcome === undefined) return [];

    held.add(threadId);
    if (
      shell.pendingRuntimeRequest !== null ||
      backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
      monitorHoldsWakeCompletion(shell) ||
      (yield* orchestrator.delegatedTaskResultPending(threadId))
    ) {
      return [];
    }
    const preferences = yield* settings.getSettings;
    if (
      (shell.limitRecovery?.runId === run.id && shell.limitRecovery.autoResume) ||
      (preferences.autoResumeLimitedThreads &&
        limitRecoveryCommand(shell, true, DateTime.toEpochMillis(yield* DateTime.now)) !== null)
    ) {
      return [];
    }
    if (yield* orchestrator.restartContinuationPending(run)) {
      if (!waiting.has(run.id)) {
        waiting.add(run.id);
        yield* orchestrator
          .awaitRestartContinuation(run)
          .pipe(
            Effect.ensuring(Effect.sync(() => waiting.delete(run.id))),
            Effect.andThen(Queue.offer(rechecks, { type: "recheck", threadId, sequence })),
            (wait) => FiberSet.run(continuations, wait),
          );
      }
      return [];
    }
    held.delete(threadId);
    const errorClass = shell.latestRunId === run.id ? shell.lastErrorClass : undefined;
    const start = yield* readStart(threadId, run.id);
    return [
      {
        key: `idle:${run.id}:${endOf(run)}`,
        isSubagent: isSubagent(shell),
        automatic: start.automatic,
        event: {
          event: "thread.idle",
          occurredAt: DateTime.formatIso(
            run.completedAt === null ? occurredAt : DateTime.max(occurredAt, run.completedAt),
          ),
          projectId: shell.projectId,
          threadId,
          parentThreadId: shell.lineage.parentThreadId,
          runId: run.id,
          title: shell.title,
          trigger: start.trigger,
          outcome,
          ...(outcome === "failed" && errorClass != null ? { errorClass } : {}),
          ...(outcome === "completed" && shell.hasActionableProposedPlan
            ? { needs: "plan_review" as const }
            : {}),
        },
      } satisfies Derived,
    ];
  });

  const deriveRequest = Effect.fn("OrchestrationEventSpine.deriveRequest")(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "runtime-request.updated" }>,
  ) {
    const requestKind = requestKindOf(event.payload);
    if (requestKind === undefined) return [];
    const thread = yield* projections.findThread(event.threadId);
    if (thread === null || thread.deletedAt !== null) return [];
    const { runtimeRequests } = yield* projections.getThreadRecords(thread.id, ["runtimeRequests"]);
    const request = runtimeRequests.find((candidate) => candidate.id === event.payload.id);
    if (request === undefined) return [];
    const others = runtimeRequests.filter(
      (candidate) => candidate.id !== request.id && requestKindOf(candidate) !== undefined,
    );
    const opened = event.payload.status === "pending";
    // Requests that overlap are one wait: it starts with the first and ends with the last.
    if (opened) {
      if (request.status !== "pending") return [];
      const createdMs = DateTime.toEpochMillis(request.createdAt);
      const joins = others.some((other) => {
        if (other.status !== "pending") return false;
        const otherCreatedMs = DateTime.toEpochMillis(other.createdAt);
        return (
          otherCreatedMs < createdMs || (otherCreatedMs === createdMs && other.id < request.id)
        );
      });
      if (joins) return [];
    } else {
      const { resolvedAt } = request;
      const resolvedMs = resolvedAt === null ? null : DateTime.toEpochMillis(resolvedAt);
      const continues = others.some((other) => {
        if (other.status === "pending") return true;
        if (resolvedMs === null || other.resolvedAt === null) return false;
        const otherCreatedMs = DateTime.toEpochMillis(other.createdAt);
        const otherResolvedMs = DateTime.toEpochMillis(other.resolvedAt);
        return (
          otherCreatedMs <= resolvedMs &&
          (otherResolvedMs > resolvedMs ||
            (otherResolvedMs === resolvedMs && other.id > request.id))
        );
      });
      if (continues) return [];
    }
    const runId = event.runId ?? null;
    const start = runId === null ? undefined : yield* readStart(thread.id, runId);
    return [
      {
        key: `request:${request.id}:${opened ? "opened" : "resolved"}`,
        isSubagent: isSubagent(thread),
        automatic: start?.automatic ?? false,
        event: {
          event: opened ? "thread.needs_input" : "thread.input_resolved",
          occurredAt: DateTime.formatIso(event.occurredAt),
          projectId: thread.projectId,
          threadId: thread.id,
          parentThreadId: thread.lineage.parentThreadId,
          runId,
          title: thread.title,
          trigger: start?.trigger ?? "agent",
          requestId: request.id,
          requestKind,
        },
      } satisfies Derived,
    ];
  });

  const derive = Effect.fn("OrchestrationEventSpine.derive")(function* (
    event: OrchestrationV2DomainEvent,
    sequence: number,
  ): Effect.fn.Return<
    ReadonlyArray<Derived>,
    | ProjectionStore.ProjectionStoreV2Error
    | Orchestrator.OrchestratorProjectionError
    | ServerSettingsError
  > {
    const idle = deriveIdle(event.threadId, event.occurredAt, sequence);
    switch (event.type) {
      case "run.updated":
        return [...(yield* deriveRunEnd(event)), ...(yield* idle)];
      case "runtime-request.updated":
        return [
          ...(yield* deriveRequest(event)),
          // An answer starts the next run or continues this one. Nothing follows a dismissal.
          ...(event.payload.status === "pending" || event.payload.status === "resolved"
            ? []
            : yield* idle),
        ];
      default:
        return yield* idle;
    }
  });

  const readSnippet = Effect.fn("OrchestrationEventSpine.readSnippet")(
    function* (threadId: ThreadId, runId: RunId) {
      const credentials = knownRescueCredentials(yield* settings.getSettings);
      if (credentials === undefined) return undefined;
      const { messages, turnItems } = yield* projections.getThreadRecords(
        threadId,
        ["messages", "turnItems"],
        {
          messageRoles: ["assistant"],
          messageRunIds: [runId],
          turnItemRunIds: [runId],
          turnItemTypes: ["assistant_message"],
        },
      );
      // By turn item order: providers can finalize messages with identical timestamps.
      const text = turnItems
        .toSorted((left, right) => right.ordinal - left.ordinal)
        .flatMap((item) =>
          item.type === "assistant_message"
            ? [(messages.find(({ id }) => id === item.messageId)?.text ?? item.text).trim()]
            : [],
        )
        .find((candidate) => candidate !== "");
      if (text === undefined) return undefined;
      // Redacted first: a cut through a credential would leave its start unrecognized.
      return makeRescueRedactor(credentials)(text).slice(0, SNIPPET_MAX_LENGTH).toWellFormed();
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Reading the text for a webhook failed", { threadId, cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      ),
  );

  const saveCursor = Effect.fnUntraced(function* (sequence: number) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO orchestration_event_spine (id, sequence, updated_at)
      VALUES (1, ${sequence}, ${now})
      ON CONFLICT (id) DO UPDATE SET sequence = excluded.sequence, updated_at = excluded.updated_at
    `;
  });

  const commit = Effect.fn("OrchestrationEventSpine.commit")(function* (
    derived: ReadonlyArray<Derived>,
    sequence: number,
    cursor: number | undefined,
  ) {
    const environmentId = yield* identity.getEnvironmentId;
    const events = yield* Effect.forEach(derived, (item) =>
      digest.digest(Digest.sha256, new TextEncoder().encode(item.key)).pipe(
        Effect.map((hash) => ({
          ...item,
          event: {
            ...item.event,
            eventId: `evt_${Base64Url.encode(hash).slice(0, 22)}`,
            sequence,
            environmentId,
          } satisfies SpineEvent,
        })),
      ),
    );
    const now = DateTime.formatIso(yield* DateTime.now);
    const watched = yield* sql.withTransaction(
      Effect.gen(function* () {
        const watched: Array<ThreadPing> = [];
        for (const { event, isSubagent, automatic } of events) {
          const added = yield* sql`
            INSERT OR IGNORE INTO orchestration_event_spine_seen (event_id, seen_at)
            VALUES (${event.eventId}, ${now}) RETURNING event_id
          `;
          if (added.length === 0) continue;
          yield* webhooks.enqueue({
            event,
            isSubagent,
            snippet:
              event.runId === null || event.requestId !== undefined
                ? Effect.undefined
                : readSnippet(event.threadId, event.runId),
          });
          if (event.event !== "thread.wakes_paused") {
            watched.push(...(yield* watches.match({ event, isSubagent, automatic })));
          }
        }
        if (cursor !== undefined) yield* saveCursor(cursor);
        return watched;
      }),
    );
    if (events.length > 0) yield* webhooks.wake;
    yield* pings.announce(watched);
  });

  /** The cheap first look at every event, without reading anything. */
  const matters = (event: OrchestrationV2DomainEvent): boolean => {
    switch (event.type) {
      case "thread.archived":
      case "thread.unarchived":
      case "runtime-request.updated":
        return true;
      case "run.updated":
        return !isActive(event.payload.status);
      case "subagent.updated":
        return ["completed", "failed", "cancelled", "interrupted"].includes(event.payload.status);
      case "turn-item.updated":
        return (
          held.has(event.threadId) &&
          !["pending", "running", "waiting"].includes(event.payload.status)
        );
      case "provider-thread.updated":
      case "thread.metadata-updated":
      case "thread.pull-request-link-updated":
      case "thread.pull-request-synced":
        return held.has(event.threadId);
      default:
        return false;
    }
  };

  const handleEvent = Effect.fn("OrchestrationEventSpine.handle")(function* ({
    event,
    sequence,
  }: OrchestrationV2StoredEvent) {
    yield* Effect.annotateCurrentSpan({ "event.type": event.type, "event.sequence": sequence });
    if (event.type === "thread.archived" || event.type === "thread.unarchived") {
      yield* webhooks.setThreadArchived(event.threadId, event.type === "thread.archived");
      if (event.type === "thread.archived") {
        yield* watches
          .endForTarget(event.threadId)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Ending the watches of an archived thread failed", { cause }),
            ),
          );
      }
      yield* commit([], sequence, sequence);
      // Pings that arrived while it was archived, or busy just before, were held for this.
      if (event.type === "thread.unarchived") yield* pings.runEnded(event.threadId);
      return;
    }
    // A thread that cannot be read must not stop every other thread's events.
    const derived = yield* derive(event, sequence).pipe(
      Effect.retry({ times: 3 }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Reading a thread event failed", {
          threadId: event.threadId,
          sequence,
          cause,
        }).pipe(Effect.as([])),
      ),
    );
    yield* commit(derived, sequence, sequence);
  });

  const markHandled = Effect.fnUntraced(function* (sequence: number) {
    handledSequence = sequence;
    for (const drain of drains) {
      if (drain.sequence > sequence) continue;
      drains.delete(drain);
      yield* Deferred.succeed(drain.done, undefined);
    }
  });

  // Runs for every event, so a span here would record each streamed chunk.
  const handle = Effect.fnUntraced(function* (work: Work) {
    if (work.type === "recheck") {
      const derived = yield* deriveIdle(work.threadId, yield* DateTime.now, work.sequence);
      if (derived.length > 0) yield* commit(derived, work.sequence, undefined);
      return;
    }
    const { event, sequence } = work.stored;
    if (matters(event)) {
      yield* handleEvent(work.stored);
      savedSequence = sequence;
      // Its pings waited for the turn to end. A waiting run's turn is over too.
      if (event.type === "run.updated") yield* pings.runEnded(event.threadId);
    } else if (event.type === "run.updated" && event.payload.status === "waiting") {
      yield* pings.runEnded(event.threadId);
    } else if (sequence - savedSequence >= CURSOR_SAVE_INTERVAL) {
      yield* saveCursor(sequence);
      savedSequence = sequence;
    }
    yield* markHandled(sequence);
  });

  const openCursor = Effect.fn("OrchestrationEventSpine.openCursor")(function* () {
    const [saved] = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM orchestration_event_spine WHERE id = 1
    `;
    if (saved !== undefined) return saved.sequence;
    // History from before this existed is not news.
    const latest = yield* eventSink.latestSequence();
    yield* saveCursor(latest);
    return latest;
  });

  const prepare = Effect.fn("OrchestrationEventSpine.prepare")(function* () {
    const now = yield* DateTime.now;
    yield* sql`
      DELETE FROM orchestration_event_spine_seen
      WHERE seen_at < ${DateTime.formatIso(DateTime.subtract(now, { days: SEEN_DAYS }))}
    `;
    const [saved] = yield* sql`SELECT 1 FROM orchestration_event_spine WHERE id = 1`;
    if (saved === undefined) return;
    const recent = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
      WHERE completed_at >= ${DateTime.formatIso(
        DateTime.subtract(now, { hours: HELD_LOOKBACK_HOURS }),
      )}
    `;
    for (const row of recent) held.add(row.thread_id);
  });

  const follow = Effect.gen(function* () {
    const cursor = yield* openCursor();
    savedSequence = cursor;
    yield* markHandled(cursor);
    yield* eventSink.stream({ afterSequence: cursor }).pipe(
      Stream.map((stored): Work => ({ type: "event", stored })),
      Stream.merge(Stream.fromQueue(rechecks)),
      Stream.runForEach(handle),
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Reading thread events stopped; it continues from its cursor", {
        cause,
      }).pipe(Effect.andThen(Effect.sleep("5 seconds"))),
    ),
    Effect.forever,
  );

  /** The circuit breaker stopped waking a thread; tell whoever listens outside. */
  const reportWakePause = Effect.fn("OrchestrationEventSpine.reportWakePause")(
    function* (pause: ThreadWakePause) {
      const shell = yield* projections.getThreadShell(pause.threadId);
      if (shell === null || shell.deletedAt !== null) return;
      yield* commit(
        [
          {
            key: `wakes-paused:${pause.threadId}:${pause.pausedAt}`,
            isSubagent: isSubagent(shell),
            automatic: false,
            event: {
              event: "thread.wakes_paused",
              occurredAt: pause.pausedAt,
              projectId: shell.projectId,
              threadId: pause.threadId,
              parentThreadId: shell.lineage.parentThreadId,
              runId: null,
              title: shell.title,
              trigger: "ping",
            },
          },
        ],
        Math.max(handledSequence, 0),
        undefined,
      );
    },
    (effect, pause) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Reporting a paused thread failed", {
            threadId: pause.threadId,
            cause,
          }),
        ),
      ),
  );

  /** A project's webhooks go in the transaction that deletes it. Their secrets are files. */
  const followProjectDeletions = applicationEvents.latestApplicationSequence.pipe(
    Effect.flatMap((afterSequence) =>
      applicationEvents
        .streamProjectedApplicationEvents({
          afterSequence,
          filter: (stored) => "aggregateKind" in stored && stored.type === "project.deleted",
          project: (stored) => stored,
        })
        .pipe(Stream.runForEach(() => webhooks.removeOrphanedSecrets)),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Reading project deletions stopped", { cause }).pipe(
        Effect.andThen(Effect.sleep("5 seconds")),
      ),
    ),
    Effect.forever,
  );

  return OrchestrationEventSpine.of({
    start: Effect.fn("OrchestrationEventSpine.start")(function* () {
      yield* forkParked(
        prepare().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Preparing thread events failed", { cause }),
          ),
          Effect.andThen(follow),
        ),
      );
      yield* forkParked(followProjectDeletions);
      yield* forkParked(Effect.forever(Effect.flatMap(pings.nextWakePause, reportWakePause)));
    }),
    drain: Effect.gen(function* () {
      const sequence = yield* eventSink.latestSequence();
      if (handledSequence >= sequence) return;
      const done = yield* Deferred.make<void>();
      drains.add({ sequence, done });
      yield* Deferred.await(done);
    }),
  });
});

export const layer = Layer.effect(OrchestrationEventSpine, make);
