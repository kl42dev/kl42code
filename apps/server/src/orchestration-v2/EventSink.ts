import {
  CommandId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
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
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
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
  readonly publish: Array<Effect.Effect<void>>;
  readonly projection: ProjectionStore.ProviderBatchProjection;
  readonly stagedTasksSemanticKeys: Map<string, string>;
  /** The projection high-water mark, recorded once before the batch commits. */
  projectedSequence: number | undefined;
  eventCount: number;
}

export type TasksSemanticKeyEntry = readonly [recordKey: string, fingerprint: string];

export interface TasksInvalidationReaderRegistration {
  readonly stream: Stream.Stream<ThreadId>;
  readonly setWatchedChildren: (childThreadIds: ReadonlyArray<ThreadId>) => Effect.Effect<void>;
  readonly seedSemanticKeys: (entries: ReadonlyArray<TasksSemanticKeyEntry>) => Effect.Effect<void>;
}

function isPersistentDynamicToolInput(input: unknown): boolean {
  return (
    Predicate.isObject(input) &&
    (Reflect.get(input, "persistent") === true || Reflect.get(input, "monitor") === true)
  );
}

export function tasksRunSemanticKey(
  threadId: ThreadId,
  p: OrchestrationV2Run,
): TasksSemanticKeyEntry {
  return [
    `run:${threadId}:${p.id}`,
    JSON.stringify([
      p.status,
      p.queuePosition ?? null,
      p.queueHeld ?? false,
      p.activeAttemptId,
      p.providerThreadId,
      p.startedAt !== null,
      p.restartContinuationOfRunId ?? null,
      p.delegatedTaskId ?? null,
      p.delegatedCompletion?.disposition ?? null,
      p.delegatedCompletion?.nextGeneration ?? null,
      p.delegatedCompletion?.delivery?.messageId ?? null,
    ]),
  ];
}

export function tasksRunAttemptSemanticKey(
  threadId: ThreadId,
  p: OrchestrationV2RunAttempt,
): TasksSemanticKeyEntry {
  return [
    `attempt:${threadId}:${p.id}`,
    JSON.stringify([
      p.status,
      p.reason,
      p.providerThreadId,
      p.providerTurnId,
      p.nativeThreadId ?? null,
    ]),
  ];
}

export function tasksTurnItemSemanticKey(
  threadId: ThreadId,
  p: OrchestrationV2TurnItem,
): TasksSemanticKeyEntry | null {
  if (
    p.type === "assistant_message" ||
    p.type === "reasoning" ||
    p.type === "user_message" ||
    p.type === "error" ||
    p.type === "notification" ||
    p.type === "run_interrupt_result"
  ) {
    return null;
  }
  if (p.type === "run_interrupt_request") {
    return [
      `item:${threadId}:${p.id}`,
      JSON.stringify([p.status, p.unresponsiveAt ?? null, p.runId]),
    ];
  }
  return [
    `item:${threadId}:${p.id}`,
    JSON.stringify([
      p.type,
      p.status,
      p.title ?? null,
      p.runId,
      p.providerThreadId,
      p.providerTurnId,
      p.startedAt ?? null,
      p.nativeItemRef?.nativeId ?? null,
      p.nativeItemRef?.strength ?? null,
      "subagentId" in p ? (p.subagentId ?? null) : null,
      "origin" in p ? (p.origin ?? null) : null,
      "monitor" in p ? (p.monitor ?? false) : false,
      "toolName" in p ? (p.toolName ?? null) : null,
      p.type === "dynamic_tool" ? isPersistentDynamicToolInput(p.input) : false,
    ]),
  ];
}

export function tasksRuntimeRequestSemanticKey(
  threadId: ThreadId,
  p: OrchestrationV2RuntimeRequest,
): TasksSemanticKeyEntry {
  return [
    `request:${threadId}:${p.id}`,
    JSON.stringify([p.status, p.kind, p.nodeId, p.providerTurnId]),
  ];
}

