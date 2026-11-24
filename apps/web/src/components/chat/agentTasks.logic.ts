import type { MessageResolver } from "~/i18n/messages";
import type { ThreadTasksState } from "@t3tools/client-runtime/state/thread-tasks";
import {
  selectThreadTaskAction,
  selectThreadTasks,
} from "@t3tools/client-runtime/state/thread-tasks";
import type {
  EnvironmentId,
  NodeId,
  OrchestrationV2Subagent,
  ProviderDriverKind,
  RunId,
  ThreadTaskAction,
  ThreadTaskKey,
  ThreadTaskOutcomeV1,
  ThreadTaskRowSelectionV1,
  ThreadTaskSelectionV1,
  ThreadTaskStopSummaryV1,
  ThreadTaskStopTargetV1,
  ThreadTasksAvailability,
  ThreadTasksRowV1,
  ThreadTasksSourceV1,
  ThreadTasksStopAllV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

const ACTIVE_SUBAGENT_STATUSES: ReadonlySet<OrchestrationV2Subagent["status"]> = new Set([
  "pending",
  "running",
  "waiting",
]);

const CLAUDE_COMPATIBLE_WORKFLOW_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "omlx"]);
const LEGACY_NATIVE_STOP_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "omp", "omlx"]);

/**
 * Legacy Lineage subagent Stop eligibility used only when `threadTaskActionsV1` is absent.
 * Once `threadTaskActionsV1` is advertised, callers must use `resolveLineageStopEligibility` only.
 */
export function isLegacyLineageSubagentStopEligible(input: {
  readonly canOperate: boolean;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly driver: ProviderDriverKind | undefined;
  readonly runId: RunId | null;
  readonly nativeTaskRef: OrchestrationV2Subagent["nativeTaskRef"];
  readonly nativeStatus: OrchestrationV2Subagent["status"];
  readonly status: string;
  readonly startedAt: unknown;
}): boolean {
  if (!input.canOperate || !input.startedAt) return false;
  if (!ACTIVE_SUBAGENT_STATUSES.has(input.status as OrchestrationV2Subagent["status"]))
    return false;
  if (input.origin === "app_owned") return true;
  return (
    input.origin === "provider_native" &&
    input.driver !== undefined &&
    LEGACY_NATIVE_STOP_DRIVERS.has(input.driver) &&
    input.runId !== null &&
    input.nativeTaskRef?.strength === "strong" &&
    input.nativeTaskRef.nativeId !== null &&
    ACTIVE_SUBAGENT_STATUSES.has(input.nativeStatus)
  );
}

/**
 * Legacy Lineage workflow Stop eligibility used only when `threadTaskActionsV1` is absent.
 */
export function isLegacyLineageWorkflowStopEligible(input: {
  readonly canOperateWorkflow: boolean;
  readonly workflowStatus: string | undefined;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly driver: ProviderDriverKind | undefined;
}): boolean {
  return (
    input.canOperateWorkflow &&
    input.workflowStatus === "running" &&
    input.origin === "provider_native" &&
    input.driver === "claudeAgent"
  );
}

const LOCAL_DELEGATE_ACTIONS: ReadonlySet<ThreadTaskAction> = new Set([
  "removeQueuedDelegate",
  "cancelDelegateStart",
  "interruptDelegatedTurn",
]);

const REMOTE_DELEGATE_ACTIONS: ReadonlySet<ThreadTaskAction> = new Set([
  "removeQueuedRemoteDelegate",
  "cancelRemoteDelegateStart",
  "interruptRemoteDelegatedTurn",
]);

export type ThreadTaskPendingKey = string;

export function threadTaskPendingKey(
  environmentId: EnvironmentId,
  selection: ThreadTaskSelectionV1,
): ThreadTaskPendingKey {
  return selection.kind === "all"
    ? `${environmentId}:all:${selection.actionSetStamp}`
    : `${environmentId}:${selection.expectedGeneration}:${selection.action}`;
}

function findTaskRowBySubagentId(
  state: ThreadTasksState,
  subagentId: NodeId,
): ThreadTasksRowV1 | null {
  const cut = state.cut;
  if (cut === null) return null;
  for (const row of cut.rows.values()) {
    if ((row.kind === "native" || row.kind === "delegate") && row.subagent?.taskId === subagentId) {
      return row;
    }
    if (
      row.control.kind === "row" &&
      row.control.locator.kind === "subagent" &&
      row.control.locator.taskId === subagentId
    ) {
      return row;
    }
  }
  return null;
}

function findForceStopRowByRunId(state: ThreadTasksState, runId: RunId): ThreadTasksRowV1 | null {
  const cut = state.cut;
  if (cut === null) return null;
  for (const row of cut.rows.values()) {
    if (
      row.kind === "run" &&
      row.control.kind === "row" &&
      row.control.action === "forceStop" &&
      row.control.locator.kind === "run" &&
      row.control.locator.runId === runId
    ) {
      return row;
    }
  }
  return null;
}

