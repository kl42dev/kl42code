import {
  deriveRunlessWorkStartedAt,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  recoverySuspendsLiveWork,
  type ManagedProviderRunRecovery,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

export type TeamHostRunStatus =
  | { readonly kind: "approval" | "input" | "queued" | "starting" | "working" | "waiting" }
  | { readonly kind: "failed"; readonly detail: string | null }
  | { readonly kind: "recovery"; readonly recovery: ManagedProviderRunRecovery };

/** What the thread's agent is doing now, read only from the projection the host streams. */
export function teamHostRunStatus(
  projection: OrchestrationV2ThreadProjection,
): TeamHostRunStatus | null {
  const requests = derivePendingThreadRequests(projection);
  if (requests.approvals.length > 0) return { kind: "approval" };
  if (requests.userInputs.length > 0) return { kind: "input" };
  const runtime = deriveThreadStructureRuntime(projection);
  const recovery = runtime?.managedHostRecovery;
  if (recovery != null && recoverySuspendsLiveWork(recovery)) {
    return { kind: "recovery", recovery };
  }
  switch (runtime?.status) {
    case "queued":
      return { kind: "queued" };
    case "preparing":
    case "starting":
      return { kind: "starting" };
    case "running":
      return { kind: "working" };
    case "waiting":
      return { kind: "waiting" };
    case "failed":
      return { kind: "failed", detail: runtime.lastError };
  }
  return deriveRunlessWorkStartedAt(projection) === null ? null : { kind: "working" };
}
