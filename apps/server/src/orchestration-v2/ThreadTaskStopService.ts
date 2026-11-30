// @effect-diagnostics-next-line nodeBuiltinImport:off -- Canonical task generations and request digests hash synchronously via SHA-256.
import * as NodeCrypto from "node:crypto";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_THREAD_TASKS_POLICY,
  resolveThreadTaskPermission,
  threadTaskPermissionClass,
  ThreadTasksError,
  type ApplyThreadTaskActionInputV1,
  type ApplyThreadTaskActionResultV1,
  type EnvironmentId,
  type GetThreadTaskStopInputV1,
  type MessageId,
  type NodeId,
  type OrchestrationV2DelegatedCompletionTaskDeliveryState,
  type PeerDelegatedStopRequestV1,
  type PeerThreadTaskStopSelectionV1,
  type RunAttemptId,
  type RunId,
  type ScheduledTaskId,
  type ServerAuthPolicy,
  type ThreadId,
  type ThreadPullRequestKey,
  type ThreadTaskAction,
  type ThreadTaskAudience,
  type ThreadTaskGeneration,
  type ThreadTaskKey,
  type ThreadTaskLocator,
  type ThreadTaskOutcomeV1,
  type ThreadTaskQueueOrigin,
  type ThreadTaskQueuePolicy,
  type ThreadTaskRequestId,
  type ThreadTaskRowSelectionV1,
  type ThreadTasksPolicy,
  type ThreadTasksSourceV1,
  type ThreadTasksStopAllV1,
  type ThreadTaskStopPageV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTaskStopTargetV1,
} from "@t3tools/contracts";
import {
  teamHostAllowsProfile,
  teamHostProfileForPermissions,
} from "@t3tools/contracts/teamHostAccess";
import type {
  ProviderAdapterV2ExactWorkHandle,
  ProviderAdapterV2ExactWorkOwner,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { sessionAllowedByDestinationPolicy } from "../auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  OrchestratorV2,
  type ThreadTaskStopBeforePlanDecision,
  type ThreadTaskStopPlanTargetInput,
} from "./Orchestrator.ts";
import {
  ThreadTasksService,
  type ThreadTaskActiveWork,
  type ThreadTaskOwner,
  type ThreadTasksAuthority,
} from "./ThreadTasksService.ts";
import {
  isTerminalThreadTaskOutcome,
  summarizeThreadTaskOperation,
  ThreadTaskStopStore,
  type InsertThreadTaskStopOperationResult,
  type InsertThreadTaskStopTargetInput,
  type ThreadTaskStopTargetKind,
} from "./ThreadTaskStopStore.ts";

/** @public Run-level execution fence shared by planner and orchestrator. */
export type RunStopFence =
  | {
      readonly kind: "queue";
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly attemptId: RunAttemptId | null;
      readonly queueGeneration: string;
      readonly origin: ThreadTaskQueueOrigin;
      readonly held: boolean;
    }
  | {
      readonly kind: "initialStart";
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly effectId: string;
    }
  | {
      readonly kind: "provider";
      readonly handle: ProviderAdapterV2ExactWorkHandle;
    };

/** @public Row-level exact execution fence for local, provider, schedule, watch, and delegate stops. */
export type ThreadTaskRowFence =
  | RunStopFence
  | {
      readonly kind: "watch";
      readonly key: ThreadPullRequestKey;
      readonly watchGeneration: string;
    }
  | {
      readonly kind: "schedule";
      readonly scheduleId: ScheduledTaskId;
      readonly configGeneration: string;
    }
  | {
      readonly kind: "localDelegate";
      readonly taskId: NodeId;
      readonly child: ThreadTaskOwner;
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly execution:
        | Exclude<RunStopFence, { readonly kind: "provider" }>
        | {
            readonly kind: "provider";
            readonly handle: Extract<
              ProviderAdapterV2ExactWorkHandle,
              { readonly action: "interruptTurn" }
            >;
          };
    }
  | {
      readonly kind: "remoteDelegate";
      readonly taskId: NodeId;
      readonly child: ThreadTaskOwner;
      readonly selection: PeerThreadTaskStopSelectionV1;
    }
  | {
      readonly kind: "force";
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly binding: ProviderAdapterV2ExactWorkOwner;
      readonly unresponsiveGeneration: string;
      readonly scopeIncarnation?: string;
    };

/** @public Open delegated-completion cohort fence for aggregate Stop all closure. */
export type CompletionCohortFence = {
  readonly kind: "completionCohort";
  readonly parentRunId: RunId;
  readonly nextGeneration: number;
  readonly deliveryMessageId: MessageId | null;
  readonly members: ReadonlyArray<{
    readonly taskId: NodeId;
    readonly state: OrchestrationV2DelegatedCompletionTaskDeliveryState;
    readonly observedByRunId: RunId | null;
  }>;
};

export type ThreadTaskCandidate = {
  readonly rowKey: ThreadTaskKey;
  readonly owner: ThreadTaskOwner;
} & (
  | {
      readonly kind: "row";
      readonly selection: ThreadTaskRowSelectionV1;
      readonly fence: ThreadTaskRowFence;
    }
  | {
      readonly kind: "completionCohort";
      readonly expectedGeneration: ThreadTaskGeneration;
      readonly fence: CompletionCohortFence;
    }
);

/** @public Planned target paired with its disposition. */
export type PlannedTarget = {
  readonly candidate: ThreadTaskCandidate;
  readonly disposition: "apply" | "hold";
};

/** @public Refusal outcome discriminant. */
export type ThreadTaskStopRefusal = Extract<ThreadTaskOutcomeV1, { readonly state: "refused" }>;

/** @public Terminal evidence outcome discriminant. */
export type ThreadTaskStopTerminalEvidence = Extract<
  ThreadTaskOutcomeV1,
  { readonly state: "confirmed" | "ended" }
>;

export type ThreadTaskStopPlan =
  | {
      readonly kind: "ready";
      readonly targets: ReadonlyArray<PlannedTarget>;
      readonly stopAll?: ThreadTasksStopAllV1;
    }
  | { readonly kind: "refused"; readonly outcome: ThreadTaskStopRefusal };

/** @public Owner thread and caller authority context. */
export type ThreadTaskStopContext = {
  readonly owner: ThreadTaskOwner;
  readonly authority: ThreadTasksAuthority;
};

export type ThreadTaskIssueTarget = ThreadTaskStopContext & {
  readonly operationId: ThreadTaskRequestId;
  readonly ordinal: number;
} & (
    | { readonly kind: "tasks"; readonly target: PlannedTarget }
    | {
        readonly kind: "composer";
        readonly request: Extract<PeerDelegatedStopRequestV1, { readonly kind: "composer" }>;
      }
  );

export interface ThreadTaskStopReader {
  readonly read: (
    input: ThreadTaskStopContext & { readonly request: GetThreadTaskStopInputV1 },
  ) => Effect.Effect<ThreadTaskStopPageV1, ThreadTasksError>;
  readonly recent: (
    input: ThreadTaskStopContext,
  ) => Effect.Effect<ReadonlyArray<ThreadTaskStopSummaryV1>, ThreadTasksError>;
}

export interface ThreadTaskStopIssuer {
  /** Publish late proof against this committed target even when its original request ended. */
  readonly issue: (input: {
    readonly target: ThreadTaskIssueTarget;
    readonly recordEvidence: (
      evidence: ThreadTaskStopTerminalEvidence,
    ) => Effect.Effect<void, ThreadTasksError>;
  }) => Effect.Effect<ThreadTaskOutcomeV1, ThreadTasksError>;
}

/** @public Optional provider/force stop issuer implemented in WP2b (no fallback when absent). */
export class ThreadTaskProviderStopIssuer extends Context.Service<
  ThreadTaskProviderStopIssuer,
  ThreadTaskStopIssuer
>()("t3/orchestration-v2/ThreadTaskStopService/ThreadTaskProviderStopIssuer") {}

/** @public Remote/peer stop issuer contract with optional status-only receiver receipt read. */
export interface ThreadTaskRemoteStopIssuerShape extends ThreadTaskStopIssuer {
  /**
   * Status-only read of the receiver's receipt for a target that was already issued when further
   * sends are no longer authorized. Never sends or mutates remote state; returns null when the
   * peer link does not authorize reading or the receipt is unavailable.
   */
  readonly readReceipt?: (input: {
    readonly target: ThreadTaskIssueTarget;
    readonly recordEvidence: (
      evidence: ThreadTaskStopTerminalEvidence,
    ) => Effect.Effect<void, ThreadTasksError>;
  }) => Effect.Effect<ThreadTaskOutcomeV1 | null, ThreadTasksError>;
}

/** @public Optional remote/peer delegated stop issuer implemented in WP2c/WP2d (no fallback when absent). */
export class ThreadTaskRemoteStopIssuer extends Context.Service<
  ThreadTaskRemoteStopIssuer,
  ThreadTaskRemoteStopIssuerShape