export interface RetainedStopResolution {
  readonly row: ThreadTasksRowV1 | null;
  readonly selection: ThreadTaskRowSelectionV1 | null;
  readonly disposesNestedWork: boolean;
}

/**
 * Resolves exact Stop eligibility for a rendered native child work dialog.
 * Never infers an action from absent navigation or a mismatched workflow/child subtype.
 */
export function resolveNativeChildDialogStop(input: {
  readonly state: ThreadTasksState;
  readonly subagentId: NodeId | undefined;
}): RetainedStopResolution {
  if (input.subagentId === undefined) {
    return { row: null, selection: null, disposesNestedWork: false };
  }
  const row = findTaskRowBySubagentId(input.state, input.subagentId);
  if (row === null || row.kind !== "native") {
    return { row, selection: null, disposesNestedWork: false };
  }
  const bound = selectThreadTaskAction(input.state, row.key);
  if (bound === null) {
    return { row, selection: null, disposesNestedWork: row.disposesNestedWork === true };
  }
  const expectedAction = row.work === "workflow" ? "stopWorkflow" : "stopNativeChild";
  const selection =
    bound.selection.action === expectedAction &&
    bound.selection.locator.kind === "subagent" &&
    bound.selection.locator.taskId === input.subagentId
      ? bound.selection
      : null;
  return {
    row,
    selection,
    disposesNestedWork: row.disposesNestedWork === true,
  };
}

export interface LineageStopSubject {
  readonly id: NodeId;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly status: OrchestrationV2Subagent["status"];
  readonly runId: RunId | null;
  readonly driver: ProviderDriverKind | undefined;
  readonly isWorkflow: boolean;
  readonly isRemote: boolean;
}

/**
 * Resolves exact Stop eligibility for a Lineage subagent or workflow row.
 * Enforces subtype-specific actions (oMLX and Claude workflows vs native child vs delegates)
 * and requires live identity plus a matching complete Tasks cut.
 */
export function resolveLineageStopEligibility(input: {
  readonly state: ThreadTasksState;
  readonly subject: LineageStopSubject;
}): RetainedStopResolution {
  const { state, subject } = input;
  if (!ACTIVE_SUBAGENT_STATUSES.has(subject.status)) {
    return { row: null, selection: null, disposesNestedWork: false };
  }
  if (subject.origin === "provider_native" && subject.runId === null) {
    return { row: null, selection: null, disposesNestedWork: false };
  }
  const row = findTaskRowBySubagentId(state, subject.id);
  if (row === null) {
    return { row: null, selection: null, disposesNestedWork: false };
  }
  const bound = selectThreadTaskAction(state, row.key);
  if (
    bound === null ||
    bound.selection.locator.kind !== "subagent" ||
    bound.selection.locator.taskId !== subject.id
  ) {
    return {
      row,
      selection: null,
      disposesNestedWork: row.kind === "native" && row.disposesNestedWork === true,
    };
  }
  const action = bound.selection.action;
  if (subject.isWorkflow) {
    const eligible =
      subject.origin === "provider_native" &&
      subject.driver !== undefined &&
      CLAUDE_COMPATIBLE_WORKFLOW_DRIVERS.has(subject.driver) &&
      row.kind === "native" &&
      row.work === "workflow" &&
      action === "stopWorkflow";
    return {
      row,
      selection: eligible ? bound.selection : null,
      disposesNestedWork: row.kind === "native" && row.disposesNestedWork === true,
    };
  }
  if (subject.origin === "provider_native") {
    const eligible =
      row.kind === "native" && row.work === "subagent" && action === "stopNativeChild";
    return {
      row,
      selection: eligible ? bound.selection : null,
      disposesNestedWork: row.kind === "native" && row.disposesNestedWork === true,
    };
  }
  const allowedActions = subject.isRemote ? REMOTE_DELEGATE_ACTIONS : LOCAL_DELEGATE_ACTIONS;
  const eligible = row.kind === "delegate" && allowedActions.has(action);
  return {
    row,
    selection: eligible ? bound.selection : null,
    disposesNestedWork: false,
  };
}

/**
 * Resolves exact Force stop eligibility from a targeted Tasks cut for a captured unresponsive run.
 * A missing run ID or absent live handle leaves the exact control unavailable.
 */
