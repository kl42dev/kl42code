import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
  RunId,
} from "@t3tools/contracts";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

// Claude closes its query and legacy OpenCode aborts the whole session on interrupt.
export function interruptClosesSession({ driver }: OrchestrationV2ProviderThread) {
  return driver === "claudeAgent" || driver === "omlx" || driver === "opencode";
}

export function hasOtherBackgroundWork(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  providerThread: OrchestrationV2ProviderThread,
  runId: RunId,
) {
  return (
    (providerThread.pendingBackgroundTasks?.length ?? 0) > 0 ||
    pendingBackgroundTurnItems(projection).some(
      (item) => item.providerThreadId === providerThread.id && item.runId !== runId,
    )
  );
}
