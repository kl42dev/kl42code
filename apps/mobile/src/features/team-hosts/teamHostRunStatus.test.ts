import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderSessionId,
  ThreadId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  v2Now,
  v2Projection,
} from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import { teamHostRunStatus } from "./teamHostRunStatus";

const rootNodeId = NodeId.make("root");

function run(status: OrchestrationV2RunStatus) {
  return {
    id: RunId.make("run-1"),
    threadId: v2Projection.thread.id,
    ordinal: 1,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    userMessageId: MessageId.make("message-1"),
    providerThreadId: null,
    rootNodeId,
    activeAttemptId: null,
    status,
    requestedAt: v2Now,
    startedAt: status === "queued" ? null : v2Now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

const withRun = (
  status: OrchestrationV2RunStatus,
  extra: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection => ({ ...v2Projection, runs: [run(status)], ...extra });

function request(kind: "command" | "user_input") {
  return {
    id: RuntimeRequestId.make(`request-${kind}`),
    nodeId: rootNodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    kind,
    status: "pending" as const,
    responseCapability:
      kind === "command"
        ? { type: "live" as const, providerSessionId: ProviderSessionId.make("session") }
        : { type: "message" as const },
    createdAt: v2Now,
    resolvedAt: null,
  };
}

const turnItem = {
  threadId: v2Projection.thread.id,
  runId: RunId.make("run-1"),
  nodeId: rootNodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  title: null,
  startedAt: v2Now,
  completedAt: v2Now,
  updatedAt: v2Now,
};

describe("teamHostRunStatus", () => {
  it("reports the latest run's live phase from the projection", () => {
    expect(teamHostRunStatus(v2Projection)).toBeNull();
    const cases: ReadonlyArray<[OrchestrationV2RunStatus, string | null]> = [
      ["queued", "queued"],
      ["preparing", "starting"],
      ["starting", "starting"],
      ["running", "working"],
      ["waiting", "waiting"],
      ["completed", null],
      ["interrupted", null],
      ["cancelled", null],
    ];
    for (const [status, kind] of cases) {
      expect(teamHostRunStatus(withRun(status))?.kind ?? null, status).toBe(kind);
    }
  });

  it("names a pending approval or question the agent waits on", () => {
    expect(
      teamHostRunStatus(withRun("waiting", { runtimeRequests: [request("command")] })),
    ).toEqual({ kind: "approval" });
    expect(
      teamHostRunStatus(
        withRun("waiting", {
          runtimeRequests: [request("user_input")],
          turnItems: [
            {
              ...turnItem,
              id: TurnItemId.make("question"),
              status: "completed",
              type: "user_input_request",
              requestId: RuntimeRequestId.make("request-user_input"),
              responseMode: "message",
              questions: [
                {
                  id: "next",
                  header: "Next",
                  question: "What next?",
                  required: true,
                  allowCustomAnswer: true,
                  options: [],
                },
              ],
            },
          ],
        }),
      ),
    ).toEqual({ kind: "input" });
  });

  it("keeps background work visible when the foreground run settles", () => {
    const providerThreads: OrchestrationV2ThreadProjection["providerThreads"] = [
      {
        id: ProviderThreadId.make("active"),
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: v2Projection.thread.providerInstanceId,
        providerSessionId: null,
        appThreadId: v2Projection.thread.id,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: v2Now,
        updatedAt: v2Now,
        pendingBackgroundTasks: [{ taskId: "review", kind: "background_task" }],
      },
    ];
    expect(teamHostRunStatus(withRun("waiting", { providerThreads }))?.kind).toBe("waiting");
    expect(teamHostRunStatus(withRun("completed", { providerThreads }))?.kind).toBe("working");
  });

  it("uses the provider's child status even without a start time", () => {
    const parent = ThreadId.make("parent");
    for (const [status, kind] of [
      ["running", "working"],
      ["waiting", "waiting"],
      ["failed", "failed"],
      ["completed", null],
    ] as const) {
      expect(
        teamHostRunStatus({
          ...v2Projection,
          thread: {
            ...v2Projection.thread,
            creationSource: "provider",
            lineage: {
              parentThreadId: parent,
              rootThreadId: parent,
              relationshipToParent: "subagent",
            },
          },
          nodes: [
            {
              id: rootNodeId,
              threadId: v2Projection.thread.id,
              runId: null,
              parentNodeId: null,
              rootNodeId,
              kind: "root_turn",
              status,
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: null,
              completedAt: null,
            },
          ],
        })?.kind ?? null,
        status,
      ).toBe(kind);
    }
  });

  it("carries the failure message of a failed run", () => {
    expect(
      teamHostRunStatus(
        withRun("failed", {
          turnItems: [
            {
              ...turnItem,
              id: TurnItemId.make("error"),
              type: "error",
              status: "failed",
              failure: {
                class: "provider_error",
                message: "Provider crashed",
                code: null,
                retryable: null,
              },
            },
          ],
        }),
      ),
    ).toEqual({ kind: "failed", detail: "Provider crashed" });
    expect(teamHostRunStatus(withRun("failed"))).toEqual({ kind: "failed", detail: null });
  });

  it("shows host recovery instead of live work while recovery suspends it", () => {
    const recovering = {
      ...v2Projection,
      runs: [{ ...run("running"), managedHostRecovery: { state: "recovering" as const } }],
    };
    const stale = {
      ...request("command"),
      responseCapability: { type: "not_resumable" as const, reason: "expired" },
    };
    expect(teamHostRunStatus({ ...recovering, runtimeRequests: [stale] })?.kind).toBe("recovery");
    expect(teamHostRunStatus(withRun("running", { runtimeRequests: [stale] }))?.kind).toBe(
      "working",
    );
    expect(teamHostRunStatus(recovering)).toEqual({
      kind: "recovery",
      recovery: { state: "recovering" },
    });
    const draining = {
      ...v2Projection,
      runs: [{ ...run("running"), managedHostRecovery: { state: "draining" as const } }],
    };
    expect(teamHostRunStatus(draining)).toEqual({ kind: "working" });
  });
});
