import {
  CommandId,
  type OrchestrationV2Run,
  OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  OrchestrationV2StoredEvent,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  NodeId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { replayAndBufferProjectedLiveEvents } from "./LiveStreamBudget.ts";
import type { UnsequencedProjectEvent } from "../persistence/OrchestrationEventStore.ts";
import { projectStoredEventForWire } from "./WireProjection.ts";
import { makeRunOutcomeRecorder, type RunOutcome } from "./RunMetrics.ts";
import { isTerminalProviderTurn } from "./threadUsageTotals.ts";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

export class EventSinkWriteError extends Schema.TaggedError<EventSinkWriteError>()(
  "EventSinkWriteError",
  {
    eventCount: Schema.Number,
    commandId: Schema.optional(CommandId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to write ${this.eventCount} orchestration V2 event(s).`;
  }
}

export class EventSinkStreamError extends Schema.TaggedError<EventSinkStreamError>()(
  "EventSinkStreamError",
  {
    threadId: Schema.optional(ThreadId),
    afterSequence: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to stream orchestration V2 events."
      : `Failed to stream orchestration V2 events for thread ${this.threadId}.`;
  }
}

export const EventSinkV2Error = Schema.Union([EventSinkWriteError, EventSinkStreamError]);
export type EventSinkV2Error = typeof EventSinkV2Error.Type;

interface ProviderBatchPublication {
  readonly publish: Array<CommitPublication>;
  readonly projection: ProjectionStore.ProviderBatchProjection;
  /** The projection high-water mark, recorded once before the batch commits. */
  projectedSequence: number | undefined;
  eventCount: number;
}

export interface TasksInvalidationInterest {
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly providerThreadIds?: ReadonlyArray<ProviderThreadId>;
}

export interface TasksInvalidationReaderRegistration {
  /** Monotonic router position advanced on every committed Tasks-relevant publication. */
  readonly position: () => number;
  /** Replace interest and report whether newly watched IDs raced a publication. */
  readonly setInterest: (
    interest: TasksInvalidationInterest,
    readPosition: number,
  ) => Effect.Effect<boolean>;
  /** Wait for a coalesced dirty signal (one slot per registration). */
  readonly takeDirty: Effect.Effect<void>;
  readonly markDirty: Effect.Effect<void>;
  /** Clear any pending dirty signal and report whether one was waiting. */
  readonly clearDirty: Effect.Effect<boolean>;
}

interface CommitPublication {
  readonly orchestration: Effect.Effect<void>;
  readonly events?: ReadonlyArray<OrchestrationV2StoredEvent>;
  readonly threadIds?: ReadonlyArray<ThreadId>;
  readonly providerThreadIds?: ReadonlyArray<ProviderThreadId>;
}

const EMPTY_PUBLICATION: CommitPublication = { orchestration: Effect.void };

/** Static, content-free classification of turn-item types that can affect a Tasks cut. */
function isTasksRelevantTurnItemType(type: OrchestrationV2TurnItem["type"]): boolean {
  switch (type) {
    case "command_execution":
    case "dynamic_tool":
    case "file_change":
    case "file_search":
    case "web_search":
    case "compaction":
    case "subagent":
    case "link_request":
    case "secret_request":
    case "run_interrupt_request":
      return true;
    case "assistant_message":
    case "reasoning":
    case "user_message":
    case "error":
    case "notification":
    case "proposed_plan":
    case "todo_list":
    case "user_input_request":
    case "approval_request":
    case "checkpoint":
    case "run_interrupt_result":
    case "system_notice":
    case "handoff":
    case "fork":
    case "thread_created":
      return false;
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
}

/**
 * Static, content-free classification of domain events for Tasks routing.
 * Uses event IDs and the projection write's ownership metadata; readers compare cuts.
 */
function collectTasksInvalidationTargets(publications: ReadonlyArray<CommitPublication>) {
  const threadIds = new Set<ThreadId>();
  const providerThreadIds = new Set<ProviderThreadId>();
  for (const publication of publications) {
    const { events, threadIds: owners, providerThreadIds: providers } = publication;
    if (owners !== undefined) for (const id of owners) threadIds.add(id);
    if (providers !== undefined) for (const id of providers) providerThreadIds.add(id);
    if (events === undefined) continue;
    for (const stored of events) {
      const event = stored.event;
      switch (event.type) {
        case "thread.created":
        case "thread.archived":
        case "thread.unarchived":
        case "thread.deleted":
        case "thread.metadata-updated":
        case "thread.pull-request-synced":
        case "thread.pull-request-link-updated":
        case "thread.provider-switched":
        case "run.background-work-cancelled":
        case "provider-session.attached":
        case "provider-session.updated":
        case "provider-session.detached":
        case "runtime-request.updated":
          threadIds.add(event.threadId);
          break;
        case "run.created":
        case "run.updated":
          threadIds.add(event.threadId);
          if (event.payload.providerThreadId !== null) {
            providerThreadIds.add(event.payload.providerThreadId);
          }
          break;
        case "run-attempt.created":
        case "run-attempt.updated":
          threadIds.add(event.threadId);
          providerThreadIds.add(event.payload.providerThreadId);
          break;
        case "subagent.updated":
          threadIds.add(event.threadId);
          if (event.payload.childThreadId !== null) {
            threadIds.add(event.payload.childThreadId);
          }
          if (event.payload.providerThreadId !== null) {
            providerThreadIds.add(event.payload.providerThreadId);
          }
          break;
        case "provider-thread.updated":
          threadIds.add(event.threadId);
          if (event.payload.appThreadId !== null) {
            threadIds.add(event.payload.appThreadId);
          }
          providerThreadIds.add(event.payload.id);
          break;
        case "node.updated":
          // Only inserts and moves contribute ownership metadata.
          break;
        case "provider-turn.updated":
          threadIds.add(event.threadId);
          providerThreadIds.add(event.payload.providerThreadId);
          break;
        case "message.updated":
          if (event.payload.role === "user") {
            threadIds.add(event.threadId);
          }
          break;
        case "turn-item.updated":
          if (isTasksRelevantTurnItemType(event.payload.type)) {
            threadIds.add(event.threadId);
            if (event.payload.providerThreadId != null) {
              providerThreadIds.add(event.payload.providerThreadId);
            }
          }
          break;
        case "thread.settled":
        case "thread.unsettled":
        case "thread.snoozed":
        case "thread.unsnoozed":
        case "thread.pinned":
        case "thread.unpinned":
        case "thread.pin-reordered":
        case "thread.active-reordered":
        case "thread.auto-settle-set":
        case "thread.tags-updated":
        case "thread.active-prompts-updated":
        case "thread.visited":
        case "thread.visit-recorded":
        case "thread.marked-unread":
        case "thread.issue-synced":
        case "thread.runtime-mode-updated":
        case "thread.interaction-mode-updated":
        case "thread.model-selection-updated":
        case "thread.guest-share-updated":
        case "run.output-submitted":
        case "plan.updated":
        case "checkpoint-scope.created":
        case "checkpoint.captured":
        case "checkpoint.rollback-requested":
        case "context-handoff.updated":
        case "context-transfer.created":
        case "context-transfer.updated":
          break;
        default: {
          const _exhaustive: never = event;
          return _exhaustive;
        }
      }
    }
  }
  return { threadIds, providerThreadIds };
}
const CurrentProviderBatch = Context.Reference<ProviderBatchPublication | undefined>(
  "t3/orchestration-v2/EventSink/CurrentProviderBatch",
  { defaultValue: () => undefined },
);
const OwnedTransaction = Context.Reference<SqlClient.TransactionConnection.Service | undefined>(
  "t3/orchestration-v2/EventSink/OwnedTransaction",
  { defaultValue: () => undefined },
);
// Projecting `provider-thread.updated` also rewrites its app thread's row.
const projectedThreadIds = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  events.flatMap((event) =>
    event.type === "provider-thread.updated" && event.payload.appThreadId !== null
      ? [event.threadId, event.payload.appThreadId]
      : [event.threadId],
  );

export interface EventSinkV2Shape {
  /** Items that are not provider snapshots, such as a consumer's own control items, never batch. */
  readonly consumeProviderEvents: <A extends { readonly type: string }, E, R, E2, R2>(
    source: Stream.Stream<A, E, R>,
    process: (event: A) => Effect.Effect<void, E2, R2>,
    after: Effect.Effect<boolean, E2, R2>,
    canBatch: Effect.Effect<boolean, never, R2>,
    priority?: ProviderCommitBatch.StreamPriority,
  ) => Effect.Effect<
    void,
    E | E2 | ProviderCommitBatch.CommitBatchError | Schema.SchemaError,
    R | R2
  >;

  /** Normalize and persist an ordered group against one transaction; publish after its commit. */
  readonly withProviderBatch: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | EventSinkV2Error, R>;

  readonly write: (input: {
    /** Return no events if another thread owns this native session at commit time. */
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2ProviderThread,
      "driver" | "providerInstanceId" | "appThreadId" | "nativeThreadRef"
    >;
    readonly guardPendingUserInputCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeWithEffects: (input: {
    /**
     * Rebuilds each run.updated from the stored row with only its delegatedCompletion replaced.
     * The batch must not also change that run's lifecycle.
     */
    readonly updateDelegatedCompletionOnly?: boolean;
    readonly unlessNativeThreadOwned?: Pick<
      OrchestrationV2ProviderThread,
      "driver" | "providerInstanceId" | "appThreadId" | "nativeThreadRef"
    >;
    readonly guardPendingUserInputCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeIfRunCurrent: (input: {
    readonly guardPendingUserInputCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedStatus: OrchestrationV2Run["status"];
    /** Also refuse while this run interrupt request is stored without its result. */
    readonly unlessInterruptRequested?: {
      readonly requestId: OrchestrationV2TurnItem["id"];
      readonly resultId: OrchestrationV2TurnItem["id"];
    };
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the expected attempt and ordinal still own the provider thread, protecting newer attempts. */
  readonly writeIfProviderThreadOwner: (input: {
    readonly guardPendingUserInputCancellations?: boolean;
    readonly commandId?: CommandId;
    readonly providerThreadId: ProviderThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedLastRunOrdinal: number;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the full provider row equals expected; some writers do not advance updatedAt. */
  readonly writeIfProviderThreadUnchanged: (input: {
    readonly expected: OrchestrationV2ProviderThread;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored turn item still equals expected. */
  readonly writeIfTurnItemUnchanged: (input: {
    readonly expected: OrchestrationV2TurnItem;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored subagent still equals expected. */
  readonly writeIfSubagentUnchanged: (input: {
    readonly expected: OrchestrationV2Subagent;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  readonly commitCommand: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: {
      readonly effectTypes: ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2["type"]>;
      readonly reason: string;
    };
    /** Like writeWithEffects' updateDelegatedCompletionOnly, for this run's run.updated only. */
    readonly updateDelegatedCompletionOnlyRunId?: RunId;
  }) => Effect.Effect<
    {
      readonly receipt: CommandReceiptStore.CommandReceiptV2;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly committed: boolean;
      readonly cancelledEffectCount: number;
    },
    EventSinkV2Error
  >;
  readonly commitRejectedCommand: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.CommandReceiptV2, EventSinkV2Error>;
  readonly commitProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly event: UnsequencedProjectEvent;
  }) => Effect.Effect<
    { readonly receipt: CommandReceiptStore.ProjectCommandReceiptV2; readonly committed: boolean },
    EventSinkV2Error
  >;
  readonly commitRejectedProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.ProjectCommandReceiptV2, EventSinkV2Error>;
  readonly stream: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    /** Bound RPC subscribers; internal workers must not drop their subscription under load. */
    readonly bounded?: boolean;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventSinkV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  /** Scoped Tasks/child-status reader registration; holds this reader's own interest set and 1-slot dirty queue. */
  readonly openTasksInvalidationReader: (
    interest: TasksInvalidationInterest,
  ) => Effect.Effect<TasksInvalidationReaderRegistration, never, Scope.Scope>;
  readonly notifyTasksInvalidated: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<void>;
  readonly writeProviderLiveness: (
    input: Parameters<ProjectionStore.ProjectionStoreV2Shape["setProviderLiveness"]>[0],
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly clearProviderLiveness: (
    input: Parameters<ProjectionStore.ProjectionStoreV2Shape["clearProviderLiveness"]>[0],
  ) => Effect.Effect<boolean, EventSinkV2Error>;
}

export class EventSinkV2 extends Context.Service<EventSinkV2, EventSinkV2Shape>()(
  "t3/orchestration-v2/EventSink/EventSinkV2",
) {}

const layerBase: Layer.Layer<
  EventSinkV2,
  never,
  | CommandReceiptStore.CommandReceiptStoreV2
  | EffectOutbox.EffectOutboxV2
  | EventStore.EventStoreV2
  | ProjectionStore.ProjectionStoreV2
  | ProjectStore.ProjectStoreV2
  | SqlClient.SqlClient
  | TurnItemPositionStore.TurnItemPositionStoreV2
  | ThreadViewers.ThreadViewers
> = Layer.effect(
  EventSinkV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadViewers = yield* ThreadViewers.ThreadViewers;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const liveEvents = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();

    interface TasksReaderEntry {
      threadIds: Set<ThreadId>;
      providerThreadIds: Set<ProviderThreadId>;
      readonly dirty: Queue.Queue<void>;
      closed: boolean;
    }
    let tasksRouterPosition = 0;
    const readersByThreadId = new Map<ThreadId, Set<TasksReaderEntry>>();
    const readersByProviderThreadId = new Map<ProviderThreadId, Set<TasksReaderEntry>>();

    const addReaderKey = <K>(
      map: Map<K, Set<TasksReaderEntry>>,
      key: K,
      entry: TasksReaderEntry,
    ) => {
      let set = map.get(key);
      if (set === undefined) {
        set = new Set();
        map.set(key, set);
      }
      set.add(entry);
    };
    const removeReaderKey = <K>(
      map: Map<K, Set<TasksReaderEntry>>,
      key: K,
      entry: TasksReaderEntry,
    ) => {
      const set = map.get(key);
      if (set === undefined) return;
      set.delete(entry);
      if (set.size === 0) map.delete(key);
    };

    const openTasksInvalidationReader: EventSinkV2Shape["openTasksInvalidationReader"] =
      Effect.fnUntraced(function* (initial) {
        const dirty = yield* Queue.dropping<void>(1);
        const entry: TasksReaderEntry = {
          threadIds: new Set(initial.threadIds),
          providerThreadIds: new Set(initial.providerThreadIds ?? []),
          dirty,
          closed: false,
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            for (const tid of entry.threadIds) addReaderKey(readersByThreadId, tid, entry);
            for (const ptId of entry.providerThreadIds) {
              addReaderKey(readersByProviderThreadId, ptId, entry);
            }
          }),
          () =>
            Effect.sync(() => {
              entry.closed = true;
              for (const tid of entry.threadIds) removeReaderKey(readersByThreadId, tid, entry);
              for (const ptId of entry.providerThreadIds) {
                removeReaderKey(readersByProviderThreadId, ptId, entry);
              }
              entry.threadIds.clear();
              entry.providerThreadIds.clear();
            }).pipe(Effect.andThen(Queue.shutdown(dirty))),
        );

        const markDirty = Queue.offer(dirty, undefined).pipe(Effect.asVoid);
        const setInterest = (next: TasksInvalidationInterest, readPosition: number) =>
          Effect.sync(() => {
            if (entry.closed) return false;
            let acquired = false;
            const nextThreads = new Set(next.threadIds);
            const nextProviders = new Set(next.providerThreadIds ?? []);
            for (const prev of entry.threadIds) {
              if (!nextThreads.has(prev)) removeReaderKey(readersByThreadId, prev, entry);
            }
            for (const tid of nextThreads) {
              if (!entry.threadIds.has(tid)) {
                addReaderKey(readersByThreadId, tid, entry);
                acquired = true;
              }
            }
            for (const prev of entry.providerThreadIds) {
              if (!nextProviders.has(prev)) {
                removeReaderKey(readersByProviderThreadId, prev, entry);
              }
            }
            for (const ptId of nextProviders) {
              if (!entry.providerThreadIds.has(ptId)) {
                addReaderKey(readersByProviderThreadId, ptId, entry);
                acquired = true;
              }
            }
            entry.threadIds = nextThreads;
            entry.providerThreadIds = nextProviders;
            return acquired && tasksRouterPosition > readPosition;
          }).pipe(Effect.tap((raced) => (raced ? markDirty : Effect.void)));

        return {
          position: () => tasksRouterPosition,
          setInterest,
          takeDirty: Queue.take(dirty),
          markDirty,
          clearDirty: Queue.clear(dirty).pipe(Effect.map((items) => items.length > 0)),
        } satisfies TasksInvalidationReaderRegistration;
      });

    // Check for readers at publication, including registrations made while the transaction was open.
    const routeTasksInvalidations = (publications: ReadonlyArray<CommitPublication>) =>
      Effect.suspend(() => {
        if (readersByThreadId.size === 0 && readersByProviderThreadId.size === 0) {
          return Effect.void;
        }
        const targets = collectTasksInvalidationTargets(publications);
        if (targets.threadIds.size === 0 && targets.providerThreadIds.size === 0) {
          return Effect.void;
        }
        tasksRouterPosition += 1;
        const signalled = new Set<TasksReaderEntry>();
        for (const threadId of targets.threadIds) {
          const readers = readersByThreadId.get(threadId);
          if (readers === undefined) continue;
          for (const reader of readers) {
            if (!reader.closed) signalled.add(reader);
          }
        }
        for (const providerThreadId of targets.providerThreadIds) {
          const readers = readersByProviderThreadId.get(providerThreadId);
          if (readers === undefined) continue;
          for (const reader of readers) {
            if (!reader.closed) signalled.add(reader);
          }
        }
        if (signalled.size === 0) return Effect.void;
        return Effect.forEach(signalled, (reader) => Queue.offer(reader.dirty, undefined), {
          discard: true,
        });
      });

    const publishCommit = (publications: ReadonlyArray<CommitPublication>) =>
      Effect.forEach(publications, (publication) => publication.orchestration, {
        discard: true,
      }).pipe(Effect.andThen(routeTasksInvalidations(publications)));

    const notifyTasksInvalidated = Effect.fn("EventSink.notifyTasksInvalidated")(function* (
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      if (threadIds.length === 0) return;
      yield* requireOwnedTransaction;
      const publication = { orchestration: Effect.void, threadIds };
      const batch = yield* CurrentProviderBatch;
      if (batch !== undefined) {
        batch.publish.push(publication);
        return;
      }
      yield* publishLane.withPermit(publishCommit([publication])).pipe(Effect.uninterruptible);
    });
    const liveEventsByType = new Map<
      OrchestrationV2DomainEvent["type"],
      PubSub.PubSub<OrchestrationV2StoredEvent>
    >();
    const publishLiveEvents =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
        yield* PubSub.publishAll(liveEvents, events);
        for (const [type, pubsub] of liveEventsByType) {
          yield* PubSub.publishAll(
            pubsub,
            events.filter((stored) => stored.event.type === type),
          );
        }
      });
    const runOutcomes = makeRunOutcomeRecorder((threadId) =>
      // One payload row; unlike the shell, it still resolves a deleted child thread.
      projectionStore
        .getThread(threadId)
        .pipe(Effect.map((thread) => thread.lineage.relationshipToParent === "subagent")),
    );
    // Recorded before publication, so an interrupted publish cannot lose a committed outcome.
    // Must stay pure in-memory (no SQL queries) because callers hold `publishLane`.
    const storedEventPublication = (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      outcomes: ReadonlyArray<RunOutcome>,
      threadIds: ReadonlyArray<ThreadId>,
      before: Effect.Effect<void> = Effect.void,
    ): CommitPublication => ({
      events,
      threadIds,
      orchestration: before.pipe(
        Effect.andThen(runOutcomes.record(outcomes)),
        Effect.andThen(eventStore.publishCommitted(events)),
        Effect.andThen(publishLiveEvents(events)),
      ),
    });

    const livenessPublication = (
      threadId: ThreadId,
      providerThreadId: ProviderThreadId | null | undefined,
    ): CommitPublication => ({
      orchestration: Effect.void,
      threadIds: [threadId],
      ...(providerThreadId == null ? {} : { providerThreadIds: [providerThreadId] }),
    });

    // Serialize commit and publish; reordered publication makes clients drop earlier sequences.
    const publishLane = yield* Semaphore.make(1);
    const currentTransaction = Effect.serviceOption(sql.transactionService).pipe(
      Effect.map(Option.getOrUndefined),
    );
    const inOwnedTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.flatMap(currentTransaction, (transaction) =>
        Effect.provideService(effect, OwnedTransaction, transaction),
      );
    const requireOwnedTransaction = Effect.gen(function* () {
      const transaction = yield* currentTransaction;
      if (transaction !== (yield* OwnedTransaction)) {
        return yield* Effect.die(new Error("Use EventSink.withProviderBatch for atomic writes."));
      }
    });
    const commitThenPublishNow = <A, E, R>(
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
            }),
          ),
          Effect.uninterruptible,
        );
        // Cancellation may roll back the transaction's work. Once it commits,
        // every subscriber must hear about it before this writer can exit.
        // Otherwise a failed child run can leave its parent's task running.
        return sql
          .withTransaction(Effect.tap(restore(transaction), () => takeLane))
          .pipe(
            Effect.tap(publish),
            Effect.ensuring(
              Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void)),
            ),
          );
      });

    // A user can answer after terminal normalization reads the pending request.
    // Recheck inside the write transaction so stale cleanup cannot erase answers.
    const guardUserInputCancellations =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
        const staleRequests = new Set<RuntimeRequestId>();
        const staleNodes = new Set<NodeId>();
        for (const event of events) {
          if (
            event.type !== "runtime-request.updated" ||
            event.payload.kind !== "user_input" ||
            (event.payload.status !== "cancelled" && event.payload.status !== "expired")
          )
            continue;
          const current = yield* projectionStore.getRuntimeRequest(
            event.threadId,
            event.payload.id,
          );
          if (
            current?.status !== "pending" ||
            current.kind !== "user_input" ||
            current.providerTurnId !== event.payload.providerTurnId ||
            current.responseCapability.type === "message"
          ) {
            staleRequests.add(event.payload.id);
            staleNodes.add(event.payload.nodeId);
          }
        }
        return events.filter((event) => {
          switch (event.type) {
            case "runtime-request.updated":
              return (
                (event.payload.status !== "cancelled" && event.payload.status !== "expired") ||
                !staleRequests.has(event.payload.id)
              );
            case "node.updated":
              return event.payload.status !== "cancelled" || !staleNodes.has(event.payload.id);
            case "turn-item.updated":
              return (
                event.payload.type !== "user_input_request" ||
                event.payload.status !== "cancelled" ||
                !staleRequests.has(event.payload.requestId)
              );
            default:
              return true;
          }
        });
      });

    const normalizeEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>) => {
      const runOrdinals = new Map(
        events.flatMap((event) =>
          event.type === "run.created" || event.type === "run.updated"
            ? [[event.payload.id, event.payload.ordinal] as const]
            : [],
        ),
      );
      return Effect.forEach(
        events,
        (event): Effect.Effect<OrchestrationV2DomainEvent, unknown> => {
          if (event.type === "turn-item.updated") {
            const payload = event.payload;
            return turnItemPositions
              .normalize(
                payload,
                payload.runId === null ? undefined : runOrdinals.get(payload.runId),
              )
              .pipe(Effect.map((normalized) => ({ ...event, payload: normalized })));
          }
          return Effect.succeed(event);
        },
        { concurrency: 1 },
      );
    };

    // The enclosing write or commit span already traces this projection bookkeeping.
    const recordProjectedSequence = Effect.fnUntraced(function* (sequence: number) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name,
          schema_version,
          last_sequence,
          updated_at
        )
        VALUES (
          'thread-projections',
          ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
          ${sequence},
          ${now}
        )
        ON CONFLICT(projection_name)
        DO UPDATE SET
          schema_version = excluded.schema_version,
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;
    });

    // The enclosing write span covers the projection and append in its transaction.
    const appendProjectedEvents = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      commandId?: CommandId,
    ) {
      const ownershipThreadIds: Array<ThreadId> = [];
      const append = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
        eventStore.append({ ...(commandId === undefined ? {} : { commandId }), events });
      const terminal = (event: OrchestrationV2DomainEvent) =>
        event.type === "provider-turn.updated" && isTerminalProviderTurn(event.payload);
      const storedEvents = yield* Effect.gen(function* () {
        if (events.some(terminal)) {
          const stored: Array<OrchestrationV2StoredEvent> = [];
          for (const event of events) {
            // Compute totals from the same projection state the terminal event will describe.
            if (event.type === "provider-turn.updated" && isTerminalProviderTurn(event.payload)) {
              const update = yield* projectionStore.apply(event);
              stored.push(
                ...(yield* append([update === undefined ? event : { ...event, ...update }])),
              );
            } else {
              const items = yield* append([event]);
              stored.push(...items);
              for (const item of items) yield* projectionStore.apply(item.event);
            }
          }
          return stored;
        }
        const stored = yield* append(events);
        yield* Effect.forEach(stored, (item) => projectionStore.apply(item.event), {
          concurrency: 1,
          discard: true,
        });
        return stored;
      }).pipe(Effect.provideService(ProjectionStore.ProjectionOwnerThreadIds, ownershipThreadIds));
      const sequence = storedEvents.at(-1)?.sequence;
      if (sequence !== undefined) {
        const batch = yield* CurrentProviderBatch;
        if (batch !== undefined) batch.projectedSequence = sequence;
        else yield* recordProjectedSequence(sequence);
      }
      // Read lineage here, on the connection this transaction holds; see makeRunOutcomeRecorder.
      return {
        storedEvents,
        outcomes: yield* runOutcomes.prepare(storedEvents),
        ownershipThreadIds,
      };
    });

    // The enclosing write or commit span already traces this per-event projection merge.
    const updateDelegatedCompletionOnly = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      includesRun: (runId: RunId) => boolean,
    ) {
      return yield* Effect.forEach(events, (event) =>
        Effect.gen(function* () {
          if (event.type !== "run.updated" || !includesRun(event.payload.id)) return event;
          const { runs } = yield* projectionStore.getThreadRecords(event.threadId, ["runs"], {
            runIds: [event.payload.id],
          });
          const current = runs[0];
          return current === undefined
            ? event
            : {
                ...event,
                payload: { ...current, delegatedCompletion: event.payload.delegatedCompletion },
              };
        }),
      );
    });

    const writeEffect = Effect.fn("orchestrationV2.EventSink.write")(function* (
      input: Parameters<EventSinkV2Shape["writeWithEffects"]>[0],
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.thread_id": input.events[0]?.threadId ?? null,
      });

      const batch = yield* CurrentProviderBatch;
      if (batch !== undefined) batch.eventCount += input.events.length;
      const { committed } = yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          // Check ownership in the same transaction that claims the native session.
          const imported = input.unlessNativeThreadOwned;
          if (imported?.nativeThreadRef != null) {
            const owners = yield* sql`
              SELECT provider_thread_id
              FROM orchestration_v2_projection_provider_threads
              WHERE driver = ${imported.driver}
                AND provider_instance_id = ${imported.providerInstanceId}
                AND thread_id IS NOT ${imported.appThreadId}
                AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ${imported.nativeThreadRef.nativeId}
              LIMIT 1
            `;
            if (owners.length > 0) {
              return {
                committed: [],
                outcomes: [],
                ownershipThreadIds: [],
              };
            }
          }
          // Checkpoint capture can finish after a cohort writer reads its parent run.
          // Merge in this transaction so the event log and projection keep that completion.
          const events = input.updateDelegatedCompletionOnly
            ? yield* updateDelegatedCompletionOnly(input.events, () => true)
            : input.events;
          const normalized = yield* normalizeEvents(
            input.guardPendingUserInputCancellations === true
              ? yield* guardUserInputCancellations(events)
              : events,
          );
          const {
            storedEvents: committed,
            outcomes,
            ownershipThreadIds,
          } = yield* appendProjectedEvents(normalized, input.commandId);
          yield* effectOutbox.enqueue(input.effects);
          return { committed, outcomes, ownershipThreadIds };
        }).pipe(Effect.withTracerEnabled(false)),
        ({ committed, outcomes, ownershipThreadIds }) =>
          storedEventPublication(
            committed,
            outcomes,
            ownershipThreadIds,
            Effect.gen(function* () {
              if (input.effects.length > 0) {
                yield* effectOutbox.notifyAvailable(input.effects.length);
                const startThreads = input.effects
                  .filter((effect) => effect.request.type === "provider-turn.start")
                  .map((effect) => effect.threadId);
                if (startThreads.length > 0) {
                  yield* effectOutbox.notifyPendingStartChanged(startThreads);
                }
              }
            }),
          ),
      );
      return committed;
    });

    const writeIfRunCurrentEffect = Effect.fn("orchestrationV2.EventSink.writeIfRunCurrent")(
      function* (input: Parameters<EventSinkV2Shape["writeIfRunCurrent"]>[0]) {
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.command_id": input.commandId ?? null,
          "orchestration_v2.event_count": input.events.length,
          "orchestration_v2.run_id": input.runId,
          "orchestration_v2.thread_id": input.threadId,
        });

        return yield* commitThenPublish(
          [input.threadId, ...projectedThreadIds(input.events)],
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly status: string;
              readonly active_attempt_id: string | null;
            }>`
            SELECT
              status,
              json_extract(payload_json, '$.activeAttemptId') AS active_attempt_id
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${input.runId}
              AND thread_id = ${input.threadId}
            LIMIT 1
          `;
            const current = rows[0];
            if (
              current === undefined ||
              current.status !== input.expectedStatus ||
              current.active_attempt_id !== input.activeAttemptId
            ) {
              return {
                committed: false as const,
                storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              };
            }
            if (input.unlessInterruptRequested !== undefined) {
              const { requestId, resultId } = input.unlessInterruptRequested;
              const pending = yield* sql<{ readonly pending: number }>`
                SELECT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${requestId}
                ) AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId} AND turn_item_id = ${resultId}
                ) AS pending
              `;
              if (pending[0]?.pending === 1) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                };
              }
            }

            const normalized = yield* normalizeEvents(
              input.guardPendingUserInputCancellations === true
                ? yield* guardUserInputCancellations(input.events)
                : input.events,
            );
            const { storedEvents, outcomes, ownershipThreadIds } = yield* appendProjectedEvents(
              normalized,
              input.commandId,
            );
            yield* effectOutbox.enqueue(input.effects ?? []);
            return { committed: true as const, storedEvents, outcomes, ownershipThreadIds };
          }),
          (result) =>
            result.committed
              ? storedEventPublication(
                  result.storedEvents,
                  result.outcomes,
                  result.ownershipThreadIds,
                  Effect.gen(function* () {
                    if (input.effects !== undefined && input.effects.length > 0) {
                      yield* effectOutbox.notifyAvailable(input.effects.length);
                      const startThreads = input.effects
                        .filter((effect) => effect.request.type === "provider-turn.start")
                        .map((effect) => effect.threadId);
                      if (startThreads.length > 0) {
                        yield* effectOutbox.notifyPendingStartChanged(startThreads);
                      }
                    }
                  }),
                )
              : EMPTY_PUBLICATION,
        );
      },
    );

    const writeIfProviderThreadOwnerEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadOwner",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadOwner"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.providerThreadId,
        "orchestration_v2.run_id": input.runId,
        "orchestration_v2.active_attempt_id": input.activeAttemptId,
        "orchestration_v2.expected_last_run_ordinal": input.expectedLastRunOrdinal,
      });

      return yield* commitThenPublish(
        projectedThreadIds(input.events),
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly active_attempt_id: string | null;
            readonly last_run_ordinal: number | null;
          }>`
            SELECT
              json_extract(r.payload_json, '$.activeAttemptId') AS active_attempt_id,
              p.last_run_ordinal
            FROM orchestration_v2_projection_provider_threads p
            JOIN orchestration_v2_projection_runs r
              ON r.run_id = ${input.runId}
             AND r.thread_id = p.thread_id
            WHERE p.provider_thread_id = ${input.providerThreadId}
            LIMIT 1
          `;
          const current = rows[0];
          if (
            current === undefined ||
            current.active_attempt_id !== input.activeAttemptId ||
            current.last_run_ordinal !== input.expectedLastRunOrdinal
          ) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(
            input.guardPendingUserInputCancellations === true
              ? yield* guardUserInputCancellations(input.events)
              : input.events,
          );
          const { storedEvents, outcomes, ownershipThreadIds } = yield* appendProjectedEvents(
            normalized,
            input.commandId,
          );
          return { committed: true as const, storedEvents, outcomes, ownershipThreadIds };
        }),
        (result) =>
          result.committed
            ? storedEventPublication(
                result.storedEvents,
                result.outcomes,
                result.ownershipThreadIds,
              )
            : EMPTY_PUBLICATION,
      );
    });

    // Appends the events only if the stored payload still matches, in one transaction.
    const writeIfStoredPayloadMatches = <E>(
      readStoredPayload: Effect.Effect<ReadonlyArray<{ readonly payload_json: string }>, E>,
      expectedJson: string,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) =>
      commitThenPublish(
        projectedThreadIds(events),
        Effect.gen(function* () {
          const rows = yield* readStoredPayload;
          if (rows[0]?.payload_json !== expectedJson) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(events);
          const { storedEvents, outcomes, ownershipThreadIds } =
            yield* appendProjectedEvents(normalized);
          return { committed: true as const, storedEvents, outcomes, ownershipThreadIds };
        }),
        (result) =>
          result.committed
            ? storedEventPublication(
                result.storedEvents,
                result.outcomes,
                result.ownershipThreadIds,
              )
            : EMPTY_PUBLICATION,
      );

    const writeIfProviderThreadUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeProviderThreadPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const writeIfTurnItemUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfTurnItemUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfTurnItemUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.turn_item_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeTurnItemPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const writeIfSubagentUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfSubagentUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfSubagentUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.subagent_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeSubagentPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_subagents
          WHERE subagent_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const existingCommandResult =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (commandId: CommandId) {
        const existing = yield* commandReceipts.getByCommandId(commandId);
        if (Option.isNone(existing)) {
          return yield* Effect.die(
            new Error(`Command receipt ${commandId} disappeared during its transaction.`),
          );
        }
        const storedEvents = yield* eventStore.readByCommandId({ commandId }).pipe(
          Stream.runCollect,
          Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
        );
        return { receipt: existing.value, storedEvents };
      });

    const commitCommandEffect = Effect.fn("orchestrationV2.EventSink.commitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
    ) {
      const result = yield* commitThenPublish(
        [input.threadId, ...projectedThreadIds(input.events)],
        Effect.gen(function* () {
          const reserved = yield* commandReceipts.insertIfAbsent({
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          });
          if (!reserved) {
            const existing = yield* existingCommandResult(input.commandId);
            return { ...existing, committed: false as const, cancelledEffectIds: [] };
          }

          // Planning does not lock the source. Once deletion commits, maintenance
          // can remove its checkpoints, so a new fork must not revive that history.
          if (input.commandType === "thread.fork") {
            for (const event of input.events) {
              if (event.type !== "thread.created" || event.payload.forkedFrom?.type !== "run")
                continue;
              const sourceId = event.payload.forkedFrom.threadId;
              const source = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${sourceId} AND deleted_at IS NULL
              `;
              if (source.length === 0) {
                const receipt: CommandReceiptStore.CommandReceiptV2 = {
                  commandId: input.commandId,
                  threadId: input.threadId,
                  commandType: input.commandType,
                  acceptedAt: input.acceptedAt,
                  resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
                  status: "rejected",
                  error: "Cannot fork a missing or deleted thread.",
                };
                yield* commandReceipts.upsert(receipt);
                return {
                  receipt,
                  storedEvents: [],
                  committed: false as const,
                  cancelledEffectIds: [],
                };
              }
            }
          }

          const runId = input.updateDelegatedCompletionOnlyRunId;
          const normalized = yield* normalizeEvents(
            runId === undefined
              ? input.events
              : yield* updateDelegatedCompletionOnly(input.events, (id) => id === runId),
          );
          const { storedEvents, outcomes, ownershipThreadIds } = yield* appendProjectedEvents(
            normalized,
            input.commandId,
          );
          // A Stop that changes nothing can still queue the stop of its delegated tasks.
          const sequence =
            storedEvents.at(-1)?.sequence ??
            (input.effects.length === 0
              ? undefined
              : yield* eventStore.latestSequence({ threadId: input.threadId }));
          if (sequence === undefined) {
            return yield* Effect.die(
              new Error(`Command ${input.commandId} produced no orchestration events.`),
            );
          }
          yield* effectOutbox.enqueue(input.effects);
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: sequence,
            status: "accepted",
            error: null,
          };
          yield* commandReceipts.upsert(receipt);
          const cancelledEffectIds =
            input.cancelUnsettledEffects === undefined
              ? []
              : yield* effectOutbox.cancelUnsettled({
                  threadId: input.threadId,
                  ...input.cancelUnsettledEffects,
                });
          return {
            receipt,
            storedEvents,
            outcomes,
            ownershipThreadIds,
            committed: true as const,
            cancelledEffectIds,
          };
        }),
        (result) => {
          const notifyOutbox = Effect.gen(function* () {
            yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
            const pendingStartThreads: ThreadId[] = [];
            if (result.committed) {
              for (const effect of input.effects) {
                if (effect.request.type === "provider-turn.start") {
                  pendingStartThreads.push(effect.threadId);
                }
              }
              if (
                result.cancelledEffectIds.length > 0 &&
                input.cancelUnsettledEffects?.effectTypes.includes("provider-turn.start") === true
              ) {
                pendingStartThreads.push(input.threadId);
              }
              if (pendingStartThreads.length > 0) {
                yield* effectOutbox.notifyPendingStartChanged(pendingStartThreads);
              }
            }
            if (result.committed && input.effects.length > 0) {
              yield* effectOutbox.notifyAvailable(input.effects.length);
            }
          });
          return result.committed
            ? storedEventPublication(
                result.storedEvents,
                result.outcomes,
                result.ownershipThreadIds,
                notifyOutbox,
              )
            : { orchestration: notifyOutbox };
        },
      );
      return {
        receipt: result.receipt,
        storedEvents: result.storedEvents,
        committed: result.committed,
        cancelledEffectCount: result.cancelledEffectIds.length,
      };
    });

    const commitRejectedCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedCommand"]>[0]) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const sequence = yield* eventStore.latestSequence({ threadId: input.threadId });
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: sequence,
            status: "rejected",
            error: input.error,
          };
          const inserted = yield* commandReceipts.insertIfAbsent(receipt);
          if (inserted) {
            return receipt;
          }
          const existing = yield* commandReceipts.getByCommandId(input.commandId);
          return Option.getOrElse(existing, () => receipt);
        }),
      );
    });

    const existingProjectReceipt = (commandId: CommandId) =>
      commandReceipts.getProjectByCommandId(commandId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(`Command ${commandId} was already used by a thread command.` as const),
            onSome: Effect.succeed,
          }),
        ),
      );

    const commitProjectCommandEffect = Effect.fn("orchestrationV2.EventSink.commitProjectCommand")(
      function* (input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0]) {
        const result = yield* commitThenPublish(
          [],
          Effect.gen(function* () {
            const reserved: CommandReceiptStore.ProjectCommandReceiptV2 = {
              commandId: input.commandId,
              projectId: input.projectId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: 0,
              status: "accepted",
              error: null,
            };
            if (!(yield* commandReceipts.insertIfAbsent(reserved))) {
              return { receipt: yield* existingProjectReceipt(input.commandId), event: undefined };
            }
            const event = yield* eventStore.appendProjectEvent(input.event);
            yield* projectStore.apply(event);
            const receipt = { ...reserved, resultSequence: event.sequence };
            yield* commandReceipts.upsert(receipt);
            return { receipt, event };
          }),
          (result) =>
            result.event === undefined
              ? EMPTY_PUBLICATION
              : {
                  orchestration: eventStore.publishCommitted([result.event]),
                },
        );
        return { receipt: result.receipt, committed: result.event !== undefined };
      },
    );

    const commitRejectedProjectCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedProjectCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedProjectCommand"]>[0]) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const receipt: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: yield* eventStore.latestApplicationSequence,
            status: "rejected",
            error: input.error,
          };
          return (yield* commandReceipts.insertIfAbsent(receipt))
            ? receipt
            : yield* existingProjectReceipt(input.commandId);
        }),
      );
    });

    const catchUp = (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly threadId?: ThreadId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
    }): Stream.Stream<OrchestrationV2StoredEvent, unknown> => {
      const pageSize = 256;
      const loop = (afterSequence: number): Stream.Stream<OrchestrationV2StoredEvent, unknown> =>
        Stream.unwrap(
          eventStore
            .read({
              afterSequence,
              throughSequence: input.throughSequence,
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              ...(input.eventType === undefined ? {} : { eventType: input.eventType }),
              limit: pageSize,
            })
            .pipe(
              Stream.runCollect,
              Effect.map((chunk) => Array.from(chunk)),
              Effect.map((events) => {
                if (events.length === 0) {
                  return Stream.empty;
                }
                const current = Stream.fromIterable(events);
                const last = events.at(-1)?.sequence ?? input.throughSequence;
                return events.length < pageSize || last >= input.throughSequence
                  ? current
                  : Stream.concat(current, loop(last));
              }),
            ),
        );
      return loop(input.afterSequence);
    };

    const stream = (input?: Parameters<EventSinkV2Shape["stream"]>[0]) => {
      const afterSequence = input?.afterSequence ?? 0;
      const matches = (stored: OrchestrationV2StoredEvent) =>
        (input?.threadId === undefined || stored.event.threadId === input.threadId) &&
        (input?.eventType === undefined || stored.event.type === input.eventType);
      const replay = (throughSequence: number) =>
        catchUp({
          afterSequence,
          throughSequence,
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
        }).pipe(Stream.filter(matches));
      return Stream.unwrap(
        Effect.gen(function* () {
          let pubsub = liveEvents;
          if (input?.eventType !== undefined) {
            const existing = liveEventsByType.get(input.eventType);
            if (existing !== undefined) {
              pubsub = existing;
            } else {
              const created = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
              pubsub = liveEventsByType.get(input.eventType) ?? created;
              liveEventsByType.set(input.eventType, pubsub);
            }
          }
          if (input?.bounded === true) {
            return replayAndBufferProjectedLiveEvents({
              subscribe: PubSub.subscribe(pubsub),
              latestSequence: eventStore.latestSequence(),
              afterSequence,
              filter: matches,
              replay,
              project: projectStoredEventForWire,
            });
          }
          const subscription = yield* PubSub.subscribe(pubsub);
          const highWater = yield* eventStore.latestSequence();
          const live = Stream.fromSubscription(subscription).pipe(
            Stream.filter((stored) => stored.sequence > Math.max(highWater, afterSequence)),
            Stream.filter(matches),
          );
          return Stream.concat(replay(highWater), live);
        }),
      );
    };

    // Waits only for queued provider snapshots of `threadIds`, the threads this write touches.
    const commitThenPublish = <A, E, R>(
      threadIds: ReadonlyArray<ThreadId>,
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => CommitPublication,
    ) =>
      Effect.flatMap(Effect.andThen(requireOwnedTransaction, CurrentProviderBatch), (batch) =>
        batch === undefined
          ? coordinator.barrier(
              commitThenPublishNow(transaction, (committed) => publishCommit([publish(committed)])),
              threadIds,
            )
          : transaction.pipe(
              Effect.tap((committed) =>
                Effect.sync(() => {
                  batch.publish.push(publish(committed));
                }),
              ),
            ),
      );

    const withProviderBatch: EventSinkV2Shape["withProviderBatch"] = Effect.fn(
      "orchestrationV2.EventSink.providerBatch",
    )(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      yield* requireOwnedTransaction;
      if ((yield* CurrentProviderBatch) !== undefined) return yield* effect;
      const batch: ProviderBatchPublication = {
        publish: [],
        eventCount: 0,
        projection: { nodeReads: new Map(), threadTouches: new Map() },
        projectedSequence: undefined,
      };
      let started = false;
      const result = yield* commitThenPublishNow(
        Effect.sync(() => {
          started = true;
        }).pipe(
          Effect.andThen(
            inOwnedTransaction(effect).pipe(
              Effect.provideService(CurrentProviderBatch, batch),
              Effect.provideService(ProjectionStore.ProviderBatchProjectionState, batch.projection),
              Effect.tap(() =>
                ProjectionStore.writeThreadTouches(sql, batch.projection.threadTouches).pipe(
                  Effect.andThen(
                    batch.projectedSequence === undefined
                      ? Effect.void
                      : recordProjectedSequence(batch.projectedSequence),
                  ),
                ),
              ),
            ),
          ),
        ),
        () => publishCommit(batch.publish),
      ).pipe(
        // Normalization mutates run-local state, so only retry before its transaction body starts.
        Effect.retry({
          while: (cause) =>
            !started && SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError",
          times: 2,
        }),
        Effect.mapError((cause) =>
          SqlError.isSqlError(cause)
            ? new EventSinkWriteError({ eventCount: batch.eventCount, cause })
            : cause,
        ),
      );
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": batch.eventCount,
        "orchestration_v2.batch_writes": batch.publish.length,
      });
      return result;
    });

    const coordinator = yield* ProviderCommitBatch.make(
      (work) =>
        withProviderBatch(work).pipe(
          Effect.mapError((cause) =>
            ProviderCommitBatch.isCommitBatchError(cause)
              ? cause
              : new ProviderCommitBatch.CommitBatchError({ cause }),
          ),
        ),
      yield* ProviderCommitBatch.enabled,
      // Each snapshot owns a savepoint and its deferred publications within the shared commit.
      Effect.fnUntraced(function* (
        work: Effect.Effect<void, ProviderCommitBatch.CommitBatchError>,
      ) {
        const batch = yield* CurrentProviderBatch;
        const publicationCount = batch?.publish.length ?? 0;
        const eventCount = batch?.eventCount ?? 0;
        const projectedSequence = batch?.projectedSequence;
        const threadTouches = new Map(batch?.projection.threadTouches);
        return yield* sql.withTransaction(inOwnedTransaction(work)).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (batch !== undefined) {
                batch.publish.length = publicationCount;
                batch.eventCount = eventCount;
                batch.projectedSequence = projectedSequence;
                batch.projection.nodeReads.clear();
                batch.projection.threadTouches.clear();
                for (const [threadId, updatedAt] of threadTouches)
                  batch.projection.threadTouches.set(threadId, updatedAt);
              }
            }),
          ),
          Effect.mapError((cause) =>
            ProviderCommitBatch.isCommitBatchError(cause)
              ? cause
              : new ProviderCommitBatch.CommitBatchError({ cause }),
          ),
        );
      }),
      threadViewers.isViewed,
    );

    return EventSinkV2.of({
      consumeProviderEvents: coordinator.consume,
      withProviderBatch,
      write: (input) =>
        writeEffect({ ...input, effects: [] }).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeWithEffects: (input) =>
        writeEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfRunCurrent: (input) =>
        writeIfRunCurrentEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadOwner: (input) =>
        writeIfProviderThreadOwnerEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadUnchanged: (input) =>
        writeIfProviderThreadUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfTurnItemUnchanged: (input) =>
        writeIfTurnItemUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfSubagentUnchanged: (input) =>
        writeIfSubagentUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      commitCommand: (input) =>
        commitCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause,
              }),
          ),
        ),
      commitRejectedCommand: (input) =>
        commitRejectedCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause,
              }),
          ),
        ),
      commitProjectCommand: (input) =>
        commitProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 1, cause }),
          ),
        ),
      commitRejectedProjectCommand: (input) =>
        commitRejectedProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 0, cause }),
          ),
        ),
      stream: (input) =>
        stream(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                ...(input?.afterSequence === undefined
                  ? {}
                  : { afterSequence: input.afterSequence }),
                cause,
              }),
          ),
        ),
      latestSequence: (input) =>
        eventStore.latestSequence(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                cause,
              }),
          ),
        ),
      readByCommandId: (input) =>
        eventStore.readByCommandId(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                cause,
              }),
          ),
        ),
      openTasksInvalidationReader,
      notifyTasksInvalidated,
      writeProviderLiveness: (input) =>
        commitThenPublish(
          [input.threadId],
          projectionStore.setProviderLiveness(input),
          (written) =>
            written
              ? livenessPublication(input.threadId, input.providerThreadId)
              : EMPTY_PUBLICATION,
        ).pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      clearProviderLiveness: (input) =>
        commitThenPublish(
          [input.threadId],
          projectionStore.clearProviderLiveness(input),
          (written) =>
            written
              ? livenessPublication(input.threadId, input.providerThreadId)
              : EMPTY_PUBLICATION,
        ).pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
    } satisfies EventSinkV2Shape);
  }),
);

/** Share the worker's outbox instance: enqueue wakeups are in-memory. */
export const layerFromStores = layerBase;

export const layer: Layer.Layer<
  EventSinkV2,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = layerBase.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      ProjectStore.layer,
      TurnItemPositionStore.layer,
      ThreadViewers.layer,
    ),
  ),
);