>()("t3/orchestration-v2/ThreadTaskStopService/ThreadTaskRemoteStopIssuer") {}

/** @public Optional server Tasks policy switch-point override (defaults to DEFAULT_THREAD_TASKS_POLICY). */
export class ThreadTasksPolicyService extends Context.Service<
  ThreadTasksPolicyService,
  ThreadTasksPolicy
>()("t3/orchestration-v2/ThreadTaskStopService/ThreadTasksPolicyService") {}

/** @public The locked planning, receipt and issue port implemented in WP2a. */
export class ThreadTaskStopService extends Context.Service<
  ThreadTaskStopService,
  ThreadTaskStopReader &
    ThreadTaskStopIssuer & {
      readonly plan: (
        input: ThreadTaskStopContext & {
          readonly selection: ApplyThreadTaskActionInputV1["selection"];
          readonly work: ThreadTaskActiveWork;
          readonly policy: ThreadTasksPolicy;
        },
      ) => Effect.Effect<ThreadTaskStopPlan, ThreadTasksError>;
      readonly apply: (
        input: ThreadTaskStopContext & { readonly request: ApplyThreadTaskActionInputV1 },
      ) => Effect.Effect<ApplyThreadTaskActionResultV1, ThreadTasksError>;
    }
>()("t3/orchestration-v2/ThreadTaskStopService") {}

/** @public Isolated async worker lane servicing committed Tasks stop targets. */
export class ThreadTaskStopWorker extends Context.Service<
  ThreadTaskStopWorker,
  {
    readonly awaitWork: Effect.Effect<void>;
    readonly runOnce: Effect.Effect<boolean, ThreadTasksError>;
    readonly nextClaimableAt: Effect.Effect<Option.Option<DateTime.Utc>, ThreadTasksError>;
    readonly hasWorkForDrain: Effect.Effect<boolean, ThreadTasksError>;
  }
>()("t3/orchestration-v2/ThreadTaskStopService/ThreadTaskStopWorker") {}

const APPLY_REQUEST_METHOD = "applyThreadTaskAction";
const isThreadTasksError = Schema.is(ThreadTasksError);
const mapUnavailable = () => new ThreadTasksError({ reason: "unavailable" });

function normalizeCanonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeCanonicalValue);
  }
  if (DateTime.isDateTime(value)) {
    return DateTime.formatIso(value);
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .toSorted(([left], [right]) => left.localeCompare(right));
  const normalized: Record<string, unknown> = {};
  for (const [key, entryValue] of entries) {
    normalized[key] = normalizeCanonicalValue(entryValue);
  }
  return normalized;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeCanonicalValue(value));
}

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

/** @public Derives a deterministic 64-hex SHA-256 generation token for an owner, action, and fence. */
export function computeThreadTaskGeneration(input: {
  readonly destinationEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly action: ThreadTaskAction | "closeCompletionCohort";
  readonly fence: ThreadTaskRowFence | CompletionCohortFence;
}): ThreadTaskGeneration {
  const normalizedFence =
    input.fence.kind === "queue"
      ? {
          kind: "queue",
          runId: input.fence.runId,
          messageId: input.fence.messageId,
          attemptId: input.fence.attemptId,
          queueGeneration: input.fence.queueGeneration,
          origin: input.fence.origin,
          // Individual queue generations are preserved across hold/reorder; Stop all hashes held separately.
        }
      : input.fence.kind === "completionCohort"
        ? {
            ...input.fence,
            members: [...input.fence.members].toSorted((a, b) => a.taskId.localeCompare(b.taskId)),
          }
        : input.fence;

  return sha256Hex(
    canonicalJson({
      v: 1,
      destinationEnvironmentId: input.destinationEnvironmentId,
      threadId: input.threadId,
      action: input.action,
      fence: normalizedFence,
    }),
  ) as ThreadTaskGeneration;
}

/** @public Canonical digest binding a request UUID replay to method, destination, thread, principal, and selection. */
export function computeThreadTaskRequestDigest(input: {
  readonly method: string;
  readonly destinationEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly principal: string;
  readonly selection: ApplyThreadTaskActionInputV1["selection"];
}): string {
  return sha256Hex(
    canonicalJson({
      v: 1,
      method: input.method,
      destinationEnvironmentId: input.destinationEnvironmentId,
      threadId: input.threadId,
      principal: input.principal,
      selection: input.selection,
    }),
  );
}

/** @public Compares two typed row locators for exact structural equality. */
export function threadTaskLocatorsEqual(
  left: ThreadTaskLocator,
  right: ThreadTaskLocator,
): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "run":
      return right.kind === "run" && left.runId === right.runId;
    case "subagent":
      return right.kind === "subagent" && left.taskId === right.taskId;
    case "registration":
      return right.kind === "registration" && left.registrationKey === right.registrationKey;
    case "watch":
      return (
        right.kind === "watch" &&
        left.host === right.host &&
        left.repository === right.repository &&
        left.number === right.number
      );
    case "schedule":
      return right.kind === "schedule" && left.scheduleId === right.scheduleId;
  }
}

function targetActionForPlannedTarget(target: PlannedTarget): ThreadTaskStopTargetV1["action"] {
  if (target.candidate.kind === "completionCohort") {
    return "closeCompletionCohort";
  }
  if (target.candidate.fence.kind === "queue" && target.disposition === "hold") {
    return "holdQueued";
  }
  return target.candidate.selection.action;
}

function expectedGenerationForCandidate(candidate: ThreadTaskCandidate): ThreadTaskGeneration {
  return candidate.kind === "completionCohort"
    ? candidate.expectedGeneration
    : candidate.selection.expectedGeneration;
}

type StopAllSummaryTargetKind = ThreadTasksStopAllV1["targets"][number]["kind"];

function stopAllSummaryKindForTarget(target: PlannedTarget): StopAllSummaryTargetKind {
  if (target.candidate.kind === "completionCohort") {
    return "completionWake";
  }
  switch (target.candidate.selection.action) {
    case "removeQueued":
      return "queue";
    case "cancelStart":
    case "interruptTurn":
    case "forceStop":
      return "run";
    case "stopNativeChild":
    case "stopWorkflow":
      return "native";
    case "stopBackgroundCommand":
      return "background";
    case "removeQueuedDelegate":
    case "cancelDelegateStart":
    case "interruptDelegatedTurn":
    case "removeQueuedRemoteDelegate":
    case "cancelRemoteDelegateStart":
    case "interruptRemoteDelegatedTurn":
      return "delegate";
    case "unwatch":
      return "watch";
    case "pauseSchedule":
    case "resumeSchedule":
      return "queue";
  }
}

const STOP_ALL_KIND_ORDER: ReadonlyArray<StopAllSummaryTargetKind> = [
  "queue",
  "completionWake",
  "run",
  "native",
  "background",
  "delegate",
  "watch",
];

/** @public Computes the opaque action-set stamp over planned aggregate targets, queue policy, audience, and source availability. */
export function computeThreadTaskActionSetStamp(input: {
  readonly owner: ThreadTaskOwner;
  readonly audience: ThreadTaskAudience;
  readonly queuePolicy: ThreadTaskQueuePolicy;
  readonly targets: ReadonlyArray<PlannedTarget>;
  readonly excludedCount: number;
  readonly sources?: ReadonlyArray<ThreadTasksSourceV1>;
  readonly contextRescueStop?: ThreadTaskActiveWork["contextRescueStop"];
}): ThreadTaskGeneration {
  const canonicalSources = (input.sources ?? [])
    .map((source) => ({
      key: source.key,
      kind: source.kind,
      availability: source.availability,
    }))
    .toSorted((left, right) => left.key.localeCompare(right.key));

  const canonicalTargets = input.targets
    .map((target) => ({
      rowKey: target.candidate.rowKey,
      owner: target.candidate.owner,
      action: targetActionForPlannedTarget(target),
      disposition: target.disposition,
      expectedGeneration: expectedGenerationForCandidate(target.candidate),
      ...(target.candidate.kind === "row" && target.candidate.fence.kind === "queue"
        ? { held: target.candidate.fence.held }
        : {}),
    }))
    .toSorted((left, right) => {
      const rowCmp = left.rowKey.localeCompare(right.rowKey);
      if (rowCmp !== 0) return rowCmp;
      const actionCmp = left.action.localeCompare(right.action);
      if (actionCmp !== 0) return actionCmp;
      return left.disposition.localeCompare(right.disposition);
    });

  return sha256Hex(
    canonicalJson({
      v: 1,
      environmentId: input.owner.environmentId,
      threadId: input.owner.threadId,
      audience: input.audience,
      queuePolicy: input.queuePolicy,
      excludedCount: input.excludedCount,
      sources: canonicalSources,
      targets: canonicalTargets,
      ...(input.contextRescueStop === undefined
        ? {}
        : { contextRescueStop: input.contextRescueStop }),
    }),
  ) as ThreadTaskGeneration;
}

