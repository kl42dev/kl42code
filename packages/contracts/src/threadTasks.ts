import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  CommandId,
  EnvironmentId,
  hasUnknownUnionTag,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import type { TeamHostProfile } from "./teamHostAccess.ts";
import { OrchestrationV2QueueHoldReasons } from "./orchestrationV2.ts";
import { ThreadPullRequestKey } from "./threadPullRequest.ts";

export const THREAD_TASKS_MAX_FRAME_BYTES = 12 * 1024;
/** @public Budget for the Tasks producer. */
export const THREAD_TASKS_MAX_ROW_BYTES = 768;
/** @public Budget for the Tasks planner. */
export const THREAD_TASKS_MAX_LOCATOR_BYTES = 192;

export const threadTasksJsonBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

const maxJsonBytes = (limit: number) =>
  Schema.makeFilter((value: unknown) => threadTasksJsonBytes(value) <= limit, {
    expected: `at most ${limit} encoded JSON bytes`,
  });

const frameBudget = maxJsonBytes(THREAD_TASKS_MAX_FRAME_BYTES);
export const REMOTE_COMPOSER_STOP_MAX_TARGETS = 8;
const remoteStopState = Schema.Literals(["pending", "confirmed", "unverified"]);
const remoteStopReason = Schema.Literals([
  "removed",
  "cancelled",
  "already_ended",
  "phase_unsupported",
  "unproven_binding",
  "stale_generation",
  "mode_limit",
  "thread_deleted",
  "peer_offline",
  "peer_unsupported",
  "cohort_exceeded",
  "local_work",
  "unverified",
]);
const remoteStopKey = { threadId: ThreadId, commandId: CommandId };
export const SubscribeRemoteComposerStopInput = Schema.Struct(remoteStopKey).check(
  maxJsonBytes(4096),
);
export type SubscribeRemoteComposerStopInput = typeof SubscribeRemoteComposerStopInput.Type;
export const DispatchGuardedRemoteComposerStopInput = Schema.Struct({
  ...remoteStopKey,
  type: Schema.Literal("thread.stop"),
  remoteStopMode: Schema.Literal("guarded"),
}).check(maxJsonBytes(4096));
export type DispatchGuardedRemoteComposerStopInput =
  typeof DispatchGuardedRemoteComposerStopInput.Type;

const feedback = {
  ...remoteStopKey,
  version: Schema.Literal(1),
  settled: Schema.Boolean,
  presentationState: remoteStopState,
};

