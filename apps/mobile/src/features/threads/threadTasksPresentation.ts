import type { ThreadTaskActionFeedback } from "@t3tools/client-runtime/state/thread-tasks";
import type {
  ThreadTaskAction,
  ThreadTaskOutcomeV1,
  ThreadTaskQueueOrigin,
  ThreadTasksAvailability,
  ThreadTasksRowV1,
  ThreadTasksSourceV1,
  ThreadTasksStopAllV1,
  ThreadTaskStopSummaryV1,
  ThreadTaskStopTargetV1,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

type ReadOnlyReason = Extract<ThreadTasksRowV1["control"], { readonly kind: "readOnly" }>["reason"];
type StopTargetAction = ThreadTaskAction | "holdQueued" | "closeCompletionCohort";

export function threadTaskActionLabel(
  action: StopTargetAction,
  resolve: MessageResolver = m,
): string {
  switch (action) {
    case "removeQueued":
    case "removeQueuedDelegate":
    case "removeQueuedRemoteDelegate":
      return resolve(msg("Remove", { $context: "verb, Tasks row action" }));
    case "cancelStart":
    case "cancelDelegateStart":
    case "cancelRemoteDelegateStart":
      return resolve(msg("Cancel", { $context: "verb, Tasks row action" }));
    case "interruptTurn":
    case "interruptDelegatedTurn":
    case "interruptRemoteDelegatedTurn":
    case "stopNativeChild":
    case "stopBackgroundCommand":
      return resolve(msg("Stop", { $context: "verb, Tasks row action" }));
    case "stopWorkflow":
      return resolve(msg("Stop workflow"));
    case "forceStop":
      return resolve(msg("Force stop"));
    case "unwatch":
      return resolve(msg("Stop watching"));
    case "pauseSchedule":
      return resolve(msg("Pause", { $context: "verb, pause schedule" }));
    case "resumeSchedule":
      return resolve(msg("Resume", { $context: "verb, resume schedule" }));
    case "holdQueued":
      return resolve(msg("Hold queued"));
    case "closeCompletionCohort":
      return resolve(msg("Cancel completion wake"));
  }
}

export function threadTaskActionBusyLabel(
  action: ThreadTaskAction,
  resolve: MessageResolver = m,
): string {
  switch (action) {
    case "removeQueued":
    case "removeQueuedDelegate":
    case "removeQueuedRemoteDelegate":
      return resolve(msg("Removing…"));
    case "cancelStart":
    case "cancelDelegateStart":
    case "cancelRemoteDelegateStart":
      return resolve(msg("Cancelling…"));
    case "forceStop":
      return resolve(msg("Force stopping…"));
    case "pauseSchedule":
      return resolve(msg("Pausing…"));
    case "resumeSchedule":
      return resolve(msg("Resuming…"));
    case "unwatch":
      return resolve(msg("Stopping watch…"));
    case "interruptTurn":
    case "interruptDelegatedTurn":
    case "interruptRemoteDelegatedTurn":
    case "stopNativeChild":
    case "stopWorkflow":
    case "stopBackgroundCommand":
      return resolve(msg("Stopping…"));
  }
}

export function threadTaskRowDefaultTitle(
  row: ThreadTasksRowV1,
  resolve: MessageResolver = m,
): string {
  switch (row.kind) {
    case "run":
      return resolve(msg("Current turn"));
    case "queue":
      return threadTaskQueueOriginLabel(row.origin, resolve);
    case "request":
      switch (row.request) {
        case "approval":
          return resolve(msg("Approval needed"));
        case "question":
          return resolve(msg("Question waiting"));
        case "link":
          return resolve(msg("Environment link request"));
      }
    case "tool":
      switch (row.tool) {
        case "tool":
          return resolve(msg("Tool call"));
        case "command":
          return resolve(msg("Command", { $context: "noun, running shell command in Tasks" }));
        case "compaction":
          return resolve(msg("Compacting context"));
      }
    case "background":
      switch (row.work) {
        case "command":
          return resolve(msg("Background command"));
        case "monitor":
          return resolve(msg("Monitor", { $context: "noun, background watcher in Tasks" }));
        case "tool":
          return resolve(msg("Background tool"));
        case "image":
          return resolve(msg("Image generation"));
        case "task":
          return resolve(msg("Background task"));
        case "providerHint":
          return resolve(msg("Provider background work"));
      }
    case "native":
      return row.work === "workflow" ? resolve(msg("Workflow")) : resolve(msg("Subagent"));
    case "child":
      return resolve(msg("Child thread"));
    case "delegate":
      return resolve(msg("Delegated agent"));
    case "completionWake":
      return resolve(msg("Completion wake"));
    case "watch":
      return resolve(msg("Pull request watch"));
    case "schedule":
      return resolve(msg("Bound schedule"));
  }
}

export function threadTaskRowTitle(row: ThreadTasksRowV1, resolve: MessageResolver = m): string {
  const custom = row.title?.trim();
  return custom && custom.length > 0 ? custom : threadTaskRowDefaultTitle(row, resolve);
}

export function threadTaskQueueOriginLabel(
  origin: ThreadTaskQueueOrigin,
  resolve: MessageResolver = m,
): string {
  switch (origin) {
    case "delegatedCompletion":
      return resolve(msg("Delegated completion"));
    case "providerNotification":
      return resolve(msg("Provider update"));
    case "scheduled":
      return resolve(msg("Scheduled message"));
    case "human":
      return resolve(msg("Queued message"));
    case "agent":
      return resolve(msg("Agent message"));
    case "server":
      return resolve(msg("Server message"));
  }
}

export function threadTaskRowStatusLabel(
  row: ThreadTasksRowV1,
  resolve: MessageResolver = m,
): string | null {
  switch (row.kind) {
    case "run":
      switch (row.status) {
        case "preparing":
          return resolve(msg("Preparing", { $context: "Tasks run status" }));
        case "starting":
          return resolve(msg("Starting", { $context: "Tasks run status" }));
        case "running":
          return resolve(msg("Running", { $context: "Tasks run status" }));
        case "waiting":
          return resolve(msg("Waiting", { $context: "Tasks run status" }));
        case "draining":
          return resolve(msg("Stopping", { $context: "Tasks run status" }));
        case "unresponsive":
          return resolve(msg("Not responding"));
      }
    case "queue": {
      const base = row.holdReasons?.includes("context_rescue")
        ? resolve(msg("Held for context rescue"))
        : row.status === "held"
          ? resolve(msg("Paused", { $context: "Tasks queued message status" }))
          : resolve(msg("Queued", { $context: "Tasks queued message status" }));
      return row.queuePosition != null ? `${base} #${row.queuePosition}` : base;
    }
    case "request":
      return resolve(msg("Waiting on you"));
    case "tool":
      switch (row.status) {
        case "pending":
          return resolve(msg("Pending", { $context: "Tasks tool status" }));
        case "running":
          return resolve(msg("Running", { $context: "Tasks tool status" }));
        case "waiting":
          return resolve(msg("Waiting", { $context: "Tasks tool status" }));
      }
    case "background":
      switch (row.status) {
        case "running":
          return resolve(msg("Running", { $context: "Tasks background status" }));
        case "waiting":
          return resolve(msg("Waiting", { $context: "Tasks background status" }));
        case "lastReported":
          return resolve(msg("Last reported"));
      }
    case "native": {
      const state =
        row.status === "pending"
          ? resolve(msg("Starting", { $context: "Tasks native child status" }))
          : row.status === "waiting"
            ? resolve(msg("Waiting", { $context: "Tasks native child status" }))
            : resolve(msg("Running", { $context: "Tasks native child status" }));
      return row.phase ? `${state} · ${row.phase}` : state;
    }
    case "child":
      return row.status === "active"
        ? resolve(msg("Active", { $context: "Tasks child thread status" }))
        : resolve(msg("Status unavailable"));
    case "delegate":
      switch (row.status) {
        case "queued":
          return resolve(msg("Queued", { $context: "Tasks delegate status" }));
        case "starting":
          return resolve(msg("Starting", { $context: "Tasks delegate status" }));
        case "running":
          return resolve(msg("Running", { $context: "Tasks delegate status" }));
        case "waiting":
          return resolve(msg("Waiting", { $context: "Tasks delegate status" }));
        case "owedStop":
          return resolve(msg("Stop pending"));
        case "unknown":
          return resolve(msg("Status unavailable"));
      }
    case "completionWake":
      return resolve(msg("Waiting for delegates"));
    case "watch":
      return resolve(msg("Watching"));
    case "schedule":
      if (row.dispatching === true) return resolve(msg("Starting scheduled run…"));
      switch (row.status) {
        case "enabled":
          return resolve(msg("Enabled", { $context: "Tasks schedule status" }));
        case "paused":
          return resolve(msg("Paused", { $context: "Tasks schedule status" }));
        case "expired":
          return resolve(msg("Expired", { $context: "Tasks schedule status" }));
      }
  }
}

export function threadTaskRowScheduleTriggerLabel(
  trigger: Extract<ThreadTasksRowV1, { readonly kind: "schedule" }>["trigger"],
  resolve: MessageResolver = m,
): string {
  switch (trigger) {
    case "interval":
      return resolve(msg("Interval", { $context: "schedule trigger type" }));
    case "fixed_time":
      return resolve(msg("Fixed time", { $context: "schedule trigger type" }));
    case "once":
      return resolve(msg("Once", { $context: "schedule trigger type" }));
    case "webhook":
      return resolve(msg("Webhook", { $context: "schedule trigger type" }));
  }
}

export function threadTaskReadOnlyReasonLabel(
  reason: ReadOnlyReason,
  resolve: MessageResolver = m,
): string {
  switch (reason) {
    case "read_only":
      return resolve(msg("Read-only"));
    case "permission_denied":
      return resolve(msg("Not allowed on this connection"));
    case "provider_unsupported":
      return resolve(msg("Provider cannot stop this individually"));
    case "phase_unsupported":
      return resolve(msg("Cannot be stopped in this phase"));
    case "peer_unsupported":
      return resolve(msg("Linked peer does not support stopping this"));
    case "owner_unknown":
      return resolve(msg("Owner status is unknown"));
    case "unproven_binding":
      return resolve(msg("Exact stop target cannot be verified"));
    case "locator_too_long":
      return resolve(msg("Target identifier is too long to stop"));
    case "awaiting_input":
      return resolve(msg("Waiting for your response"));
    case "offline":
      return resolve(msg("Destination is offline"));
    case "schedule_expired":
      return resolve(msg("One-time schedule already passed"));
  }
}

export function threadTasksAvailabilityLabel(
  availability: Exclude<ThreadTasksAvailability, "complete">,
  resolve: MessageResolver = m,
  options?: { readonly exhausted?: boolean },
): string {
  if (
    options?.exhausted === true &&
    (availability === "offline" || availability === "incomplete")
  ) {
    return resolve(msg("Live Tasks updates are not available right now."));
  }
  switch (availability) {
    case "unsupported":
      return resolve(msg("Tasks requires a newer server."));
    case "offline":
      return resolve(msg("Destination is offline."));
    case "expired":
      return resolve(msg("Environment link has expired."));
    case "permission_denied":
      return resolve(msg("This connection cannot read Tasks here."));
    case "incomplete":
      return resolve(msg("Some task details could not be loaded."));
    case "owner_unknown":
      return resolve(msg("Task ownership could not be verified."));
    case "provenance_mismatch":
      return resolve(msg("Task source did not match this thread."));
    case "not_found":
      return resolve(msg("This thread is no longer available."));
  }
}

export function threadTasksSourceLabel(
  source: ThreadTasksSourceV1,
  resolve: MessageResolver = m,
): string {
  const name =
    source.label?.trim() ||
    (source.kind === "peer"
      ? resolve(msg("Linked environment"))
      : source.kind === "schedules"
        ? resolve(msg("Schedules"))
        : resolve(msg("Provider")));
  if (source.availability === "complete") return name;
  return `${name} · ${threadTasksAvailabilityLabel(source.availability, resolve)}`;
}

export function threadTaskOutcomeLabel(
  outcome: ThreadTaskOutcomeV1,
  resolve: MessageResolver = m,
): string {
  switch (outcome.state) {
    case "accepted":
      return resolve(msg("Stop requested"));
    case "outstanding":
      switch (outcome.reason) {
        case "awaiting_provider":
          return resolve(msg("Waiting for provider to confirm stop"));
        case "awaiting_peer":
          return resolve(msg("Waiting for linked peer to confirm stop"));
        case "peer_offline":
          return resolve(msg("Stop owed while linked peer is offline"));
        case "original_runtime_lost":
          return resolve(msg("Runtime disconnected before stop was confirmed"));
        case "timeout_unverified":
          return resolve(msg("Stop timed out before confirmation"));
        case "earlier_stop_unverified":
          return resolve(msg("An earlier stop is still unverified"));
      }
    case "confirmed":
      switch (outcome.disposition) {
        case "removed":
          return resolve(msg("Removed"));
        case "held":
          return resolve(msg("Queue paused"));
        case "unwatched":
          return resolve(msg("Stopped watching"));
        case "paused":
          return resolve(msg("Schedule paused"));
        case "resumed":
          return resolve(msg("Schedule resumed"));
        case "interrupted":
          return resolve(msg("Stopped"));
        case "cancelled":
          return resolve(msg("Cancelled"));
        case "detached":
          return resolve(msg("Detached; process may still be shutting down"));
        case "disposed":
          return resolve(msg("Stopped and nested work disposed"));
      }
    case "ended":
      switch (outcome.terminalStatus) {
        case "completed":
          return resolve(msg("Already completed"));
        case "failed":
          return resolve(msg("Already failed"));
        case "cancelled":
          return resolve(msg("Already cancelled"));
        case "interrupted":
          return resolve(msg("Already stopped"));
        case "removed":
          return resolve(msg("Already removed"));
        case "promoted":
          return resolve(msg("Already promoted to active turn"));
        case undefined:
          return resolve(msg("Already ended"));
      }
    case "refused":
      switch (outcome.reason) {
        case "stale_generation":
          return resolve(msg("Changed before stop could run"));
        case "stale_action_set":
          return resolve(msg("Tasks changed before Stop all could run"));
        case "ownership_mismatch":
          return resolve(msg("No longer owned by this thread"));
        case "mode_limit":
          return resolve(msg("Not allowed in this access mode"));
        case "link_revoked":
          return resolve(msg("Environment link was revoked"));
        case "policy_denied":
          return resolve(msg("Denied by environment policy"));
        case "thread_deleted":
          return resolve(msg("Thread was deleted"));
        case "schedule_expired":
          return resolve(msg("Schedule already expired"));
      }
    case "unsupported":
      switch (outcome.reason) {
        case "provider_unsupported":
          return resolve(msg("Provider cannot stop this target"));
        case "phase_unsupported":
          return resolve(msg("Target cannot be stopped in this phase"));
        case "peer_unsupported":
          return resolve(msg("Linked peer does not support this stop"));
        case "unproven_binding":
          return resolve(msg("Exact stop target could not be verified"));
      }
    case "failed":
      switch (outcome.reason) {
        case "execution_failed":
          return resolve(msg("Stop failed"));
        case "request_rejected":
          return resolve(msg("Stop request was rejected"));
        case "unissued_runtime_lost":
          return resolve(msg("Runtime disconnected before stop was sent"));
      }
  }
}

function singleConfirmedActionLabel(action: ThreadTaskAction, resolve: MessageResolver): string {
  switch (action) {
    case "pauseSchedule":
      return resolve(msg("Schedule paused"));
    case "resumeSchedule":
      return resolve(msg("Schedule resumed"));
    case "unwatch":
      return resolve(msg("Stopped watching"));
    case "removeQueued":
    case "removeQueuedDelegate":
    case "removeQueuedRemoteDelegate":
      return resolve(msg("Removed"));
    case "cancelStart":
    case "cancelDelegateStart":
    case "cancelRemoteDelegateStart":
      return resolve(msg("Cancelled"));
    case "interruptTurn":
    case "interruptDelegatedTurn":
    case "interruptRemoteDelegatedTurn":
    case "stopNativeChild":
    case "stopWorkflow":
    case "stopBackgroundCommand":
    case "forceStop":
      return resolve(msg("Stopped"));
  }
}

export function threadTaskReceiptSummaryLabel(
  receipt: ThreadTaskStopSummaryV1,
  resolve: MessageResolver = m,
  options?: {
    readonly targets?: ReadonlyArray<ThreadTaskStopTargetV1>;
    readonly action?: ThreadTaskAction;
  },
): string {
  const { totals } = receipt;
  const total =
    totals.accepted +
    totals.outstanding +
    totals.confirmed +
    totals.ended +
    totals.refused +
    totals.unsupported +
    totals.failed;
  if (total === 0) {
    return resolve(msg("No targets changed"));
  }
  const targets = options?.targets;
  if (targets !== undefined && targets.length === 1 && total === 1) {
    return threadTaskOutcomeLabel(targets[0]!.outcome, resolve);
  }

  const parts: Array<string> = [];
  if (totals.outstanding > 0) {
    parts.push(
      resolve(
        msg(
          "{count, plural, one {1 stop awaiting confirmation} other {{count} stops awaiting confirmation}}",
          { count: totals.outstanding },
        ),
      ),
    );
  }
  if (totals.accepted > 0) {
    parts.push(
      resolve(
        msg("{count, plural, one {1 stop requested} other {{count} stops requested}}", {
          count: totals.accepted,
        }),
      ),
    );
  }
  if (totals.confirmed > 0) {
    const confirmedTargets =
      targets?.filter((target) => target.outcome.state === "confirmed") ?? [];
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
      if (stopped > 0) {
        parts.push(
          resolve(
            msg("{count, plural, one {1 stopped} other {{count} stopped}}", { count: stopped }),
          ),
        );
      }
      if (held > 0) {
        parts.push(
          resolve(msg("{count, plural, one {1 held} other {{count} held}}", { count: held })),
        );
      }
      if (removed > 0) {
        parts.push(
          resolve(
            msg("{count, plural, one {1 removed} other {{count} removed}}", { count: removed }),
          ),
        );
      }
      if (paused > 0) {
        parts.push(
          resolve(msg("{count, plural, one {1 paused} other {{count} paused}}", { count: paused })),
        );
      }
      if (resumed > 0) {
        parts.push(
          resolve(
            msg("{count, plural, one {1 resumed} other {{count} resumed}}", { count: resumed }),
          ),
        );
      }
      if (unwatched > 0) {
        parts.push(
          resolve(
            msg("{count, plural, one {1 unwatched} other {{count} unwatched}}", {
              count: unwatched,
            }),
          ),
        );
      }
      if (detached > 0) {
        parts.push(
          resolve(
            msg("{count, plural, one {1 detached} other {{count} detached}}", { count: detached }),
          ),
        );
      }
      const unpagedConfirmed = totals.confirmed - confirmedTargets.length;
      if (unpagedConfirmed > 0) {
        parts.push(
          resolve(
            msg("{count, plural, one {1 confirmed} other {{count} confirmed}}", {
              count: unpagedConfirmed,
            }),
          ),
        );
      }
    } else if (totals.confirmed === 1 && total === 1 && options?.action !== undefined) {
      parts.push(singleConfirmedActionLabel(options.action, resolve));
    } else {
      parts.push(
        resolve(
          msg("{count, plural, one {1 confirmed} other {{count} confirmed}}", {
            count: totals.confirmed,
          }),
        ),
      );
    }
  }
  if (totals.ended > 0) {
    parts.push(
      resolve(
        msg("{count, plural, one {1 target already ended} other {{count} targets already ended}}", {
          count: totals.ended,
        }),
      ),
    );
  }
  if (totals.refused > 0) {
    parts.push(
      resolve(
        msg(
          "{count, plural, one {1 target changed or was refused} other {{count} targets changed or were refused}}",
          { count: totals.refused },
        ),
      ),
    );
  }
  if (totals.unsupported > 0) {
    parts.push(
      resolve(
        msg(
          "{count, plural, one {1 target cannot be stopped individually} other {{count} targets cannot be stopped individually}}",
          { count: totals.unsupported },
        ),
      ),
    );
  }
  if (totals.failed > 0) {
    parts.push(
      resolve(
        msg("{count, plural, one {1 stop failed} other {{count} stops failed}}", {
          count: totals.failed,
        }),
      ),
    );
  }
  return parts.join(" · ");
}