export function resolveExactForceStop(input: {
  readonly state: ThreadTasksState;
  readonly runId: RunId | null | undefined;
}): {
  readonly row: ThreadTasksRowV1 | null;
  readonly selection: ThreadTaskRowSelectionV1 | null;
} {
  if (!input.runId) return { row: null, selection: null };
  const row = findForceStopRowByRunId(input.state, input.runId);
  if (row === null) return { row: null, selection: null };
  const bound = selectThreadTaskAction(input.state, row.key);
  const selection =
    bound !== null &&
    bound.selection.action === "forceStop" &&
    bound.selection.locator.kind === "run" &&
    bound.selection.locator.runId === input.runId
      ? bound.selection
      : null;
  return { row, selection };
}

/**
 * Returns the explicit-ID subagent inspector target ONLY when `navigation.kind === "subagent"`.
 * Never derives inspector availability from `row.subagent` correlation metadata.
 */
export function nativeChildInspectionTaskId(row: ThreadTasksRowV1): NodeId | null {
  return row.navigation?.kind === "subagent" ? row.navigation.taskId : null;
}

/**
 * Chooses where focus should move when a focused Tasks row disappears.
 * Returns null if focus was not on a removed row, so background updates never steal focus.
 */
export function resolveTasksFocusFallback(input: {
  readonly previousRowKeys: ReadonlyArray<ThreadTaskKey>;
  readonly nextRowKeys: ReadonlyArray<ThreadTaskKey>;
  readonly focusedRowKey: ThreadTaskKey | null;
}): { readonly kind: "row"; readonly key: ThreadTaskKey } | { readonly kind: "heading" } | null {
  if (input.focusedRowKey === null) return null;
  if (input.nextRowKeys.includes(input.focusedRowKey)) return null;
  const previousIndex = input.previousRowKeys.indexOf(input.focusedRowKey);
  if (previousIndex === -1) return { kind: "heading" };
  const nextSet = new Set(input.nextRowKeys);
  for (let offset = 1; offset < input.previousRowKeys.length; offset++) {
    const after = input.previousRowKeys[previousIndex + offset];
    if (after !== undefined && nextSet.has(after)) return { kind: "row", key: after };
    const before = input.previousRowKeys[previousIndex - offset];
    if (before !== undefined && nextSet.has(before)) return { kind: "row", key: before };
  }
  const first = input.nextRowKeys[0];
  return first === undefined ? { kind: "heading" } : { kind: "row", key: first };
}

/**
 * Adapts a Tasks row's real `startedAt` timestamp for `AgentElapsed`.
 * Returns null when the row has no real timestamp (e.g., provider roster entries).
 */
export function taskRowElapsedAgent(row: ThreadTasksRowV1): {
  readonly status: "running";
  readonly startedAt: string;
  readonly completedAt: null;
} | null {
  if (row.startedAt === undefined) return null;
  return {
    status: "running",
    startedAt: DateTime.formatIso(row.startedAt),
    completedAt: null,
  };
}

export function presentThreadTaskActionLabel(
  action: ThreadTaskAction | "holdQueued" | "closeCompletionCohort",
  resolve: MessageResolver,
): string {
  switch (action) {
    case "removeQueued":
      return resolve(msg("Remove", { $context: "verb, removes a queued task" }));
    case "cancelStart":
      return resolve(msg("Cancel start"));
    case "interruptTurn":
      return resolve(msg("Interrupt turn"));
    case "forceStop":
      return resolve(msg("Force stop"));
    case "stopNativeChild":
      return resolve(msg("Stop native child"));
    case "stopWorkflow":
      return resolve(msg("Stop workflow"));
    case "stopBackgroundCommand":
      return resolve(msg("Stop background command"));
    case "removeQueuedDelegate":
    case "removeQueuedRemoteDelegate":
      return resolve(msg("Remove queued delegate"));
    case "cancelDelegateStart":
    case "cancelRemoteDelegateStart":
      return resolve(msg("Cancel delegate start"));
    case "interruptDelegatedTurn":
    case "interruptRemoteDelegatedTurn":
      return resolve(msg("Interrupt delegated turn"));
    case "unwatch":
      return resolve(msg("Unwatch"));
    case "pauseSchedule":
      return resolve(msg("Pause schedule"));
    case "resumeSchedule":
      return resolve(msg("Resume schedule"));
    case "holdQueued":
      return resolve(msg("Hold queued"));
    case "closeCompletionCohort":
      return resolve(msg("Close completion wake"));
  }
}