export const RemoteComposerStopFeedbackV1 = Schema.Union([
  Schema.Struct({
    ...feedback,
    audience: Schema.Literal("ordinary"),
    entries: Schema.Array(
      Schema.Struct({
        presentationState: remoteStopState,
        reason: Schema.optionalKey(remoteStopReason),
        destinationLabel: Schema.optionalKey(Schema.String),
        child: Schema.optionalKey(
          Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
        ),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(REMOTE_COMPOSER_STOP_MAX_TARGETS)),
  }),
  Schema.Struct({ ...feedback, audience: Schema.Literal("trusted-operator") }),
]).check(frameBudget);
export type RemoteComposerStopFeedbackV1 = typeof RemoteComposerStopFeedbackV1.Type;

const title = Schema.String.check(
  Schema.makeFilter((value) => new TextEncoder().encode(value).byteLength <= 128),
);
const timestamp = Schema.DateTimeUtcFromString;
const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const ThreadTaskKey = sha256;
export type ThreadTaskKey = typeof ThreadTaskKey.Type;
export const ThreadTaskGeneration = sha256;
export type ThreadTaskGeneration = typeof ThreadTaskGeneration.Type;
export const ThreadTaskRequestId = Schema.String.check(Schema.isUUID());
export type ThreadTaskRequestId = typeof ThreadTaskRequestId.Type;

const boundedLocator = maxJsonBytes(THREAD_TASKS_MAX_LOCATOR_BYTES);
const RunLocator = Schema.Struct({ kind: Schema.Literal("run"), runId: RunId }).check(
  boundedLocator,
);
const SubagentLocator = Schema.Struct({ kind: Schema.Literal("subagent"), taskId: NodeId }).check(
  boundedLocator,
);
const RegistrationLocator = Schema.Struct({
  kind: Schema.Literal("registration"),
  registrationKey: ThreadTaskKey,
});
const WatchLocator = Schema.Struct({
  kind: Schema.Literal("watch"),
  ...ThreadPullRequestKey.fields,
}).check(boundedLocator);
const ScheduleLocator = Schema.Struct({
  kind: Schema.Literal("schedule"),
  scheduleId: ScheduledTaskId,
}).check(boundedLocator);
export const ThreadTaskLocator = Schema.Union([
  RunLocator,
  SubagentLocator,
  RegistrationLocator,
  WatchLocator,
  ScheduleLocator,
]);
export type ThreadTaskLocator = typeof ThreadTaskLocator.Type;

const runActions = ["removeQueued", "cancelStart", "interruptTurn", "forceStop"] as const;
const subagentActions = [
  "stopNativeChild",
  "stopWorkflow",
  "removeQueuedDelegate",
  "cancelDelegateStart",
  "interruptDelegatedTurn",
  "removeQueuedRemoteDelegate",
  "cancelRemoteDelegateStart",
  "interruptRemoteDelegatedTurn",
] as const;
const scheduleActions = ["pauseSchedule", "resumeSchedule"] as const;
export const ThreadTaskAction = Schema.Literals([
  ...runActions,
  ...subagentActions,
  "stopBackgroundCommand",
  "unwatch",
  ...scheduleActions,
]);
export type ThreadTaskAction = typeof ThreadTaskAction.Type;

const rowSelection = <A extends Schema.Top, L extends Schema.Top>(action: A, locator: L) =>
  Schema.Struct({
    kind: Schema.Literal("row"),
    action,
    locator,
    expectedGeneration: ThreadTaskGeneration,
  });

export const ThreadTaskRowSelectionV1 = Schema.Union([
  rowSelection(Schema.Literals(runActions), RunLocator),
  rowSelection(Schema.Literals(subagentActions), SubagentLocator),
  rowSelection(Schema.Literal("stopBackgroundCommand"), RegistrationLocator),
  rowSelection(Schema.Literal("unwatch"), WatchLocator),
  rowSelection(Schema.Literals(scheduleActions), ScheduleLocator),
]);
export type ThreadTaskRowSelectionV1 = typeof ThreadTaskRowSelectionV1.Type;

export const ThreadTaskSelectionV1 = Schema.Union([
  ThreadTaskRowSelectionV1,
  Schema.Struct({ kind: Schema.Literal("all"), actionSetStamp: sha256 }),
]);
export type ThreadTaskSelectionV1 = typeof ThreadTaskSelectionV1.Type;

export const ApplyThreadTaskActionInputV1 = Schema.Struct({
  threadId: ThreadId,
  requestId: ThreadTaskRequestId,
  selection: ThreadTaskSelectionV1,
});
export type ApplyThreadTaskActionInputV1 = typeof ApplyThreadTaskActionInputV1.Type;

export const ThreadTaskQueuePolicy = Schema.Literals(["hold", "clear"]);
export type ThreadTaskQueuePolicy = typeof ThreadTaskQueuePolicy.Type;

export interface ThreadTasksPolicy {
  readonly stopAllQueuePolicy: ThreadTaskQueuePolicy;
  readonly allowTrustedOperatorTasksStopAll: boolean;
}

/** @public Server planning and client admission share these defaults. */
export const DEFAULT_THREAD_TASKS_POLICY: ThreadTasksPolicy = {
  stopAllQueuePolicy: "hold",
  allowTrustedOperatorTasksStopAll: true,
};

export type ThreadTaskAudience = "ordinary" | TeamHostProfile | "linked";
export type ThreadTaskPermissionClass = ThreadTaskAction | "all";

const trustedOperatorActions: ReadonlySet<ThreadTaskAction> = new Set([
  "removeQueued",
  "cancelStart",
  "interruptTurn",
  "stopNativeChild",
  "stopWorkflow",
  "stopBackgroundCommand",
  "forceStop",
  "removeQueuedDelegate",
  "cancelDelegateStart",
  "interruptDelegatedTurn",
]);

export function threadTaskPermissionClass(
  selection: ThreadTaskSelectionV1,
): ThreadTaskPermissionClass {
  return selection.kind === "all" ? "all" : selection.action;
}

/** Resolves the role and action policy after the destination's scope check. */
export function resolveThreadTaskPermission(
  audience: ThreadTaskAudience,
  action: ThreadTaskPermissionClass,
  policy = DEFAULT_THREAD_TASKS_POLICY,
):
  | { readonly kind: "row" }
  | { readonly kind: "all"; readonly queuePolicy: ThreadTaskQueuePolicy }
  | null {
  if (audience === "viewer" || audience === "linked") return null;
  if (action === "all") {
    if (audience === "trusted-operator" && !policy.allowTrustedOperatorTasksStopAll) return null;
    return {
      kind: "all",
      queuePolicy: audience === "trusted-operator" ? "hold" : policy.stopAllQueuePolicy,
    };
  }
  return audience === "ordinary" || trustedOperatorActions.has(action) ? { kind: "row" } : null;
}

const optionalDetail = <Value extends Schema.Top>(
  value: Value,
  isFutureVariant: (raw: unknown) => boolean,
) =>
  Schema.optionalKey(Schema.Unknown).pipe(
    Schema.decodeTo(
      Schema.optionalKey(value),
      SchemaTransformation.transformOptional({
        decode: (raw) => Option.filter(raw, (entry) => !isFutureVariant(entry)),
        encode: (encoded) => encoded,
      }),
    ),
  );

const optionalDetailLiterals = <const Values extends ReadonlyArray<string>>(values: Values) => {
  const schema = Schema.Literals(values);
  const isKnown = Schema.is(schema);
  return optionalDetail(schema, (raw) => typeof raw === "string" && !isKnown(raw));
};

export const ThreadTaskOutcomeV1 = Schema.Union([
  Schema.Struct({ state: Schema.Literal("accepted") }),
  Schema.Struct({
    state: Schema.Literal("outstanding"),
    reason: Schema.Literals([
      "awaiting_provider",
      "awaiting_peer",
      "peer_offline",
      "original_runtime_lost",
      "timeout_unverified",
      "earlier_stop_unverified",
    ]),
    canSend: Schema.Boolean,
    canSettle: Schema.Boolean,
  }),
  Schema.Struct({
    state: Schema.Literal("confirmed"),
    disposition: Schema.Literals([
      "removed",
      "held",
      "unwatched",
      "paused",
      "resumed",
      "interrupted",
      "cancelled",
      "detached",
      "disposed",
    ]),
  }),
  Schema.Struct({
    state: Schema.Literal("ended"),
    terminalStatus: optionalDetailLiterals([
      "completed",
      "failed",
      "cancelled",
      "interrupted",
      "removed",
      "promoted",
    ]),
  }),
  Schema.Struct({
    state: Schema.Literal("refused"),
    reason: Schema.Literals([
      "stale_generation",
      "stale_action_set",
      "ownership_mismatch",
      "mode_limit",
      "link_revoked",
      "policy_denied",
      "thread_deleted",
      "schedule_expired",
    ]),
  }),
  Schema.Struct({
    state: Schema.Literal("unsupported"),
    reason: Schema.Literals([
      "provider_unsupported",
      "phase_unsupported",
      "peer_unsupported",
      "unproven_binding",
    ]),
  }),
  Schema.Struct({
    state: Schema.Literal("failed"),
    reason: Schema.Literals(["execution_failed", "request_rejected", "unissued_runtime_lost"]),
    retryable: Schema.Boolean,
  }),
]);
export type ThreadTaskOutcomeV1 = typeof ThreadTaskOutcomeV1.Type;

export const ThreadTaskStopSummaryV1 = Schema.Struct({
  operationId: ThreadTaskRequestId,
  revision: NonNegativeInt,
  selectionKind: Schema.Literals(["row", "all"]),
  settled: Schema.Boolean,
  requestedAt: timestamp,
  totals: Schema.Struct({
    accepted: NonNegativeInt,
    outstanding: NonNegativeInt,
    confirmed: NonNegativeInt,
    ended: NonNegativeInt,
    refused: NonNegativeInt,
    unsupported: NonNegativeInt,
    failed: NonNegativeInt,
  }),
});
export type ThreadTaskStopSummaryV1 = typeof ThreadTaskStopSummaryV1.Type;

const ThreadTaskStopTargetAction = Schema.Union([
  ThreadTaskAction,
  Schema.Literals(["holdQueued", "closeCompletionCohort"]),
]);

export const ThreadTaskStopTargetV1 = Schema.Struct({
  ordinal: NonNegativeInt,
  rowKey: ThreadTaskKey,
  action: ThreadTaskStopTargetAction,
  expectedGeneration: Schema.optionalKey(ThreadTaskGeneration),
  leader: Schema.optionalKey(
    Schema.Struct({
      operationId: ThreadTaskRequestId,
      ordinal: NonNegativeInt,
    }),
  ),
  outcome: ThreadTaskOutcomeV1,
});
export type ThreadTaskStopTargetV1 = typeof ThreadTaskStopTargetV1.Type;

export const ApplyThreadTaskActionResultV1 = Schema.Struct({
  version: Schema.Literal(1),
  receipt: ThreadTaskStopSummaryV1,
});
export type ApplyThreadTaskActionResultV1 = typeof ApplyThreadTaskActionResultV1.Type;

const cursor = Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512)));
export const GetThreadTaskStopInputV1 = Schema.Struct({
  threadId: ThreadId,
  page: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("targets"), operationId: ThreadTaskRequestId, cursor }),
    Schema.Struct({ kind: Schema.Literal("history"), cursor }),
  ]),
});
export type GetThreadTaskStopInputV1 = typeof GetThreadTaskStopInputV1.Type;