export function threadTaskErrorReasonLabel(
  reason: string | null,
  resolve: MessageResolver = m,
): string {
  switch (reason) {
    case "permission_denied":
      return resolve(msg("This connection does not allow this action."));
    case "unsupported":
    case "incompatible":
      return resolve(msg("This server does not support this Tasks action."));
    case "thread_not_found":
      return resolve(msg("This thread is no longer available."));
    case "request_conflict":
      return resolve(msg("This request conflicted with another stop. Try again."));
    case "unavailable":
      return resolve(msg("The destination is temporarily unavailable."));
    case "receipt_not_found":
      return resolve(msg("That stop receipt is no longer available."));
    default:
      return resolve(msg("Could not complete this action."));
  }
}

export function threadTaskFeedbackMessage(
  feedback: ThreadTaskActionFeedback,
  resolve: MessageResolver = m,
  options?: {
    readonly targets?: ReadonlyArray<ThreadTaskStopTargetV1>;
  },
): string {
  if (feedback.kind === "receipt") {
    return threadTaskReceiptSummaryLabel(feedback.receipt, resolve, {
      ...(options?.targets !== undefined ? { targets: options.targets } : {}),
      ...(feedback.selection?.kind === "row" ? { action: feedback.selection.action } : {}),
    });
  }
  if (feedback.kind === "unknown") {
    return resolve(msg("Status unknown"));
  }
  if (feedback.kind === "ambiguous") {
    return resolve(
      msg("Connection dropped before confirmation. It will check again on reconnect."),
    );
  }
  return threadTaskErrorReasonLabel(feedback.reason, resolve);
}