/** @public Planned aggregate Stop all result shared by WP1b snapshots and WP2a locked validation. */
export type ThreadTaskStopAllPlan =
  | { readonly kind: "denied" }
  | {
      readonly kind: "empty";
      readonly queuePolicy: ThreadTaskQueuePolicy;
      readonly excludedCount: number;
    }
  | {
      readonly kind: "ready";
      readonly queuePolicy: ThreadTaskQueuePolicy;
      readonly targets: ReadonlyArray<PlannedTarget>;
      readonly stopAll: ThreadTasksStopAllV1;
    };

/**
 * @public Single picker classifying active-work candidates for Stop all under the resolved policy
 * and caller audience. Excludes schedules, Force escalations, unauthorized actions, and already-held
 * durable queues under the hold policy.
 */
export function planThreadTasksStopAll(input: {
  readonly owner: ThreadTaskOwner;
  readonly audience: ThreadTaskAudience;
  readonly work: ThreadTaskActiveWork;
  readonly policy?: ThreadTasksPolicy;
}): ThreadTaskStopAllPlan {
  const policy = input.policy ?? DEFAULT_THREAD_TASKS_POLICY;
  const aggregatePermission = resolveThreadTaskPermission(input.audience, "all", policy);
  if (aggregatePermission === null || aggregatePermission.kind !== "all") {
    return { kind: "denied" };
  }
  const queuePolicy = aggregatePermission.queuePolicy;
  const sourceByKey = new Map(input.work.sources.map((source) => [source.key, source]));
  const rowByKey = new Map(input.work.rows.map((row) => [row.key, row]));

  const plannedTargets: Array<PlannedTarget> = [];
  for (const candidate of input.work.candidates) {
    const row = rowByKey.get(candidate.rowKey);
    if (row?.sourceKey !== undefined) {
      const source = sourceByKey.get(row.sourceKey);
      if (source !== undefined && source.availability !== "complete") {
        continue;
      }
    }

    if (candidate.kind === "completionCohort") {
      plannedTargets.push({ candidate, disposition: "apply" });
      continue;
    }

    const action = candidate.selection.action;
    if (action === "pauseSchedule" || action === "resumeSchedule" || action === "forceStop") {
      continue;
    }
    if (resolveThreadTaskPermission(input.audience, action, policy) === null) {
      continue;
    }

    if (candidate.fence.kind === "queue") {
      const isWakeOrNotification =
        candidate.fence.origin === "delegatedCompletion" ||
        candidate.fence.origin === "providerNotification";
      if (isWakeOrNotification) {
        plannedTargets.push({ candidate, disposition: "apply" });
      } else if (queuePolicy === "hold") {
        const holdReasons = row?.kind === "queue" ? row.holdReasons : undefined;
        if (
          !candidate.fence.held ||
          (holdReasons?.includes("context_rescue") && !holdReasons.includes("tasks_stop"))
        ) {
          plannedTargets.push({ candidate, disposition: "hold" });
        }
      } else {
        plannedTargets.push({ candidate, disposition: "apply" });
      }
      continue;
    }

    plannedTargets.push({ candidate, disposition: "apply" });
  }

  // Stable deterministic target order: queues first (preserving the reader's canonical server
  // queue delivery order), then cohorts, then local/async work.
  const rowOrder = new Map<ThreadTaskKey, number>(
    input.work.rows.map((row, index) => [row.key, index]),
  );
  const candidateOrder = new Map<PlannedTarget, number>(
    plannedTargets.map((entry, index) => [entry, index]),
  );
  plannedTargets.sort((left, right) => {
    const rank = (entry: PlannedTarget): number => {
      if (entry.candidate.kind === "completionCohort") return 1;
      switch (entry.candidate.fence.kind) {
        case "queue":
          return 0;
        case "watch":
          return 2;
        case "initialStart":
          return 3;
        case "provider":
          return 4;
        case "localDelegate":
          return 5;
        case "remoteDelegate":
          return 6;
        case "force":
          return 7;
        case "schedule":
          return 8;
      }
    };
    const leftRank = rank(left);
    const rightRank = rank(right);
    const rankDiff = leftRank - rightRank;
    if (rankDiff !== 0) return rankDiff;
    if (leftRank === 0) {
      const leftOrder = rowOrder.get(left.candidate.rowKey) ?? candidateOrder.get(left) ?? 0;
      const rightOrder = rowOrder.get(right.candidate.rowKey) ?? candidateOrder.get(right) ?? 0;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      const candDiff = (candidateOrder.get(left) ?? 0) - (candidateOrder.get(right) ?? 0);
      if (candDiff !== 0) return candDiff;
    }
    const keyCmp = left.candidate.rowKey.localeCompare(right.candidate.rowKey);
    if (keyCmp !== 0) return keyCmp;
    return targetActionForPlannedTarget(left).localeCompare(targetActionForPlannedTarget(right));
  });

  const plannedRowKeys = new Set(plannedTargets.map((target) => target.candidate.rowKey));
  let excludedCount = 0;
  for (const row of input.work.rows) {
    if (row.kind === "schedule") continue;
    if (!plannedRowKeys.has(row.key)) {
      excludedCount += 1;
    }
  }

  if (plannedTargets.length === 0) {
    return { kind: "empty", queuePolicy, excludedCount };
  }

  const countsByKind = new Map<StopAllSummaryTargetKind, number>();
  for (const target of plannedTargets) {
    const kind = stopAllSummaryKindForTarget(target);
    countsByKind.set(kind, (countsByKind.get(kind) ?? 0) + 1);
  }
  const summaryTargets: Array<{ readonly kind: StopAllSummaryTargetKind; readonly count: number }> =
    [];
  for (const kind of STOP_ALL_KIND_ORDER) {
    const count = countsByKind.get(kind);
    if (count !== undefined && count > 0) {
      summaryTargets.push({ kind, count });
    }
  }

  const actionSetStamp = computeThreadTaskActionSetStamp({
    owner: input.owner,
    audience: input.audience,
    queuePolicy,
    targets: plannedTargets,
    excludedCount,
    sources: input.work.sources,
    contextRescueStop: input.work.contextRescueStop,
  });

  return {
    kind: "ready",
    queuePolicy,
    targets: plannedTargets,
    stopAll: {
      actionSetStamp,
      queuePolicy,
      targets: summaryTargets,
      excludedCount,
    },
  };
}

function targetKindForFence(
  fence: ThreadTaskRowFence | CompletionCohortFence,
): ThreadTaskStopTargetKind {
  switch (fence.kind) {
    case "queue":
    case "initialStart":
    case "watch":
    case "schedule":
    case "completionCohort":
      return "sync";
    case "provider":
      return "provider";
    case "force":
      return "force";
    case "localDelegate":
      return "local_delegate";
    case "remoteDelegate":
      return "remote_delegate";
  }
}

function coalesceKeyForTarget(owner: ThreadTaskOwner, target: PlannedTarget): string | null {
  const kind = targetKindForFence(target.candidate.fence);
  if (kind === "sync") return null;
  return sha256Hex(
    canonicalJson({
      v: 1,
      environmentId: owner.environmentId,
      threadId: owner.threadId,
      targetKind: kind,
      action: targetActionForPlannedTarget(target),
      expectedGeneration: expectedGenerationForCandidate(target.candidate),
    }),
  );
}

function syntheticRowKeyForMissingLocator(
  owner: ThreadTaskOwner,
  locator: ThreadTaskLocator,
): ThreadTaskKey {
  return sha256Hex(
    canonicalJson({
      v: 1,
      kind: "missing-locator",
      environmentId: owner.environmentId,
      threadId: owner.threadId,
      locator,
    }),
  ) as ThreadTaskKey;
}

type SerializedAsyncTargetPayload =
  | {
      readonly version: 1;
      readonly kind: "tasks";
      readonly owner: ThreadTaskOwner;
      readonly authority: ThreadTasksAuthority;
      readonly target: PlannedTarget;
    }
  | {
      readonly version: 1;
      readonly kind: "composer";
      readonly owner: ThreadTaskOwner;
      readonly authority: ThreadTasksAuthority;
      readonly request: Extract<PeerDelegatedStopRequestV1, { readonly kind: "composer" }>;
    };

function encodeAsyncTargetPayload(payload: SerializedAsyncTargetPayload): string {
  return JSON.stringify(payload);
}

function decodeAsyncTargetPayload(raw: string | null): SerializedAsyncTargetPayload | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      parsed.owner === undefined ||
      parsed.authority === undefined
    ) {
      return null;
    }
    if (parsed.kind === "tasks" && parsed.target !== undefined) {
      return parsed as SerializedAsyncTargetPayload;
    }
    if (parsed.kind === "composer" && parsed.request !== undefined) {
      return parsed as SerializedAsyncTargetPayload;
    }
    return null;
  } catch {
    return null;
  }
}

