// @effect-diagnostics-next-line nodeBuiltinImport:off -- Canonical task generations and request digests hash synchronously via SHA-256.
import * as NodeCrypto from "node:crypto";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_THREAD_TASKS_POLICY,
  isOrchestrationV2WorkActive,
  resolveThreadTaskPermission,
  type EnvironmentId,
  type RunId,
  type ThreadId,
  type ThreadTaskAction,
  type ThreadTaskAudience,
  type ThreadTaskGeneration,
  type ThreadTaskKey,
  type ThreadTaskLocator,
  type ThreadTaskPermissionClass,
  type ThreadTaskQueuePolicy,
  type ThreadTaskQueueOrigin,
  type ThreadTaskRowSelectionV1,
  type ThreadTasksAvailability,
  type ThreadTasksPolicy,
  type ThreadTasksSourceV1,
  type ThreadTasksStopAllV1,
  type ThreadTaskStopTargetV1,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type {
  ProjectionActiveWorkSubagent,
  ProjectionQueuedMessageSummary,
} from "./ProjectionStore.ts";
import type {
  CompletionCohortFence,
  PlannedTarget,
  ThreadTaskCandidate,
  ThreadTaskRowFence,
} from "./ThreadTaskStopService.ts";
import type {
  ThreadTaskActiveWork,
  ThreadTaskOwner,
  ThreadTasksAuthority,
} from "./ThreadTasksService.ts";

/** @public Optional server Tasks policy override. */
export class ThreadTasksPolicyService extends Context.Service<
  ThreadTasksPolicyService,
  ThreadTasksPolicy
>()("t3/orchestration-v2/ThreadTaskStopPlanning/ThreadTasksPolicyService") {}

export function classifyThreadTaskQueueOrigin(
  message:
    | Pick<
        ProjectionQueuedMessageSummary,
        | "createdBy"
        | "creationSource"
        | "hasDelegatedCompletion"
        | "hasNotification"
        | "hasScheduledTask"
      >
    | undefined,
): ThreadTaskQueueOrigin {
  if (message === undefined) return "server";
  if (message.hasDelegatedCompletion) return "delegatedCompletion";
  if (
    message.createdBy === "agent" &&
    message.creationSource === "provider" &&
    message.hasNotification
  ) {
    return "providerNotification";
  }
  if (message.hasScheduledTask) return "scheduled";
  if (message.createdBy === "user") return "human";
  if (message.createdBy === "agent") return "agent";
  return "server";
}

export function completionCohortMembers(
  subagents: ReadonlyArray<
    Pick<ProjectionActiveWorkSubagent, "id" | "origin" | "runId" | "status"> & {
      readonly completionDelivery?: ProjectionActiveWorkSubagent["completionDelivery"] | undefined;
    }
  >,
  parentRunId: RunId,
): CompletionCohortFence["members"] {
  return subagents
    .filter((task) => {
      const delivery = task.completionDelivery?.state;
      return (
        task.origin === "app_owned" &&
        task.runId === parentRunId &&
        delivery !== "acknowledged" &&
        delivery !== "delivered" &&
        delivery !== "disposed" &&
        (isOrchestrationV2WorkActive(task.status) ||
          delivery === "pending" ||
          delivery === "claimed")
      );
    })
    .map((task) => ({
      taskId: task.id,
      state: task.completionDelivery?.state ?? "pending",
      observedByRunId: task.completionDelivery?.observedByRunId ?? null,
    }));
}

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

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeCanonicalValue(value));
}

export function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

export function threadTaskPermissionFor(
  authority: ThreadTasksAuthority,
  action: ThreadTaskPermissionClass,
  policy: ThreadTasksPolicy = DEFAULT_THREAD_TASKS_POLICY,
) {
  return authority.scopes.includes(AuthOrchestrationOperateScope)
    ? resolveThreadTaskPermission(authority.audience, action, policy)
    : null;
}

export function isCompleteThreadTaskSource(
  sourceKey: ThreadTaskKey | undefined,
  availability: ThreadTasksAvailability | undefined,
): boolean {
  return sourceKey === undefined || availability === "complete";
}

type UnstampedRowSelection<Selection> = Selection extends ThreadTaskRowSelectionV1
  ? Omit<Selection, "kind" | "expectedGeneration">
  : never;