function stopAllTargetClassLabel(
  target: ThreadTasksStopAllV1["targets"][number],
  resolve: MessageResolver,
): string {
  switch (target.kind) {
    case "run":
      return resolve(
        msg("{count, plural, one {1 turn} other {{count} turns}}", { count: target.count }),
      );
    case "queue":
      return resolve(
        msg("{count, plural, one {1 queued item} other {{count} queued items}}", {
          count: target.count,
        }),
      );
    case "completionWake":
      return resolve(
        msg("{count, plural, one {1 automatic wake} other {{count} automatic wakes}}", {
          count: target.count,
        }),
      );
    case "native":
      return resolve(
        msg(
          "{count, plural, one {1 subagent or workflow} other {{count} subagents or workflows}}",
          {
            count: target.count,
          },
        ),
      );
    case "background":
      return resolve(
        msg("{count, plural, one {1 background task} other {{count} background tasks}}", {
          count: target.count,
        }),
      );
    case "delegate":
      return resolve(
        msg("{count, plural, one {1 delegated agent} other {{count} delegated agents}}", {
          count: target.count,
        }),
      );
    case "watch":
      return resolve(
        msg("{count, plural, one {1 pull request watch} other {{count} pull request watches}}", {
          count: target.count,
        }),
      );
  }
}

