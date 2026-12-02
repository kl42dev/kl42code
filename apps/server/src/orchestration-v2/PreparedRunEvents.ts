import * as Contracts from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";

export const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";
export const WORKSPACE_PREPARATION_INTERRUPTED_MESSAGE = "Workspace preparation interrupted";

export function preparedRunState(
  runId: Contracts.RunId,
  projection: Pick<
    Contracts.OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "nodes" | "providerThreads" | "turnItems"
  >,
  expectedStatus: "preparing" | "failed" = "preparing",
) {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run?.status !== expectedStatus) return null;
  const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
  const providerThread = projection.providerThreads.find(
    (candidate) => candidate.id === run.providerThreadId,
  );
  const preparationItem = projection.turnItems.find(
    (candidate) =>
      candidate.runId === runId &&
      candidate.type === "command_execution" &&
      candidate.input === WORKSPACE_PREPARATION_INPUT,
  );
  return attempt && rootNode && providerThread && preparationItem?.type === "command_execution"
    ? { run, attempt, rootNode, providerThread, preparationItem }
    : null;
}

export function preparedRunFailureEvents(
  runId: Contracts.RunId,
  projection: Parameters<typeof preparedRunState>[1],
  failure: Contracts.OrchestrationV2ProviderFailure,
  now: DateTime.Utc,
) {
  const state = preparedRunState(runId, projection);
  if (state === null) return null;
  const { run, attempt, rootNode, providerThread, preparationItem } = state;
  const identity = { threadId: run.threadId, runId, nodeId: rootNode.id };
  const scope = { ...identity, providerInstanceId: run.providerInstanceId, occurredAt: now };
  const failed = { status: "failed", completedAt: now } as const;
  const itemFailure = { ...failed, title: "Workspace preparation failed", updatedAt: now };
  return [
    { ...scope, type: "run-attempt.updated", payload: { ...attempt, ...failed } },
    { ...scope, type: "node.updated", payload: { ...rootNode, ...failed } },
    {
      ...scope,
      type: "turn-item.updated",
      payload: { ...preparationItem, ...itemFailure, output: failure.message, exitCode: 1 },
    },
    {
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...identity,
        ...itemFailure,
        id: IdAllocator.derive.turnItemFromProviderItem({
          driver: providerThread.driver,
          nativeItemId: `workspace-preparation-failure:${runId}`,
        }),
        providerThreadId: providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        // EventSink allocates the real position.
        ordinal: 0,
        startedAt: now,
        type: "error",
        failure: {
          ...failure,
          code: Contracts.ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
        },
      },
    },
    { ...scope, type: "run.updated", payload: { ...run, ...failed } },
  ] as const satisfies ReadonlyArray<Omit<Contracts.OrchestrationV2DomainEvent, "id">>;
}