const authorizeDelayedTarget = Effect.fn("ThreadTaskStopService.authorizeDelayedTarget")(
  function* (input: {
    readonly authSessions: AuthSessions.AuthSessionRepository["Service"];
    readonly enrollments: TeamHostEnrollments.TeamHostEnrollments["Service"];
    readonly managedPolicy: ManagedPolicy.ManagedPolicy["Service"];
    readonly authPolicy?: ServerAuthPolicy | undefined;
    readonly policy: ThreadTasksPolicy;
    readonly selectionKind: "row" | "all";
    readonly target: ThreadTaskIssueTarget;
  }): Effect.fn.Return<boolean, ThreadTasksError> {
    const { authSessions, enrollments, managedPolicy, authPolicy, policy, selectionKind, target } =
      input;
    const { authority } = target;
    if (!authority.scopes.includes(AuthOrchestrationOperateScope)) {
      return false;
    }
    if (target.kind === "tasks") {
      const actionPermissionClass =
        target.target.candidate.kind === "completionCohort"
          ? "all"
          : target.target.candidate.selection.action;
      if (resolveThreadTaskPermission(authority.audience, actionPermissionClass, policy) === null) {
        return false;
      }
      if (
        selectionKind === "all" &&
        resolveThreadTaskPermission(authority.audience, "all", policy) === null
      ) {
        return false;
      }
    } else if (authority.audience !== "ordinary" && authority.audience !== "trusted-operator") {
      return false;
    }

    const stored = yield* authSessions
      .getById({ sessionId: authority.sessionId })
      .pipe(Effect.mapError(mapUnavailable));
    if (Option.isNone(stored)) {
      return false;
    }
    const session = stored.value;
    const now = yield* DateTime.now;
    if (
      session.revokedAt !== null ||
      session.expiresAt.epochMilliseconds <= now.epochMilliseconds ||
      session.subject !== authority.principal ||
      !session.scopes.includes(AuthOrchestrationOperateScope)
    ) {
      return false;
    }
    if (
      !sessionAllowedByDestinationPolicy({
        managedPolicy,
        authPolicy,
        session: {
          subject: session.subject,
          client: session.client,
          isTeamHost: session.teamEnrollmentId !== null,
        },
      })
    ) {
      return false;
    }

    if (authority.audience === "ordinary") {
      return session.teamEnrollmentId === null;
    }

    if (authority.audience === "trusted-operator" || authority.audience === "viewer") {
      if (session.teamEnrollmentId === null) {
        return false;
      }
      if (teamHostProfileForPermissions(session.scopes) !== authority.audience) {
        return false;
      }
      const enrollment = yield* enrollments.current.pipe(Effect.mapError(mapUnavailable));
      if (
        Option.isNone(enrollment) ||
        enrollment.value.environmentId !== target.owner.environmentId ||
        enrollment.value.enrollmentId !== session.teamEnrollmentId ||
        !teamHostAllowsProfile(enrollment.value.profile, authority.audience)
      ) {
        return false;
      }
      if ((session.teamId === null) !== (session.teamApprovalId === null)) {
        return false;
      }
      if (session.teamId !== null && session.teamApprovalId !== null) {
        const linkActive = yield* enrollments
          .isLinkActive({
            enrollmentId: session.teamEnrollmentId,
            teamId: session.teamId,
            approvalId: session.teamApprovalId,
            profile: authority.audience,
          })
          .pipe(Effect.mapError(mapUnavailable));
        if (!linkActive) {
          return false;
        }
      }
      return true;
    }

    return false;
  },
);

type RoutedIssueResult =
  | { readonly kind: "skipped" }
  | { readonly kind: "already_committed"; readonly outcome: ThreadTaskOutcomeV1 }
  | {
      readonly kind: "outcome";
      readonly outcome: ThreadTaskOutcomeV1;
      readonly source: "acceptance" | "evidence" | "reconcile";
      readonly lane?: "provider" | "remote";
    };