export function presentThreadTaskOutcome(
  outcome: ThreadTaskOutcomeV1,
  resolve: MessageResolver,
  sourceLabel?: string,
): {
  readonly text: string;
  readonly tone: "neutral" | "success" | "warning" | "error";
  readonly retryable: boolean;
} {
  switch (outcome.state) {
    case "accepted":
      return { text: resolve(msg("Stop requested.")), tone: "neutral", retryable: false };
    case "outstanding":
      switch (outcome.reason) {
        case "awaiting_provider":
          return { text: resolve(msg("Waiting for the agent")), tone: "neutral", retryable: false };
        case "awaiting_peer":
        case "peer_offline":
          return {
            text: sourceLabel
              ? resolve(msg("Waiting for {environment}", { environment: sourceLabel }))
              : resolve(msg("Waiting for linked environment")),
            tone: "warning",
            retryable: false,
          };
        case "original_runtime_lost":
          return {
            text: resolve(msg("Original agent lost. Stop could not be verified.")),
            tone: "warning",
            retryable: false,
          };
        case "timeout_unverified":
          return {
            text: resolve(msg("Stop could not be verified.")),
            tone: "warning",
            retryable: false,
          };
        case "earlier_stop_unverified":
          return {
            text: resolve(msg("Earlier Stop could not be verified.")),
            tone: "warning",
            retryable: false,
          };
      }
    case "confirmed":
      switch (outcome.disposition) {
        case "removed":
          return { text: resolve(msg("Removed from queue")), tone: "success", retryable: false };
        case "held":
          return { text: resolve(msg("Held in queue")), tone: "neutral", retryable: false };
        case "unwatched":
          return {
            text: resolve(msg("Pull request unwatched")),
            tone: "success",
            retryable: false,
          };
        case "paused":
          return { text: resolve(msg("Schedule paused")), tone: "success", retryable: false };
        case "resumed":
          return { text: resolve(msg("Schedule resumed")), tone: "success", retryable: false };
        case "interrupted":
          return { text: resolve(msg("Interrupted")), tone: "success", retryable: false };
        case "cancelled":
          return { text: resolve(msg("Cancelled")), tone: "success", retryable: false };
        case "detached":
          return {
            text: resolve(msg("Detached from shared session")),
            tone: "neutral",
            retryable: false,
          };
        case "disposed":
          return { text: resolve(msg("Stopped")), tone: "success", retryable: false };
      }
    case "ended":
      switch (outcome.terminalStatus) {
        case "promoted":
          return { text: resolve(msg("Already started")), tone: "neutral", retryable: false };
        case "removed":
          return { text: resolve(msg("Already removed")), tone: "neutral", retryable: false };
        default:
          return { text: resolve(msg("Already finished")), tone: "neutral", retryable: false };
      }
    case "refused":
      switch (outcome.reason) {
        case "stale_generation":
          return {
            text: resolve(msg("Task changed before stopping. Refresh and try again.")),
            tone: "warning",
            retryable: false,
          };
        case "stale_action_set":
          return {
            text: resolve(msg("Active work changed. Review the updated list to stop.")),
            tone: "warning",
            retryable: false,
          };
        case "ownership_mismatch":
          return {
            text: resolve(msg("Task owner changed and could not be stopped.")),
            tone: "warning",
            retryable: false,
          };
        case "mode_limit":
          return {
            text: resolve(msg("Refused by the linked environment's mode limit.")),
            tone: "warning",
            retryable: false,
          };
        case "link_revoked":
          return {
            text: resolve(msg("Linked environment access was revoked.")),
            tone: "warning",
            retryable: false,
          };
        case "policy_denied":
          return {
            text: resolve(msg("Action not allowed by current permissions.")),
            tone: "warning",
            retryable: false,
          };
        case "thread_deleted":
          return {
            text: resolve(msg("Thread is no longer available.")),
            tone: "warning",
            retryable: false,
          };
        case "schedule_expired":
          return {
            text: resolve(msg("One-time schedule has already expired. Edit it to reschedule.")),
            tone: "warning",
            retryable: false,
          };
      }
    case "unsupported":
      switch (outcome.reason) {
        case "provider_unsupported":
          return {
            text: resolve(msg("This provider can only interrupt its thread here.")),
            tone: "neutral",
            retryable: false,
          };
        case "phase_unsupported":
          return {
            text: resolve(msg("Cannot stop this task individually in its current phase.")),
            tone: "neutral",
            retryable: false,
          };
        case "peer_unsupported":
          return {
            text: resolve(msg("The linked environment does not support this stop action yet.")),
            tone: "neutral",
            retryable: false,
          };
        case "unproven_binding":
          return {
            text: resolve(msg("Running task could not be matched safely to stop individually.")),
            tone: "neutral",
            retryable: false,
          };
      }
    case "failed":
      return {
        text:
          outcome.reason === "unissued_runtime_lost"
            ? resolve(msg("Stop failed because the agent process ended before dispatch."))
            : resolve(msg("Stop failed.")),
        tone: "error",
        retryable: outcome.retryable,
      };
  }
}