export const ThreadTaskStopPageV1 = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("targets"),
    operationId: ThreadTaskRequestId,
    revision: NonNegativeInt,
    targets: Schema.Array(ThreadTaskStopTargetV1).check(Schema.isMaxLength(20)),
    cursor,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("history"),
    receipts: Schema.Array(ThreadTaskStopSummaryV1).check(Schema.isMaxLength(20)),
    cursor,
  }),
]).check(frameBudget);
export type ThreadTaskStopPageV1 = typeof ThreadTaskStopPageV1.Type;

export const ThreadTasksAvailability = Schema.Literals([
  "complete",
  "permission_denied",
  "offline",
  "expired",
  "unsupported",
  "incomplete",
  "owner_unknown",
  "provenance_mismatch",
  "not_found",
]);
export type ThreadTasksAvailability = typeof ThreadTasksAvailability.Type;

export const ThreadTasksSourceV1 = Schema.Struct({
  key: ThreadTaskKey,
  kind: Schema.Literals(["peer", "schedules", "provider"]),
  availability: ThreadTasksAvailability,
  label: Schema.optionalKey(title),
});
export type ThreadTasksSourceV1 = typeof ThreadTasksSourceV1.Type;

export const ThreadTaskQueueOrigin = Schema.Literals([
  "delegatedCompletion",
  "providerNotification",
  "scheduled",
  "human",
  "agent",
  "server",
]);
export type ThreadTaskQueueOrigin = typeof ThreadTaskQueueOrigin.Type;