export function makeRowStopCandidate(input: {
  readonly owner: ThreadTaskOwner;
  readonly rowKey: ThreadTaskKey;
  readonly selection: UnstampedRowSelection<ThreadTaskRowSelectionV1>;
  readonly fence: ThreadTaskRowFence;
}): ThreadTaskCandidate {
  const { owner, rowKey, selection, fence } = input;
  return {
    kind: "row",
    owner,
    rowKey,
    selection: {
      kind: "row",
      ...selection,
      expectedGeneration: computeThreadTaskGeneration({
        destinationEnvironmentId: owner.environmentId,
        threadId: owner.threadId,
        action: selection.action,
        fence,
      }),
    },
    fence,
  };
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

export function targetActionForPlannedTarget(
  target: PlannedTarget,
): ThreadTaskStopTargetV1["action"] {
  if (target.candidate.kind === "completionCohort") {
    return "closeCompletionCohort";
  }
  if (target.candidate.fence.kind === "queue" && target.disposition === "hold") {
    return "holdQueued";
  }
  return target.candidate.selection.action;
}

export function expectedGenerationForCandidate(
  candidate: ThreadTaskCandidate,
): ThreadTaskGeneration {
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
 * durable queues under the hold policy unless a rescue hold lacks the Tasks hold.
 */
export function planThreadTasksStopAll(input: {
  readonly owner: ThreadTaskOwner;
  readonly audience: ThreadTaskAudience;
  readonly work: ThreadTaskActiveWork;
  readonly policy?: ThreadTasksPolicy;
}): ThreadTaskStopAllPlan {
  const policy = input.policy ?? DEFAULT_THREAD_TASKS_POLICY;
  const aggregatePermission = resolveThreadTaskPermission(input.audience, "all", policy);
  if (input.work.ownerAvailability !== "complete" || aggregatePermission?.kind !== "all") {
    return { kind: "denied" };
  }
  const queuePolicy = aggregatePermission.queuePolicy;
  const sourceByKey = new Map(input.work.sources.map((source) => [source.key, source]));
  const rowByKey = new Map(input.work.rows.map((row) => [row.key, row]));

  const plannedTargets: Array<PlannedTarget> = [];
  for (const candidate of input.work.candidates) {
    const row = rowByKey.get(candidate.rowKey);
    const sourceKey = row?.sourceKey;
    if (
      !isCompleteThreadTaskSource(
        sourceKey,
        sourceKey === undefined ? undefined : sourceByKey.get(sourceKey)?.availability,
      )
    ) {
      continue;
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

  const excludedCount = countExcludedStopAllRows(input.work.rows, plannedTargets);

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

function countExcludedStopAllRows(
  rows: ThreadTaskActiveWork["rows"],
  targets: ReadonlyArray<PlannedTarget>,
): number {
  const plannedRowKeys = new Set(targets.map((target) => target.candidate.rowKey));
  let count = 0;
  for (const row of rows) {
    if (row.kind !== "schedule" && !plannedRowKeys.has(row.key)) count += 1;
  }
  return count;
}

export function planThreadTaskControls(input: {
  readonly work: ThreadTaskActiveWork;
  readonly authority: ThreadTasksAuthority;
  readonly policy: ThreadTasksPolicy;
  readonly includeStopAll: boolean;
  readonly visibleRows?: ThreadTaskActiveWork["rows"];
}): {
  readonly selections: ReadonlyMap<ThreadTaskKey, ThreadTaskRowSelectionV1>;
  readonly stopAll?: ThreadTasksStopAllV1;
} {
  const { work, authority, policy, includeStopAll } = input;
  const selections = new Map<ThreadTaskKey, ThreadTaskRowSelectionV1>();
  if (work.ownerAvailability !== "complete") return { selections };

  const sourceByKey = new Map(work.sources.map((source) => [source.key, source]));
  const rowByKey = new Map(work.rows.map((row) => [row.key, row]));
  for (const candidate of work.candidates) {
    if (candidate.kind !== "row") continue;
    if (threadTaskPermissionFor(authority, candidate.selection.action, policy) === null) continue;
    const row = rowByKey.get(candidate.rowKey);
    if (
      row !== undefined &&
      isCompleteThreadTaskSource(
        row.sourceKey,
        row.sourceKey === undefined ? undefined : sourceByKey.get(row.sourceKey)?.availability,
      )
    ) {
      selections.set(row.key, candidate.selection);
    }
  }
  if (!includeStopAll || threadTaskPermissionFor(authority, "all", policy) === null) {
    return { selections };
  }
  const aggregate = planThreadTasksStopAll({
    owner: work.owner,
    audience: authority.audience,
    policy,
    work,
  });
  if (aggregate.kind !== "ready") return { selections };
  return {
    selections,
    stopAll:
      input.visibleRows === undefined
        ? aggregate.stopAll
        : {
            ...aggregate.stopAll,
            excludedCount: countExcludedStopAllRows(input.visibleRows, aggregate.targets),
          },
  };
}