export function presentThreadTaskReadOnlyReason(
  reason: Extract<ThreadTasksRowV1["control"], { readonly kind: "readOnly" }>["reason"],
  row: ThreadTasksRowV1,
  resolve: MessageResolver,
): string {
  if (row.kind === "watch" && reason === "unproven_binding") {
    return resolve(msg("Open pull request to manage this watch."));
  }
  switch (reason) {
    case "read_only":
      return resolve(msg("Read-only view"));
    case "permission_denied":
      return resolve(msg("Not permitted on this connection"));
    case "provider_unsupported":
      return resolve(msg("This provider can only interrupt its thread here."));
    case "phase_unsupported":
      return row.kind === "run" && row.status === "draining"
        ? resolve(msg("Waiting for remaining work to finish."))
        : resolve(msg("Not individually stoppable in this phase."));
    case "peer_unsupported":
      return resolve(msg("Linked environment needs an update for exact stop."));
    case "owner_unknown":
      return resolve(msg("Last reported by provider"));
    case "unproven_binding":
      return resolve(msg("No verified stop handle for this item."));
    case "locator_too_long":
      return resolve(msg("Identifier exceeds stop limit."));
    case "awaiting_input":
      return resolve(msg("Waiting for your response."));
    case "offline":
      return resolve(msg("Environment is offline."));
    case "schedule_expired":
      return resolve(msg("Expired one-time schedule. Edit schedule to reschedule."));
  }
}

export function presentThreadTasksUnavailable(
  reason: Exclude<ThreadTasksAvailability, "complete">,
  mode: "direct" | "linked" | "targeted",
  resolve: MessageResolver,
): string {
  switch (reason) {
    case "unsupported":
      return mode === "linked"
        ? resolve(msg("Tasks is unavailable on this linked connection."))
        : resolve(msg("Tasks is unavailable on this server."));
    case "permission_denied":
      return resolve(msg("You do not have permission to view Tasks on this connection."));
    case "offline":
      return resolve(msg("Connection offline. Showing last complete list if available."));
    case "expired":
      return resolve(msg("Link expired. Re-link the environment to inspect live Tasks."));
    case "incomplete":
      return resolve(msg("Tasks update was interrupted. Retrying…"));
    case "owner_unknown":
      return resolve(msg("Task ownership could not be determined."));
    case "provenance_mismatch":
      return resolve(msg("Linked environment pairing changed; live child status is unverified."));
    case "not_found":
      return resolve(msg("Thread is no longer available."));
  }
}

export function presentThreadTasksSource(
  source: ThreadTasksSourceV1,
  resolve: MessageResolver,
): string | null {
  if (source.availability === "complete") return null;
  if (source.kind === "schedules" && source.availability === "permission_denied") {
    return resolve(msg("Schedules are hidden on this connection."));
  }
  if (source.kind === "provider" && source.availability === "owner_unknown") {
    return resolve(
      msg("Some background work was last reported by the provider with unknown ownership."),
    );
  }
  const label = source.label ?? resolve(msg("Linked environment"));
  switch (source.availability) {
    case "offline":
      return resolve(msg("{label} is offline; its live work may be stale.", { label }));
    case "expired":
      return resolve(msg("Link to {label} expired.", { label }));
    case "unsupported":
      return resolve(msg("{label} does not support live Tasks status yet.", { label }));
    case "provenance_mismatch":
      return resolve(msg("Link to {label} changed; child activity is unverified.", { label }));
    case "not_found":
      return resolve(msg("Child thread on {label} could not be found.", { label }));
    case "permission_denied":
      return resolve(msg("Permission denied reading tasks from {label}.", { label }));
    case "incomplete":
      return resolve(msg("Partial status from {label}.", { label }));
    case "owner_unknown":
      return resolve(msg("Status from {label} has unknown ownership.", { label }));
  }
}