export function tasksProviderThreadSemanticKey(
  threadId: ThreadId,
  p: OrchestrationV2ProviderThread,
): TasksSemanticKeyEntry {
  const roster = (p.pendingBackgroundTasks ?? []).map((task) => [
    task.taskId,
    task.kind,
    task.awaited ?? false,
    task.itemId ?? null,
    task.runId ?? null,
    task.nativeItemId ?? null,
    task.description ?? null,
    task.command ?? null,
  ]);
  return [
    `pt:${threadId}:${p.id}`,
    JSON.stringify([
      p.status,
      p.providerSessionId,
      p.ownerNodeId,
      p.appThreadId,
      p.nativeThreadRef?.nativeId ?? null,
      roster,
    ]),
  ];
}

export function tasksProviderTurnSemanticKey(
  threadId: ThreadId,
  p: OrchestrationV2ProviderTurn,
): TasksSemanticKeyEntry {
  return [
    `pturn:${threadId}:${p.id}`,
    JSON.stringify([
      p.status,
      p.runAttemptId,
      p.providerThreadId,
      p.nativeTurnRef?.nativeId ?? null,
    ]),
  ];
}

export function tasksSubagentSemanticKey(
  threadId: ThreadId,
  p: OrchestrationV2Subagent,
): TasksSemanticKeyEntry {
  const activePhase = p.workflow?.phases.at(-1)?.title ?? null;
  return [
    `sub:${threadId}:${p.id}`,
    JSON.stringify([
      p.status,
      p.title ?? null,
      p.origin,
      p.runId,
      p.providerThreadId,
      p.childThreadId,
      p.startedAt ?? null,
      p.nativeTaskRef?.nativeId ?? null,
      p.workflow?.name ?? null,
      activePhase,
      p.remoteChild?.environmentId ?? null,
      p.remoteChild?.threadId ?? null,
      p.remoteChild?.runId ?? null,
      p.remoteChild?.stoppedThere ?? null,
      p.remoteChild?.stopCount ?? null,
      p.completionDelivery?.state ?? null,
      p.completionDelivery?.observedByRunId ?? null,
    ]),
  ];
}

function computeTasksSemanticUpdate(event: OrchestrationV2DomainEvent): {
  readonly relevant: boolean;
  readonly transition?: TasksSemanticKeyEntry;
} {
  switch (event.type) {
    case "run.created":
    case "run.updated":
      return { relevant: true, transition: tasksRunSemanticKey(event.threadId, event.payload) };
    case "run-attempt.updated":
      return {
        relevant: true,
        transition: tasksRunAttemptSemanticKey(event.threadId, event.payload),
      };
    case "turn-item.updated": {
      const transition = tasksTurnItemSemanticKey(event.threadId, event.payload);
      return transition === null ? { relevant: false } : { relevant: true, transition };
    }
    case "runtime-request.updated":
      return {
        relevant: true,
        transition: tasksRuntimeRequestSemanticKey(event.threadId, event.payload),
      };
    case "provider-thread.updated":
      return {
        relevant: true,
        transition: tasksProviderThreadSemanticKey(event.threadId, event.payload),
      };
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
      return { relevant: true };
    case "provider-turn.updated":
      return {
        relevant: true,
        transition: tasksProviderTurnSemanticKey(event.threadId, event.payload),
      };
    case "subagent.updated":
      return {
        relevant: true,
        transition: tasksSubagentSemanticKey(event.threadId, event.payload),
      };
    case "message.updated":
      return { relevant: event.payload.role === "user" };
    case "thread.pull-request-synced":
    case "thread.pull-request-link-updated":
    case "thread.deleted":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.provider-switched":
      return { relevant: true };
    default:
      return { relevant: false };
  }
}

interface PreparedTasksInvalidations {
  readonly affectedThreads: ReadonlyArray<ThreadId>;
  readonly keyTransitions: ReadonlyArray<TasksSemanticKeyEntry>;
  readonly newChildLinks: ReadonlyArray<
    readonly [childThreadId: ThreadId, parentThreadId: ThreadId]
  >;
}