const readOnlyControl = Schema.Struct({
  kind: Schema.Literal("readOnly"),
  reason: Schema.Literals([
    "read_only",
    "permission_denied",
    "provider_unsupported",
    "phase_unsupported",
    "peer_unsupported",
    "owner_unknown",
    "unproven_binding",
    "locator_too_long",
    "awaiting_input",
    "offline",
    "schedule_expired",
  ]),
});
const rowNavigation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("thread"),
    environmentId: EnvironmentId,
    threadId: ThreadId,
  }),
  Schema.Struct({ kind: Schema.Literal("run"), runId: RunId }),
  Schema.Struct({ kind: Schema.Literal("message"), messageId: MessageId }),
  Schema.Struct({ kind: Schema.Literal("request"), requestId: RuntimeRequestId }),
  Schema.Struct({ kind: Schema.Literal("item"), itemId: TurnItemId }),
  Schema.Struct({ kind: Schema.Literal("schedule"), scheduleId: ScheduledTaskId }),
  SubagentLocator,
  WatchLocator,
]);
const hasNavigationKind = Schema.is(Schema.Struct({ kind: Schema.String }));
const hasUnknownNavigationKind = hasUnknownUnionTag(rowNavigation.members, "kind");
const rowStop = Schema.Struct({
  operationId: ThreadTaskRequestId,
  outcome: ThreadTaskOutcomeV1,
});
const hasStopState = Schema.is(Schema.Struct({ outcome: Schema.Struct({ state: Schema.String }) }));
const hasUnknownOutcomeState = hasUnknownUnionTag(ThreadTaskOutcomeV1.members, "state");
const rowFields = {
  key: ThreadTaskKey,
  sourceKey: Schema.optionalKey(ThreadTaskKey),
  title: Schema.optionalKey(title),
  startedAt: Schema.optionalKey(timestamp),
  control: Schema.Union([ThreadTaskRowSelectionV1, readOnlyControl]),
  stop: optionalDetail(rowStop, (raw) => hasStopState(raw) && hasUnknownOutcomeState(raw.outcome)),
  navigation: optionalDetail(
    rowNavigation,
    (raw) => hasNavigationKind(raw) && hasUnknownNavigationKind(raw),
  ),
};
const activeItemStatus = Schema.Literals(["pending", "running", "waiting"]);
// Targeted cuts correlate this locator independently of inspection access.
const subagentIdentity = Schema.optionalKey(SubagentLocator);