export function presentThreadTaskRow(
  row: ThreadTasksRowV1,
  resolve: MessageResolver,
): {
  readonly title: string;
  readonly statusLabel: string;
  readonly detail: string | null;
} {
  switch (row.kind) {
    case "run": {
      const statusLabel =
        row.status === "preparing"
          ? resolve(msg("Preparing"))
          : row.status === "starting"
            ? resolve(msg("Starting"))
            : row.status === "running"
              ? resolve(msg("Running"))
              : row.status === "waiting"
                ? resolve(msg("Waiting"))
                : row.status === "draining"
                  ? resolve(msg("Draining"))
                  : resolve(msg("Not responding"));
      return {
        title: row.title ?? resolve(msg("Active run")),
        statusLabel,
        detail:
          row.status === "draining"
            ? resolve(msg("Turn finished; waiting on remaining work."))
            : null,
      };
    }
    case "queue": {
      const originLabel =
        row.origin === "delegatedCompletion"
          ? resolve(msg("Completion wake"))
          : row.origin === "providerNotification"
            ? resolve(msg("Provider notice"))
            : row.origin === "scheduled"
              ? resolve(msg("Scheduled"))
              : row.origin === "agent"
                ? resolve(msg("Agent message"))
                : row.origin === "server"
                  ? resolve(msg("Server task"))
                  : resolve(msg("Queued message"));
      return {
        title: row.title ?? originLabel,
        statusLabel:
          row.status === "held"
            ? resolve(msg("Held", { $context: "queued task state" }))
            : resolve(msg("Queued", { $context: "queued task state" })),
        detail:
          row.title !== undefined
            ? originLabel
            : row.status === "held"
              ? resolve(msg("Held for Resume queue."))
              : null,
      };
    }
    case "request": {
      const title =
        row.title ??
        (row.request === "approval"
          ? resolve(msg("Pending approval"))
          : row.request === "question"
            ? resolve(msg("Pending question"))
            : resolve(msg("Pending environment link")));
      return {
        title,
        statusLabel: resolve(msg("Waiting for you")),
        detail: null,
      };
    }
    case "tool": {
      const title =
        row.title ??
        (row.tool === "command"
          ? resolve(msg("Foreground command"))
          : row.tool === "compaction"
            ? resolve(msg("Compacting context"))
            : resolve(msg("Active tool")));
      const statusLabel =
        row.status === "pending"
          ? resolve(msg("Pending"))
          : row.status === "waiting"
            ? resolve(msg("Waiting"))
            : resolve(msg("Running"));
      return { title, statusLabel, detail: null };
    }
    case "background": {
      const title =
        row.work === "providerHint"
          ? resolve(msg("Provider reports more work"))
          : (row.title ??
            (row.work === "command"
              ? resolve(msg("Background command"))
              : row.work === "monitor"
                ? resolve(msg("Background monitor"))
                : row.work === "image"
                  ? resolve(msg("Image job"))
                  : row.work === "tool"
                    ? resolve(msg("Background tool"))
                    : resolve(msg("Background task"))));
      const statusLabel =
        row.status === "lastReported"
          ? resolve(msg("Last reported by provider"))
          : row.status === "waiting"
            ? resolve(msg("Waiting"))
            : resolve(msg("Running"));
      return { title, statusLabel, detail: null };
    }
    case "native": {
      const title =
        row.title ??
        (row.work === "workflow"
          ? resolve(msg("Native workflow"))
          : resolve(msg("Native subagent")));
      const statusLabel =
        row.status === "pending"
          ? resolve(msg("Pending"))
          : row.status === "waiting"
            ? resolve(msg("Waiting"))
            : resolve(msg("Running"));
      const parts: string[] = [];
      if (row.phase) parts.push(row.phase);
      if (row.disposesNestedWork === true) {
        parts.push(resolve(msg("Stopping this child also stops its nested work.")));
      }
      return {
        title,
        statusLabel,
        detail: parts.length > 0 ? parts.join(" · ") : null,
      };
    }
    case "child":
      return {
        title: row.title ?? resolve(msg("Child thread")),
        statusLabel:
          row.status === "active" ? resolve(msg("Active")) : resolve(msg("Status unknown")),
        detail: null,
      };
    case "delegate": {
      const statusLabel =
        row.status === "queued"
          ? resolve(msg("Queued"))
          : row.status === "starting"
            ? resolve(msg("Starting"))
            : row.status === "running"
              ? resolve(msg("Running"))
              : row.status === "waiting"
                ? resolve(msg("Waiting"))
                : row.status === "owedStop"
                  ? resolve(msg("Stop pending"))
                  : resolve(msg("Status unknown"));
      return {
        title: row.title ?? resolve(msg("Delegated task")),
        statusLabel,
        detail: null,
      };
    }
    case "completionWake":
      return {
        title: row.title ?? resolve(msg("Completion wake")),
        statusLabel: resolve(msg("Waiting")),
        detail: resolve(msg("Waiting for delegated results before waking this thread.")),
      };
    case "watch":
      return {
        title: row.title ?? resolve(msg("Pull request watch")),
        statusLabel: resolve(msg("Watching")),
        detail: null,
      };
    case "schedule": {
      const statusLabel =
        row.status === "enabled"
          ? resolve(msg("Scheduled"))
          : row.status === "paused"
            ? resolve(msg("Paused"))
            : resolve(msg("Expired"));
      const detailParts: string[] = [];
      if (row.dispatching === true) {
        detailParts.push(resolve(msg("Starting scheduled run…")));
      }
      if (row.control.kind === "row" && row.control.action === "pauseSchedule") {
        detailParts.push(
          resolve(msg("Pauses future triggers. An occurrence already starting can still run.")),
        );
      }
      return {
        title: row.title ?? resolve(msg("Bound schedule")),
        statusLabel,
        detail: detailParts.length > 0 ? detailParts.join(" ") : null,
      };
    }
  }
}

