import {
  CommandId,
  MessageId,
  type ContextPolicyAttachment,
  type ContextPolicyBinding,
  type ContextPolicyBindingEpoch,
  ContextRescueError,
  EventId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type ProviderSessionId,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  OrchestrationV2StoredEvent,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  NodeId,
  type ProjectId,
  type ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as PiDurableDeliveryStore from "./PiDurableDeliveryStore.ts";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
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

import { planProtectedMailboxSettlement } from "./NotificationMailbox.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ContextRescueStore from "./ContextRescueStore.ts";
import { matchesContextPolicyAttachment } from "./ContextPolicyAttachment.ts";
import {
  contextRescueCancellationId,
  contextRescueMarker,
  contextRescuePhaseBlocksQueue,
  contextRescueToken,
  rescuePromptMatches,
  type ContextRescueRecord,
  type ContextRescueVersionedRecord,
} from "./ContextRescueRecord.ts";
import { addQueueHold, hasLegacyQueueHold, removeQueueHolds } from "./QueueHolds.ts";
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
const isContextRescueError = Schema.is(ContextRescueError);

export interface ProviderHostQueueResume {
  readonly instanceId: ProviderInstanceId;
  readonly holdSequence: number;
}

interface ProviderBatchPublication {
  readonly publish: Array<CommitPublication>;
  threadPolicyOwners?: Set<ThreadId>;
  readonly projection: ProjectionStore.ProviderBatchProjection;
  /** The projection high-water mark, recorded once before the batch commits. */
  projectedSequence: number | undefined;
  eventCount: number;
}
export const InPiDurableUnit = Context.Reference<boolean>(
  "t3/orchestration-v2/EventSink/InPiDurableUnit",
  { defaultValue: () => false },
);

export function runAfterPiDurableCommit(sink: EventSinkV2Shape, work: Effect.Effect<void>) {
  return Effect.flatMap(InPiDurableUnit, (inUnit) =>
    inUnit ? sink.afterPiDurableCommit(work) : work,
  );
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
  readonly markDirtySync: () => void;
  readonly markDirtyAfterCommit: Effect.Effect<void>;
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
        case "thread.note.updated":
        case "thread-link.updated":
        case "thread-link.removed":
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
function clearedContextPolicySessionId(
  event: OrchestrationV2DomainEvent,
): ProviderSessionId | undefined {
  if (event.type === "provider-session.detached") return event.payload.providerSessionId;
  if (
    event.type === "provider-session.attached" ||
    (event.type === "provider-session.updated" &&
      (event.payload.status === "stopped" || event.payload.status === "error"))
  )
    return event.payload.id;
  return undefined;
}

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

export interface ThreadTaskPendingStartCancellation {
  readonly effectId: string;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly reason: string;
  readonly piDurable?: boolean;
  readonly linkedMessageId?: MessageId;
}

export interface ThreadTaskQueueMutation {
  readonly runId: RunId;
  readonly piDurable?: {
    readonly attemptId: RunAttemptId;
    readonly cancelLinked: boolean;
  };
}

export type CommitThreadTaskStopResult<Receipt> =
  | {
      readonly status: "committed";
      readonly receipt: Receipt;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly cancelledEffectIds: ReadonlyArray<string>;
    }
  | {
      readonly status: "thread_deleted";
    }
  | {
      readonly status: "policy_denied";
    }
  | {
      readonly status: "queue_cas_missed";
    }
  | {
      readonly status: "start_cas_missed";
      readonly missedRunId: RunId;
      readonly missedEffectId: string;
    };

class TaskStopRollback extends Schema.TaggedError<TaskStopRollback>()("TaskStopRollback", {
  result: Schema.Union([
    Schema.Struct({ status: Schema.Literal("thread_deleted") }),
    Schema.Struct({ status: Schema.Literal("policy_denied") }),
    Schema.Struct({ status: Schema.Literal("queue_cas_missed") }),
    Schema.Struct({
      status: Schema.Literal("start_cas_missed"),
      missedRunId: RunId,
      missedEffectId: Schema.String,
    }),
  ]),
}) {}

class TaskStopReceiptCallbackError extends Schema.TaggedError<TaskStopReceiptCallbackError>()(
  "TaskStopReceiptCallbackError",
  { error: Schema.Unknown },
) {}

const isTaskStopRollback = Schema.is(TaskStopRollback);
const isTaskStopReceiptCallbackError = Schema.is(TaskStopReceiptCallbackError);

type PendingRescueBindingWrite = {
  readonly providerThreadId: ProviderThreadId;
  readonly kind: "bind" | "finalize";
};
const REMEMBERED_THREAD_POLICY_OWNERS = 4096;

type ThreadPolicyOwner = Pick<
  OrchestrationV2AppThread,
  "projectId" | "contextPolicy" | "contextPolicyRevision"
>;

export interface EventSinkV2Shape {
  /** Undefined uses the turn projection. Null means the owner is unavailable. */
  readonly readThreadContextPolicy: (
    threadId: ThreadId,
  ) => Effect.Effect<ThreadPolicyOwner | null | undefined>;
  readonly holdProviderHostQueue: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, EventSinkV2Error>;
  /** Items that are not provider snapshots, such as a consumer's own control items, never batch. */
  readonly consumeProviderEvents: <A extends { readonly type: string }, E, R, E2, R2>(
    source: Stream.Stream<A, E, R>,
    process: (event: A) => Effect.Effect<void, E2, R2>,
    after: Effect.Effect<boolean, E2, R2>,
    canBatch: Effect.Effect<boolean, never, R2> | ((event: A) => Effect.Effect<boolean, never, R2>),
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

  readonly afterPiDurableCommit: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  readonly commitPiDurableUnit: <E, R>(
    input: PiDurableDeliveryStore.PiDurableUnitCommit,
    work: Effect.Effect<unknown, E, R>,
  ) => Effect.Effect<"committed" | "duplicate" | "conflict", EventSinkV2Error | E, R>;
  readonly getPiDurableProtectedSteer: (
    effectId: string,
  ) => Effect.Effect<
    PiDurableDeliveryStore.PiDurableProtectedSteerState | undefined,
    EventSinkV2Error
  >;
  readonly pendingPiDurableProtectedSteerSlots: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.pendingProtectedSteerSlots>>,
    EventSinkV2Error
  >;
  readonly authorizePiDurableProtectedSteer: (
    ...args: Parameters<typeof PiDurableDeliveryStore.authorizeProtectedSteer>
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly commitPiDurableProtectedSteer: <E, R>(
    owner: Parameters<typeof PiDurableDeliveryStore.checkProtectedSteerProof>[0],
    proof: Parameters<typeof PiDurableDeliveryStore.checkProtectedSteerProof>[1],
    work: (
      state: PiDurableDeliveryStore.PiDurableProtectedSteerState,
      disposition: NonNullable<PiDurableDeliveryStore.PiDurableProtectedSteerState["disposition"]>,
      held: boolean,
      preserveWithdrawal: boolean,
    ) => Effect.Effect<PiDurableDeliveryStore.PiDurableUnitCommit["handoff"], E, R>,
  ) => Effect.Effect<"committed" | "duplicate" | "conflict", EventSinkV2Error | E, R>;
  readonly sealPiDurableUnsentProtectedSteer: <E, R>(
    claim: PiDurableDeliveryStore.PiDurableClaim,
    work: (
      state: PiDurableDeliveryStore.PiDurableProtectedSteerState,
      proof: Extract<
        NonNullable<PiDurableDeliveryStore.PiDurableUnitCommit["proof"]>,
        { kind: "steer-seal" }
      >,
      held: boolean,
    ) => Effect.Effect<NonNullable<PiDurableDeliveryStore.PiDurableUnitCommit["handoff"]>, E, R>,
  ) => Effect.Effect<"committed" | "conflict", EventSinkV2Error | E, R>;
  readonly releasePiDurableDelivery: (
    input: Parameters<typeof PiDurableDeliveryStore.releaseDelivery>[0],
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly piDurableQueueRechecks: Stream.Stream<ThreadId>;
  readonly pendingPiDurableQueueRechecks: (
    threadId?: ThreadId,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly revision: number }>,
    EventSinkV2Error
  >;
  readonly consumePiDurableQueueRecheck: (
    input: Parameters<typeof PiDurableDeliveryStore.consumeQueueRecheck>[0],
  ) => Effect.Effect<void, EventSinkV2Error>;
  readonly getPiDurableCursor: (
    ...args: Parameters<typeof PiDurableDeliveryStore.getCursor>
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.getCursor>>,
    EventSinkV2Error
  >;
  readonly getPiDurableDelivery: (
    effectId: string,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.getDelivery>>,
    EventSinkV2Error
  >;
  readonly getPiDurableLinkedSteerSeal: (
    ...args: Parameters<typeof PiDurableDeliveryStore.getLinkedSteerSeal>
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.getLinkedSteerSeal>>,
    EventSinkV2Error
  >;
  readonly getPiDurableLinkedReadiness: (
    ...args: Parameters<typeof PiDurableDeliveryStore.getLinkedReadiness>
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.getLinkedReadiness>>,
    EventSinkV2Error
  >;
  readonly parkPiDurableLinkedStart: (
    ...args: Parameters<typeof PiDurableDeliveryStore.parkLinkedStart>
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly findPiDurableAutomaticLinkedStarts: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.findAutomaticLinkedStarts>>,
    EventSinkV2Error
  >;
  readonly findPiDurableCausalQueueHolds: (
    ...args: Parameters<typeof PiDurableDeliveryStore.findCausalQueueHolds>
  ) => Effect.Effect<ReadonlyArray<RunId>, EventSinkV2Error>;
  readonly getPiDurableSelectedStart: (
    ...args: Parameters<typeof PiDurableDeliveryStore.getSelectedStart>
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.getSelectedStart>>,
    EventSinkV2Error
  >;
  readonly getPiDurableAdmittedStart: (
    ...args: Parameters<typeof PiDurableDeliveryStore.getAdmittedStart>
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.getAdmittedStart>>,
    EventSinkV2Error
  >;
  readonly getPiDurableWait: (
    ...args: Parameters<typeof PiDurableDeliveryStore.getWait>
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof PiDurableDeliveryStore.getWait>>,
    EventSinkV2Error
  >;
  readonly authorizePiDurableDecision: (
    ...args: Parameters<typeof PiDurableDeliveryStore.authorizeDecision>
  ) => Effect.Effect<boolean, EventSinkV2Error>;
  readonly settlePiDurableDecision: (
    input: Parameters<typeof PiDurableDeliveryStore.settleDecision>[0],
  ) => Effect.Effect<boolean, EventSinkV2Error>;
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
    readonly piDurableFailureHold?: Parameters<
      typeof PiDurableDeliveryStore.recordFailureQueueHolds
    >[0];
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
    readonly unlessProviderHostQueueHeld?: ProviderInstanceId;
    readonly cancelProviderStart?: boolean;
    readonly ifStalePiDurableAutomaticStart?: PiDurableDeliveryStore.PiDurableClaim;
    readonly piDurableSend?: Parameters<typeof PiDurableDeliveryStore.authorizeSend>[0];
    readonly piDurableQueueSelection?: PiDurableDeliveryStore.PiDurableQueueSelection;
    /** Also refuse while this run interrupt request is stored without its result. */
    readonly unlessInterruptRequested?: {
      readonly requestId: OrchestrationV2TurnItem["id"];
      readonly resultId: OrchestrationV2TurnItem["id"];
    };
    readonly pendingRescueBinding?: PendingRescueBindingWrite;
    /** Also refuse if the thread's committed contextPolicyRevision moved since the decision read. */
    readonly expectedThreadContextPolicyRevision?: CommandId | null;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly threadContextPolicyChanged?: boolean;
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
  /** Invalidates only the stored binding on this attachment and fences pre-invalidation snapshots. */
  readonly invalidateContextPolicyBinding: (input: {
    readonly eventId: EventId;
    readonly threadId: ThreadId;
    readonly attachment: ContextPolicyAttachment;
    readonly throughEpoch?: number;
    readonly occurredAt: DateTime.Utc;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly updateClaudeLaunchBinding: (input: {
    readonly eventId: EventId;
    readonly threadId: ThreadId;
    readonly binding: ContextPolicyBinding;
    readonly occurredAt: DateTime.Utc;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly commitContextRescue: <E>(input: {
    readonly record: ContextRescueRecord;
    readonly expected?: ContextRescueVersionedRecord;
    readonly guard?: Effect.Effect<boolean, E>;
    readonly events?: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly buildEvents?: Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent> | undefined, E>;
  }) => Effect.Effect<boolean, EventSinkV2Error | ContextRescueError>;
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
    readonly writeComposerStop?: Effect.Effect<void, import("@t3tools/contracts").ThreadTasksError>;
    readonly rescueComposerMessageId?: MessageId;
    readonly resumeContextRescue?: true;
    readonly expectedRescueStop?: {
      readonly stopGeneration: number;
      readonly receiptId: string | null;
      readonly receiptRevision: number | null;
    };
    /** Like writeWithEffects' updateDelegatedCompletionOnly, for this run's run.updated only. */
    readonly updateDelegatedCompletionOnlyRunId?: RunId;
    readonly providerHostQueueResume?: ProviderHostQueueResume;
    readonly piDurableQueueRecheckSource?: string;
    readonly resetPiDurableAllowance?: true;
    readonly selectedPiDurableRunId?: RunId;
    /** Wakes the thread's project, under this event id, if it is snoozed when the command commits. */
    readonly wakeProjectEventId?: EventId;
    /** Rejects the command if the thread's project is snoozed or woke at any other time than this. */
    readonly expectedProjectWakeAt?: string | null;
    /** Fails, writing nothing and leaving the command id free, if the thread's project is snoozed. */
    readonly requireProjectAwake?: true;
    readonly piDurableCancelLinkedStart?: Pick<
      Parameters<typeof PiDurableDeliveryStore.cancelLinkedStart>[0],
      "runId" | "attemptId"
    >;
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
  readonly findThreadTaskStopState: (
    threadId: ThreadId,
  ) => Effect.Effect<
    { readonly deleted: boolean; readonly hasPiDurableSteers: boolean } | undefined,
    EventSinkV2Error
  >;
  readonly hasPiDurableLinkedStart: (runId: RunId) => Effect.Effect<boolean, EventSinkV2Error>;
  /**
   * Atomically executes pending-only initial start CAS checks, optional domain events, and
   * the Tasks receipt write inside one SQLite transaction. Any CAS miss rolls back all work.
   */
  readonly commitThreadTaskStop: <Receipt, E>(input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly cancelPendingStarts: ReadonlyArray<ThreadTaskPendingStartCancellation>;
    readonly queueMutations?: ReadonlyArray<ThreadTaskQueueMutation>;
    readonly contextRescueStop?: ContextRescueStore.ContextRescueStopCut | null;
    readonly applyContextRescueStop?: true;
    readonly guardQueueSlots?: boolean;
    readonly verifyAuthorized?: Effect.Effect<boolean, E>;
    readonly beforeMutation?: Effect.Effect<{ readonly receipt: Receipt } | undefined, E>;
    readonly writeReceipt: Effect.Effect<Receipt, E>;
    readonly afterCommit?: (receipt: Receipt) => Effect.Effect<void>;
  }) => Effect.Effect<CommitThreadTaskStopResult<Receipt>, EventSinkV2Error | E>;
  readonly commitProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly event: UnsequencedProjectEvent;
    readonly registerCheckouts?: Effect.Effect<void, unknown>;
    /** Retirement may return private cleanup to run after committed events publish. */
    readonly retireProjectSkills?: Effect.Effect<Effect.Effect<void> | void, unknown>;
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
  | ContextRescueStore.ContextRescueStore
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
    const storedClaudeLaunchBindings = yield* sql<{
      readonly provider_thread_id: ProviderThreadId;
    }>`
      SELECT provider_thread_id
      FROM orchestration_v2_projection_provider_threads
      WHERE driver = 'claudeAgent'
        AND json_type(payload_json, '$.contextPolicyBinding.claudeLaunch') IS NOT NULL
    `.pipe(Effect.orDie);
    // Absence skips preservation. Presence means read SQLite and decide.
    const claudeLaunchBindings = new Map<ProviderThreadId, number>(
      storedClaudeLaunchBindings.map((row) => [row.provider_thread_id, 0]),
    );
    let nextClaudeLaunchBindingVersion = 0;
    const threadViewers = yield* ThreadViewers.ThreadViewers;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const rescueStore = yield* ContextRescueStore.ContextRescueStore;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const persistProviderHostQueueHold = Effect.fn("EventSink.persistProviderHostQueueHold")(
      function* (instanceId: ProviderInstanceId, held: boolean, occurredAt: DateTime.Utc) {
        const sequence = yield* eventStore.appendProviderHostQueueHold({
          instanceId,
          held,
          occurredAt,
        });
        yield* projectionStore.applyProviderHostQueueHold({ instanceId, held, sequence });
      },
    );
    const liveEvents = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
    const piDurableQueueRechecks = yield* PubSub.unbounded<ThreadId>();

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
          markDirtySync: () => {
            Queue.offerUnsafe(dirty, undefined);
          },
          markDirtyAfterCommit: publishLane.withPermit(markDirty),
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
    const liveEventsByThread = yield* RcMap.make({
      lookup: (_threadId: ThreadId) =>
        Effect.acquireRelease(PubSub.unbounded<OrchestrationV2StoredEvent>(), PubSub.shutdown),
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
        // Only subscribers create a channel. Borrow it for this publication if it exists.
        for (const [threadId, batch] of Map.groupBy(events, (stored) => stored.event.threadId)) {
          const channel = yield* RcMap.getOption(liveEventsByThread, threadId);
          if (Option.isSome(channel)) yield* PubSub.publishAll(channel.value, batch);
        }
      }, Effect.scoped);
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
      after: Effect.Effect<void> = Effect.void,
    ): CommitPublication => ({
      events,
      threadIds,
      orchestration: before.pipe(
        Effect.andThen(runOutcomes.record(outcomes)),
        Effect.andThen(eventStore.publishCommitted(events)),
        Effect.andThen(publishLiveEvents(events)),
        Effect.andThen(after),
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
    // The turn's projection supplies the initial value. Only owner changes need an overlay.
    const committedThreadPolicyOwners = new Map<ThreadId, ThreadPolicyOwner | null>();
    let committingThreadPolicyOwners: ReadonlySet<ThreadId> | undefined;
    let evictedThreadPolicyOwner = false;

    const rememberThreadPolicyOwner = (threadId: ThreadId, owner: ThreadPolicyOwner | null) => {
      committedThreadPolicyOwners.set(threadId, owner);
      if (committedThreadPolicyOwners.size > REMEMBERED_THREAD_POLICY_OWNERS) {
        const oldest = committedThreadPolicyOwners.keys().next().value;
        if (oldest !== undefined) committedThreadPolicyOwners.delete(oldest);
        evictedThreadPolicyOwner = true;
      }
    };

    const readThreadContextPolicy = (threadId: ThreadId) =>
      Effect.suspend(() =>
        committingThreadPolicyOwners?.has(threadId) === true
          ? publishLane.withPermit(Effect.sync(() => committedThreadPolicyOwners.get(threadId)))
          : Effect.succeed(committedThreadPolicyOwners.get(threadId)),
      ).pipe(
        // Read SQLite after the publication permit is released.
        Effect.filterOrElse(
          (owner) => owner !== undefined || !evictedThreadPolicyOwner,
          () =>
            projectionStore.getThread(threadId).pipe(
              Effect.map((thread) => (thread.deletedAt === null ? thread : null)),
              Effect.orElseSucceed(() => null),
            ),
        ),
      );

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
      threadPolicyOwners?: () => ReadonlySet<ThreadId> | undefined,
      durable?: boolean,
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        const takeLane = publishLane.take(1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
              committingThreadPolicyOwners = threadPolicyOwners?.();
            }),
          ),
          Effect.uninterruptible,
        );
        // Cancellation may roll back the transaction's work. Once it commits,
        // every subscriber must hear about it before this writer can exit.
        // Otherwise a failed child run can leave its parent's task running.
        const transact =
          durable === true ? NodeSqliteClient.withDurableTransaction(sql) : sql.withTransaction;
        return transact(Effect.tap(restore(transaction), () => takeLane)).pipe(
          Effect.tap(publish),
          Effect.ensuring(
            Effect.suspend(() => {
              if (!holdsLane) return Effect.void;
              committingThreadPolicyOwners = undefined;
              return publishLane.release(1);
            }),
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

    const storedEpochForAttachment = (
      storedBinding: ContextPolicyBinding | undefined,
      storedWatermark: ContextPolicyBindingEpoch | undefined,
      attachment: ContextPolicyAttachment,
    ): number | undefined => {
      let epoch: number | undefined;
      if (storedWatermark !== undefined && Equal.equals(storedWatermark.attachment, attachment)) {
        epoch = storedWatermark.epoch;
      }
      if (storedBinding !== undefined && Equal.equals(storedBinding.attachment, attachment)) {
        const bindingEpoch = storedBinding.epoch ?? 0;
        epoch = epoch === undefined ? bindingEpoch : Math.max(epoch, bindingEpoch);
      }
      return epoch;
    };

    const readStoredProviderThreadBindingState = Effect.fnUntraced(function* (
      providerThreadId: ProviderThreadId,
    ) {
      const rows = yield* sql<{
        readonly payload_json: string;
        readonly context_policy_binding_epoch_json: string | null;
      }>`
        SELECT payload_json, context_policy_binding_epoch_json
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${providerThreadId}
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) return undefined;
      const thread = yield* ProjectionStore.decodeProviderThreadPayload(row.payload_json);
      const watermark =
        row.context_policy_binding_epoch_json === null
          ? undefined
          : yield* ProjectionStore.decodeContextPolicyBindingEpoch(
              row.context_policy_binding_epoch_json,
            );
      return { thread, watermark };
    });

    const recordClaudeLaunchBindings = (events: ReadonlyArray<OrchestrationV2StoredEvent>) => {
      let evictions: Array<readonly [ProviderThreadId, number]> | undefined;
      for (const { event } of events) {
        if (event.type !== "provider-thread.updated") continue;
        const { id, driver, contextPolicyBinding } = event.payload;
        if (contextPolicyBinding?.claudeLaunch !== undefined) {
          if (driver === "claudeAgent") {
            claudeLaunchBindings.set(id, ++nextClaudeLaunchBindingVersion);
          }
          continue;
        }
        const version = claudeLaunchBindings.get(id);
        if (version === undefined) continue;
        evictions ??= [];
        evictions.push([id, version]);
      }
      const committedEvictions = evictions;
      return committedEvictions === undefined
        ? Effect.void
        : sql.afterCommit(
            Effect.sync(() => {
              for (const [id, version] of committedEvictions) {
                if (claudeLaunchBindings.get(id) === version) claudeLaunchBindings.delete(id);
              }
            }),
          );
    };

    // The calling write already traces normalization, including streaming event batches.
    const normalizeEvents = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) {
      const runOrdinals = new Map(
        events.flatMap((event) =>
          event.type === "run.created" || event.type === "run.updated"
            ? [[event.payload.id, event.payload.ordinal] as const]
            : [],
        ),
      );
      let boundProviderThreadIds: Set<ProviderThreadId> | undefined;
      for (const event of events) {
        if (
          event.type === "provider-thread.updated" &&
          event.payload.contextPolicyBinding !== undefined
        ) {
          boundProviderThreadIds ??= new Set();
          boundProviderThreadIds.add(event.payload.id);
        }
      }
      let batchBindingStates:
        | Map<
            ProviderThreadId,
            {
              readonly binding: ContextPolicyBinding | undefined;
              readonly watermark: ContextPolicyBindingEpoch | undefined;
              readonly appThreadId: ThreadId | null | undefined;
            }
          >
        | undefined;
      let retiredClaudeAttachments: Map<ThreadId, Set<ProviderSessionId>> | undefined;
      return yield* Effect.forEach(
        events,
        (event): Effect.Effect<OrchestrationV2DomainEvent, unknown> => {
          const clearedSession = clearedContextPolicySessionId(event);
          if (clearedSession !== undefined) {
            retiredClaudeAttachments ??= new Map();
            const retired = retiredClaudeAttachments.get(event.threadId) ?? new Set();
            retired.add(clearedSession);
            retiredClaudeAttachments.set(event.threadId, retired);
          }
          if (event.type === "turn-item.updated") {
            const payload = event.payload;
            return turnItemPositions
              .normalize(
                payload,
                payload.runId === null ? undefined : runOrdinals.get(payload.runId),
              )
              .pipe(Effect.map((normalized) => ({ ...event, payload: normalized })));
          }
          if (event.type === "provider-thread.updated") {
            const { id, appThreadId, contextPolicyBinding } = event.payload;
            const tracksBatchBinding = boundProviderThreadIds?.has(id) === true;
            const canPreserveClaudeBinding =
              event.payload.driver === "claudeAgent" &&
              claudeLaunchBindings.has(id) &&
              event.contextPolicyBindingEpoch === undefined &&
              event.payload.contextRescueRetired !== true &&
              event.payload.status !== "closed" &&
              event.payload.status !== "archived" &&
              event.payload.status !== "error";
            if (
              contextPolicyBinding === undefined &&
              !tracksBatchBinding &&
              !canPreserveClaudeBinding &&
              batchBindingStates?.has(id) !== true
            ) {
              return Effect.succeed(event);
            }
            return Effect.gen(function* () {
              batchBindingStates ??= new Map();
              let state = batchBindingStates.get(id);
              if (state === undefined) {
                const stored = yield* readStoredProviderThreadBindingState(id);
                state = {
                  binding: stored?.thread.contextPolicyBinding,
                  watermark: stored?.watermark,
                  appThreadId: stored?.thread.appThreadId,
                };
              }
              const incomingBinding =
                contextPolicyBinding?.claudeLaunch === undefined ? contextPolicyBinding : undefined;
              if (
                canPreserveClaudeBinding &&
                state.binding?.claudeLaunch !== undefined &&
                (incomingBinding === undefined ||
                  (incomingBinding.epoch ?? 0) <= (state.binding.epoch ?? 0)) &&
                state.appThreadId === appThreadId &&
                retiredClaudeAttachments
                  ?.get(event.threadId)
                  ?.has(state.binding.attachment.providerSessionId) !== true &&
                matchesContextPolicyAttachment(state.binding.attachment, event.payload)
              ) {
                batchBindingStates.set(id, state);
                return {
                  ...event,
                  payload: { ...event.payload, contextPolicyBinding: state.binding },
                };
              }
              const { contextPolicyBinding: _binding, ...withoutBinding } = event.payload;
              if (incomingBinding === undefined) {
                batchBindingStates.set(id, {
                  appThreadId,
                  binding: undefined,
                  watermark: event.contextPolicyBindingEpoch ?? state.watermark,
                });
                return contextPolicyBinding === undefined
                  ? event
                  : { ...event, payload: withoutBinding };
              }
              const storedBinding =
                state.binding?.claudeLaunch === undefined ? state.binding : undefined;
              const incomingEpoch = incomingBinding.epoch ?? 0;
              const storedEpoch = storedEpochForAttachment(
                storedBinding,
                state.watermark,
                incomingBinding.attachment,
              );
              if (storedEpoch !== undefined && incomingEpoch < storedEpoch) {
                const preservedWatermark =
                  state.watermark ??
                  (storedBinding === undefined
                    ? undefined
                    : { attachment: storedBinding.attachment, epoch: storedEpoch });
                batchBindingStates.set(id, {
                  appThreadId,
                  binding: storedBinding,
                  watermark: preservedWatermark,
                });
                return {
                  ...event,
                  payload: {
                    ...withoutBinding,
                    ...(storedBinding === undefined ? {} : { contextPolicyBinding: storedBinding }),
                  },
                  ...(preservedWatermark === undefined
                    ? {}
                    : { contextPolicyBindingEpoch: preservedWatermark }),
                };
              }
              const nextWatermark: ContextPolicyBindingEpoch = {
                attachment: incomingBinding.attachment,
                epoch: incomingEpoch,
              };
              batchBindingStates.set(id, {
                appThreadId,
                binding: incomingBinding,
                watermark: nextWatermark,
              });
              return { ...event, contextPolicyBindingEpoch: nextWatermark };
            });
          }
          return Effect.succeed(event);
        },
        { concurrency: 1 },
      );
    });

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

    // Provider snapshots can reach this writer through both the run and the session pump.
    const fencePendingRescueEvent = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
      binding?: PendingRescueBindingWrite,
    ) {
      if (event.type === "provider-thread.updated") {
        const mode = binding?.providerThreadId === event.payload.id ? binding.kind : undefined;
        if (mode === "bind") return event;
        if (mode === "finalize" || rescueStore.isPendingBinding(event.payload.id)) {
          const { providerThreads } = yield* projectionStore
            .getThreadRecords(event.threadId, ["providerThreads"], {
              providerThreadIds: [event.payload.id],
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () => Effect.succeed({ providerThreads: [] }),
              }),
            );
          const current = providerThreads[0];
          if (current === undefined || current.contextRescueRetired === true) return undefined;
          if (mode === "finalize") {
            return {
              ...event,
              payload: {
                ...current,
                status: event.payload.status,
                updatedAt: event.payload.updatedAt,
              },
            };
          }
          if (current.nativeThreadRef === null) {
            return event.payload.nativeThreadRef === null ? event : undefined;
          }
          if (
            current.nativeThreadRef.nativeId !== event.payload.nativeThreadRef?.nativeId ||
            current.nativeThreadRef.driver !== event.payload.nativeThreadRef.driver ||
            current.providerInstanceId !== event.payload.providerInstanceId ||
            current.providerSessionId !== event.payload.providerSessionId
          )
            return undefined;
        }
      }
      if (
        event.type === "run-attempt.updated" &&
        binding?.kind === "finalize" &&
        event.payload.providerThreadId === binding.providerThreadId
      ) {
        const { attempts } = yield* projectionStore.getThreadRecords(event.threadId, ["attempts"], {
          runIds: [event.payload.runId],
        });
        const current = attempts.find(({ id }) => id === event.payload.id);
        const { nativeThreadId: _cached, ...payload } = event.payload;
        return {
          ...event,
          payload: {
            ...payload,
            ...(current?.nativeThreadId === undefined
              ? {}
              : { nativeThreadId: current.nativeThreadId }),
          },
        };
      }
      return event;
    });

    // The enclosing write span covers the projection and append in its transaction.
    const appendProjectedEvents = Effect.fnUntraced(function* (
      offeredEvents: ReadonlyArray<OrchestrationV2DomainEvent>,
      commandId?: CommandId,
      binding?: PendingRescueBindingWrite,
    ) {
      const ownershipThreadIds: Array<ThreadId> = [];
      const hasPendingEvents =
        binding?.kind === "finalize" ||
        (rescueStore.hasPendingBindings() &&
          offeredEvents.some(
            (event) =>
              event.type === "provider-thread.updated" &&
              rescueStore.isPendingBinding(event.payload.id),
          ));
      const events = hasPendingEvents
        ? (yield* Effect.forEach(offeredEvents, (event) =>
            fencePendingRescueEvent(event, binding),
          )).filter((event) => event !== undefined)
        : offeredEvents;
      const append = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
        eventStore.append({ ...(commandId === undefined ? {} : { commandId }), events });
      const projectFirst = (event: OrchestrationV2DomainEvent) =>
        event.type === "provider-turn.updated" &&
        (isTerminalProviderTurn(event.payload) || event.payload.cost !== undefined);
      const storedEvents = yield* Effect.gen(function* () {
        if (events.some(projectFirst)) {
          const stored: Array<OrchestrationV2StoredEvent> = [];
          for (const event of events) {
            if (event.type === "provider-turn.updated" && projectFirst(event)) {
              // Cost and totals come from the projection of this write.
              const { usageTotals: _incomingTotals, ...turnEvent } = event;
              const update = yield* projectionStore.apply(event);
              stored.push(...(yield* append([{ ...turnEvent, ...update }])));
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
      yield* recordClaudeLaunchBindings(storedEvents);
      const sequence = storedEvents.at(-1)?.sequence;
      if (sequence !== undefined) {
        const batch = yield* CurrentProviderBatch;
        if (batch !== undefined) batch.projectedSequence = sequence;
        else yield* recordProjectedSequence(sequence);
      }
      if (
        events.some(
          (event) => event.type === "checkpoint.captured" && event.payload.status === "ready",
        )
      ) {
        for (const { event } of storedEvents) {
          if (event.type === "run.updated" && event.payload.status === "completed") {
            yield* PiDurableDeliveryStore.resetAllowanceOnCheckpoint(event.payload).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
          }
        }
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

    const admitRescueComposerPrompts = Effect.fn("EventSink.admitRescueComposerPrompts")(function* (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>,
    ) {
      if (!effects.some(({ request }) => request.type === "provider-turn.start")) return;
      for (const { event } of events) {
        if (event.type !== "run.created" && event.type !== "run.updated") continue;
        const run = event.payload;
        if (run.status !== "starting" || run.steerWhenReadyRunId !== undefined) continue;
        if (!rescueStore.hasStampedPrompts(run.threadId)) continue;
        const messages = yield* projectionStore.getMessagesById(run.threadId, [run.userMessageId]);
        yield* rescueStore.admitPrompt(run, messages.get(run.userMessageId));
      }
    });

    const claimRescueSeeds = Effect.fn("EventSink.claimRescueSeeds")(function* (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>,
      commandId?: CommandId,
    ) {
      const markers: OrchestrationV2DomainEvent[] = [];
      for (const { request, threadId } of effects) {
        if (request.type !== "provider-turn.start") continue;
        const admission = events.find(
          ({ event }) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.payload.id === request.runId &&
            event.payload.status === "starting",
        )?.event;
        if (admission?.type !== "run.created" && admission?.type !== "run.updated") continue;
        const run = admission.payload;
        const control = yield* rescueStore.readTrackedThread(threadId);
        if (control.queueHeld || control.phase === "claimed" || control.phase === "delivering") {
          return yield* new ContextRescueError({ threadId, reason: "busy" });
        }
        if (control.phase !== "prepared") continue;
        const row = yield* rescueStore.getCurrent(threadId);
        if (row === undefined) continue;
        const record = row.record;
        const message = (yield* projectionStore.getMessagesById(threadId, [run.userMessageId])).get(
          run.userMessageId,
        );
        if (!rescuePromptMatches(record, run, message)) {
          return yield* new ContextRescueError({ threadId, reason: "prompt-incompatible" });
        }
        const next: ContextRescueRecord = {
          ...record,
          receipt: {
            ...record.receipt,
            phase: "claimed",
            runId: run.id,
            messageId: run.userMessageId,
          },
        };
        if (!(yield* rescueStore.update(row, next))) {
          return yield* new ContextRescueError({ threadId, reason: "stale-cut" });
        }
        markers.push(contextRescueMarker(next, admission.occurredAt));
      }
      if (markers.length === 0) return events;
      const claimed = yield* appendProjectedEvents(markers, commandId);
      return [...events, ...claimed.storedEvents];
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
          if (input.piDurableFailureHold !== undefined) {
            yield* PiDurableDeliveryStore.recordFailureQueueHolds(
              input.piDurableFailureHold,
              normalized.flatMap((event) =>
                event.type === "run.updated" &&
                event.payload.status === "queued" &&
                event.payload.queueHeld === true
                  ? [event.payload]
                  : [],
              ),
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          }
          const {
            storedEvents: committed,
            outcomes,
            ownershipThreadIds,
          } = yield* appendProjectedEvents(normalized, input.commandId);
          const withRescueClaims = yield* claimRescueSeeds(
            committed,
            input.effects,
            input.commandId,
          );
          yield* admitRescueComposerPrompts(committed, input.effects);
          yield* effectOutbox.enqueue(input.effects);
          return { committed: withRescueClaims, outcomes, ownershipThreadIds };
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
              (input.piDurableSend !== undefined && input.piDurableQueueSelection !== undefined) ||
              current.status !== input.expectedStatus ||
              current.active_attempt_id !== input.activeAttemptId ||
              (input.unlessProviderHostQueueHeld !== undefined &&
                (yield* projectionStore.getProviderHostQueueHold(
                  input.unlessProviderHostQueueHeld,
                )) !== undefined)
            ) {
              return {
                committed: false as const,
                storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              };
            }
            if (
              input.ifStalePiDurableAutomaticStart !== undefined &&
              !(yield* PiDurableDeliveryStore.isStaleAutomaticStart(
                input.ifStalePiDurableAutomaticStart,
                input.threadId,
                input.runId,
                input.activeAttemptId,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql)))
            )
              return { committed: false as const, storedEvents: [] };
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
            if (input.expectedThreadContextPolicyRevision !== undefined) {
              const threadRows = yield* sql<{
                readonly context_policy_revision: string | null;
              }>`
                SELECT
                  json_extract(payload_json, '$.contextPolicyRevision') AS context_policy_revision
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ${input.threadId}
                LIMIT 1
              `;
              const currentThread = threadRows[0];
              if (currentThread === undefined) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                };
              }
              if (
                currentThread.context_policy_revision !== input.expectedThreadContextPolicyRevision
              ) {
                return {
                  committed: false as const,
                  storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
                  threadContextPolicyChanged: true as const,
                };
              }
            }

            if (
              input.piDurableSend !== undefined &&
              !(yield* PiDurableDeliveryStore.authorizeSend(input.piDurableSend).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
              ))
            ) {
              return {
                committed: false as const,
                storedEvents: [],
                outcomes: [],
                cancelledEffectIds: [],
              };
            }
            const selection = input.piDurableQueueSelection;
            if (
              selection !== undefined &&
              (selection.threadId !== input.threadId ||
                selection.runId !== input.runId ||
                selection.attemptId !== input.activeAttemptId ||
                !(yield* PiDurableDeliveryStore.consumeSelectedStart(selection).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                )))
            )
              return { committed: false as const, storedEvents: [] };
            const normalized = yield* normalizeEvents(
              input.guardPendingUserInputCancellations === true
                ? yield* guardUserInputCancellations(input.events)
                : input.events,
            );
            const { storedEvents, outcomes, ownershipThreadIds } = yield* appendProjectedEvents(
              normalized,
              input.commandId,
              input.pendingRescueBinding,
            );
            yield* effectOutbox.enqueue(input.effects ?? []);
            let cancelledEffectIds: ReadonlyArray<string> = [];
            if (input.cancelProviderStart === true) {
              // A rewound run reserves against the current conversation when it leaves the queue.
              const reason = "The provider host queue is held.";
              const protectedEffectIds = yield* PiDurableDeliveryStore.cancelUnsentStart({
                threadId: input.threadId,
                runId: input.runId,
                attemptId: input.activeAttemptId,
                reason,
              }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              cancelledEffectIds = [
                ...protectedEffectIds,
                ...(yield* effectOutbox.cancelUnsettled({
                  threadId: input.threadId,
                  runId: input.runId,
                  effectTypes: ["provider-turn.start"],
                  reason,
                })),
              ];
            }
            return {
              committed: true as const,
              storedEvents,
              outcomes,
              ownershipThreadIds,
              cancelledEffectIds,
            };
          }),
          (result) =>
            result.committed
              ? storedEventPublication(
                  result.storedEvents,
                  result.outcomes,
                  result.ownershipThreadIds,
                  Effect.gen(function* () {
                    if (result.cancelledEffectIds.length > 0) {
                      yield* effectOutbox.signalCancellations(result.cancelledEffectIds);
                      yield* effectOutbox.notifyPendingStartChanged([input.threadId]);
                    }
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

    const invalidateContextPolicyBindingEffect = Effect.fn(
      "orchestrationV2.EventSink.invalidateContextPolicyBinding",
    )(function* (input: Parameters<EventSinkV2Shape["invalidateContextPolicyBinding"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": input.threadId,
        "orchestration_v2.provider_thread_id": input.attachment.providerThreadId,
      });
      const emptyAppend = {
        storedEvents: [],
        outcomes: [],
        ownershipThreadIds: [],
      };
      const throughEpoch = input.throughEpoch ?? 0;
      const result = yield* commitThenPublish(
        [input.threadId],
        Effect.gen(function* () {
          const state = yield* readStoredProviderThreadBindingState(
            input.attachment.providerThreadId,
          );
          if (state === undefined) {
            return emptyAppend;
          }
          const { thread: stored, watermark: storedWatermark } = state;
          if (stored.appThreadId !== null && stored.appThreadId !== input.threadId) {
            return emptyAppend;
          }
          const binding = stored.contextPolicyBinding;
          const hasMatchingBinding =
            binding !== undefined && Equal.equals(binding.attachment, input.attachment);
          const bindingNeedsClear = hasMatchingBinding && (binding.epoch ?? 0) <= throughEpoch;
          if (
            (hasMatchingBinding && !bindingNeedsClear) ||
            (binding !== undefined && !hasMatchingBinding)
          ) {
            return emptyAppend;
          }
          const currentEpoch = storedEpochForAttachment(binding, storedWatermark, input.attachment);
          const watermarkMatches =
            storedWatermark !== undefined &&
            Equal.equals(storedWatermark.attachment, input.attachment);
          const rowMatchesAttachment =
            stored.providerSessionId === input.attachment.providerSessionId &&
            (stored.nativeThreadRef === null ||
              stored.nativeThreadRef.nativeId === input.attachment.nativeThreadId);
          if (!bindingNeedsClear && !watermarkMatches && !rowMatchesAttachment) {
            return emptyAppend;
          }
          const nextEpoch = Math.max(currentEpoch ?? 0, throughEpoch + 1);
          if (!bindingNeedsClear && currentEpoch !== undefined && currentEpoch >= nextEpoch) {
            return emptyAppend;
          }
          const { contextPolicyBinding: _cleared, ...clearedThread } = stored;
          const event: OrchestrationV2DomainEvent = {
            id: input.eventId,
            type: "provider-thread.updated",
            threadId: stored.appThreadId ?? input.threadId,
            driver: stored.driver,
            providerInstanceId: stored.providerInstanceId,
            occurredAt: input.occurredAt,
            preserveActiveProviderThread: true,
            contextPolicyBindingEpoch: {
              attachment: input.attachment,
              epoch: nextEpoch,
            },
            payload: clearedThread,
          };
          return yield* appendProjectedEvents([event]);
        }),
        ({ storedEvents, outcomes, ownershipThreadIds }) =>
          storedEvents.length === 0
            ? EMPTY_PUBLICATION
            : storedEventPublication(storedEvents, outcomes, ownershipThreadIds),
      );
      return result.storedEvents;
    });

    const updateClaudeLaunchBindingEffect = Effect.fn(
      "orchestrationV2.EventSink.updateClaudeLaunchBinding",
    )(function* (input: Parameters<EventSinkV2Shape["updateClaudeLaunchBinding"]>[0]) {
      const { binding, threadId } = input;
      const { attachment, epoch } = binding;
      const emptyAppend = { storedEvents: [], outcomes: [], ownershipThreadIds: [] };
      if (binding.claudeLaunch === undefined || epoch === undefined)
        return emptyAppend.storedEvents;
      const result = yield* commitThenPublish(
        [threadId],
        Effect.gen(function* () {
          const state = yield* readStoredProviderThreadBindingState(attachment.providerThreadId);
          if (state === undefined) return emptyAppend;
          const { thread, watermark } = state;
          if (
            thread.driver !== "claudeAgent" ||
            thread.appThreadId !== threadId ||
            thread.contextRescueRetired === true ||
            !matchesContextPolicyAttachment(attachment, thread)
          ) {
            return emptyAppend;
          }
          const minimumEpoch = storedEpochForAttachment(
            thread.contextPolicyBinding,
            watermark,
            attachment,
          );
          if (
            (minimumEpoch !== undefined && epoch < minimumEpoch) ||
            (thread.contextPolicyBinding?.epoch === epoch &&
              Equal.equals(thread.contextPolicyBinding.attachment, attachment))
          ) {
            return emptyAppend;
          }
          const attached = yield* sql`
            SELECT 1
            FROM orchestration_v2_projection_provider_session_bindings AS bindings
            JOIN orchestration_v2_projection_provider_sessions AS sessions USING (provider_session_id)
            WHERE bindings.thread_id = ${threadId}
              AND bindings.provider_session_id = ${attachment.providerSessionId}
              AND sessions.status NOT IN ('stopped', 'error')
          `;
          if (attached.length === 0) return emptyAppend;
          return yield* appendProjectedEvents([
            {
              id: input.eventId,
              type: "provider-thread.updated",
              threadId,
              driver: thread.driver,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: input.occurredAt,
              preserveActiveProviderThread: true,
              contextPolicyBindingEpoch: { attachment, epoch },
              payload: { ...thread, contextPolicyBinding: binding },
            },
          ]);
        }),
        ({ storedEvents, outcomes, ownershipThreadIds }) =>
          storedEvents.length === 0
            ? EMPTY_PUBLICATION
            : storedEventPublication(storedEvents, outcomes, ownershipThreadIds),
      );
      return result.storedEvents;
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

    // Runs inside the receipt writer's transaction and span.
    const projectRescueQueueHolds = Effect.fnUntraced(function* (
      threadId: ThreadId,
      occurredAt: DateTime.Utc,
      action: "hold" | "release",
      rescueWasHolding: boolean,
      offered: ReadonlyArray<OrchestrationV2DomainEvent> = [],
    ) {
      const { runs } = yield* projectionStore
        .getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued"],
        })
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ runs: [] }),
          }),
        );
      const queued = new Map(runs.map((run) => [run.id, run]));
      for (const event of offered) {
        if (event.threadId !== threadId) continue;
        if (event.type !== "run.created" && event.type !== "run.updated") continue;
        const run = event.payload;
        if (run.status === "queued") queued.set(run.id, run);
        else queued.delete(run.id);
      }
      const events: OrchestrationV2DomainEvent[] = [];
      for (const run of queued.values()) {
        const next =
          action === "hold"
            ? addQueueHold(run, "context_rescue", rescueWasHolding)
            : removeQueueHolds(run, ["context_rescue"], rescueWasHolding);
        if (next === run) continue;
        events.push({
          id: EventId.make(contextRescueToken()),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt,
          payload: next,
        });
      }
      return events;
    });

    const commitContextRescue = Effect.fn("EventSink.commitContextRescue")(function* <E>(input: {
      readonly record: ContextRescueRecord;
      readonly expected?: ContextRescueVersionedRecord;
      readonly guard?: Effect.Effect<boolean, E>;
      readonly events?: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly buildEvents?: Effect.Effect<
        ReadonlyArray<OrchestrationV2DomainEvent> | undefined,
        E
      >;
    }) {
      const receipt = input.record.receipt;
      const result = yield* commitThenPublish(
        [receipt.threadId],
        Effect.gen(function* () {
          if (input.guard !== undefined && !(yield* input.guard)) return undefined;
          const events =
            input.buildEvents === undefined ? (input.events ?? []) : yield* input.buildEvents;
          if (events === undefined) return undefined;
          const rescueWasHolding =
            receipt.queueHeld &&
            (input.expected?.record.receipt.queueHeld ??
              (yield* rescueStore.readTrackedThread(receipt.threadId)).queueHeld);
          const written =
            input.expected === undefined
              ? yield* rescueStore.reserve(input.record)
              : yield* rescueStore.update(input.expected, input.record);
          if (!written) return undefined;
          const now = yield* DateTime.now;
          const heldQueueEvents = receipt.queueHeld
            ? yield* projectRescueQueueHolds(
                receipt.threadId,
                now,
                "hold",
                rescueWasHolding,
                events,
              )
            : [];
          const marker = contextRescueMarker(input.record, now);
          const target = input.record.target;
          const binding =
            target?.binding.kind === "pending"
              ? { providerThreadId: target.providerThreadId, kind: "bind" as const }
              : undefined;
          const committed = yield* appendProjectedEvents(
            [...events, ...heldQueueEvents, marker],
            undefined,
            binding,
          );
          const sequence = committed.storedEvents.at(-1)?.sequence;
          if (input.expected === undefined && receipt.actor === "agent" && sequence !== undefined) {
            yield* rescueStore.spend(receipt.threadId, sequence);
          }
          return committed;
        }),
        (committed) =>
          committed === undefined
            ? { orchestration: Effect.void }
            : storedEventPublication(
                committed.storedEvents,
                committed.outcomes,
                [receipt.threadId, ...committed.ownershipThreadIds],
                Effect.void,
                input.expected === undefined ? effectOutbox.notifyAvailable() : Effect.void,
              ),
      );
      return result !== undefined;
    });

    // Untraced: the commit steps that call it have spans.
    const findOwningProject = Effect.fnUntraced(function* (threadId: ThreadId) {
      const [owner] = yield* sql<{ readonly projectId: ProjectId }>`
        SELECT project_id AS "projectId" FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `;
      return owner === undefined
        ? undefined
        : Option.getOrUndefined(yield* projectStore.get(owner.projectId));
    });

    // Runs in the commit transaction: a snooze racing this command is seen either whole or not at all.
    const wakeSnoozedProject = Effect.fn("orchestrationV2.EventSink.wakeSnoozedProject")(
      function* (input: {
        readonly eventId: EventId;
        readonly threadId: ThreadId;
        readonly commandId: CommandId;
        readonly acceptedAt: DateTime.Utc;
      }) {
        const project = yield* findOwningProject(input.threadId);
        if (
          project === undefined ||
          !ProjectStore.isProjectSnoozed(project, DateTime.toEpochMillis(input.acceptedAt))
        )
          return;
        const occurredAt = DateTime.formatIso(input.acceptedAt);
        const event = yield* eventStore.appendProjectEvent({
          eventId: input.eventId,
          aggregateKind: "project",
          aggregateId: project.projectId,
          type: "project.meta-updated",
          occurredAt,
          commandId: input.commandId,
          causationEventId: null,
          correlationId: input.commandId,
          metadata: {},
          payload: {
            projectId: project.projectId,
            snoozedUntil: null,
            snoozedAt: null,
            updatedAt: occurredAt,
          },
        });
        yield* projectStore.apply(event);
        return event;
      },
    );

    const commitCommandEffect = Effect.fn("orchestrationV2.EventSink.commitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0],
    ) {
      const threadPolicyOwners =
        input.commandType === "thread.context-policy.set" ||
        input.commandType === "thread.project.adopt-folder"
          ? new Set([input.threadId])
          : input.commandType === "thread.delete"
            ? new Set(
                input.events
                  .filter((event) => event.type === "thread.deleted")
                  .map((event) => event.threadId),
              )
            : undefined;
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
          if (input.writeComposerStop !== undefined) yield* input.writeComposerStop;
          const linkedCancel =
            input.piDurableCancelLinkedStart === undefined
              ? undefined
              : yield* PiDurableDeliveryStore.cancelLinkedStart({
                  threadId: input.threadId,
                  ...input.piDurableCancelLinkedStart,
                }).pipe(Effect.provideService(SqlClient.SqlClient, sql));

          // Untraced: commitCommand has the span.
          const rejectCommand = Effect.fnUntraced(function* (error: string) {
            const receipt: CommandReceiptStore.CommandReceiptV2 = {
              commandId: input.commandId,
              threadId: input.threadId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: yield* eventStore.latestSequence({ threadId: input.threadId }),
              status: "rejected",
              error,
            };
            yield* commandReceipts.upsert(receipt);
            return {
              receipt,
              storedEvents: [],
              committed: false as const,
              cancelledEffectIds: [],
            };
          });

          // Planning holds the thread's lock, not the project's.
          if (input.expectedProjectWakeAt !== undefined) {
            const project = yield* findOwningProject(input.threadId);
            const nowMs = DateTime.toEpochMillis(input.acceptedAt);
            if (
              ProjectStore.isProjectSnoozed(project, nowMs) ||
              ProjectStore.projectSnoozeWakeAt(project, nowMs) !== input.expectedProjectWakeAt
            ) {
              return yield* rejectCommand("The project was snoozed or woke before this settled.");
            }
          }

          // No receipt: the caller reuses this command id once the project wakes.
          if (
            input.requireProjectAwake === true &&
            ProjectStore.isProjectSnoozed(
              yield* findOwningProject(input.threadId),
              DateTime.toEpochMillis(input.acceptedAt),
            )
          ) {
            return yield* new EventSinkWriteError({
              commandId: input.commandId,
              eventCount: input.events.length,
              cause: "The project was snoozed before this could start.",
            });
          }

          // Planning does not lock the source. Once deletion commits, maintenance
          // can remove its checkpoints, so a new fork must not revive that history.
          if (input.commandType === "thread.fork") {
            const transfer = input.events.find(({ type }) => type === "context-transfer.created");
            const created = input.events.find(({ type }) => type === "thread.created");
            const sourceId =
              transfer?.type === "context-transfer.created" && transfer.payload.type === "fork"
                ? transfer.payload.sourceThreadId
                : created?.type === "thread.created" && created.payload.forkedFrom?.type === "run"
                  ? created.payload.forkedFrom.threadId
                  : undefined;
            if (sourceId !== undefined) {
              const source = yield* sql`
                SELECT 1 FROM orchestration_v2_projection_threads
                WHERE thread_id = ${sourceId} AND deleted_at IS NULL
              `;
              if (source.length === 0) {
                return yield* rejectCommand("Cannot fork a missing or deleted thread.");
              }
            }
          }

          const runId = input.updateDelegatedCompletionOnlyRunId;
          const releasedBindings = new Map<ProviderThreadId | null, ProviderInstanceId>();
          if (input.resetPiDurableAllowance === true) {
            for (const event of input.events) {
              if (event.type !== "run.created" && event.type !== "run.updated") continue;
              const { providerThreadId, providerInstanceId } = event.payload;
              if (providerThreadId === null || event.threadId !== input.threadId) continue;
              if (
                event.type === "run.created" &&
                event.payload.status === "starting" &&
                event.payload.queueHeld !== true
              ) {
                releasedBindings.set(providerThreadId, providerInstanceId);
                continue;
              }
              if (
                event.type !== "run.updated" ||
                event.payload.status !== "queued" ||
                event.payload.queueHeld !== false ||
                event.payload.activeAttemptId === null
              )
                continue;
              const previous = yield* projectionStore.getRun(event.threadId, event.payload.id);
              if (
                previous?.activeAttemptId === event.payload.activeAttemptId &&
                (previous.queueHeld === true || input.selectedPiDurableRunId === event.payload.id)
              ) {
                releasedBindings.set(providerThreadId, providerInstanceId);
              }
            }
          }
          const normalized = yield* normalizeEvents(
            runId === undefined
              ? input.events
              : yield* updateDelegatedCompletionOnly(input.events, (id) => id === runId),
          );
          const composerMessageId =
            input.rescueComposerMessageId !== undefined &&
            (yield* Effect.gen(function* () {
              const control = yield* rescueStore.readTrackedThread(input.threadId);
              return (
                control.spentSequence > control.promptSequence &&
                (yield* rescueStore.isNewMessage(input.rescueComposerMessageId!))
              );
            }))
              ? input.rescueComposerMessageId
              : undefined;
          if (input.expectedRescueStop !== undefined) {
            const current = yield* rescueStore.readThread(input.threadId);
            if (
              current.stopGeneration !== input.expectedRescueStop.stopGeneration ||
              current.receiptId !== input.expectedRescueStop.receiptId ||
              current.receiptRevision !== input.expectedRescueStop.receiptRevision
            ) {
              return yield* new ContextRescueError({
                threadId: input.threadId,
                reason: "stale-cut",
              });
            }
          }
          const stopLikeCommand =
            input.commandType === "run.interrupt" ||
            input.commandType === "thread.runtime-mode.set" ||
            input.commandType === "thread.background-work.settle";
          const stopsActiveRescue =
            stopLikeCommand &&
            (yield* Effect.gen(function* () {
              const current = yield* rescueStore.getCurrent(input.threadId);
              const phase = current?.record.receipt.phase;
              const rescueRunId = current?.record.receipt.runId;
              if (
                (phase !== "claimed" && phase !== "delivering") ||
                rescueRunId === null ||
                rescueRunId === undefined
              ) {
                return false;
              }
              return normalized.some(
                (event) =>
                  (event.type === "run.updated" &&
                    event.payload.id === rescueRunId &&
                    (event.payload.status === "interrupted" ||
                      event.payload.status === "cancelled")) ||
                  (event.type === "turn-item.updated" &&
                    event.payload.type === "run_interrupt_request" &&
                    event.payload.runId === rescueRunId),
              );
            }));
          const stopsRescue =
            input.commandType === "thread.stop" ||
            input.expectedRescueStop !== undefined ||
            stopsActiveRescue;
          const rescueBefore =
            stopsRescue || input.resumeContextRescue === true
              ? yield* rescueStore.readTrackedThread(input.threadId)
              : undefined;
          if (
            input.resumeContextRescue === true &&
            rescueBefore?.phase != null &&
            contextRescuePhaseBlocksQueue(rescueBefore.phase)
          ) {
            return yield* new ContextRescueError({ threadId: input.threadId, reason: "busy" });
          }
          const rescue = stopsRescue
            ? yield* rescueStore.stop(input.threadId)
            : input.resumeContextRescue === true
              ? yield* rescueStore.resume(input.threadId)
              : undefined;
          let { storedEvents, outcomes, ownershipThreadIds } = yield* appendProjectedEvents(
            normalized,
            input.commandId,
          );
          if (input.commandType === "queued-run.cancel" && linkedCancel === undefined) {
            for (const { event } of storedEvents) {
              if (
                event.type === "run.updated" &&
                event.payload.status === "cancelled" &&
                event.threadId === input.threadId &&
                event.payload.activeAttemptId !== null
              ) {
                yield* PiDurableDeliveryStore.clearSelectedStart(
                  event.threadId,
                  event.payload.id,
                  event.payload.activeAttemptId,
                ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              }
            }
          }
          if (rescue !== undefined) {
            const rescueEvents = [
              contextRescueMarker(rescue, input.acceptedAt),
              ...(yield* projectRescueQueueHolds(
                input.threadId,
                input.acceptedAt,
                stopsRescue ? "hold" : "release",
                rescueBefore?.queueHeld === true,
              )),
            ];
            const projected = yield* appendProjectedEvents(rescueEvents, input.commandId);
            storedEvents = [...storedEvents, ...projected.storedEvents];
            outcomes = [...outcomes, ...projected.outcomes];
            ownershipThreadIds = [
              input.threadId,
              ...ownershipThreadIds,
              ...projected.ownershipThreadIds,
            ];
          } else if (stopsRescue && rescueBefore?.queueHeld === true) {
            // The stop generation alone moved, and a holding receipt's Stop all stamp hashes it.
            ownershipThreadIds = [input.threadId, ...ownershipThreadIds];
          }
          if (composerMessageId !== undefined) {
            const committedMessage = storedEvents.find(
              ({ event }) =>
                event.type === "message.updated" && event.payload.id === composerMessageId,
            );
            const committedRun = storedEvents.find(
              ({ event }) =>
                event.type === "run.created" && event.payload.userMessageId === composerMessageId,
            );
            if (
              committedMessage?.event.type === "message.updated" &&
              committedRun?.event.type === "run.created" &&
              committedRun.event.payload.steerWhenReadyRunId === undefined &&
              committedMessage.event.payload.role === "user" &&
              committedMessage.event.payload.runId === committedRun.event.payload.id
            ) {
              yield* rescueStore.stampPrompt(
                committedMessage.event.payload,
                committedRun.event.payload,
                committedMessage.sequence,
              );
            }
          }
          for (const { event, sequence } of storedEvents) {
            if (event.type === "context-transfer.created") {
              const transfer = event.payload;
              if (input.commandType === "thread.fork" && transfer.type === "fork") {
                yield* rescueStore.spend(transfer.targetThreadId, sequence);
              } else if (
                input.commandType === "thread.merge_back" &&
                transfer.type === "merge_back"
              ) {
                const source = yield* rescueStore.readTrackedThread(transfer.sourceThreadId);
                if (source.spentSequence > source.promptSequence) {
                  yield* rescueStore.spend(transfer.targetThreadId, sequence);
                }
              }
            } else if (event.type === "thread.deleted") {
              yield* rescueStore.removeThread(event.threadId);
            } else if (
              event.type === "message.updated" &&
              (input.commandType === "queued-run.edit" ||
                input.commandType === "queued-message.promote-to-steer")
            ) {
              yield* rescueStore.invalidatePrompt(event.threadId, event.payload.id);
            } else if (
              input.commandType === "queued-message.promote-to-steer" &&
              event.type === "run.updated" &&
              (event.payload.steerWhenReadyRunId !== undefined ||
                event.payload.status === "cancelled")
            ) {
              yield* rescueStore.invalidatePrompt(event.threadId, event.payload.userMessageId);
            }
          }
          const withRescueClaims = yield* claimRescueSeeds(
            storedEvents,
            input.effects,
            input.commandId,
          );
          yield* admitRescueComposerPrompts(storedEvents, input.effects);
          // A Stop that changes nothing can still queue the stop of its delegated tasks.
          const sequence =
            withRescueClaims.at(-1)?.sequence ??
            (input.effects.length === 0 &&
            input.writeComposerStop === undefined &&
            input.commandType !== "thread.stop" &&
            input.commandType !== "queue.resume" &&
            input.expectedRescueStop === undefined
              ? undefined
              : yield* eventStore.latestSequence({ threadId: input.threadId }));
          if (sequence === undefined) {
            return yield* Effect.die(
              new Error(`Command ${input.commandId} produced no orchestration events.`),
            );
          }
          const resume = input.providerHostQueueResume;
          if (
            resume !== undefined &&
            (yield* projectionStore.getProviderHostQueueHold(resume.instanceId)) ===
              resume.holdSequence
          ) {
            yield* persistProviderHostQueueHold(resume.instanceId, false, input.acceptedAt);
            if (input.resetPiDurableAllowance === true)
              releasedBindings.set(null, resume.instanceId);
          }
          for (const [providerThreadId, instanceId] of releasedBindings) {
            yield* PiDurableDeliveryStore.resetAllowanceForQueueRelease(
              input.threadId,
              instanceId,
              providerThreadId,
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          }
          const selectedStartWake =
            input.selectedPiDurableRunId === undefined
              ? undefined
              : yield* PiDurableDeliveryStore.recordSelectedStart(
                  input.threadId,
                  input.selectedPiDurableRunId,
                  input.commandId,
                ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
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
          const recheckSource =
            input.piDurableQueueRecheckSource ?? selectedStartWake ?? linkedCancel?.steerEffectId;
          const recheck =
            recheckSource === undefined
              ? undefined
              : yield* PiDurableDeliveryStore.recordQueueRecheck(recheckSource).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                );
          const localHandoffs = yield* Effect.forEach(
            input.effects.flatMap((effect) =>
              effect.piDurableLocalHandoff === undefined ? [] : [effect.piDurableLocalHandoff],
            ),
            Effect.fnUntraced(function* (handoff) {
              if (!(yield* PiDurableDeliveryStore.sealNeverAuthorizedSteer(handoff))) return;
              const effectId = handoff.proof.identity.deliveryId;
              return {
                effectId,
                recheck: yield* PiDurableDeliveryStore.recordQueueRecheck(effectId),
              };
            }),
          ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          const cancellation = input.cancelUnsettledEffects;
          const cancelledEffectIds =
            cancellation === undefined
              ? []
              : yield* effectOutbox.cancelUnsettled({
                  threadId: input.threadId,
                  ...cancellation,
                });
          const cancelled = [...cancelledEffectIds, ...(linkedCancel?.cancelled ?? [])];
          if (cancellation?.effectTypes.includes("provider-turn.start")) {
            for (const { event } of storedEvents) {
              if (
                event.type !== "run.updated" ||
                event.payload.status !== "interrupted" ||
                event.threadId !== input.threadId ||
                event.payload.activeAttemptId === null
              )
                continue;
              cancelled.push(
                ...(yield* PiDurableDeliveryStore.cancelUnsentStart({
                  threadId: event.threadId,
                  runId: event.payload.id,
                  attemptId: event.payload.activeAttemptId,
                  reason: cancellation.reason,
                }).pipe(Effect.provideService(SqlClient.SqlClient, sql))),
              );
            }
          }
          if (stopsRescue && rescue !== undefined) {
            cancelled.push(contextRescueCancellationId(rescue.receipt.id));
          }
          const projectWake =
            input.wakeProjectEventId === undefined
              ? undefined
              : yield* wakeSnoozedProject({ ...input, eventId: input.wakeProjectEventId });
          return {
            receipt,
            projectWake,
            storedEvents: withRescueClaims,
            outcomes,
            ownershipThreadIds,
            committed: true as const,
            cancelledEffectIds: cancelled,
            localHandoffs,
            recheck,
          };
        }),
        (result) => {
          const notifyOutbox = Effect.gen(function* () {
            if (threadPolicyOwners !== undefined && result.committed) {
              for (const { event } of result.storedEvents) {
                if (!threadPolicyOwners.has(event.threadId)) continue;
                if (event.type === "thread.deleted") {
                  rememberThreadPolicyOwner(event.threadId, null);
                } else if (event.type === "thread.metadata-updated") {
                  const { projectId, contextPolicy, contextPolicyRevision, deletedAt } =
                    event.payload;
                  rememberThreadPolicyOwner(
                    event.threadId,
                    deletedAt === null
                      ? {
                          projectId,
                          ...(contextPolicy === undefined ? {} : { contextPolicy }),
                          ...(contextPolicyRevision === undefined ? {} : { contextPolicyRevision }),
                        }
                      : null,
                  );
                }
              }
            }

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
                Effect.gen(function* () {
                  if (result.projectWake !== undefined)
                    yield* eventStore.publishCommitted([result.projectWake]);
                  if (result.recheck !== undefined)
                    yield* PubSub.publish(piDurableQueueRechecks, result.recheck);
                  for (const local of result.localHandoffs) {
                    if (local === undefined) continue;
                    yield* effectOutbox.signalPiDurableSettlement(local.effectId);
                    if (local.recheck !== undefined)
                      yield* PubSub.publish(piDurableQueueRechecks, local.recheck);
                  }
                }),
              )
            : { orchestration: notifyOutbox };
        },
        threadPolicyOwners,
      );
      return {
        receipt: result.receipt,
        storedEvents: result.storedEvents,
        committed: result.committed,
        cancelledEffectCount: result.cancelledEffectIds.length,
      };
    });

    const commitThreadTaskStopEffect = <Receipt, E>(input: {
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly cancelPendingStarts: ReadonlyArray<ThreadTaskPendingStartCancellation>;
      readonly queueMutations?: ReadonlyArray<ThreadTaskQueueMutation>;
      readonly contextRescueStop?: ContextRescueStore.ContextRescueStopCut | null;
      readonly applyContextRescueStop?: true;
      readonly guardQueueSlots?: boolean;
      readonly verifyAuthorized?: Effect.Effect<boolean, E>;
      readonly beforeMutation?: Effect.Effect<{ readonly receipt: Receipt } | undefined, E>;
      readonly writeReceipt: Effect.Effect<Receipt, E>;
      readonly afterCommit?: (receipt: Receipt) => Effect.Effect<void>;
    }): Effect.Effect<CommitThreadTaskStopResult<Receipt>, EventSinkV2Error | E> =>
      commitThenPublish(
        [input.threadId, ...projectedThreadIds(input.events)],
        Effect.gen(function* () {
          const verifyAuthorized = Effect.gen(function* () {
            if (input.verifyAuthorized === undefined) return;
            const authorized = yield* input.verifyAuthorized.pipe(
              Effect.mapError((error) => new TaskStopReceiptCallbackError({ error })),
            );
            if (!authorized) {
              return yield* new TaskStopRollback({ result: { status: "policy_denied" } });
            }
          });
          if (input.beforeMutation !== undefined) {
            yield* verifyAuthorized;
            const replay = yield* input.beforeMutation.pipe(
              Effect.mapError((error) => new TaskStopReceiptCallbackError({ error })),
            );
            if (replay !== undefined) {
              return {
                status: "committed" as const,
                receipt: replay.receipt,
                storedEvents: [],
                outcomes: [],
                ownershipThreadIds: [],
                cancelledEffectIds: [],
                recheck: undefined,
              };
            }
          }
          const queueMutations = input.queueMutations ?? [];
          const queueRunIds = queueMutations.map(({ runId }) => runId);
          const occupiedSlot =
            input.guardQueueSlots === false || queueRunIds.length === 0
              ? sql`0`
              : sql`EXISTS (${PiDurableDeliveryStore.protectedSteerSlotsQuery(sql, input.threadId, queueRunIds)})`;
          const [thread] = yield* sql<{
            readonly deleted_at: string | null;
            readonly occupied_slot: number;
          }>`
            SELECT deleted_at, ${occupiedSlot} AS occupied_slot
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${input.threadId}
          `;
          if (thread === undefined || thread.deleted_at !== null) {
            return yield* new TaskStopRollback({ result: { status: "thread_deleted" } });
          }

          // Re-verify caller authority inside the SQLite write transaction so a concurrent
          // session revocation or link detach that commits before this writer wins atomically.
          if (input.beforeMutation === undefined) yield* verifyAuthorized;

          if (thread.occupied_slot === 1) {
            return yield* new TaskStopRollback({ result: { status: "queue_cas_missed" } });
          }
          const expectedRescue = input.contextRescueStop;
          if (expectedRescue !== undefined) {
            const observed = yield* rescueStore.readStopCut(input.threadId);
            if (
              observed?.receiptId !== expectedRescue?.receiptId ||
              observed?.receiptRevision !== expectedRescue?.receiptRevision ||
              observed?.stopGeneration !== expectedRescue?.stopGeneration
            ) {
              return yield* new TaskStopRollback({ result: { status: "queue_cas_missed" } });
            }
          }

          const cancelledEffectIds: Array<string> = [];
          const steerEffectIds: string[] = [];
          const linkedMailboxes: { readonly messageId: MessageId; readonly effectId: string }[] =
            [];
          for (const start of input.cancelPendingStarts) {
            const linked =
              start.linkedMessageId === undefined
                ? undefined
                : yield* PiDurableDeliveryStore.cancelLinkedStart({
                    threadId: input.threadId,
                    runId: start.runId,
                    attemptId: start.attemptId,
                    unclaimedEffectId: start.effectId,
                  }).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                    Effect.catchTags({ PiDurableDeliveryConflict: () => Effect.undefined }),
                  );
            if (linked !== undefined && start.linkedMessageId !== undefined) {
              steerEffectIds.push(linked.steerEffectId);
              linkedMailboxes.push({
                effectId: linked.steerEffectId,
                messageId: start.linkedMessageId,
              });
            }
            const cancelled =
              start.linkedMessageId !== undefined
                ? linked !== undefined
                : start.piDurable === true
                  ? (yield* PiDurableDeliveryStore.cancelUnsentStart({
                      threadId: input.threadId,
                      runId: start.runId,
                      attemptId: start.attemptId,
                      reason: start.reason,
                      unclaimedEffectId: start.effectId,
                    }).pipe(Effect.provideService(SqlClient.SqlClient, sql))).length > 0
                  : yield* effectOutbox.cancelPendingById({
                      effectId: start.effectId,
                      threadId: input.threadId,
                      runId: start.runId,
                      reason: start.reason,
                    });
            if (!cancelled) {
              return yield* new TaskStopRollback({
                result: {
                  status: "start_cas_missed",
                  missedRunId: start.runId,
                  missedEffectId: start.effectId,
                },
              });
            }
            // Confirm the initial attempt is still pending with no native admission or workspace prep.
            const initialEligible = yield* sql<{ readonly ok: number }>`
              SELECT 1 AS ok
              FROM orchestration_v2_projection_runs AS run
              JOIN orchestration_v2_projection_run_attempts AS attempt
                ON attempt.attempt_id = ${start.attemptId}
                AND attempt.thread_id = run.thread_id
                AND attempt.run_id = run.run_id
              WHERE run.run_id = ${start.runId}
                AND run.thread_id = ${input.threadId}
                AND run.status = 'starting'
                AND json_valid(run.payload_json)
                AND json_extract(run.payload_json, '$.activeAttemptId') = ${start.attemptId}
                AND attempt.attempt_ordinal = 1
                AND attempt.status = 'pending'
                AND attempt.provider_turn_id IS NULL
                AND NOT EXISTS (
                  SELECT 1
                  FROM orchestration_v2_projection_provider_turns AS turn
                  WHERE turn.thread_id = ${input.threadId}
                    AND turn.run_attempt_id = ${start.attemptId}
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.thread_id = ${input.threadId}
                    AND item.run_id = ${start.runId}
                    AND item.type = 'command_execution'
                    AND item.status IN ('pending', 'running')
                    AND json_valid(item.payload_json)
                    AND json_extract(item.payload_json, '$.input') = 'Preparing workspace'
                )
              LIMIT 1
            `;
            if (initialEligible.length === 0) {
              return yield* new TaskStopRollback({
                result: {
                  status: "start_cas_missed",
                  missedRunId: start.runId,
                  missedEffectId: start.effectId,
                },
              });
            }
            cancelledEffectIds.push(start.effectId);
          }

          for (const { runId, piDurable } of queueMutations) {
            if (piDurable?.cancelLinked !== true) continue;
            const linked = yield* PiDurableDeliveryStore.cancelLinkedStart({
              threadId: input.threadId,
              runId,
              attemptId: piDurable.attemptId,
            }).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.catchTags({
                PiDurableDeliveryConflict: () =>
                  Effect.fail(new TaskStopRollback({ result: { status: "queue_cas_missed" } })),
              }),
            );
            cancelledEffectIds.push(...linked.cancelled);
            steerEffectIds.push(linked.steerEffectId);
          }

          let appended =
            input.events.length === 0
              ? { storedEvents: [], outcomes: [], ownershipThreadIds: [] }
              : yield* appendProjectedEvents(yield* normalizeEvents(input.events), input.commandId);

          for (const { runId, piDurable } of queueMutations) {
            if (piDurable === undefined || piDurable.cancelLinked) continue;
            yield* PiDurableDeliveryStore.clearSelectedStart(
              input.threadId,
              runId,
              piDurable.attemptId,
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          }

          for (const mailbox of linkedMailboxes) {
            const plan = yield* planProtectedMailbox({
              ...mailbox,
              threadId: input.threadId,
              disposition: "disposed",
            });
            if (plan === undefined) continue;
            const settled = yield* appendProjectedEvents(plan.events, plan.commandId);
            appended = {
              storedEvents: [...appended.storedEvents, ...settled.storedEvents],
              outcomes: [...appended.outcomes, ...settled.outcomes],
              ownershipThreadIds: [...appended.ownershipThreadIds, ...settled.ownershipThreadIds],
            };
          }

          if (expectedRescue != null && input.applyContextRescueStop === true) {
            const rescue = yield* rescueStore.stop(input.threadId);
            if (rescue !== undefined) {
              const now = yield* DateTime.now;
              const settled = yield* appendProjectedEvents(
                [
                  contextRescueMarker(rescue, now),
                  ...(yield* projectRescueQueueHolds(
                    input.threadId,
                    now,
                    "hold",
                    expectedRescue.queueHeld,
                  )),
                ],
                input.commandId,
              );
              appended = {
                storedEvents: [...appended.storedEvents, ...settled.storedEvents],
                outcomes: [...appended.outcomes, ...settled.outcomes],
                ownershipThreadIds: [
                  input.threadId,
                  ...appended.ownershipThreadIds,
                  ...settled.ownershipThreadIds,
                ],
              };
              cancelledEffectIds.push(contextRescueCancellationId(rescue.receipt.id));
            } else {
              appended = {
                ...appended,
                ownershipThreadIds: [input.threadId, ...appended.ownershipThreadIds],
              };
            }
          }

          const receipt = yield* input.writeReceipt.pipe(
            Effect.mapError((error) => new TaskStopReceiptCallbackError({ error })),
          );

          let recheck: ThreadId | undefined;
          for (const effectId of steerEffectIds) {
            const recorded = yield* PiDurableDeliveryStore.recordQueueRecheck(effectId).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
            recheck = recorded ?? recheck;
          }

          return {
            status: "committed" as const,
            receipt,
            ...appended,
            cancelledEffectIds,
            recheck,
          };
        }),
        (result) => {
          const cancellations =
            result.cancelledEffectIds.length === 0
              ? Effect.void
              : effectOutbox
                  .signalCancellations(result.cancelledEffectIds)
                  .pipe(
                    Effect.andThen(
                      input.cancelPendingStarts.length > 0
                        ? effectOutbox.notifyPendingStartChanged([input.threadId])
                        : Effect.void,
                    ),
                  );
          const receiptCommitted = (input.afterCommit?.(result.receipt) ?? Effect.void).pipe(
            Effect.andThen(
              result.recheck === undefined
                ? Effect.void
                : PubSub.publish(piDurableQueueRechecks, result.recheck),
            ),
            Effect.asVoid,
          );
          return result.storedEvents.length === 0
            ? {
                orchestration: cancellations.pipe(Effect.andThen(receiptCommitted)),
                threadIds: result.ownershipThreadIds,
              }
            : storedEventPublication(
                result.storedEvents,
                result.outcomes,
                result.ownershipThreadIds,
                cancellations,
                receiptCommitted,
              );
        },
      ).pipe(
        Effect.map((result): CommitThreadTaskStopResult<Receipt> => ({
          status: "committed",
          receipt: result.receipt,
          storedEvents: result.storedEvents,
          cancelledEffectIds: result.cancelledEffectIds,
        })),
        Effect.catchIf(isTaskStopRollback, (rollback) => Effect.succeed(rollback.result)),
        Effect.mapError((error): EventSinkV2Error | E =>
          isTaskStopReceiptCallbackError(error)
            ? (error.error as E)
            : new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause: error,
              }),
        ),
        Effect.withSpan("orchestrationV2.EventSink.commitThreadTaskStop"),
      );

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
        const retirement =
          input.event.type === "project.deleted" ? input.retireProjectSkills : undefined;
        if (
          retirement !== undefined &&
          ((yield* CurrentProviderBatch) !== undefined || (yield* currentTransaction) !== undefined)
        ) {
          return yield* Effect.fail("Project retirement requires its own EventSink transaction.");
        }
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
              return {
                receipt: yield* existingProjectReceipt(input.commandId),
                event: undefined,
                cleanup: undefined,
              };
            }
            const event = yield* eventStore.appendProjectEvent(input.event);
            yield* projectStore.apply(event);
            if (input.registerCheckouts) yield* input.registerCheckouts;
            const cleanup = yield* retirement ?? Effect.void;
            const receipt = { ...reserved, resultSequence: event.sequence };
            yield* commandReceipts.upsert(receipt);
            return { receipt, event, cleanup };
          }),
          (result) =>
            result.event === undefined
              ? EMPTY_PUBLICATION
              : {
                  orchestration: eventStore.publishCommitted([result.event]),
                },
          undefined,
          retirement !== undefined,
        );
        if (result.cleanup !== undefined) yield* result.cleanup;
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
      const subscribe = Effect.gen(function* () {
        // Selective lifecycle waits (such as MCP child waits) stay on the type channel so
        // high-volume child transcript events never wake them; untyped viewers and command output
        // (`turn-item.updated`) streams route by thread.
        if (
          input?.threadId !== undefined &&
          (input.eventType === undefined || input.eventType === "turn-item.updated")
        ) {
          const channel = yield* RcMap.get(liveEventsByThread, input.threadId);
          return yield* PubSub.subscribe(channel);
        }
        if (input?.eventType === undefined) return yield* PubSub.subscribe(liveEvents);
        let pubsub = liveEventsByType.get(input.eventType);
        if (pubsub === undefined) {
          const created = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
          pubsub = liveEventsByType.get(input.eventType) ?? created;
          liveEventsByType.set(input.eventType, pubsub);
        }
        return yield* PubSub.subscribe(pubsub);
      });
      if (input?.bounded === true) {
        return replayAndBufferProjectedLiveEvents({
          subscribe,
          latestSequence: eventStore.latestSequence(),
          afterSequence,
          filter: matches,
          replay,
          project: projectStoredEventForWire,
        });
      }
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* subscribe;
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
      threadPolicyOwners?: ReadonlySet<ThreadId>,
      durable?: boolean,
    ) =>
      Effect.flatMap(Effect.andThen(requireOwnedTransaction, CurrentProviderBatch), (batch) =>
        batch === undefined
          ? coordinator.barrier(
              commitThenPublishNow(
                transaction,
                (committed) => publishCommit([publish(committed)]),
                threadPolicyOwners === undefined ? undefined : () => threadPolicyOwners,
                durable,
              ),
              threadIds,
            )
          : transaction.pipe(
              Effect.tap((committed) =>
                Effect.sync(() => {
                  batch.publish.push(publish(committed));
                  if (threadPolicyOwners !== undefined) {
                    batch.threadPolicyOwners ??= new Set();
                    for (const id of threadPolicyOwners) batch.threadPolicyOwners.add(id);
                  }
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
        () => batch.threadPolicyOwners,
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

    const planProtectedMailbox = Effect.fn("EventSink.planProtectedMailbox")(function* (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly effectId: string;
      readonly disposition: "delivered" | "disposed";
    }) {
      const { threadId, messageId, effectId, disposition } = input;
      const message = (yield* projectionStore.getMessagesById(threadId, [messageId])).get(
        messageId,
      );
      if (message?.delegatedCompletion === undefined) return;
      const { parentRunId } = message.delegatedCompletion;
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs", "subagents"], {
        runIds: [parentRunId],
        subagentRunIds: [parentRunId],
      });
      const now = yield* DateTime.now;
      const commandId = CommandId.make(
        disposition === "delivered"
          ? `command:mailbox-accepted:${effectId}`
          : `command:mailbox-disposed:${effectId}`,
      );
      const events = planProtectedMailboxSettlement({
        projection,
        message,
        disposition,
        now,
        nextMessageId: (generation) =>
          MessageId.make(`message:mailbox:${parentRunId}:${generation}`),
      });
      if (events.length === 0) return;
      return {
        commandId,
        commandType:
          disposition === "delivered"
            ? "notification.delivery.accept"
            : "delegated_task.completion-delivery.dispose",
        threadId,
        acceptedAt: now,
        events: events.map(
          (event, index) =>
            ({
              ...event,
              id: EventId.make(`event:${commandId}:${index}`),
            }) as OrchestrationV2DomainEvent,
        ),
        effects: [],
        updateDelegatedCompletionOnlyRunId: parentRunId,
      };
    });

    const settleProtectedMailbox = Effect.fn("EventSink.settleProtectedMailbox")(function* (
      input: Parameters<typeof planProtectedMailbox>[0],
    ) {
      const plan = yield* planProtectedMailbox(input);
      if (plan !== undefined) yield* commitCommandEffect(plan);
    });

    const commitPiDurableUnit: EventSinkV2Shape["commitPiDurableUnit"] = Effect.fn(
      "orchestrationV2.EventSink.commitPiDurableUnit",
    )(function* <E, R>(
      input: PiDurableDeliveryStore.PiDurableUnitCommit,
      work: Effect.Effect<unknown, E, R>,
    ) {
      if (
        (yield* CurrentProviderBatch) !== undefined ||
        (input.proof?.kind === "steer-seal" && input.handoff === undefined)
      ) {
        return "conflict" as const;
      }
      const writerError = (cause: unknown) => new EventSinkWriteError({ eventCount: 0, cause });
      return yield* withProviderBatch(
        Effect.gen(function* () {
          const status = yield* PiDurableDeliveryStore.checkUnit(input).pipe(
            Effect.mapError(writerError),
          );
          if (status !== "ready") return status;
          yield* work.pipe(Effect.provideService(InPiDurableUnit, true));
          if (input.handoff !== undefined) {
            yield* PiDurableDeliveryStore.checkHandoff(input.proof, input.handoff).pipe(
              Effect.mapError(writerError),
            );
          }
          if (input.proof !== undefined) {
            const settled = yield* PiDurableDeliveryStore.applyProof(
              input.boundary.owner,
              input.proof,
            ).pipe(Effect.mapError(writerError));
            if (input.handoff !== undefined && input.proof.kind === "steer-seal") {
              yield* PiDurableDeliveryStore.recordLinkedSteerStart(input.handoff, input.proof).pipe(
                Effect.mapError(writerError),
              );
            }
            if (
              input.proof.kind === "admission" &&
              input.proof.receipt.mode === "start" &&
              input.proof.receipt.status === "placed"
            ) {
              const recorded = yield* PiDurableDeliveryStore.getDelivery(
                input.boundary.effectId,
              ).pipe(Effect.mapError(writerError));
              if (
                recorded !== undefined &&
                (yield* PiDurableDeliveryStore.getLinkedSteerSeal(
                  recorded.runId,
                  recorded.attemptId,
                ).pipe(Effect.mapError(writerError))) !== undefined
              ) {
                yield* settleProtectedMailbox({
                  threadId: recorded.threadId,
                  messageId: MessageId.make(input.proof.identity.messageId),
                  effectId: recorded.effectId,
                  disposition: "delivered",
                }).pipe(Effect.mapError(writerError));
              }
            }
            if (settled) {
              const batch = yield* CurrentProviderBatch;
              batch?.publish.push({
                orchestration: effectOutbox.signalPiDurableSettlement(
                  input.proof.identity.deliveryId,
                ),
              });
              if (
                input.handoff !== undefined ||
                (input.proof.kind === "admission" &&
                  input.proof.receipt.mode === "steer" &&
                  input.proof.receipt.entry !== undefined)
              ) {
                const threadId = yield* PiDurableDeliveryStore.recordQueueRecheck(
                  input.proof.identity.deliveryId,
                ).pipe(Effect.mapError(writerError));
                if (threadId !== undefined) {
                  batch?.publish.push({
                    orchestration: PubSub.publish(piDurableQueueRechecks, threadId).pipe(
                      Effect.asVoid,
                    ),
                  });
                }
              }
            }
          }
          for (const wait of input.waits ?? []) {
            yield* PiDurableDeliveryStore.registerWait(input.boundary, wait).pipe(
              Effect.mapError(writerError),
            );
          }
          yield* PiDurableDeliveryStore.recordUnit(input).pipe(Effect.mapError(writerError));
          if (input.terminal === true) {
            const effectId = input.boundary.effectId;
            const targets = yield* PiDurableDeliveryStore.failedLinkedFollowUps(effectId).pipe(
              Effect.mapError(writerError),
            );
            let heldFollowUp = false;
            for (const { threadId, runId } of targets) {
              const run = yield* projectionStore
                .getRun(threadId, runId)
                .pipe(Effect.mapError(writerError));
              if (run === undefined) continue;
              const rescueHeld =
                hasLegacyQueueHold(run) &&
                (yield* rescueStore.readTrackedThread(threadId).pipe(Effect.mapError(writerError)))
                  .queueHeld;
              const held = addQueueHold(run, "automatic", rescueHeld);
              if (held === run) continue;
              yield* writeEffect({
                events: [
                  {
                    id: EventId.make(`event:pi-durable-failure-hold:${effectId}:${runId}`),
                    type: "run.updated",
                    threadId,
                    runId,
                    occurredAt: yield* DateTime.now,
                    providerInstanceId: run.providerInstanceId,
                    payload: held,
                  },
                ],
                effects: [],
              }).pipe(Effect.mapError(writerError));
              heldFollowUp = true;
            }
            const released = yield* PiDurableDeliveryStore.releaseUnsentSteersForTerminalStart(
              effectId,
            ).pipe(Effect.mapError(writerError));
            if (heldFollowUp || released)
              yield* publishProtectedSteerProgress(effectId, false, true);
          }
          return "committed" as const;
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      );
    });

    const protectedSteerWriterError = (cause: unknown) =>
      new EventSinkWriteError({ eventCount: 0, cause });
    const recordProtectedSteerHandoff = Effect.fn("EventSink.recordProtectedSteerHandoff")(
      function* (
        { followUp }: PiDurableDeliveryStore.PiDurableProtectedSteerState,
        proof: Parameters<typeof PiDurableDeliveryStore.recordUnsentProtectedSteer>[0],
        handoff: PiDurableDeliveryStore.PiDurableUnitCommit["handoff"],
      ) {
        if (
          handoff === undefined ||
          handoff.runId !== followUp.runId ||
          handoff.attemptId !== followUp.attemptId ||
          handoff.rootNodeId !== followUp.rootNodeId ||
          handoff.queueOrdinal !== followUp.queueOrdinal
        )
          return yield* new PiDurableDeliveryStore.PiDurableDeliveryConflict({
            effectId: proof.identity.deliveryId,
          });
        yield* PiDurableDeliveryStore.checkHandoff(proof, handoff);
        yield* PiDurableDeliveryStore.recordLinkedSteerStart(handoff, proof);
      },
      Effect.mapError(protectedSteerWriterError),
    );
    const publishProtectedSteerProgress = Effect.fn("EventSink.publishProtectedSteerProgress")(
      function* (effectId: string, settled: boolean, terminal: boolean) {
        const batch = yield* CurrentProviderBatch;
        if (settled) {
          batch?.publish.push({ orchestration: effectOutbox.signalPiDurableSettlement(effectId) });
        }
        if (terminal) {
          if (!settled) batch?.publish.push({ orchestration: effectOutbox.notifyAvailable() });
          const threadId = yield* PiDurableDeliveryStore.recordQueueRecheck(effectId);
          if (threadId !== undefined) {
            batch?.publish.push({
              orchestration: PubSub.publish(piDurableQueueRechecks, threadId).pipe(Effect.asVoid),
            });
          }
        }
      },
      Effect.mapError(protectedSteerWriterError),
    );

    const commitPiDurableProtectedSteer: EventSinkV2Shape["commitPiDurableProtectedSteer"] =
      Effect.fn("orchestrationV2.EventSink.commitPiDurableProtectedSteer")(
        function* (owner, proof, work) {
          const apply = Effect.gen(function* () {
            const checked = yield* PiDurableDeliveryStore.checkProtectedSteerProof(
              owner,
              proof,
            ).pipe(Effect.mapError(protectedSteerWriterError));
            if (typeof checked === "string") return checked;
            const { disposition, state, held, preserveWithdrawal } = checked;
            const handoff = yield* work(state, disposition, held, preserveWithdrawal).pipe(
              Effect.provideService(InPiDurableUnit, true),
            );
            if (held && handoff?.held !== true)
              return yield* protectedSteerWriterError(
                new PiDurableDeliveryStore.PiDurableDeliveryConflict({
                  effectId: proof.identity.deliveryId,
                }),
              );
            if (proof.kind === "steer-seal")
              yield* recordProtectedSteerHandoff(state, proof, handoff);
            const settled = yield* PiDurableDeliveryStore.recordProtectedSteerProof({
              owner,
              proof,
              disposition,
            }).pipe(Effect.mapError(protectedSteerWriterError));
            if (disposition === "placed" || (disposition === "withdrawn" && !preserveWithdrawal)) {
              yield* settleProtectedMailbox({
                threadId: state.delivery.threadId,
                messageId: MessageId.make(state.request.identity.messageId),
                effectId: state.delivery.effectId,
                disposition: disposition === "placed" ? "delivered" : "disposed",
              }).pipe(Effect.mapError(protectedSteerWriterError));
            }
            yield* publishProtectedSteerProgress(
              proof.identity.deliveryId,
              settled,
              disposition !== "queued",
            );
            return "committed" as const;
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          return yield* (yield* CurrentProviderBatch) === undefined
            ? withProviderBatch(apply)
            : apply;
        },
      );
    const sealPiDurableUnsentProtectedSteer: EventSinkV2Shape["sealPiDurableUnsentProtectedSteer"] =
      Effect.fn("orchestrationV2.EventSink.sealPiDurableUnsentProtectedSteer")(
        function* (claim, work) {
          const apply = Effect.gen(function* () {
            const checked = yield* PiDurableDeliveryStore.checkUnsentProtectedSteer(claim).pipe(
              Effect.mapError(protectedSteerWriterError),
            );
            if (checked === undefined) return "conflict" as const;
            const { state, proof, held, missingFollowUp } = checked;
            if (missingFollowUp) {
              yield* PiDurableDeliveryStore.recordUnsentProtectedSteer(proof, "withdrawn").pipe(
                Effect.mapError(protectedSteerWriterError),
              );
              yield* settleProtectedMailbox({
                threadId: state.delivery.threadId,
                messageId: MessageId.make(state.request.identity.messageId),
                effectId: claim.effectId,
                disposition: "disposed",
              }).pipe(Effect.mapError(protectedSteerWriterError));
              yield* publishProtectedSteerProgress(claim.effectId, true, true);
              return "committed" as const;
            }
            const handoff = yield* work(state, proof, held).pipe(
              Effect.provideService(InPiDurableUnit, true),
            );
            if (held && !handoff.held)
              return yield* protectedSteerWriterError(
                new PiDurableDeliveryStore.PiDurableDeliveryConflict({ effectId: claim.effectId }),
              );
            yield* recordProtectedSteerHandoff(state, proof, handoff);
            yield* PiDurableDeliveryStore.recordUnsentProtectedSteer(proof, "follow-up").pipe(
              Effect.mapError(protectedSteerWriterError),
            );
            yield* publishProtectedSteerProgress(claim.effectId, true, true);
            return "committed" as const;
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          return yield* (yield* CurrentProviderBatch) === undefined
            ? withProviderBatch(apply)
            : apply;
        },
      );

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
      readThreadContextPolicy,
      holdProviderHostQueue: Effect.fn("EventSink.holdProviderHostQueue")(
        function* (instanceId) {
          const now = yield* DateTime.now;
          yield* sql.withTransaction(persistProviderHostQueueHold(instanceId, true, now));
        },
        Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 1, cause })),
      ),
      consumeProviderEvents: coordinator.consume,
      withProviderBatch,
      commitPiDurableUnit,
      commitPiDurableProtectedSteer,
      sealPiDurableUnsentProtectedSteer,
      getPiDurableProtectedSteer: (effectId) =>
        PiDurableDeliveryStore.getProtectedSteer(effectId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      pendingPiDurableProtectedSteerSlots: (threadId) =>
        PiDurableDeliveryStore.pendingProtectedSteerSlots(threadId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      authorizePiDurableProtectedSteer: (...args) =>
        sql
          .withTransaction(
            PiDurableDeliveryStore.authorizeProtectedSteer(...args).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            ),
          )
          .pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      afterPiDurableCommit: Effect.fn("EventSink.afterPiDurableCommit")(function* (effect) {
        const batch = yield* CurrentProviderBatch;
        if (batch === undefined || !(yield* InPiDurableUnit)) return yield* effect;
        batch.publish.push({ orchestration: effect });
      }),
      releasePiDurableDelivery: (input) =>
        commitThenPublishNow(
          Effect.gen(function* () {
            const released = yield* PiDurableDeliveryStore.releaseDelivery(input);
            const threadId = released
              ? yield* PiDurableDeliveryStore.recordQueueRecheck(input.effectId)
              : undefined;
            return { released, threadId };
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
          ({ released, threadId }) =>
            (released ? effectOutbox.notifyAvailable() : Effect.void).pipe(
              Effect.andThen(
                threadId === undefined
                  ? Effect.void
                  : PubSub.publish(piDurableQueueRechecks, threadId).pipe(Effect.asVoid),
              ),
            ),
        ).pipe(
          Effect.map(({ released }) => released),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      piDurableQueueRechecks: Stream.fromPubSub(piDurableQueueRechecks),
      pendingPiDurableQueueRechecks: (threadId) =>
        PiDurableDeliveryStore.pendingQueueRechecks(threadId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      consumePiDurableQueueRecheck: (input) =>
        PiDurableDeliveryStore.consumeQueueRecheck(input).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      getPiDurableWait: (...args) =>
        PiDurableDeliveryStore.getWait(...args).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      authorizePiDurableDecision: (...args) =>
        sql
          .withTransaction(
            PiDurableDeliveryStore.authorizeDecision(...args).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            ),
          )
          .pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      settlePiDurableDecision: (input) =>
        commitThenPublishNow(
          PiDurableDeliveryStore.settleDecision(input).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
          (settled) =>
            settled
              ? effectOutbox.signalPiDurableSettlement(input.decision.responseEffectId)
              : Effect.void,
        ).pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      getPiDurableCursor: (...args) =>
        PiDurableDeliveryStore.getCursor(...args).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      getPiDurableDelivery: (effectId) =>
        PiDurableDeliveryStore.getDelivery(effectId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      getPiDurableLinkedSteerSeal: (...args) =>
        PiDurableDeliveryStore.getLinkedSteerSeal(...args).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      getPiDurableLinkedReadiness: (...args) =>
        PiDurableDeliveryStore.getLinkedReadiness(...args).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      parkPiDurableLinkedStart: (...args) =>
        commitThenPublishNow(
          PiDurableDeliveryStore.parkLinkedStart(...args).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
          (parked) => (parked ? effectOutbox.notifyAvailable() : Effect.void),
        ).pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      findPiDurableAutomaticLinkedStarts: (threadId) =>
        PiDurableDeliveryStore.findAutomaticLinkedStarts(threadId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      findPiDurableCausalQueueHolds: (...args) =>
        PiDurableDeliveryStore.findCausalQueueHolds(...args).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      getPiDurableSelectedStart: (...args) =>
        PiDurableDeliveryStore.getSelectedStart(...args).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      getPiDurableAdmittedStart: (...args) =>
        PiDurableDeliveryStore.getAdmittedStart(...args).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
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
      invalidateContextPolicyBinding: (input) =>
        invalidateContextPolicyBindingEffect(input).pipe(
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 1, cause })),
        ),
      updateClaudeLaunchBinding: (input) =>
        updateClaudeLaunchBindingEffect(input).pipe(
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 1, cause })),
        ),
      commitContextRescue: (input) =>
        commitContextRescue(input).pipe(
          Effect.mapError((cause) =>
            isContextRescueError(cause)
              ? cause
              : new EventSinkWriteError({ eventCount: input.events?.length ?? 0, cause }),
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
      findThreadTaskStopState: Effect.fn("EventSink.findThreadTaskStopState")(function* (threadId) {
        const [row] = yield* sql<{
          readonly deleted_at: string | null;
          readonly has_steers: number;
        }>`
          SELECT deleted_at, EXISTS (
            SELECT 1 FROM orchestration_v2_pi_durable_deliveries
            WHERE thread_id = ${threadId} AND operation = 'steer'
          ) AS has_steers
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        );
        if (row !== undefined)
          return { deleted: row.deleted_at !== null, hasPiDurableSteers: row.has_steers === 1 };
      }),
      hasPiDurableLinkedStart: (runId) =>
        PiDurableDeliveryStore.hasLinkedStart(runId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause })),
        ),
      commitThreadTaskStop: commitThreadTaskStopEffect,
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
export const layerFromStores = layerBase.pipe(Layer.provide(ContextRescueStore.layer));

export const layer: Layer.Layer<
  EventSinkV2,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = layerFromStores.pipe(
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