const EMPTY_PREPARED_TASKS_INVALIDATIONS: PreparedTasksInvalidations = {
  affectedThreads: [],
  keyTransitions: [],
  newChildLinks: [],
};
const CurrentProviderBatch = Context.Reference<ProviderBatchPublication | undefined>(
  "t3/orchestration-v2/EventSink/CurrentProviderBatch",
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
  /** Post-commit semantic Tasks invalidations (excluding text/reasoning/usage/visit/progress churn). */
  readonly tasksInvalidations: Stream.Stream<ThreadId>;
  /** Scoped Tasks/child-status reader registration so writer work and parent lookups stay opt-in. */
  readonly openTasksInvalidationReader: (input: {
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly trackChildren?: boolean;
  }) => Effect.Effect<TasksInvalidationReaderRegistration, never, Scope.Scope>;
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
    const tasksInvalidationPubSub = yield* PubSub.unbounded<ThreadId>();
    // Compact semantic fingerprints prevent non-Tasks churn (progress text, usage, timestamps) from dirtying readers.
    // Kept opt-in (active only while readers exist) and applied strictly post-commit.
    const tasksSemanticKeys = new Map<string, string>();
    const MAX_TASKS_SEMANTIC_KEYS = 4096;
    const setTasksSemanticKey = (recordKey: string, fingerprint: string): void => {
      if (tasksSemanticKeys.size >= MAX_TASKS_SEMANTIC_KEYS && !tasksSemanticKeys.has(recordKey)) {
        const oldest = tasksSemanticKeys.keys().next().value;
        if (oldest !== undefined) tasksSemanticKeys.delete(oldest);
      }
      tasksSemanticKeys.set(recordKey, fingerprint);
    };

    interface TasksReaderEntry {
      readonly directThreads: ReadonlySet<ThreadId>;
      readonly trackChildren: boolean;
      childrenIndexed: boolean;
      watchedChildren: Set<ThreadId>;
    }
    const tasksReaders = new Set<TasksReaderEntry>();
    let genericTasksReaderCount = 0;
    let unindexedParentReaderCount = 0;
    const directThreadReaderCounts = new Map<ThreadId, number>();
    const childToParentReaderCounts = new Map<ThreadId, Map<ThreadId, number>>();
    const dynamicChildToParents = new Map<ThreadId, Set<ThreadId>>();

    const hasAnyTasksReader = () => genericTasksReaderCount > 0 || tasksReaders.size > 0;
    const isThreadDirectlyWatched = (threadId: ThreadId) =>
      genericTasksReaderCount > 0 || (directThreadReaderCounts.get(threadId) ?? 0) > 0;
    const isChildIndexed = (childId: ThreadId) =>
      (childToParentReaderCounts.get(childId)?.size ?? 0) > 0 ||
      (dynamicChildToParents.get(childId)?.size ?? 0) > 0;
    const isThreadRelevantToAnyReader = (threadId: ThreadId) =>
      isThreadDirectlyWatched(threadId) ||
      unindexedParentReaderCount > 0 ||
      isChildIndexed(threadId);

    const addChildParentEdge = (childId: ThreadId, parentId: ThreadId) => {
      let parents = childToParentReaderCounts.get(childId);
      if (parents === undefined) {
        parents = new Map();
        childToParentReaderCounts.set(childId, parents);
      }
      parents.set(parentId, (parents.get(parentId) ?? 0) + 1);
    };
    const removeChildParentEdge = (childId: ThreadId, parentId: ThreadId) => {
      const parents = childToParentReaderCounts.get(childId);
      if (parents === undefined) return;
      const next = (parents.get(parentId) ?? 0) - 1;
      if (next <= 0) parents.delete(parentId);
      else parents.set(parentId, next);
      if (parents.size === 0) childToParentReaderCounts.delete(childId);
    };
    const removeDynamicChildParentEdge = (childId: ThreadId, parentId: ThreadId) => {
      const parents = dynamicChildToParents.get(childId);
      if (parents === undefined) return;
      parents.delete(parentId);
      if (parents.size === 0) dynamicChildToParents.delete(childId);
    };
    const cleanupCachesIfIdle = () => {
      if (!hasAnyTasksReader()) {
        tasksSemanticKeys.clear();
        dynamicChildToParents.clear();
      }
    };

    const openTasksInvalidationReader: EventSinkV2Shape["openTasksInvalidationReader"] =
      Effect.fnUntraced(function* (input) {
        const directThreads = new Set<ThreadId>(input.threadIds);
        const trackChildren = input.trackChildren === true;
        const entry: TasksReaderEntry = {
          directThreads,
          trackChildren,
          childrenIndexed: !trackChildren,
          watchedChildren: new Set(),
        };
        const subscription = yield* PubSub.subscribe(tasksInvalidationPubSub);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            tasksReaders.add(entry);
            for (const tid of directThreads) {
              directThreadReaderCounts.set(tid, (directThreadReaderCounts.get(tid) ?? 0) + 1);
            }
            if (trackChildren) unindexedParentReaderCount += 1;
          }),
          () =>
            Effect.sync(() => {
              tasksReaders.delete(entry);
              for (const tid of directThreads) {
                const next = (directThreadReaderCounts.get(tid) ?? 0) - 1;
                if (next <= 0) directThreadReaderCounts.delete(tid);
                else directThreadReaderCounts.set(tid, next);
              }
              if (trackChildren && !entry.childrenIndexed) {
                unindexedParentReaderCount = Math.max(0, unindexedParentReaderCount - 1);
              }
              for (const childId of entry.watchedChildren) {
                for (const parentId of directThreads) {
                  removeChildParentEdge(childId, parentId);
                  removeDynamicChildParentEdge(childId, parentId);
                }
              }
              entry.watchedChildren.clear();
              cleanupCachesIfIdle();
            }),
        );

        const setWatchedChildren = (childThreadIds: ReadonlyArray<ThreadId>) =>
          Effect.sync(() => {
            if (!tasksReaders.has(entry) || !trackChildren) return;
            const nextChildren = new Set<ThreadId>(childThreadIds);
            for (const prevChild of entry.watchedChildren) {
              if (!nextChildren.has(prevChild)) {
                for (const parentId of directThreads) {
                  removeChildParentEdge(prevChild, parentId);
                  removeDynamicChildParentEdge(prevChild, parentId);
                }
              }
            }
            for (const nextChild of nextChildren) {
              if (!entry.watchedChildren.has(nextChild)) {
                for (const parentId of directThreads) {
                  addChildParentEdge(nextChild, parentId);
                }
              }
            }
            entry.watchedChildren = nextChildren;
            if (!entry.childrenIndexed) {
              entry.childrenIndexed = true;
              unindexedParentReaderCount = Math.max(0, unindexedParentReaderCount - 1);
            }
          });

        const seedSemanticKeys = (entries: ReadonlyArray<TasksSemanticKeyEntry>) =>
          Effect.sync(() => {
            if (!tasksReaders.has(entry)) return;
            for (const [recordKey, fingerprint] of entries) {
              if (!tasksSemanticKeys.has(recordKey)) {
                setTasksSemanticKey(recordKey, fingerprint);
              }
            }
          });

        return {
          stream: Stream.fromSubscription(subscription),
          setWatchedChildren,
          seedSemanticKeys,
        } satisfies TasksInvalidationReaderRegistration;
      });

    const tasksInvalidationsStream: Stream.Stream<ThreadId> = Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(tasksInvalidationPubSub);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            genericTasksReaderCount += 1;
          }),
          () =>
            Effect.sync(() => {
              genericTasksReaderCount = Math.max(0, genericTasksReaderCount - 1);
              cleanupCachesIfIdle();
            }),
        );
        return Stream.fromSubscription(subscription);
      }),
    );

    const publishTasksInvalidated = (threadIds: ReadonlyArray<ThreadId>) =>
      threadIds.length === 0
        ? Effect.void
        : Effect.forEach(
            threadIds,
            (threadId) => PubSub.publish(tasksInvalidationPubSub, threadId),
            { discard: true },
          );
    const applyAndPublishTasksInvalidations = (prepared: PreparedTasksInvalidations) =>
      Effect.sync(() => {
        if (!hasAnyTasksReader()) return;
        for (const [recordKey, fingerprint] of prepared.keyTransitions) {
          setTasksSemanticKey(recordKey, fingerprint);
        }
        for (const [childId, parentId] of prepared.newChildLinks) {
          if ((directThreadReaderCounts.get(parentId) ?? 0) > 0) {
            let parents = dynamicChildToParents.get(childId);
            if (parents === undefined) {
              parents = new Set();
              dynamicChildToParents.set(childId, parents);
            }
            parents.add(parentId);
          }
        }
      }).pipe(Effect.andThen(publishTasksInvalidated(prepared.affectedThreads)));

    const expandTasksInvalidatedThreads = Effect.fnUntraced(function* (
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      if (!hasAnyTasksReader() || threadIds.length === 0) return [] as ReadonlyArray<ThreadId>;
      const expanded = new Set<ThreadId>();
      const needsSqlParentLookup = genericTasksReaderCount > 0 || unindexedParentReaderCount > 0;
      for (const threadId of new Set(threadIds)) {
        if (isThreadDirectlyWatched(threadId)) expanded.add(threadId);
        const indexedParents = childToParentReaderCounts.get(threadId);
        if (indexedParents !== undefined) {
          for (const parentId of indexedParents.keys()) expanded.add(parentId);
        }
        const dynamicParents = dynamicChildToParents.get(threadId);
        if (dynamicParents !== undefined) {
          for (const parentId of dynamicParents) {
            if ((directThreadReaderCounts.get(parentId) ?? 0) > 0) expanded.add(parentId);
          }
        }
        if (needsSqlParentLookup) {
          const parents = yield* Effect.suspend(() =>
            projectionStore.getParentThreadIdsForChild(threadId),
          ).pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<ThreadId>)));
          for (const parentId of parents) {
            if (genericTasksReaderCount > 0 || (directThreadReaderCounts.get(parentId) ?? 0) > 0) {
              expanded.add(parentId);
            }
          }
        }
      }
      return Array.from(expanded);
    });
    const prepareTasksInvalidations = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ): Effect.fn.Return<PreparedTasksInvalidations> {
      if (!hasAnyTasksReader() || events.length === 0) return EMPTY_PREPARED_TASKS_INVALIDATIONS;
      const batch = yield* CurrentProviderBatch;
      const localStaged = new Map<string, string>();
      const keyTransitions: Array<TasksSemanticKeyEntry> = [];
      const newChildLinks: Array<readonly [ThreadId, ThreadId]> = [];
      const affected: ThreadId[] = [];
      for (const stored of events) {
        const event = stored.event;
        const appThreadId =
          event.type === "provider-thread.updated" ? event.payload.appThreadId : null;
        let ownerNodeThreadId: ThreadId | null = null;
        if (event.type === "provider-thread.updated" && event.payload.ownerNodeId !== null) {
          const ownerNodeRows = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id
            FROM orchestration_v2_projection_nodes
            WHERE node_id = ${event.payload.ownerNodeId}
            LIMIT 1
          `.pipe(
            Effect.catchCause(() =>
              Effect.succeed([] as ReadonlyArray<{ readonly thread_id: string }>),
            ),
          );
          const resolved = ownerNodeRows[0]?.thread_id;
          if (resolved !== undefined) {
            ownerNodeThreadId = ThreadId.make(resolved);
          }
        }
        if (
          !isThreadRelevantToAnyReader(event.threadId) &&
          (appThreadId === null || !isThreadRelevantToAnyReader(appThreadId)) &&
          (ownerNodeThreadId === null || !isThreadRelevantToAnyReader(ownerNodeThreadId))
        ) {
          continue;
        }
        const update = computeTasksSemanticUpdate(event);
        if (!update.relevant) continue;
        if (update.transition !== undefined) {
          const [recordKey, fingerprint] = update.transition;
          const previous =
            localStaged.get(recordKey) ??
            batch?.stagedTasksSemanticKeys.get(recordKey) ??
            tasksSemanticKeys.get(recordKey);
          if (previous === fingerprint) continue;
          localStaged.set(recordKey, fingerprint);
          keyTransitions.push(update.transition);
        }
        affected.push(event.threadId);
        if (appThreadId !== null) affected.push(appThreadId);
        if (ownerNodeThreadId !== null) affected.push(ownerNodeThreadId);
        if (event.type === "subagent.updated" && event.payload.childThreadId !== null) {
          newChildLinks.push([event.payload.childThreadId, event.threadId]);
        }
      }
      if (batch !== undefined) {
        for (const [recordKey, fingerprint] of localStaged) {
          batch.stagedTasksSemanticKeys.set(recordKey, fingerprint);
        }
      }
      if (affected.length === 0 && keyTransitions.length === 0 && newChildLinks.length === 0) {
        return EMPTY_PREPARED_TASKS_INVALIDATIONS;
      }
      const affectedThreads = yield* expandTasksInvalidatedThreads(affected);
      return { affectedThreads, keyTransitions, newChildLinks };
    });
    const notifyTasksInvalidated = Effect.fnUntraced(function* (
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      if (threadIds.length === 0) return;
      const expanded = yield* expandTasksInvalidatedThreads(threadIds);
      if (expanded.length === 0) return;
      const batch = yield* CurrentProviderBatch;
      if (batch !== undefined) {
        batch.publish.push(publishTasksInvalidated(expanded));
        return;
      }
      yield* publishTasksInvalidated(expanded);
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
    const publishStoredEvents = (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      outcomes: ReadonlyArray<RunOutcome>,
      tasksInvalidations: PreparedTasksInvalidations,
    ) =>
      runOutcomes
        .record(outcomes)
        .pipe(
          Effect.andThen(eventStore.publishCommitted(events)),
          Effect.andThen(publishLiveEvents(events)),
          Effect.andThen(applyAndPublishTasksInvalidations(tasksInvalidations)),
        );

    // Serialize commit and publish; reordered publication makes clients drop earlier sequences.
    const publishLane = yield* Semaphore.make(1);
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
      const append = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
        eventStore.append({ ...(commandId === undefined ? {} : { commandId }), events });
      const terminal = (event: OrchestrationV2DomainEvent) =>
        event.type === "provider-turn.updated" && isTerminalProviderTurn(event.payload);
      let storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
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
        storedEvents = stored;
      } else {
        storedEvents = yield* append(events);
        yield* Effect.forEach(storedEvents, (stored) => projectionStore.apply(stored.event), {
          concurrency: 1,
          discard: true,
        });
      }
      const sequence = storedEvents.at(-1)?.sequence;
      if (sequence !== undefined) {
        const batch = yield* CurrentProviderBatch;
        if (batch !== undefined) batch.projectedSequence = sequence;
        else yield* recordProjectedSequence(sequence);
      }
      // Read lineage and Tasks parent invalidations here, on the connection this transaction holds; see makeRunOutcomeRecorder.
      return {
        storedEvents,
        outcomes: yield* runOutcomes.prepare(storedEvents),
        tasksAffectedThreads: yield* prepareTasksInvalidations(storedEvents),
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
                tasksAffectedThreads: EMPTY_PREPARED_TASKS_INVALIDATIONS,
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
            tasksAffectedThreads,
          } = yield* appendProjectedEvents(normalized, input.commandId);
          yield* effectOutbox.enqueue(input.effects);
          return { committed, outcomes, tasksAffectedThreads };
        }).pipe(Effect.withTracerEnabled(false)),
        ({ committed, outcomes, tasksAffectedThreads }) =>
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
            yield* publishStoredEvents(committed, outcomes, tasksAffectedThreads);
          }),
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
            const { storedEvents, outcomes, tasksAffectedThreads } = yield* appendProjectedEvents(
              normalized,
              input.commandId,
            );
            yield* effectOutbox.enqueue(input.effects ?? []);
            return { committed: true as const, storedEvents, outcomes, tasksAffectedThreads };
          }),
          (result) =>
            Effect.gen(function* () {
              if (!result.committed) return;
              if (input.effects !== undefined && input.effects.length > 0) {
                yield* effectOutbox.notifyAvailable(input.effects.length);
                const startThreads = input.effects
                  .filter((effect) => effect.request.type === "provider-turn.start")
                  .map((effect) => effect.threadId);
                if (startThreads.length > 0) {
                  yield* effectOutbox.notifyPendingStartChanged(startThreads);
                }
              }
              yield* publishStoredEvents(
                result.storedEvents,
                result.outcomes,
                result.tasksAffectedThreads,
              );
            }),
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
          const { storedEvents, outcomes, tasksAffectedThreads } = yield* appendProjectedEvents(
            normalized,
            input.commandId,
          );
          return { committed: true as const, storedEvents, outcomes, tasksAffectedThreads };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes, result.tasksAffectedThreads)
            : Effect.void,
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
          const { storedEvents, outcomes, tasksAffectedThreads } =
            yield* appendProjectedEvents(normalized);
          return { committed: true as const, storedEvents, outcomes, tasksAffectedThreads };
        }),
        (result) =>
          result.committed
            ? publishStoredEvents(result.storedEvents, result.outcomes, result.tasksAffectedThreads)
            : Effect.void,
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
          const { storedEvents, outcomes, tasksAffectedThreads } = yield* appendProjectedEvents(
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
            tasksAffectedThreads,
            committed: true as const,
            cancelledEffectIds,
          };
        }),
        (result) =>
          Effect.gen(function* () {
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
            if (result.committed) {
              yield* publishStoredEvents(
                result.storedEvents,
                result.outcomes,
                result.tasksAffectedThreads,
              );
            }
          }),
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
            result.event === undefined ? Effect.void : eventStore.publishCommitted([result.event]),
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
      publish: (committed: A) => Effect.Effect<void>,
    ) =>
      Effect.flatMap(CurrentProviderBatch, (batch) =>
        batch === undefined
          ? Effect.flatMap(Effect.serviceOption(sql.transactionService), (existing) =>
              Option.isSome(existing)
                ? commitThenPublishNow(transaction, publish)
                : coordinator.barrier(commitThenPublishNow(transaction, publish), threadIds),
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
      if ((yield* CurrentProviderBatch) !== undefined) return yield* effect;
      const batch: ProviderBatchPublication = {
        publish: [],
        eventCount: 0,
        projection: { nodeReads: new Map(), threadTouches: new Map() },
        stagedTasksSemanticKeys: new Map(),
        projectedSequence: undefined,
      };
      let started = false;
      const result = yield* commitThenPublishNow(
        Effect.sync(() => {
          started = true;
        }).pipe(
          Effect.andThen(
            effect.pipe(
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
        () => Effect.forEach(batch.publish, (publish) => publish, { discard: true }),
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
        const stagedTasksSemanticKeys = new Map(batch?.stagedTasksSemanticKeys);
        return yield* sql.withTransaction(work).pipe(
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
                batch.stagedTasksSemanticKeys.clear();
                for (const [recordKey, fingerprint] of stagedTasksSemanticKeys)
                  batch.stagedTasksSemanticKeys.set(recordKey, fingerprint);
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
      tasksInvalidations: tasksInvalidationsStream,
      openTasksInvalidationReader,
      notifyTasksInvalidated,
      writeProviderLiveness: (input) =>
        commitThenPublish(
          [input.threadId],
          Effect.gen(function* () {
            const changed = yield* projectionStore.setProviderLiveness(input);
            const tasksAffectedThreads = changed
              ? yield* expandTasksInvalidatedThreads([input.threadId])
              : [];
            return { changed, tasksAffectedThreads };
          }),
          ({ tasksAffectedThreads }) => publishTasksInvalidated(tasksAffectedThreads),
        ).pipe(
          Effect.map(({ changed }) => changed),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      clearProviderLiveness: (input) =>
        commitThenPublish(
          [input.threadId],
          Effect.gen(function* () {
            const changed = yield* projectionStore.clearProviderLiveness(input);
            const tasksAffectedThreads = changed
              ? yield* expandTasksInvalidatedThreads([input.threadId])
              : [];
            return { changed, tasksAffectedThreads };
          }),
          ({ tasksAffectedThreads }) => publishTasksInvalidated(tasksAffectedThreads),
        ).pipe(
          Effect.map(({ changed }) => changed),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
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