export function presentThreadTasksStopAll(
  stopAll: ThreadTasksStopAllV1,
  resolve: MessageResolver,
): {
  readonly summary: string;
  readonly policyNote: string;
} {
  const parts = stopAll.targets.map((target) => {
    switch (target.kind) {
      case "queue":
        return resolve(
          msg("{count, plural, one {# queued item} other {# queued items}}", {
            count: target.count,
          }),
        );
      case "completionWake":
        return resolve(
          msg("{count, plural, one {# completion wake} other {# completion wakes}}", {
            count: target.count,
          }),
        );
      case "run":
        return resolve(msg("{count, plural, one {# run} other {# runs}}", { count: target.count }));
      case "native":
        return resolve(
          msg("{count, plural, one {# native task} other {# native tasks}}", {
            count: target.count,
          }),
        );
      case "background":
        return resolve(
          msg("{count, plural, one {# background job} other {# background jobs}}", {
            count: target.count,
          }),
        );
      case "delegate":
        return resolve(
          msg("{count, plural, one {# delegate} other {# delegates}}", { count: target.count }),
        );
      case "watch":
        return resolve(
          msg("{count, plural, one {# PR watch} other {# PR watches}}", { count: target.count }),
        );
    }
  });
  const included = parts.join(", ");
  const summary =
    stopAll.excludedCount > 0
      ? resolve(
          msg(
            "{included} · {excluded, plural, one {# item cannot be stopped here} other {# items cannot be stopped here}}",
            {
              included,
              excluded: stopAll.excludedCount,
            },
          ),
        )
      : included;
  const policyNote =
    stopAll.queuePolicy === "clear"
      ? resolve(msg("Removes waiting messages, queued scheduled runs, and automatic wakes."))
      : resolve(msg("Holds waiting messages and queued scheduled runs; removes automatic wakes."));
  return { summary, policyNote };
}

export function presentThreadTaskStopSummary(
  receipt: ThreadTaskStopSummaryV1,
  resolve: MessageResolver,
): {
  readonly title: string;
  readonly counts: string;
} {
  const title =
    receipt.selectionKind === "all" ? resolve(msg("Stop all")) : resolve(msg("Task stop"));
  const parts: string[] = [];
  if (receipt.totals.confirmed > 0) {
    parts.push(resolve(msg("{count} confirmed", { count: receipt.totals.confirmed })));
  }
  if (receipt.totals.accepted > 0) {
    parts.push(resolve(msg("{count} requested", { count: receipt.totals.accepted })));
  }
  if (receipt.totals.outstanding > 0) {
    parts.push(resolve(msg("{count} waiting", { count: receipt.totals.outstanding })));
  }
  if (receipt.totals.ended > 0) {
    parts.push(resolve(msg("{count} already ended", { count: receipt.totals.ended })));
  }
  if (receipt.totals.refused > 0) {
    parts.push(resolve(msg("{count} refused", { count: receipt.totals.refused })));
  }
  if (receipt.totals.unsupported > 0) {
    parts.push(resolve(msg("{count} unsupported", { count: receipt.totals.unsupported })));
  }
  if (receipt.totals.failed > 0) {
    parts.push(resolve(msg("{count} failed", { count: receipt.totals.failed })));
  }
  return {
    title,
    counts: parts.length > 0 ? parts.join(" · ") : resolve(msg("No targets")),
  };
}

export function receiptNeedsTargetDetail(receipt: ThreadTaskStopSummaryV1): boolean {
  const { totals } = receipt;
  return (
    totals.refused > 0 ||
    totals.ended > 0 ||
    totals.failed > 0 ||
    totals.unsupported > 0 ||
    totals.outstanding > 0
  );
}

/**
 * Selects the most relevant target outcome from a direct receipt page for a row action or summary.
 */
export function selectThreadTaskReceiptTargetOutcome(input: {
  readonly targets: ReadonlyArray<ThreadTaskStopTargetV1>;
  readonly selection?: ThreadTaskSelectionV1 | null;
}): ThreadTaskOutcomeV1 | null {
  if (input.targets.length === 0) return null;
  const selection = input.selection;
  if (selection?.kind === "row") {
    const exact = input.targets.find(
      (target) =>
        target.action === selection.action &&
        target.expectedGeneration === selection.expectedGeneration,
    );
    if (exact !== undefined) return exact.outcome;
    const byAction = input.targets.find((target) => target.action === selection.action);
    if (byAction !== undefined) return byAction.outcome;
  }
  const notable = input.targets.find(
    (target) =>
      target.outcome.state === "refused" ||
      target.outcome.state === "ended" ||
      target.outcome.state === "failed" ||
      target.outcome.state === "unsupported" ||
      target.outcome.state === "outstanding",
  );
  return (notable ?? input.targets[0])?.outcome ?? null;
}

