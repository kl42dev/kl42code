import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  RunId,
  ThreadId,
  ThreadTasksError,
  type ThreadTaskSelectionV1,
} from "@t3tools/contracts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  initialThreadTasksState,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import { threadTaskStopReceiptFixtures } from "@t3tools/client-runtime/state/thread-tasks-fixtures";

import { createThreadTaskDispatchTracker, isAmbiguousThreadTaskFailure } from "./threadTasksStream";

const LOCAL_ENV = EnvironmentId.make("local-owner");
const THREAD_ID = ThreadId.make("thread");

describe("createThreadTaskDispatchTracker", () => {
  it("classifies lost transport replies vs definite failures and replays or reconciles request IDs", () => {
    expect(
      isAmbiguousThreadTaskFailure(
        new EnvironmentRpcUnavailableError({
          environmentId: LOCAL_ENV,
          message: "Socket disconnected",
        }),
      ),
    ).toBe(true);
    expect(
      isAmbiguousThreadTaskFailure(
        new ConnectionTransientError({
          reason: "network",
          detail: "Lost network",
        }),
      ),
    ).toBe(true);
    expect(isAmbiguousThreadTaskFailure(new ThreadTasksError({ reason: "unavailable" }))).toBe(
      false,
    );
    expect(
      isAmbiguousThreadTaskFailure(
        new EnvironmentAuthorizationError({
          message: "Denied",
          requiredScope: AuthOrchestrationOperateScope,
        }),
      ),
    ).toBe(false);
    expect(
      isAmbiguousThreadTaskFailure(
        new ConnectionBlockedError({
          reason: "authentication",
          detail: "Auth required",
        }),
      ),
    ).toBe(false);

    let seq = 0;
    const tracker = createThreadTaskDispatchTracker(() => `req-${++seq}`);
    const selection: ThreadTaskSelectionV1 = {
      kind: "row",
      action: "forceStop",
      locator: { kind: "run", runId: RunId.make("run-1") },
      expectedGeneration: `${"0".repeat(62)}67`,
    };
    const pendingKey = `${LOCAL_ENV}:row:forceStop:run-1`;

    const firstId = tracker.resolveRequestId({
      pendingKey,
      environmentId: LOCAL_ENV,
      threadId: THREAD_ID,
      selection,
    });
    expect(firstId).toBe("req-1");
    expect(
      tracker.recordFailure({
        pendingKey,
        environmentId: LOCAL_ENV,
        threadId: THREAD_ID,
        selection,
        requestId: firstId,
        error: new EnvironmentRpcUnavailableError({
          environmentId: LOCAL_ENV,
          message: "Lost reply",
        }),
      }),
    ).toEqual({ ambiguous: true });

    expect(
      tracker.resolveRequestId({
        pendingKey,
        environmentId: LOCAL_ENV,
        threadId: THREAD_ID,
        selection,
      }),
    ).toBe("req-1");

    const receipt = {
      ...threadTaskStopReceiptFixtures.history.receipts[0],
      operationId: firstId,
    };
    const reconnectedCut: ThreadTasksState = {
      ...initialThreadTasksState,
      mode: "direct",
      sync: { kind: "ready" },
      cut: {
        epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
        revision: 2,
        ownerAvailability: "complete",
        complete: true,
        ordered: [],
        childrenByParent: new Map(),
        rows: new Map(),
        sources: new Map(),
        receipts: new Map([[firstId, receipt]]),
        stopAll: null,
      },
    };
    expect(tracker.peekReconciledReceipt(pendingKey, reconnectedCut)).toEqual(receipt);
    expect(tracker.reconcileCut(pendingKey, reconnectedCut)).toEqual(receipt);

    const secondId = tracker.resolveRequestId({
      pendingKey,
      environmentId: LOCAL_ENV,
      threadId: THREAD_ID,
      selection,
    });
    expect(secondId).toBe("req-2");
    expect(
      tracker.recordFailure({
        pendingKey,
        environmentId: LOCAL_ENV,
        threadId: THREAD_ID,
        selection,
        requestId: secondId,
        error: new ThreadTasksError({ reason: "unavailable" }),
      }),
    ).toEqual({ ambiguous: false });
    const thirdId = tracker.resolveRequestId({
      pendingKey,
      environmentId: LOCAL_ENV,
      threadId: THREAD_ID,
      selection,
    });
    expect(thirdId).toBe("req-3");

    tracker.recordFailure({
      pendingKey,
      environmentId: LOCAL_ENV,
      threadId: THREAD_ID,
      selection,
      requestId: thirdId,
      error: new Error("Network drop"),
    });
    expect(
      tracker.resolveRequestId({
        pendingKey,
        environmentId: LOCAL_ENV,
        threadId: THREAD_ID,
        selection,
        freshRequestId: true,
      }),
    ).toBe("req-4");
  });
});