export function threadTasksStopAllPolicyNote(
  stopAll: ThreadTasksStopAllV1,
  resolve: MessageResolver = m,
): string {
  const classes = stopAll.targets.map((target) => stopAllTargetClassLabel(target, resolve));
  const includesNote = resolve(msg("Includes: {classes}.", { classes: classes.join(", ") }));
  const queueNote =
    stopAll.queuePolicy === "clear"
      ? resolve(msg("Waiting messages, queued scheduled runs, and automatic wakes are removed."))
      : resolve(
          msg(
            "Waiting messages and queued scheduled runs are held without deleting them; automatic wakes are removed.",
          ),
        );
  if (stopAll.excludedCount === 0) return `${includesNote} ${queueNote}`;
  const excluded = resolve(
    msg(
      "{count, plural, one {1 item is not included in Stop all.} other {{count} items are not included in Stop all.}}",
      { count: stopAll.excludedCount },
    ),
  );
  return `${includesNote} ${queueNote} ${excluded}`;
}

export function threadTasksStaleNotice(
  input: {
    readonly mode: "direct" | "linked";
    readonly actionsSupported: boolean;
    readonly exhausted: boolean;
  },
  resolve: MessageResolver = m,
): string {
  const actionsPaused = input.mode === "direct" && input.actionsSupported;
  if (input.exhausted) {
    return actionsPaused
      ? resolve(msg("Showing last complete list; actions are paused."))
      : resolve(msg("Showing last complete list."));
  }
  return actionsPaused
    ? resolve(msg("Reconnecting… Actions are paused until Tasks refreshes."))
    : resolve(msg("Showing last complete list while reconnecting."));
}

export function threadTaskNativeDisposesNestedWorkNote(resolve: MessageResolver = m): string {
  return resolve(msg("Stopping this subagent also disposes its nested work."));
}

export function threadTaskSchedulePauseNote(resolve: MessageResolver = m): string {
  return resolve(msg("Pausing stops future triggers without interrupting a run in progress."));
}

export function formatThreadTaskElapsed(
  startedAt: DateTime.Utc | undefined,
  nowMs: number,
  resolve: MessageResolver = m,
): string | null {
  if (startedAt === undefined) return null;
  const elapsedMs = nowMs - DateTime.toEpochMillis(startedAt);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 1_000) return null;
  return formatDuration(elapsedMs, resolve);
}