export function presentThreadTaskStopTarget(
  target: ThreadTaskStopTargetV1,
  resolve: MessageResolver,
): {
  readonly actionLabel: string;
  readonly outcome: ReturnType<typeof presentThreadTaskOutcome>;
} {
  return {
    actionLabel: presentThreadTaskActionLabel(target.action, resolve),
    outcome: presentThreadTaskOutcome(target.outcome, resolve),
  };
}

export interface FlatThreadTaskRowItem {
  readonly row: ThreadTasksRowV1;
  readonly nested: boolean;
  readonly selection: ThreadTaskRowSelectionV1 | null;
  readonly sourceLabel: string | undefined;
}

/**
 * Flattens root and nested Tasks rows into a single windowable list carrying only row-specific
 * inputs so receipt-only revisions do not force unaffected rows to re-render.
 */
export function flattenThreadTaskRows(
  state: ThreadTasksState,
  selected: ReturnType<typeof selectThreadTasks>,
): ReadonlyArray<FlatThreadTaskRowItem> {
  const items: FlatThreadTaskRowItem[] = [];
  for (const row of selected.rows) {
    items.push({
      row,
      nested: false,
      selection: selectThreadTaskAction(state, row.key)?.selection ?? null,
      sourceLabel: row.sourceKey ? selected.sources.get(row.sourceKey)?.label : undefined,
    });
    const children = selected.childrenByParent.get(row.key);
    if (children) {
      for (const child of children) {
        items.push({
          row: child,
          nested: true,
          selection: selectThreadTaskAction(state, child.key)?.selection ?? null,
          sourceLabel: child.sourceKey ? selected.sources.get(child.sourceKey)?.label : undefined,
        });
      }
    }
  }
  return items;
}

/**
 * Builds bounded targeted Tasks locators strictly from displayed active Lineage subagents so
 * unrendered provider-native roster entries never displace visible children from the 16-target cap.
 */
export function selectLineageTargetedTaskLocators(input: {
  readonly visibleActiveSubagentIds: ReadonlyArray<NodeId>;
  readonly limit?: number;
}): ReadonlyArray<{ readonly kind: "subagent"; readonly taskId: NodeId }> {
  const limit = input.limit ?? 16;
  const seen = new Set<NodeId>();
  const locators: Array<{ readonly kind: "subagent"; readonly taskId: NodeId }> = [];
  for (const taskId of input.visibleActiveSubagentIds) {
    if (seen.has(taskId)) continue;
    seen.add(taskId);
    locators.push({ kind: "subagent", taskId });
    if (locators.length >= limit) break;
  }
  return locators;
}

export function selectedTasksEmptyState(
  selected: ReturnType<typeof selectThreadTasks>,
): "empty" | "incomplete-empty" | "non-empty" {
  if (selected.rowCount > 0) return "non-empty";
  return selected.complete ? "empty" : "incomplete-empty";
}

/**
 * Returns the specific unavailability reason from either an outer `unavailable` sync state or
 * a committed `ready` cut whose `ownerAvailability` is not `"complete"` (e.g. `expired`,
 * `provenance_mismatch`, `unsupported`).
 */
export function selectThreadTasksUnavailableReason(
  selected: ReturnType<typeof selectThreadTasks>,
): Exclude<ThreadTasksAvailability, "complete"> | null {
  if (selected.status === "unavailable" && selected.reason !== null) {
    return selected.reason;
  }
  if (
    selected.status === "ready" &&
    selected.ownerAvailability !== null &&
    selected.ownerAvailability !== "complete"
  ) {
    return selected.ownerAvailability;
  }
  return null;
}

/**
 * Shows the Recent stops disclosure only when the current Tasks view has a readable receipt path
 * (not while loading with unresolved config/access, and not on an unavailable or expired owner cut).
 */
export function canShowRecentStopsControl(input: {
  readonly mode: "direct" | "linked" | "targeted";
  readonly readAccessReadable: boolean;
  readonly selected: ReturnType<typeof selectThreadTasks>;
  readonly receiptCount: number;
}): boolean {
  const { mode, readAccessReadable, selected, receiptCount } = input;
  if (selectThreadTasksUnavailableReason(selected) !== null) return false;
  if (mode === "linked") {
    return (
      selected.ownerAvailability === "complete" && (selected.status === "ready" || receiptCount > 0)
    );
  }
  if (!readAccessReadable) return false;
  if ((selected.status === "loading" || selected.status === "receiving") && !selected.stale) {
    return false;
  }
  return selected.ownerAvailability === "complete" || receiptCount > 0;
}
