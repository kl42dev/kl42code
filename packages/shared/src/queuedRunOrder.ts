import type { OrchestrationV2Run } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type QueueOrder = Pick<OrchestrationV2Run, "ordinal" | "queuePosition" | "requestedAt">;

export function queuedRunsInDeliveryOrder<Run extends QueueOrder>(
  runs: ReadonlyArray<Run>,
  isAutomaticCompletion: (run: Run) => boolean,
): ReadonlyArray<Run> {
  const queued = [...runs].sort(
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  );
  const completions: Run[] = [];
  const messages: Run[] = [];
  for (const run of queued) {
    (isAutomaticCompletion(run) ? completions : messages).push(run);
  }
  // Completions and messages each keep their queue order and interleave by request time,
  // so neither kind can hold the other back while more of it keeps arriving.
  const ordered: Array<Run> = [];
  let completionIndex = 0;
  let messageIndex = 0;
  for (;;) {
    const completion = completions[completionIndex];
    const message = messages[messageIndex];
    if (completion === undefined || message === undefined) {
      return [...ordered, ...completions.slice(completionIndex), ...messages.slice(messageIndex)];
    }
    if (
      DateTime.toEpochMillis(completion.requestedAt) <= DateTime.toEpochMillis(message.requestedAt)
    ) {
      ordered.push(completion);
      completionIndex += 1;
    } else {
      ordered.push(message);
      messageIndex += 1;
    }
  }
}