const makeTargetIssueRouter = (deps: {
  readonly orchestrator: OrchestratorV2["Service"];
  readonly store: ThreadTaskStopStore["Service"];
  readonly authSessions: AuthSessions.AuthSessionRepository["Service"];
  readonly enrollments: TeamHostEnrollments.TeamHostEnrollments["Service"];
  readonly managedPolicy: ManagedPolicy.ManagedPolicy["Service"];
  readonly authPolicy?: ServerAuthPolicy | undefined;
  readonly providerIssuerOpt: Option.Option<ThreadTaskProviderStopIssuer["Service"]>;
  readonly remoteIssuerOpt: Option.Option<ThreadTaskRemoteStopIssuer["Service"]>;
  readonly policy: ThreadTasksPolicy;
}) =>
  Effect.fn("ThreadTaskStopService.routeIssue")(function* (input: {
    readonly target: ThreadTaskIssueTarget;
    readonly selectionKind: "row" | "all";
    readonly hasPersistedReceipt: boolean;
    readonly alreadyIssued?: boolean;
    readonly recordEvidence: (
      evidence: ThreadTaskStopTerminalEvidence,
    ) => Effect.Effect<void, ThreadTasksError>;
    readonly beforeExternalIssue?: (
      verifyAuthorized: Effect.Effect<boolean, ThreadTasksError>,
    ) => Effect.Effect<
      "issued" | "skipped" | "policy_denied" | "send_denied_already_issued",
      ThreadTasksError
    >;
    readonly catchExternalCause?: (lane: "provider" | "remote") => ThreadTaskOutcomeV1;
  }): Effect.fn.Return<RoutedIssueResult, ThreadTasksError> {
    const {
      orchestrator,
      store,
      authSessions,
      enrollments,
      managedPolicy,
      authPolicy,
      providerIssuerOpt,
      remoteIssuerOpt,
      policy,
    } = deps;
    const {
      target,
      selectionKind,
      hasPersistedReceipt,
      alreadyIssued = false,
      recordEvidence,
      beforeExternalIssue,
      catchExternalCause,
    } = input;

    const isRemoteTarget =
      target.kind === "composer" || target.target.candidate.fence.kind === "remoteDelegate";

    const alreadyIssuedOpenOutcome = (lane: "provider" | "remote"): ThreadTaskOutcomeV1 => ({
      state: "outstanding",
      reason: lane === "remote" ? "awaiting_peer" : "awaiting_provider",
      canSend: false,
      canSettle: true,
    });

    // When a target was already issued, a later policy tightening, revocation, or expiry must
    // block further sends without settling as refused; a status-only receipt read may still settle
    // it while the peer link authorizes reading.
    const handleAlreadyIssuedSendDenied = Effect.fnUntraced(function* (
      lane: "provider" | "remote",
      alreadyCommittedOpen: boolean,
    ): Effect.fn.Return<RoutedIssueResult, ThreadTasksError> {
      if (
        lane === "remote" &&
        Option.isSome(remoteIssuerOpt) &&
        remoteIssuerOpt.value.readReceipt !== undefined
      ) {
        const readEffect = remoteIssuerOpt.value.readReceipt({ target, recordEvidence });
        const readOutcome =
          catchExternalCause !== undefined
            ? yield* readEffect.pipe(
                Effect.orElseSucceed(() => null),
                Effect.catchDefect(() => Effect.succeed(null)),
              )
            : yield* readEffect;
        if (readOutcome !== null && isTerminalThreadTaskOutcome(readOutcome)) {
          return { kind: "outcome", outcome: readOutcome, source: "evidence", lane: "remote" };
        }
      }
      const openOutcome = alreadyIssuedOpenOutcome(lane);
      return alreadyCommittedOpen
        ? { kind: "already_committed", outcome: openOutcome }
        : { kind: "outcome", outcome: openOutcome, source: "reconcile", lane };
    });

    const authorize = Effect.fnUntraced(function* () {
      return yield* authorizeDelayedTarget({
        authSessions,
        enrollments,
        managedPolicy,
        authPolicy,
        policy,
        selectionKind,
        target,
      });
    });

    if (!(yield* authorize())) {
      if (alreadyIssued) {
        return yield* handleAlreadyIssuedSendDenied(isRemoteTarget ? "remote" : "provider", false);
      }
      return {
        kind: "outcome",
        outcome: { state: "refused", reason: "policy_denied" },
        source: "reconcile",
      };
    }

    const invokeExternal = Effect.fnUntraced(function* (
      lane: "provider" | "remote",
      issuer: ThreadTaskStopIssuer,
      evidenceCb: (
        evidence: ThreadTaskStopTerminalEvidence,
      ) => Effect.Effect<void, ThreadTasksError>,
    ): Effect.fn.Return<RoutedIssueResult, ThreadTasksError> {
      if (beforeExternalIssue !== undefined) {
        const boundary = yield* beforeExternalIssue(authorize());
        if (boundary === "skipped") {
          return { kind: "skipped" };
        }
        if (boundary === "policy_denied") {
          return {
            kind: "already_committed",
            outcome: { state: "refused", reason: "policy_denied" },
          };
        }
        if (boundary === "send_denied_already_issued") {
          return yield* handleAlreadyIssuedSendDenied(lane, true);
        }
      } else if (!(yield* authorize())) {
        if (alreadyIssued) {
          return yield* handleAlreadyIssuedSendDenied(lane, false);
        }
        return {
          kind: "outcome",
          outcome: { state: "refused", reason: "policy_denied" },
          source: "reconcile",
        };
      }
      const effect = issuer.issue({ target, recordEvidence: evidenceCb });
      const outcome =
        catchExternalCause !== undefined
          ? yield* effect.pipe(
              Effect.orElseSucceed(() => catchExternalCause(lane)),
              Effect.catchDefect(() => Effect.succeed(catchExternalCause(lane))),
            )
          : yield* effect;
      return { kind: "outcome", outcome, source: "acceptance", lane };
    });

    if (target.kind === "composer") {
      if (Option.isNone(remoteIssuerOpt)) {
        return {
          kind: "outcome",
          outcome: { state: "unsupported", reason: "peer_unsupported" },
          source: "acceptance",
        };
      }
      return yield* invokeExternal("remote", remoteIssuerOpt.value, recordEvidence);
    }

    const fence = target.target.candidate.fence;
    switch (fence.kind) {
      case "provider":
      case "force": {
        if (Option.isNone(providerIssuerOpt)) {
          return {
            kind: "outcome",
            outcome: { state: "unsupported", reason: "provider_unsupported" },
            source: "acceptance",
          };
        }
        return yield* invokeExternal("provider", providerIssuerOpt.value, recordEvidence);
      }
      case "remoteDelegate": {
        if (Option.isNone(remoteIssuerOpt)) {
          return {
            kind: "outcome",
            outcome: { state: "unsupported", reason: "peer_unsupported" },
            source: "acceptance",
          };
        }
        return yield* invokeExternal("remote", remoteIssuerOpt.value, recordEvidence);
      }
      case "localDelegate": {
        const delegateEffect = orchestrator.executeLocalDelegateStop({
          parentThreadId: target.owner.threadId,
          requestId: target.operationId,
          ordinal: target.ordinal,
          fence,
          authorize,
          getRunQueueGeneration: store.getRunQueueGeneration,
          commitReceiptInTx: (outcome) =>
            store.recordOutcomeInTransaction({
              operationId: target.operationId,
              ordinal: target.ordinal,
              outcome,
              source: "evidence",
            }),
          afterCommit: store.notifyOutcomeRecorded,
        });
        const delegateFailureOutcome = {
          kind: "outcome" as const,
          outcome: {
            state: "failed" as const,
            reason: "execution_failed" as const,
            retryable: false,
          },
        };
        const result =
          catchExternalCause !== undefined
            ? yield* delegateEffect.pipe(
                Effect.orElseSucceed(() => delegateFailureOutcome),
                Effect.catchDefect(() => Effect.succeed(delegateFailureOutcome)),
              )
            : yield* delegateEffect.pipe(Effect.mapError(mapUnavailable));
        if (result.kind === "committed") {
          return { kind: "already_committed", outcome: result.outcome };
        }
        if (result.kind === "outcome") {
          return { kind: "outcome", outcome: result.outcome, source: "evidence" };
        }
        if (Option.isNone(providerIssuerOpt)) {
          return {
            kind: "outcome",
            outcome: { state: "unsupported", reason: "provider_unsupported" },
            source: "acceptance",
          };
        }
        if (!(yield* authorize())) {
          if (alreadyIssued) {
            return yield* handleAlreadyIssuedSendDenied("provider", false);
          }
          return {
            kind: "outcome",
            outcome: { state: "refused", reason: "policy_denied" },
            source: "reconcile",
          };
        }
        if (fence.execution.kind !== "provider") {
          return {
            kind: "outcome",
            outcome: { state: "unsupported", reason: "phase_unsupported" },
            source: "acceptance",
          };
        }
        const nativeHandle = fence.execution.handle;
        const commitNativeOutcome = Effect.fnUntraced(function* (
          outcome: Extract<ThreadTaskOutcomeV1, { readonly state: "confirmed" }>,
          source: "acceptance" | "evidence",
        ) {
          return yield* orchestrator
            .commitLocalDelegateNativeOutcome({
              parentThreadId: target.owner.threadId,
              childThreadId: fence.child.threadId,
              requestId: target.operationId,
              ordinal: target.ordinal,
              taskId: fence.taskId,
              runId: fence.runId,
              attemptId: nativeHandle.attemptId,
              outcome,
              commitReceiptInTx: (effectiveOutcome) =>
                hasPersistedReceipt
                  ? store.recordOutcomeInTransaction({
                      operationId: target.operationId,
                      ordinal: target.ordinal,
                      outcome: effectiveOutcome,
                      source,
                    })
                  : Effect.succeed({
                      updated: true,
                      currentOutcome: effectiveOutcome,
                      changedOps: [],
                      notifyAvailable: false,
                    }),
              ...(hasPersistedReceipt ? { afterCommit: store.notifyOutcomeRecorded } : {}),
            })
            .pipe(
              Effect.mapError((error) => (isThreadTasksError(error) ? error : mapUnavailable())),
            );
        });
        const wrappedEvidence = (evidence: ThreadTaskStopTerminalEvidence) =>
          evidence.state === "confirmed"
            ? commitNativeOutcome(evidence, "evidence").pipe(
                Effect.flatMap((committed) => {
                  if (committed.kind === "thread_deleted") {
                    return recordEvidence(evidence);
                  }
                  if (!hasPersistedReceipt) {
                    const fallbackEvidence: ThreadTaskStopTerminalEvidence =
                      committed.outcome.state === "confirmed" || committed.outcome.state === "ended"
                        ? committed.outcome
                        : evidence;
                    return recordEvidence(fallbackEvidence);
                  }
                  return Effect.void;
                }),
              )
            : recordEvidence(evidence);
        const routed = yield* invokeExternal("provider", providerIssuerOpt.value, wrappedEvidence);
        if (routed.kind === "outcome" && routed.outcome.state === "confirmed") {
          const committed = yield* commitNativeOutcome(routed.outcome, "acceptance");
          if (committed.kind === "committed") {
            return hasPersistedReceipt
              ? { kind: "already_committed", outcome: committed.outcome }
              : {
                  kind: "outcome",
                  outcome: committed.outcome,
                  source: "acceptance",
                  lane: "provider",
                };
          }
          return routed;
        }
        return routed;
      }
      case "queue":
      case "initialStart":
      case "watch":
      case "schedule":
      case "completionCohort":
        return {
          kind: "outcome",
          outcome: { state: "unsupported", reason: "phase_unsupported" },
          source: "acceptance",
        };
    }
  });

function isReplayMatch(
  existing: {
    readonly operationKind: string;
    readonly requestMethod: string;
    readonly destinationEnvironmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly principal: string;
    readonly canonicalRequestDigest: string;
  },
  expected: {
    readonly requestMethod: string;
    readonly destinationEnvironmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly principal: string;
    readonly canonicalRequestDigest: string;
  },
): boolean {
  return (
    existing.operationKind === "tasks" &&
    existing.requestMethod === expected.requestMethod &&
    existing.destinationEnvironmentId === expected.destinationEnvironmentId &&
    existing.threadId === expected.threadId &&
    existing.principal === expected.principal &&
    existing.canonicalRequestDigest === expected.canonicalRequestDigest
  );
}

const planSelection = Effect.fn("ThreadTaskStopService.plan")(function (
  input: ThreadTaskStopContext & {
    readonly selection: ApplyThreadTaskActionInputV1["selection"];
    readonly work: ThreadTaskActiveWork;
    readonly policy: ThreadTasksPolicy;
  },
): Effect.Effect<ThreadTaskStopPlan, ThreadTasksError> {
  const { owner, authority, selection, work, policy } = input;
  const permissionClass = threadTaskPermissionClass(selection);
  const permission = resolveThreadTaskPermission(authority.audience, permissionClass, policy);
  if (permission === null || !authority.scopes.includes(AuthOrchestrationOperateScope)) {
    return Effect.succeed({
      kind: "refused",
      outcome: { state: "refused", reason: "policy_denied" },
    });
  }

  if (selection.kind === "all") {
    if (work.ownerAvailability !== "complete") {
      return Effect.succeed({
        kind: "refused",
        outcome: { state: "refused", reason: "stale_action_set" },
      });
    }
    const stopAllPlan = planThreadTasksStopAll({
      owner,
      audience: authority.audience,
      work,
      policy,
    });
    if (stopAllPlan.kind === "denied") {
      return Effect.succeed({
        kind: "refused",
        outcome: { state: "refused", reason: "policy_denied" },
      });
    }
    if (
      stopAllPlan.kind !== "ready" ||
      stopAllPlan.stopAll.actionSetStamp !== selection.actionSetStamp
    ) {
      return Effect.succeed({
        kind: "refused",
        outcome: { state: "refused", reason: "stale_action_set" },
      });
    }
    return Effect.succeed({
      kind: "ready",
      targets: stopAllPlan.targets,
      stopAll: stopAllPlan.stopAll,
    });
  }

  const candidate = work.candidates.find(
    (entry): entry is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
      entry.kind === "row" &&
      entry.selection.action === selection.action &&
      threadTaskLocatorsEqual(entry.selection.locator, selection.locator),
  );
  if (candidate === undefined) {
    return Effect.succeed({
      kind: "refused",
      outcome: { state: "refused", reason: "stale_generation" },
    });
  }
  const row = work.rows.find((entry) => entry.key === candidate.rowKey);
  if (row?.sourceKey !== undefined) {
    const source = work.sources.find((entry) => entry.key === row.sourceKey);
    if (source !== undefined && source.availability !== "complete") {
      return Effect.succeed({
        kind: "refused",
        outcome: { state: "refused", reason: "stale_generation" },
      });
    }
  }
  if (candidate.selection.expectedGeneration !== selection.expectedGeneration) {
    return Effect.succeed({
      kind: "refused",
      outcome: { state: "refused", reason: "stale_generation" },
    });
  }
  return Effect.succeed({
    kind: "ready",
    targets: [{ candidate, disposition: "apply" }],
  });
});

