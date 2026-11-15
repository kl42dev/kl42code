import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  ProviderInteractionMode,
  RunId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

interface ModeProjection {
  readonly thread: Pick<OrchestrationV2AppThread, "interactionMode">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
}

/**
 * A message joins a running turn only in that turn's Build/Plan mode. A message with no mode of
 * its own, such as a notification or wake, follows the turn it joins. A run without a recorded
 * mode runs in the thread's, which cannot change while it is live without recording it first.
 */
export function messageMayJoinRun(
  run: Pick<OrchestrationV2Run, "interactionMode">,
  threadInteractionMode: ProviderInteractionMode,
  messageInteractionMode: ProviderInteractionMode | undefined,
): boolean {
  return (
    messageInteractionMode === undefined ||
    (run.interactionMode ?? threadInteractionMode) === messageInteractionMode
  );
}

/** Whether a message may join `targetRunId`, which may be missing from the projection. */
export function messageMayJoinTarget(
  projection: ModeProjection,
  targetRunId: RunId,
  messageInteractionMode: ProviderInteractionMode | undefined,
): boolean {
  const target = projection.runs.find((run) => run.id === targetRunId);
  return (
    target === undefined ||
    messageMayJoinRun(target, projection.thread.interactionMode, messageInteractionMode)
  );
}

/**
 * A message that names its mode makes it its run's and the thread's, in this one command.
 * A continuation keeps the mode of the run it continues; other sends use the thread's.
 * A notification or wake has no mode of its own: it follows the running turn it is about.
 */
export function resolveMessageInteractionMode(
  command: Pick<
    Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    | "interactionMode"
    | "restartContinuationOfRunId"
    | "usageLimitContinuationOfRunId"
    | "notification"
    | "delegatedCompletion"
  >,
  projection: ModeProjection,
  isLiveRun: (run: OrchestrationV2Run) => boolean,
): {
  readonly own: ProviderInteractionMode | undefined;
  readonly effective: ProviderInteractionMode;
} {
  const continuedRunId =
    command.restartContinuationOfRunId ?? command.usageLimitContinuationOfRunId;
  const own =
    command.interactionMode ??
    (continuedRunId === undefined
      ? undefined
      : projection.runs.find((run) => run.id === continuedRunId)?.interactionMode);
  const wakeTurn =
    command.notification !== undefined || command.delegatedCompletion !== undefined
      ? projection.runs.findLast(isLiveRun)
      : undefined;
  return { own, effective: own ?? wakeTurn?.interactionMode ?? projection.thread.interactionMode };
}

/** A live or queued run without a recorded mode runs in the thread's; record it before that changes. */
export function runModeRecords(
  projection: ModeProjection,
  now: DateTime.Utc,
  isLiveRun: (run: OrchestrationV2Run) => boolean,
): Array<Omit<Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>, "id">> {
  return projection.runs
    .filter(
      (run) => run.interactionMode === undefined && (isLiveRun(run) || run.status === "queued"),
    )
    .map((run) => ({
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, interactionMode: projection.thread.interactionMode },
    }));
}