export const ThreadTasksRowV1 = Schema.Union([
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("run"),
    status: Schema.Literals([
      "preparing",
      "starting",
      "running",
      "waiting",
      "draining",
      "unresponsive",
    ]),
  }),
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("queue"),
    status: Schema.Literals(["waiting", "held"]),
    holdReasons: Schema.optionalKey(OrchestrationV2QueueHoldReasons),
    origin: ThreadTaskQueueOrigin,
    ordinal: PositiveInt,
    queuePosition: Schema.optionalKey(Schema.NullOr(PositiveInt)),
    requestedAt: timestamp,
    delivery: optionalDetailLiterals(["start", "send", "steer"]),
  }),
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("request"),
    request: Schema.Literals(["approval", "question", "link"]),
    parentKey: Schema.optionalKey(ThreadTaskKey),
  }),
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("tool"),
    tool: Schema.Literals(["tool", "command", "compaction"]),
    status: activeItemStatus,
  }),
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("background"),
    work: Schema.Literals(["command", "monitor", "tool", "image", "task", "providerHint"]),
    status: Schema.Literals(["running", "waiting", "lastReported"]),
  }),
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("native"),
    work: Schema.Literals(["subagent", "workflow"]),
    status: activeItemStatus,
    subagent: subagentIdentity,
    phase: Schema.optionalKey(title),
    disposesNestedWork: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("child"),
    status: Schema.Literals(["active", "unknown"]),
  }),
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("delegate"),
    subagent: subagentIdentity,
    parentKey: Schema.optionalKey(ThreadTaskKey),
    status: Schema.Literals(["queued", "starting", "running", "waiting", "owedStop", "unknown"]),
  }),
  Schema.Struct({ ...rowFields, kind: Schema.Literal("completionWake") }),
  Schema.Struct({ ...rowFields, kind: Schema.Literal("watch") }),
  Schema.Struct({
    ...rowFields,
    kind: Schema.Literal("schedule"),
    status: Schema.Literals(["enabled", "paused", "expired"]),
    trigger: Schema.Literals(["interval", "fixed_time", "once", "webhook"]),
    dispatching: Schema.optionalKey(Schema.Literal(true)),
    nextRunAt: Schema.optionalKey(timestamp),
  }),
]).check(maxJsonBytes(THREAD_TASKS_MAX_ROW_BYTES));
export type ThreadTasksRowV1 = typeof ThreadTasksRowV1.Type;