/** @public Live layer for ThreadTaskStopService (reads optional WP1b/WP2b/WP2c/scheduler ports). */
export const layer: Layer.Layer<
  ThreadTaskStopService,
  never,
  | OrchestratorV2
  | ThreadTaskStopStore
  | AuthSessions.AuthSessionRepository
  | TeamHostEnrollments.TeamHostEnrollments
  | ManagedPolicy.ManagedPolicy
> = Layer.effect(
  ThreadTaskStopService,
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const store = yield* ThreadTaskStopStore;
    const authSessions = yield* AuthSessions.AuthSessionRepository;
    const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const authPolicyOpt = yield* Effect.serviceOption(EnvironmentAuthPolicy.EnvironmentAuthPolicy);
    const authPolicy = Option.isSome(authPolicyOpt)
      ? (yield* authPolicyOpt.value.getDescriptor()).policy
      : undefined;
    const threadTasksOpt = yield* Effect.serviceOption(ThreadTasksService);
    const scheduledTasksOpt = yield* Effect.serviceOption(
      ScheduledTaskService.ScheduledTaskService,
    );
    const providerIssuerOpt = yield* Effect.serviceOption(ThreadTaskProviderStopIssuer);
    const remoteIssuerOpt = yield* Effect.serviceOption(ThreadTaskRemoteStopIssuer);
    const policyOpt = yield* Effect.serviceOption(ThreadTasksPolicyService);
    const resolvedPolicy = Option.getOrElse(policyOpt, () => DEFAULT_THREAD_TASKS_POLICY);
    const routeIssue = makeTargetIssueRouter({
      orchestrator,
      store,
      authSessions,
      enrollments,
      managedPolicy,
      authPolicy,
      providerIssuerOpt,
      remoteIssuerOpt,
      policy: resolvedPolicy,
    });

    const resolveSummaryOrConflict = Effect.fn("ThreadTaskStopService.resolveSummaryOrConflict")(
      function* (
        inserted: InsertThreadTaskStopOperationResult,
        audience: ThreadTaskAudience,
        expectedReplay: {
          readonly requestMethod: string;
          readonly destinationEnvironmentId: EnvironmentId;
          readonly threadId: ThreadId;
          readonly principal: string;
          readonly canonicalRequestDigest: string;
        },
      ): Effect.fn.Return<
        {
          readonly summary: ThreadTaskStopSummaryV1;
          readonly committedNew: boolean;
          readonly hasPendingWork: boolean;
        },
        ThreadTasksError
      > {
        if (inserted.kind === "exists" && !isReplayMatch(inserted.operation, expectedReplay)) {
          return yield* new ThreadTasksError({ reason: "request_conflict" });
        }
        const summary = summarizeThreadTaskOperation(
          inserted.operation,
          inserted.targets,
          audience,
        );
        if (summary === null) {
          return yield* new ThreadTasksError({ reason: "request_conflict" });
        }
        return {
          summary,
          committedNew: inserted.kind === "inserted",
          hasPendingWork: inserted.kind === "inserted" ? inserted.hasPendingWork : false,
        };
      },
    );

    const issue: ThreadTaskStopIssuer["issue"] = Effect.fn("ThreadTaskStopService.issue")(
      function* ({ target, recordEvidence }) {
        const storedOp = yield* store.getOperation(target.operationId);
        const storedTarget = Option.isSome(storedOp)
          ? storedOp.value.targets.find((entry) => entry.ordinal === target.ordinal)
          : undefined;
        const selectionKind = Option.isSome(storedOp)
          ? storedOp.value.operation.selectionKind
          : "row";
        const routed = yield* routeIssue({
          target,
          selectionKind,
          hasPersistedReceipt: storedTarget !== undefined,
          alreadyIssued: storedTarget !== undefined && storedTarget.issuedAt !== null,
          recordEvidence,
        });
        if (routed.kind === "skipped") {
          return { state: "unsupported", reason: "phase_unsupported" } as const;
        }
        return routed.outcome;
      },
    );

    const read: ThreadTaskStopReader["read"] = Effect.fn("ThreadTaskStopService.read")(function* ({
      owner,
      authority,
      request,
    }) {
      if (request.threadId !== owner.threadId) {
        return yield* new ThreadTasksError({ reason: "thread_not_found" });
      }
      return yield* store.readPage({
        threadId: owner.threadId,
        audience: authority.audience,
        page: request.page,
        operationKind: "tasks",
        requireLiveThread: true,
      });
    });

    const recent: ThreadTaskStopReader["recent"] = Effect.fn("ThreadTaskStopService.recent")(
      function* ({ owner, authority }) {
        return yield* store.readRecentSummaries({
          threadId: owner.threadId,
          audience: authority.audience,
          operationKind: "tasks",
          requireLiveThread: true,
        });
      },
    );

    const apply: ThreadTaskStopService["Service"]["apply"] = Effect.fn(
      "ThreadTaskStopService.apply",
    )(function* ({ owner, authority, request }) {
      if (request.threadId !== owner.threadId) {
        return yield* new ThreadTasksError({ reason: "thread_not_found" });
      }
      const policy = Option.getOrElse(policyOpt, () => DEFAULT_THREAD_TASKS_POLICY);
      const canonicalRequestDigest = computeThreadTaskRequestDigest({
        method: APPLY_REQUEST_METHOD,
        destinationEnvironmentId: owner.environmentId,
        threadId: owner.threadId,
        principal: authority.principal,
        selection: request.selection,
      });
      const expectedReplay = {
        requestMethod: APPLY_REQUEST_METHOD,
        destinationEnvironmentId: owner.environmentId,
        threadId: owner.threadId,
        principal: authority.principal,
        canonicalRequestDigest,
      };

      let plannedTargetsForStale: ReadonlyArray<ThreadTaskStopPlanTargetInput> = [];
      let pendingNotification: {
        readonly threadId: ThreadId;
        readonly operationId: ThreadTaskRequestId;
        readonly hasPendingWork: boolean;
      } | null = null;

      const commitResult = yield* orchestrator
        .commitThreadTaskStopPlan<ThreadTaskStopSummaryV1, ThreadTasksError>({
          threadId: owner.threadId,
          requestId: request.requestId,
          getRunQueueGeneration: store.getRunQueueGeneration,
          getRunStartEffectIds: store.getRunStartEffectIds,
          beforePlan: Effect.gen(function* (): Effect.fn.Return<
            ThreadTaskStopBeforePlanDecision<ThreadTaskStopSummaryV1>,
            ThreadTasksError
          > {
            // Replay check runs under the thread lock after liveness check, before re-planning.
            const existing = yield* store.getOperation(request.requestId);
            if (Option.isSome(existing)) {
              if (!isReplayMatch(existing.value.operation, expectedReplay)) {
                return yield* new ThreadTasksError({ reason: "request_conflict" });
              }
              const summary = summarizeThreadTaskOperation(
                existing.value.operation,
                existing.value.targets,
                authority.audience,
              );
              if (summary === null) {
                return yield* new ThreadTasksError({ reason: "request_conflict" });
              }
              return { kind: "short_circuit", receipt: summary };
            }

            // Recheck authority under lock before reading active work.
            const permission = resolveThreadTaskPermission(
              authority.audience,
              threadTaskPermissionClass(request.selection),
              policy,
            );
            if (permission === null || !authority.scopes.includes(AuthOrchestrationOperateScope)) {
              const refusedTargets: ReadonlyArray<InsertThreadTaskStopTargetInput> =
                request.selection.kind === "row"
                  ? [
                      {
                        ordinal: 0,
                        rowKey: syntheticRowKeyForMissingLocator(owner, request.selection.locator),
                        action: request.selection.action,
                        expectedGeneration: request.selection.expectedGeneration,
                        targetKind: "sync",
                        outcome: { state: "refused", reason: "policy_denied" },
                      },
                    ]
                  : [];
              const inserted = yield* store.insertOperation({
                operationId: request.requestId,
                threadId: owner.threadId,
                operationKind: "tasks",
                selectionKind: request.selection.kind,
                requestMethod: APPLY_REQUEST_METHOD,
                destinationEnvironmentId: owner.environmentId,
                principal: authority.principal,
                audience: authority.audience,
                canonicalRequestDigest,
                operationRefusalReason: "policy_denied",
                targets: refusedTargets,
              });
              const resolved = yield* resolveSummaryOrConflict(
                inserted,
                authority.audience,
                expectedReplay,
              );
              return { kind: "short_circuit", receipt: resolved.summary };
            }

            // When WP1b's read service is not wired yet, return unsupported without writing a receipt.
            if (Option.isNone(threadTasksOpt)) {
              return yield* new ThreadTasksError({ reason: "unsupported" });
            }

            const work = yield* threadTasksOpt.value.readLocal({ owner, authority });
            const plan = yield* planSelection({
              owner,
              authority,
              selection: request.selection,
              work,
              policy,
            });

            if (plan.kind === "refused") {
              if (request.selection.kind === "row" && plan.outcome.reason === "stale_generation") {
                const selection = request.selection;
                const locator = selection.locator;
                const matchingRow = work.candidates.find(
                  (entry): entry is Extract<ThreadTaskCandidate, { readonly kind: "row" }> =>
                    entry.kind === "row" &&
                    threadTaskLocatorsEqual(entry.selection.locator, locator),
                );
                const rowKey =
                  matchingRow?.rowKey ?? syntheticRowKeyForMissingLocator(owner, locator);
                return {
                  kind: "resolve_missing_row",
                  selection,
                  rowKey,
                  destinationEnvironmentId: owner.environmentId,
                  ...(locator.kind === "watch"
                    ? {
                        matchesEndedWatch: (watchGeneration: string) =>
                          computeThreadTaskGeneration({
                            destinationEnvironmentId: owner.environmentId,
                            threadId: owner.threadId,
                            action: "unwatch",
                            fence: {
                              kind: "watch",
                              key: {
                                host: locator.host,
                                repository: locator.repository,
                                number: locator.number,
                              },
                              watchGeneration,
                            },
                          }) === selection.expectedGeneration,
                      }
                    : locator.kind === "run" && selection.action === "removeQueued"
                      ? {
                          matchesEndedQueue: (fence) =>
                            computeThreadTaskGeneration({
                              destinationEnvironmentId: owner.environmentId,
                              threadId: owner.threadId,
                              action: "removeQueued",
                              fence: {
                                kind: "queue",
                                ...fence,
                                held: false,
                              },
                            }) === selection.expectedGeneration,
                        }
                      : locator.kind === "run" && selection.action === "cancelStart"
                        ? {
                            matchesEndedInitialStart: (fence) =>
                              computeThreadTaskGeneration({
                                destinationEnvironmentId: owner.environmentId,
                                threadId: owner.threadId,
                                action: "cancelStart",
                                fence: {
                                  kind: "initialStart",
                                  ...fence,
                                },
                              }) === selection.expectedGeneration,
                          }
                        : {}),
                };
              }

              const refusedTargets: ReadonlyArray<InsertThreadTaskStopTargetInput> =
                request.selection.kind === "row"
                  ? [
                      {
                        ordinal: 0,
                        rowKey: syntheticRowKeyForMissingLocator(owner, request.selection.locator),
                        action: request.selection.action,
                        expectedGeneration: request.selection.expectedGeneration,
                        targetKind: "sync",
                        outcome: plan.outcome,
                      },
                    ]
                  : [];
              const inserted = yield* store.insertOperation({
                operationId: request.requestId,
                threadId: owner.threadId,
                operationKind: "tasks",
                selectionKind: request.selection.kind,
                requestMethod: APPLY_REQUEST_METHOD,
                destinationEnvironmentId: owner.environmentId,
                principal: authority.principal,
                audience: authority.audience,
                canonicalRequestDigest,
                operationRefusalReason: plan.outcome.reason,
                targets: refusedTargets,
              });
              const resolved = yield* resolveSummaryOrConflict(
                inserted,
                authority.audience,
                expectedReplay,
              );
              return { kind: "short_circuit", receipt: resolved.summary };
            }

            // Schedule-only row actions commit in the scheduler's SQLite CAS transaction.
            const singleTarget = plan.targets.length === 1 ? plan.targets[0] : undefined;
            if (
              request.selection.kind === "row" &&
              singleTarget !== undefined &&
              singleTarget.candidate.kind === "row" &&
              singleTarget.candidate.fence.kind === "schedule"
            ) {
              if (Option.isNone(scheduledTasksOpt)) {
                return yield* new ThreadTasksError({ reason: "unavailable" });
              }
              const scheduleFence = singleTarget.candidate.fence;
              const scheduleAction = request.selection.action;
              if (scheduleAction !== "pauseSchedule" && scheduleAction !== "resumeSchedule") {
                return yield* new ThreadTasksError({ reason: "incompatible" });
              }
              const scheduleRowKey = singleTarget.candidate.rowKey;
              const scheduleExpectedGeneration = request.selection.expectedGeneration;
              const applied = yield* scheduledTasksOpt.value
                .applyThreadTaskScheduleAction({
                  threadId: owner.threadId,
                  scheduleId: scheduleFence.scheduleId,
                  action: scheduleAction,
                  expectedConfigGeneration: scheduleFence.configGeneration,
                  checkReplay: Effect.fnUntraced(function* () {
                    const existingInTx = yield* store.getOperationInTransaction(request.requestId);
                    if (Option.isNone(existingInTx)) {
                      return Option.none();
                    }
                    const resolved = yield* resolveSummaryOrConflict(
                      {
                        kind: "exists",
                        operation: existingInTx.value.operation,
                        targets: existingInTx.value.targets,
                      },
                      authority.audience,
                      expectedReplay,
                    );
                    const replayedOutcome: ThreadTaskOutcomeV1 = existingInTx.value.targets[0]
                      ?.outcome ?? {
                      state: "refused",
                      reason:
                        existingInTx.value.operation.operationRefusalReason ?? "stale_generation",
                    };
                    return Option.some({
                      outcome: replayedOutcome,
                      receipt: resolved,
                    });
                  }),
                  recordOutcome: (outcome) =>
                    store
                      .insertOperationInTransaction({
                        operationId: request.requestId,
                        threadId: owner.threadId,
                        operationKind: "tasks",
                        selectionKind: "row",
                        requestMethod: APPLY_REQUEST_METHOD,
                        destinationEnvironmentId: owner.environmentId,
                        principal: authority.principal,
                        audience: authority.audience,
                        canonicalRequestDigest,
                        operationRefusalReason: outcome.state === "refused" ? outcome.reason : null,
                        targets: [
                          {
                            ordinal: 0,
                            rowKey: scheduleRowKey,
                            action: scheduleAction,
                            expectedGeneration: scheduleExpectedGeneration,
                            targetKind: "sync",
                            outcome,
                          },
                        ],
                      })
                      .pipe(
                        Effect.flatMap((inserted) =>
                          resolveSummaryOrConflict(inserted, authority.audience, expectedReplay),
                        ),
                      ),
                  afterCommit: (resolved) =>
                    resolved.committedNew
                      ? store.notifyCommitted({
                          threadId: owner.threadId,
                          operationId: request.requestId,
                          operationKind: "tasks",
                          hasPendingWork: false,
                        })
                      : Effect.void,
                })
                .pipe(
                  Effect.mapError((error) =>
                    isThreadTasksError(error) ? error : mapUnavailable(),
                  ),
                );

              return { kind: "short_circuit", receipt: applied.receipt.summary };
            }

            const mappedTargets: Array<ThreadTaskStopPlanTargetInput> = plan.targets.map(
              (target, ordinal) => {
                const targetKind = targetKindForFence(target.candidate.fence);
                const coalesceKey = coalesceKeyForTarget(owner, target);
                const payloadJson =
                  targetKind === "sync"
                    ? null
                    : encodeAsyncTargetPayload({
                        version: 1,
                        kind: "tasks",
                        owner,
                        authority,
                        target,
                      });
                return {
                  ordinal,
                  rowKey: target.candidate.rowKey,
                  targetAction: targetActionForPlannedTarget(target),
                  expectedGeneration: expectedGenerationForCandidate(target.candidate),
                  disposition: target.disposition,
                  fence: target.candidate.fence,
                  coalesceKey,
                  payloadJson,
                };
              },
            );
            plannedTargetsForStale = mappedTargets;
            return {
              kind: "execute",
              selectionKind: request.selection.kind,
              targets: mappedTargets,
              ...(request.selection.kind === "all"
                ? { contextRescueStop: work.contextRescueStop ?? null }
                : {}),
            };
          }),
          writeReceipt: Effect.fnUntraced(function* ({ outcomes }) {
            const firstRefusal =
              outcomes.length > 0 && outcomes.every((entry) => entry.outcome.state === "refused")
                ? (outcomes[0]!.outcome as ThreadTaskStopRefusal).reason
                : null;
            const inserted = yield* store.insertOperationInTransaction({
              operationId: request.requestId,
              threadId: owner.threadId,
              operationKind: "tasks",
              selectionKind: request.selection.kind,
              requestMethod: APPLY_REQUEST_METHOD,
              destinationEnvironmentId: owner.environmentId,
              principal: authority.principal,
              audience: authority.audience,
              canonicalRequestDigest,
              operationRefusalReason: firstRefusal,
              targets: outcomes.map((entry) => ({
                ordinal: entry.ordinal,
                rowKey: entry.rowKey,
                action: entry.action,
                ...(entry.expectedGeneration !== undefined
                  ? { expectedGeneration: entry.expectedGeneration }
                  : {}),
                targetKind: entry.targetKind,
                outcome: entry.outcome,
                coalesceKey: entry.coalesceKey,
                payloadJson: entry.payloadJson,
              })),
            });
            const resolved = yield* resolveSummaryOrConflict(
              inserted,
              authority.audience,
              expectedReplay,
            );
            pendingNotification = resolved.committedNew
              ? {
                  threadId: owner.threadId,
                  operationId: request.requestId,
                  hasPendingWork: resolved.hasPendingWork,
                }
              : null;
            return resolved.summary;
          }),
          writeStaleRefusal: Effect.fnUntraced(function* ({ reason }) {
            const refusedTargets: ReadonlyArray<InsertThreadTaskStopTargetInput> =
              plannedTargetsForStale.map((entry) => ({
                ordinal: entry.ordinal,
                rowKey: entry.rowKey,
                action: entry.targetAction,
                ...(entry.expectedGeneration !== undefined
                  ? { expectedGeneration: entry.expectedGeneration }
                  : {}),
                targetKind: "sync",
                outcome: { state: "refused", reason },
              }));
            const inserted = yield* store.insertOperationInTransaction({
              operationId: request.requestId,
              threadId: owner.threadId,
              operationKind: "tasks",
              selectionKind: request.selection.kind,
              requestMethod: APPLY_REQUEST_METHOD,
              destinationEnvironmentId: owner.environmentId,
              principal: authority.principal,
              audience: authority.audience,
              canonicalRequestDigest,
              operationRefusalReason: reason,
              targets: refusedTargets,
            });
            const resolved = yield* resolveSummaryOrConflict(
              inserted,
              authority.audience,
              expectedReplay,
            );
            pendingNotification = resolved.committedNew
              ? {
                  threadId: owner.threadId,
                  operationId: request.requestId,
                  hasPendingWork: false,
                }
              : null;
            return resolved.summary;
          }),
          afterCommit: () => {
            const notification = pendingNotification;
            pendingNotification = null;
            return notification === null
              ? Effect.void
              : store.notifyCommitted({ ...notification, operationKind: "tasks" });
          },
        })
        .pipe(Effect.mapError((error) => (isThreadTasksError(error) ? error : mapUnavailable())));

      if (commitResult.status === "thread_deleted") {
        return yield* new ThreadTasksError({ reason: "thread_not_found" });
      }
      return {
        version: 1,
        receipt: commitResult.receipt,
      } satisfies ApplyThreadTaskActionResultV1;
    });

    return ThreadTaskStopService.of({
      plan: planSelection,
      apply,
      read,
      recent,
      issue,
    });
  }),
);

