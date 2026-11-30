import {
  resolveLinkedThreadOpen,
  type LinkedThreadTarget,
} from "@t3tools/client-runtime/linked-thread";
import type { MessageResolver } from "~/i18n/messages";
import {
  canPageThreadTaskReceipts,
  type ThreadTasksReadAccess,
  type ThreadTasksState,
  type ThreadTasksView,
} from "@t3tools/client-runtime/state/thread-tasks";
import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  ProviderDriverKind,
  RunId,
  RuntimeRequestId,
  ThreadId,
  ThreadTaskAction,
  ThreadTaskKey,
  ThreadTaskOutcomeV1,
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
 * Legacy Lineage subagent Stop eligibility used only when exact Tasks actions or same-observation
 * generation proof are absent. Once both are present, callers must use `resolveExactSubagentTaskAction` only.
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
 * Legacy Lineage workflow Stop eligibility used only when exact Tasks actions or generation proof are absent.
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
    input.driver !== undefined &&
    CLAUDE_COMPATIBLE_WORKFLOW_DRIVERS.has(input.driver)
  );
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
 * Elapsed labels require a timestamp and a live observation.
 */
export function taskRowElapsedAgent(
  row: ThreadTasksRowV1,
  live = true,
): {
  readonly status: "running";
  readonly startedAt: string;
  readonly completedAt: null;
} | null {
  if (!live || row.startedAt === undefined) return null;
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
  options?: { readonly exhausted?: boolean },
): string {
  if (options?.exhausted === true && (reason === "offline" || reason === "incomplete")) {
    return resolve(msg("Live Tasks updates are not available right now."));
  }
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
      const rescueHeld = row.holdReasons?.includes("context_rescue") === true;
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
        statusLabel: rescueHeld
          ? resolve(msg("Held for context rescue"))
          : row.status === "held"
            ? resolve(msg("Held", { $context: "queued task state" }))
            : resolve(msg("Queued", { $context: "queued task state" })),
        detail:
          row.title !== undefined
            ? originLabel
            : row.status === "held" && !rescueHeld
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
      if (row.disposesNestedWork === true && row.control.kind === "row") {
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
  options?: {
    readonly targets?: ReadonlyArray<ThreadTaskStopTargetV1>;
  },
): {
  readonly title: string;
  readonly counts: string;
} {
  const title =
    receipt.selectionKind === "all" ? resolve(msg("Stop all")) : resolve(msg("Task stop"));
  const parts: string[] = [];
  if (receipt.totals.confirmed > 0) {
    const confirmedTargets =
      options?.targets?.filter((target) => target.outcome.state === "confirmed") ?? [];
    if (confirmedTargets.length > 0) {
      let stopped = 0;
      let held = 0;
      let removed = 0;
      let paused = 0;
      let resumed = 0;
      let unwatched = 0;
      let detached = 0;
      for (const target of confirmedTargets) {
        if (target.outcome.state !== "confirmed") continue;
        switch (target.outcome.disposition) {
          case "held":
            held += 1;
            break;
          case "removed":
            removed += 1;
            break;
          case "paused":
            paused += 1;
            break;
          case "resumed":
            resumed += 1;
            break;
          case "unwatched":
            unwatched += 1;
            break;
          case "detached":
            detached += 1;
            break;
          case "interrupted":
          case "cancelled":
          case "disposed":
            stopped += 1;
            break;
        }
      }
      if (stopped > 0) parts.push(resolve(msg("{count} stopped", { count: stopped })));
      if (held > 0) parts.push(resolve(msg("{count} held", { count: held })));
      if (removed > 0) parts.push(resolve(msg("{count} removed", { count: removed })));
      if (paused > 0) parts.push(resolve(msg("{count} paused", { count: paused })));
      if (resumed > 0) parts.push(resolve(msg("{count} resumed", { count: resumed })));
      if (unwatched > 0) parts.push(resolve(msg("{count} unwatched", { count: unwatched })));
      if (detached > 0) parts.push(resolve(msg("{count} detached", { count: detached })));
      const unpagedConfirmed = receipt.totals.confirmed - confirmedTargets.length;
      if (unpagedConfirmed > 0) {
        parts.push(resolve(msg("{count} confirmed", { count: unpagedConfirmed })));
      }
    } else {
      parts.push(resolve(msg("{count} confirmed", { count: receipt.totals.confirmed })));
    }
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

export function selectedTasksEmptyState(
  selected: ThreadTasksView,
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
  selected: ThreadTasksView,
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
  readonly state: ThreadTasksState;
  readonly readAccess: Pick<ThreadTasksReadAccess, "readable" | "actionsSupported">;
  readonly selected: ThreadTasksView;
  readonly receiptCount: number;
}): boolean {
  const { state, readAccess, selected, receiptCount } = input;
  if (selectThreadTasksUnavailableReason(selected) !== null) return false;
  if (state.mode === "linked") {
    return selected.ownerAvailability === "complete" && receiptCount > 0;
  }
  if (!readAccess.readable) return false;
  if ((selected.status === "loading" || selected.status === "receiving") && !selected.stale) {
    return false;
  }
  return receiptCount > 0 || canPageThreadTaskReceipts(state, readAccess);
}

export function presentLinkedRecentStopsHint(
  directAccess: Pick<ThreadTasksReadAccess, "readable" | "actionsSupported">,
  resolve: MessageResolver,
): string | null {
  return canPageThreadTaskReceipts(null, directAccess)
    ? resolve(msg("Connect directly to inspect per-item stop details."))
    : null;
}

export function presentThreadTasksStaleNotice(
  input: {
    readonly mode: "direct" | "linked" | "targeted";
    readonly actionsSupported: boolean;
    readonly exhausted: boolean;
  },
  resolve: MessageResolver,
): string {
  const actionsPaused = input.mode === "direct" && input.actionsSupported;
  if (input.exhausted) {
    return actionsPaused
      ? resolve(msg("Showing last complete list; stop actions are paused."))
      : resolve(msg("Showing last complete list."));
  }
  return actionsPaused
    ? resolve(msg("Showing last complete list while reconnecting; stop actions are paused."))
    : resolve(msg("Showing last complete list while reconnecting."));
}

export type ResolvedTaskThreadNavigation =
  | {
      readonly kind: "direct";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }
  | {
      readonly kind: "linked";
      readonly target: LinkedThreadTarget;
    }
  | { readonly kind: "none" };

/**
 * Resolves how a Tasks child thread link should open according to the client's direct connection
 * and the host environment's authorized peer links. Never falls back to an unauthorized direct
 * route for a linked-only or unlinked foreign environment.
 */
export function resolveTaskThreadNavigation(input: {
  readonly mode: "direct" | "linked" | "targeted";
  readonly ownerEnvironmentId: EnvironmentId;
  readonly viaEnvironmentId?: EnvironmentId | undefined;
  readonly ownerEnvironmentLabel?: string | undefined;
  readonly target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string | null;
  };
  readonly savedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly linkedPeers: ReadonlyMap<EnvironmentId, string>;
}): ResolvedTaskThreadNavigation {
  const { target } = input;
  const own = input.savedEnvironmentIds.has(target.environmentId)
    ? { connected: input.connectedEnvironmentIds.has(target.environmentId) }
    : undefined;

  if (input.mode === "linked") {
    const viaEnv = input.viaEnvironmentId;
    if (viaEnv === undefined) return { kind: "none" };
    if (own?.connected === true) {
      return { kind: "direct", environmentId: target.environmentId, threadId: target.threadId };
    }
    if (target.environmentId === input.ownerEnvironmentId) {
      return {
        kind: "linked",
        target: {
          viaEnvironmentId: viaEnv,
          environmentId: target.environmentId,
          threadId: target.threadId,
          label:
            input.ownerEnvironmentLabel ??
            input.linkedPeers.get(target.environmentId) ??
            target.environmentId,
          title: target.title,
        },
      };
    }
    const linkedLabel = input.linkedPeers.get(target.environmentId);
    const route = resolveLinkedThreadOpen({
      environmentId: target.environmentId,
      viaEnvironmentId: viaEnv,
      own,
      linked: linkedLabel !== undefined,
    });
    if (route === "direct") {
      return { kind: "direct", environmentId: target.environmentId, threadId: target.threadId };
    }
    if (route === "linked" && linkedLabel !== undefined) {
      return {
        kind: "linked",
        target: {
          viaEnvironmentId: viaEnv,
          environmentId: target.environmentId,
          threadId: target.threadId,
          label: linkedLabel,
          title: target.title,
        },
      };
    }
    return { kind: "none" };
  }

  if (target.environmentId === input.ownerEnvironmentId) {
    return { kind: "direct", environmentId: target.environmentId, threadId: target.threadId };
  }
  const linkedLabel = input.linkedPeers.get(target.environmentId);
  const route = resolveLinkedThreadOpen({
    environmentId: target.environmentId,
    viaEnvironmentId: input.ownerEnvironmentId,
    own,
    linked: linkedLabel !== undefined,
  });
  if (route === "direct") {
    return { kind: "direct", environmentId: target.environmentId, threadId: target.threadId };
  }
  if (route === "linked" && linkedLabel !== undefined) {
    return {
      kind: "linked",
      target: {
        viaEnvironmentId: input.ownerEnvironmentId,
        environmentId: target.environmentId,
        threadId: target.threadId,
        label: linkedLabel,
        title: target.title,
      },
    };
  }
  return { kind: "none" };
}

/**
 * Moves a targeted pending request to index 0 so the composer and approval surfaces activate that
 * specific request when multiple pending requests exist. Returns the input array unchanged when
 * no reorder is needed.
 */
export function promotePendingRequest<T extends { readonly requestId: RuntimeRequestId }>(
  items: T[],
  focusedRequestId: RuntimeRequestId | null,
): T[] {
  if (focusedRequestId === null || items.length <= 1) return items;
  const index = items.findIndex((item) => item.requestId === focusedRequestId);
  if (index <= 0) return items;
  return [items[index]!, ...items.slice(0, index), ...items.slice(index + 1)];
}