export const ThreadTasksStopAllV1 = Schema.Struct({
  actionSetStamp: sha256,
  queuePolicy: ThreadTaskQueuePolicy,
  targets: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals([
        "queue",
        "completionWake",
        "run",
        "native",
        "background",
        "delegate",
        "watch",
      ]),
      count: PositiveInt,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(7)),
  excludedCount: NonNegativeInt,
});
export type ThreadTasksStopAllV1 = typeof ThreadTasksStopAllV1.Type;

const entry = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("row"), row: ThreadTasksRowV1 }),
  Schema.Struct({ kind: Schema.Literal("source"), source: ThreadTasksSourceV1 }),
  Schema.Struct({ kind: Schema.Literal("receipt"), receipt: ThreadTaskStopSummaryV1 }),
]);
const removal = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["row", "source"]), key: ThreadTaskKey }),
  Schema.Struct({ kind: Schema.Literal("receipt"), key: ThreadTaskRequestId }),
]);

const frame = {
  version: Schema.Literal(1),
  epoch: ThreadTaskRequestId,
  revision: NonNegativeInt,
};
export const ThreadTasksFrameV1 = Schema.Union([
  Schema.Struct({
    ...frame,
    kind: Schema.Literal("reset"),
    totalCount: NonNegativeInt,
    ownerAvailability: ThreadTasksAvailability,
  }),
  Schema.Struct({
    ...frame,
    kind: Schema.Literal("rows"),
    index: NonNegativeInt,
    entries: Schema.Array(entry).check(Schema.isMinLength(1)),
  }),
  Schema.Struct({
    ...frame,
    kind: Schema.Literal("patch"),
    baseRevision: NonNegativeInt,
    index: NonNegativeInt,
    upserts: Schema.Array(entry),
    removes: Schema.Array(removal),
  }),
  Schema.Struct({
    ...frame,
    kind: Schema.Literal("ready"),
    totalCount: NonNegativeInt,
    finalChunkIndex: Schema.NullOr(NonNegativeInt),
    stopAll: Schema.optionalKey(ThreadTasksStopAllV1),
  }),
]).check(frameBudget);
export type ThreadTasksFrameV1 = typeof ThreadTasksFrameV1.Type;

export const SubscribeThreadTasksInputV1 = Schema.Struct({
  threadId: ThreadId,
  targets: Schema.optionalKey(
    Schema.Array(ThreadTaskLocator).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
});
export type SubscribeThreadTasksInputV1 = typeof SubscribeThreadTasksInputV1.Type;

export class ThreadTasksError extends Schema.TaggedError<ThreadTasksError>()("ThreadTasksError", {
  reason: Schema.Literals([
    "unavailable",
    "unsupported",
    "incompatible",
    "thread_not_found",
    "conflict",
    "request_conflict",
    "receipt_not_found",
  ]),
}) {}