/** @public Options for the isolated ThreadTaskStopWorker lane. */
export interface ThreadTaskStopWorkerOptions {
  readonly workerId?: string;
}

/** @public Live layer for ThreadTaskStopWorker with configurable workerId. */
export const layerWorkerWithOptions = (
  options: ThreadTaskStopWorkerOptions = {},
): Layer.Layer<
  ThreadTaskStopWorker,
  never,
  | OrchestratorV2
  | ThreadTaskStopStore
  | AuthSessions.AuthSessionRepository
  | TeamHostEnrollments.TeamHostEnrollments
  | ManagedPolicy.ManagedPolicy
> =>
  Layer.effect(
    ThreadTaskStopWorker,
    Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const store = yield* ThreadTaskStopStore;
      const authSessions = yield* AuthSessions.AuthSessionRepository;
      const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
      const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
      const authPolicyOpt = yield* Effect.serviceOption(
        EnvironmentAuthPolicy.EnvironmentAuthPolicy,
      );
      const authPolicy = Option.isSome(authPolicyOpt)
        ? (yield* authPolicyOpt.value.getDescriptor()).policy
        : undefined;
      const providerIssuerOpt = yield* Effect.serviceOption(ThreadTaskProviderStopIssuer);
      const remoteIssuerOpt = yield* Effect.serviceOption(ThreadTaskRemoteStopIssuer);
      const policyOpt = yield* Effect.serviceOption(ThreadTasksPolicyService);
      const workerId = options.workerId ?? `thread-task-stop:${process.pid}`;
      const routeIssue = makeTargetIssueRouter({
        orchestrator,
        store,
        authSessions,
        enrollments,
        managedPolicy,
        authPolicy,
        providerIssuerOpt,
        remoteIssuerOpt,
        policy: Option.getOrElse(policyOpt, () => DEFAULT_THREAD_TASKS_POLICY),
      });

      const runOnce = Effect.fnUntraced(function* () {
        const claimedOpt = yield* store.claimNextTarget({ workerId });
        if (Option.isNone(claimedOpt)) {
          return false;
        }
        const { target, operation } = claimedOpt.value;
        const operationId = target.operationId;
        const ordinal = target.ordinal;

        // Recheck thread deletion before issuing any side effect; never retry on deleted thread.
        const live = yield* store.isThreadLive(target.threadId);
        if (!live) {
          yield* store.recordOutcome({
            operationId,
            ordinal,
            outcome: { state: "refused", reason: "thread_deleted" },
            source: "reconcile",
          });
          return true;
        }

        const payload = decodeAsyncTargetPayload(target.payloadJson);
        if (payload === null) {
          yield* store.recordOutcome({
            operationId,
            ordinal,
            outcome: { state: "failed", reason: "execution_failed", retryable: false },
            source: "acceptance",
          });
          return true;
        }

        const issueTarget: ThreadTaskIssueTarget =
          payload.kind === "tasks"
            ? {
                kind: "tasks",
                operationId,
                ordinal,
                owner: payload.owner,
                authority: payload.authority,
                target: payload.target,
              }
            : {
                kind: "composer",
                operationId,
                ordinal,
                owner: payload.owner,
                authority: payload.authority,
                request: payload.request,
              };

        const recordEvidence = (evidence: ThreadTaskStopTerminalEvidence) =>
          store
            .recordOutcome({
              operationId,
              ordinal,
              outcome: evidence,
              source: "evidence",
            })
            .pipe(Effect.asVoid);

        const routed = yield* routeIssue({
          target: issueTarget,
          selectionKind: operation.selectionKind,
          hasPersistedReceipt: true,
          alreadyIssued: target.issuedAt !== null,
          recordEvidence,
          beforeExternalIssue: (verifyAuthorized) =>
            store.markIssued({ operationId, ordinal, workerId, verifyAuthorized }),
          // Once markIssued commits, an unclassified issuer failure leaves external state uncertain;
          // keep the target outstanding so subsequent terminal evidence can still settle it.
          catchExternalCause: (lane) =>
            lane === "remote"
              ? {
                  state: "outstanding",
                  reason: "awaiting_peer",
                  canSend: true,
                  canSettle: true,
                }
              : {
                  state: "outstanding",
                  reason: "awaiting_provider",
                  canSend: false,
                  canSettle: true,
                },
        });

        if (routed.kind === "skipped" || routed.kind === "already_committed") {
          return true;
        }

        const retryAt =
          routed.lane === "remote" &&
          routed.outcome.state === "outstanding" &&
          routed.outcome.reason === "peer_offline" &&
          routed.outcome.canSend
            ? DateTime.addDuration(
                yield* DateTime.now,
                Duration.millis(
                  Math.min(30_000, 1_000 * 2 ** Math.max(0, target.attemptCount - 1)),
                ),
              )
            : undefined;
        yield* store.recordOutcome({
          operationId,
          ordinal,
          outcome: routed.outcome,
          source: routed.source,
          ...(retryAt !== undefined ? { retryAt } : {}),
        });
        return true;
      });

      return ThreadTaskStopWorker.of({
        awaitWork: store.awaitAvailable,
        runOnce: runOnce(),
        nextClaimableAt: store.nextClaimableAt(),
        hasWorkForDrain: store.hasWorkForDrain(),
      });
    }),
  );

/** @public Default live layer for ThreadTaskStopWorker. */
export const layerWorker = layerWorkerWithOptions();
