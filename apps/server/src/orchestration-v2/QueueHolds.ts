import type { OrchestrationV2QueueHoldReason, OrchestrationV2Run } from "@t3tools/contracts";

type QueueHold = {
  readonly queueHeld?: OrchestrationV2Run["queueHeld"];
  readonly queueHoldReason?: OrchestrationV2Run["queueHoldReason"];
  readonly queueHoldReasons?: OrchestrationV2Run["queueHoldReasons"];
};

export const hasLegacyQueueHold = (run: QueueHold) =>
  run.queueHeld === true && run.queueHoldReason === undefined && run.queueHoldReasons === undefined;

export function queueHoldReasons(
  run: QueueHold,
  rescueWasHolding = false,
): ReadonlyArray<OrchestrationV2QueueHoldReason> {
  if (run.queueHeld !== true) return [];
  return (
    run.queueHoldReasons ?? [
      run.queueHoldReason ?? (rescueWasHolding ? "context_rescue" : "automatic"),
    ]
  );
}

function setQueueHoldReasons(
  run: OrchestrationV2Run,
  reasons: ReadonlyArray<OrchestrationV2QueueHoldReason>,
): OrchestrationV2Run {
  const { queueHoldReason: _reason, queueHoldReasons: _reasons, ...rest } = run;
  const legacy = reasons.includes("tasks_stop")
    ? "tasks_stop"
    : reasons.includes("automatic")
      ? "automatic"
      : undefined;
  return {
    ...rest,
    queueHeld: reasons.length > 0,
    ...(legacy === undefined ? {} : { queueHoldReason: legacy }),
    ...(reasons.length > 1 || reasons.includes("context_rescue")
      ? { queueHoldReasons: reasons }
      : {}),
  };
}

export function addQueueHold(
  run: OrchestrationV2Run,
  reason: OrchestrationV2QueueHoldReason,
  rescueWasHolding = false,
): OrchestrationV2Run {
  if (run.queueHeld && (run.queueHoldReasons?.includes(reason) ?? run.queueHoldReason === reason)) {
    return run;
  }
  const reasons = queueHoldReasons(run, rescueWasHolding);
  return setQueueHoldReasons(run, reasons.includes(reason) ? reasons : [...reasons, reason]);
}

export function removeQueueHolds(
  run: OrchestrationV2Run,
  removing: ReadonlyArray<OrchestrationV2QueueHoldReason>,
  rescueWasHolding = false,
): OrchestrationV2Run {
  const reasons = queueHoldReasons(run, rescueWasHolding);
  const kept = reasons.filter((reason) => !removing.includes(reason));
  return kept.length === reasons.length ? run : setQueueHoldReasons(run, kept);
}
