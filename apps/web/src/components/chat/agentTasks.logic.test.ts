import {
  initialThreadTasksState,
  reduceThreadTasks,
  selectThreadTasks,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  threadTaskStopReceiptFixtures,
  threadTasksFixtureKeys,
  threadTasksFixtures,
} from "@t3tools/client-runtime/state/thread-tasks-fixtures";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  type ThreadTaskKey,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { m } from "~/i18n/messages";

import {
  canShowRecentStopsControl,
  flattenThreadTaskRows,
  isLegacyLineageSubagentStopEligible,
  isLegacyLineageWorkflowStopEligible,
  nativeChildInspectionTaskId,
  presentThreadTaskOutcome,
  presentThreadTaskReadOnlyReason,
  presentThreadTaskRow,
  presentThreadTasksStopAll,
  receiptNeedsTargetDetail,
  resolveExactForceStop,
  resolveLineageStopEligibility,
  resolveNativeChildDialogStop,
  resolveTasksFocusFallback,
  selectLineageTargetedTaskLocators,
  selectThreadTaskReceiptTargetOutcome,
  selectThreadTasksUnavailableReason,
  selectedTasksEmptyState,
  taskRowElapsedAgent,
  threadTaskPendingKey,
} from "./agentTasks.logic";

const key = (value: number) => value.toString(16).padStart(64, "0");
const epoch = "a3b295b8-ed9c-4fda-a43d-dd447a8665d0";
const owner = {
  environmentId: EnvironmentId.make("local-owner"),
  threadId: ThreadId.make("thread"),
};

function applyFixture(fixture: {
  readonly owner: typeof owner;
  readonly mode: "direct" | "linked" | "targeted";
  readonly frames: ReadonlyArray<ThreadTasksFrameV1>;
}): ThreadTasksState {
  let state = reduceThreadTasks(initialThreadTasksState, {
    kind: "connect",
    connectionId: "conn-1",
    owner: fixture.owner,
    mode: fixture.mode,
  });
  for (const frame of fixture.frames) {
    state = reduceThreadTasks(state, { kind: "frame", connectionId: "conn-1", frame });
  }
  return state;
}

function cutFromRows(
  rows: ReadonlyArray<ThreadTasksRowV1>,
  mode: "direct" | "linked" | "targeted" = "direct",
): ThreadTasksState {
  const header = { version: 1, epoch, revision: 1 } as const;
  return applyFixture({
    owner,
    mode,
    frames: [
      { ...header, kind: "reset", ownerAvailability: "complete", totalCount: rows.length },
      ...(rows.length === 0
        ? []
        : [
            {
              ...header,
              kind: "rows" as const,
              index: 0,
              entries: rows.map((row) => ({ kind: "row" as const, row })),
            },
          ]),
      {
        ...header,
        kind: "ready",
        totalCount: rows.length,
        finalChunkIndex: rows.length === 0 ? null : 0,
      },
    ],
  });
}

describe("agentTasks.logic", () => {
  it("never grants a control or native inspector when navigation is absent or row is read-only", () => {
    const localState = applyFixture(threadTasksFixtures.local);
    const nonOmpRow = localState.cut!.rows.get(threadTasksFixtureKeys.nativeChild)!;
    const ompReadOnlyRow = localState.cut!.rows.get(threadTasksFixtureKeys.ompReadOnlyNativeChild)!;
    const ompActionableRow = localState.cut!.rows.get(threadTasksFixtureKeys.ompNativeChild)!;

    // Non-OMP native child has subagent correlation identity but no navigation and no stop control.
    expect(nativeChildInspectionTaskId(nonOmpRow)).toBeNull();
    expect(
      resolveNativeChildDialogStop({
        state: localState,
        subagentId: NodeId.make("native-child"),
      }),
    ).toEqual({ row: nonOmpRow, selection: null, disposesNestedWork: false });

    // Read-only OMP child opens the explicit-ID inspector but has no selectable Stop.
    expect(nativeChildInspectionTaskId(ompReadOnlyRow)).toBe(NodeId.make("omp-read-only-child"));
    expect(
      resolveNativeChildDialogStop({
        state: localState,
        subagentId: NodeId.make("omp-read-only-child"),
      }),
    ).toEqual({ row: ompReadOnlyRow, selection: null, disposesNestedWork: false });

    // Actionable OMP child exposes exact stopNativeChild plus nested-work disposal scope.
    expect(nativeChildInspectionTaskId(ompActionableRow)).toBe(NodeId.make("omp-native-child"));
    const ompResolved = resolveNativeChildDialogStop({
      state: localState,
      subagentId: NodeId.make("omp-native-child"),
    });
    expect(ompResolved.selection).toEqual({
      kind: "row",
      action: "stopNativeChild",
      locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
      expectedGeneration: key(103),
    });
    expect(ompResolved.disposesNestedWork).toBe(true);

    // Linked and Team Host viewer cuts omit explicit native-child inspection and controls.
    for (const readOnlyFixture of [
      threadTasksFixtures.linked,
      threadTasksFixtures.teamHostViewer,
    ]) {
      const state = applyFixture(readOnlyFixture);
      const row = state.cut!.rows.get(threadTasksFixtureKeys.ompReadOnlyNativeChild);
      if (row) expect(nativeChildInspectionTaskId(row)).toBeNull();
      expect(
        resolveNativeChildDialogStop({
          state,
          subagentId: NodeId.make("omp-native-child"),
        }).selection,
      ).toBeNull();
    }
  });

  it("enforces subtype eligibility for oMLX/Claude workflows, native children, delegates, and missing runs", () => {
    const workflowId = NodeId.make("omlx-wf");
    const nativeId = NodeId.make("omlx-child");
    const localDelegateId = NodeId.make("local-del");
    const remoteDelegateId = NodeId.make("remote-del");

    const state = cutFromRows([
      {
        key: key(1),
        kind: "native",
        work: "workflow",
        status: "running",
        subagent: { kind: "subagent", taskId: workflowId },
        control: {
          kind: "row",
          action: "stopWorkflow",
          locator: { kind: "subagent", taskId: workflowId },
          expectedGeneration: key(201),
        },
      },
      {
        key: key(2),
        kind: "native",
        work: "subagent",
        status: "running",
        subagent: { kind: "subagent", taskId: nativeId },
        control: {
          kind: "row",
          action: "stopNativeChild",
          locator: { kind: "subagent", taskId: nativeId },
          expectedGeneration: key(202),
        },
      },
      {
        key: key(3),
        kind: "delegate",
        status: "running",
        subagent: { kind: "subagent", taskId: localDelegateId },
        control: {
          kind: "row",
          action: "interruptDelegatedTurn",
          locator: { kind: "subagent", taskId: localDelegateId },
          expectedGeneration: key(203),
        },
      },
      {
        key: key(4),
        kind: "delegate",
        status: "queued",
        subagent: { kind: "subagent", taskId: remoteDelegateId },
        control: {
          kind: "row",
          action: "removeQueuedRemoteDelegate",
          locator: { kind: "subagent", taskId: remoteDelegateId },
          expectedGeneration: key(204),
        },
      },
    ]);

    // oMLX and Claude workflows both accept exact stopWorkflow when runId is present.
    for (const driver of ["omlx", "claudeAgent"] as const) {
      expect(
        resolveLineageStopEligibility({
          state,
          subject: {
            id: workflowId,
            origin: "provider_native",
            status: "running",
            runId: RunId.make("run-1"),
            driver: ProviderDriverKind.make(driver),
            isWorkflow: true,
            isRemote: false,
          },
        }).selection?.action,
      ).toBe("stopWorkflow");
    }

    // Missing run denies provider-native workflow and child actions.
    expect(
      resolveLineageStopEligibility({
        state,
        subject: {
          id: workflowId,
          origin: "provider_native",
          status: "running",
          runId: null,
          driver: ProviderDriverKind.make("omlx"),
          isWorkflow: true,
          isRemote: false,
        },
      }).selection,
    ).toBeNull();

    // Non-Claude-compatible driver cannot claim stopWorkflow.
    expect(
      resolveLineageStopEligibility({
        state,
        subject: {
          id: workflowId,
          origin: "provider_native",
          status: "running",
          runId: RunId.make("run-1"),
          driver: ProviderDriverKind.make("codex"),
          isWorkflow: true,
          isRemote: false,
        },
      }).selection,
    ).toBeNull();

    // Generic native child never accepts a workflow row or workflow action.
    expect(
      resolveLineageStopEligibility({
        state,
        subject: {
          id: workflowId,
          origin: "provider_native",
          status: "running",
          runId: RunId.make("run-1"),
          driver: ProviderDriverKind.make("omlx"),
          isWorkflow: false,
          isRemote: false,
        },
      }).selection,
    ).toBeNull();

    // Native child accepts stopNativeChild, and rejects completed status.
    expect(
      resolveLineageStopEligibility({
        state,
        subject: {
          id: nativeId,
          origin: "provider_native",
          status: "running",
          runId: RunId.make("run-1"),
          driver: ProviderDriverKind.make("omlx"),
          isWorkflow: false,
          isRemote: false,
        },
      }).selection?.action,
    ).toBe("stopNativeChild");

    expect(
      resolveLineageStopEligibility({
        state,
        subject: {
          id: nativeId,
          origin: "provider_native",
          status: "completed",
          runId: RunId.make("run-1"),
          driver: ProviderDriverKind.make("omlx"),
          isWorkflow: false,
          isRemote: false,
        },
      }).selection,
    ).toBeNull();

    // Local vs remote delegates cannot cross-match actions.
    expect(
      resolveLineageStopEligibility({
        state,
        subject: {
          id: localDelegateId,
          origin: "app_owned",
          status: "running",
          runId: null,
          driver: undefined,
          isWorkflow: false,
          isRemote: false,
        },
      }).selection?.action,
    ).toBe("interruptDelegatedTurn");

    expect(
      resolveLineageStopEligibility({
        state,
        subject: {
          id: localDelegateId,
          origin: "app_owned",
          status: "running",
          runId: null,
          driver: undefined,
          isWorkflow: false,
          isRemote: true,
        },
      }).selection,
    ).toBeNull();

    expect(
      resolveLineageStopEligibility({
        state,
        subject: {
          id: remoteDelegateId,
          origin: "app_owned",
          status: "running",
          runId: null,
          driver: undefined,
          isWorkflow: false,
          isRemote: true,
        },
      }).selection?.action,
    ).toBe("removeQueuedRemoteDelegate");
  });

  it("requires a captured runId and matching live forceStop handle for exact Force stop", () => {
    const runId = RunId.make("stuck-run");
    const state = cutFromRows([
      {
        key: key(50),
        kind: "run",
        status: "unresponsive",
        control: {
          kind: "row",
          action: "forceStop",
          locator: { kind: "run", runId },
          expectedGeneration: key(501),
        },
      },
    ]);

    expect(resolveExactForceStop({ state, runId }).selection).toEqual({
      kind: "row",
      action: "forceStop",
      locator: { kind: "run", runId },
      expectedGeneration: key(501),
    });
    expect(resolveExactForceStop({ state, runId: null }).selection).toBeNull();
    expect(resolveExactForceStop({ state, runId: RunId.make("other-run") }).selection).toBeNull();
  });

  it("distinguishes complete empty cuts from incomplete cuts and omits elapsed time without startedAt", () => {
    const idleSelected = selectThreadTasks(applyFixture(threadTasksFixtures.idle));
    expect(selectedTasksEmptyState(idleSelected)).toBe("empty");

    const localSelected = selectThreadTasks(applyFixture(threadTasksFixtures.local));
    expect(selectedTasksEmptyState(localSelected)).toBe("non-empty");

    const rosterRow = localSelected.rows.find((row) => row.key === threadTasksFixtureKeys.unknown)!;
    expect(taskRowElapsedAgent(rosterRow)).toBeNull();
    expect(presentThreadTaskRow(rosterRow, m).title).toBe("Provider reports more work");
    expect(presentThreadTaskReadOnlyReason("owner_unknown", rosterRow, m)).toBe(
      "Last reported by provider",
    );

    const timedRow: ThreadTasksRowV1 = {
      key: key(99),
      kind: "run",
      status: "running",
      startedAt: DateTime.makeUnsafe("2026-01-01T10:00:00Z"),
      control: { kind: "readOnly", reason: "provider_unsupported" },
    };
    expect(taskRowElapsedAgent(timedRow)).toEqual({
      status: "running",
      startedAt: "2026-01-01T10:00:00.000Z",
      completedAt: null,
    });
  });

  it("recovers focus to the nearest remaining row or heading without stealing focus elsewhere", () => {
    const a = key(1) as ThreadTaskKey;
    const b = key(2) as ThreadTaskKey;
    const c = key(3) as ThreadTaskKey;

    expect(
      resolveTasksFocusFallback({
        previousRowKeys: [a, b, c],
        nextRowKeys: [a, c],
        focusedRowKey: null,
      }),
    ).toBeNull();
    expect(
      resolveTasksFocusFallback({
        previousRowKeys: [a, b, c],
        nextRowKeys: [a, c],
        focusedRowKey: a,
      }),
    ).toBeNull();
    expect(
      resolveTasksFocusFallback({
        previousRowKeys: [a, b, c],
        nextRowKeys: [a, c],
        focusedRowKey: b,
      }),
    ).toEqual({ kind: "row", key: c });
    expect(
      resolveTasksFocusFallback({ previousRowKeys: [a, b], nextRowKeys: [a], focusedRowKey: b }),
    ).toEqual({ kind: "row", key: a });
    expect(
      resolveTasksFocusFallback({ previousRowKeys: [a], nextRowKeys: [], focusedRowKey: a }),
    ).toEqual({ kind: "heading" });
  });

  it("keys pending state by destination, generation, and action and formats fixture receipts", () => {
    const selection = {
      kind: "row" as const,
      action: "stopNativeChild" as const,
      locator: { kind: "subagent" as const, taskId: NodeId.make("omp-native-child") },
      expectedGeneration: key(103),
    };
    expect(threadTaskPendingKey(EnvironmentId.make("env-a"), selection)).not.toBe(
      threadTaskPendingKey(EnvironmentId.make("env-b"), selection),
    );
    expect(
      presentThreadTaskOutcome(threadTaskStopReceiptFixtures.targets.targets[0]!.outcome, m).text,
    ).toContain("Task changed");
    expect(
      presentThreadTaskOutcome(
        threadTaskStopReceiptFixtures.outstanding.targets[0]!.outcome,
        m,
        "Studio",
      ).text,
    ).toBe("Waiting for Studio");

    const stopAllCopy = presentThreadTasksStopAll(
      {
        actionSetStamp: key(201),
        queuePolicy: "hold",
        targets: [{ kind: "queue", count: 3 }],
        excludedCount: 2,
      },
      m,
    );
    expect(stopAllCopy.summary).toContain("3 queued items");
    expect(stopAllCopy.policyNote).toContain("Holds waiting messages");
  });

  it("gates legacy Lineage subagent and workflow Stops by operate permission and base eligibility", () => {
    const startedAt = DateTime.makeUnsafe("2026-01-01T10:00:00Z");
    const strongRef = {
      driver: ProviderDriverKind.make("omp"),
      nativeId: "omp-1",
      strength: "strong" as const,
    };
    expect(
      isLegacyLineageSubagentStopEligible({
        canOperate: true,
        origin: "app_owned",
        driver: ProviderDriverKind.make("claudeAgent"),
        runId: null,
        nativeTaskRef: null,
        nativeStatus: "running",
        status: "running",
        startedAt,
      }),
    ).toBe(true);
    expect(
      isLegacyLineageSubagentStopEligible({
        canOperate: false,
        origin: "app_owned",
        driver: ProviderDriverKind.make("claudeAgent"),
        runId: RunId.make("r1"),
        nativeTaskRef: null,
        nativeStatus: "running",
        status: "running",
        startedAt,
      }),
    ).toBe(false);
    expect(
      isLegacyLineageSubagentStopEligible({
        canOperate: true,
        origin: "provider_native",
        driver: ProviderDriverKind.make("omp"),
        runId: RunId.make("r1"),
        nativeTaskRef: strongRef,
        nativeStatus: "running",
        status: "running",
        startedAt,
      }),
    ).toBe(true);
    expect(
      isLegacyLineageSubagentStopEligible({
        canOperate: true,
        origin: "provider_native",
        driver: ProviderDriverKind.make("omp"),
        runId: null,
        nativeTaskRef: strongRef,
        nativeStatus: "running",
        status: "running",
        startedAt,
      }),
    ).toBe(false);
    expect(
      isLegacyLineageWorkflowStopEligible({
        canOperateWorkflow: true,
        workflowStatus: "running",
        origin: "provider_native",
        driver: ProviderDriverKind.make("claudeAgent"),
      }),
    ).toBe(true);
    expect(
      isLegacyLineageWorkflowStopEligible({
        canOperateWorkflow: false,
        workflowStatus: "running",
        origin: "provider_native",
        driver: ProviderDriverKind.make("claudeAgent"),
      }),
    ).toBe(false);
  });

  it("extracts generation-matched refusal and natural-end outcomes from receipt target pages", () => {
    expect(
      receiptNeedsTargetDetail({
        ...threadTaskStopReceiptFixtures.history.receipts[0],
        totals: {
          accepted: 0,
          outstanding: 0,
          confirmed: 1,
          ended: 0,
          refused: 0,
          unsupported: 0,
          failed: 0,
        },
      }),
    ).toBe(false);
    expect(
      receiptNeedsTargetDetail({
        ...threadTaskStopReceiptFixtures.history.receipts[0],
        totals: {
          accepted: 0,
          outstanding: 0,
          confirmed: 0,
          ended: 0,
          refused: 1,
          unsupported: 0,
          failed: 0,
        },
      }),
    ).toBe(true);

    const exactOutcome = selectThreadTaskReceiptTargetOutcome({
      targets: [
        {
          ordinal: 0,
          rowKey: key(1),
          action: "stopNativeChild",
          expectedGeneration: key(103),
          outcome: { state: "refused", reason: "stale_generation" },
        },
        {
          ordinal: 1,
          rowKey: key(2),
          action: "stopNativeChild",
          expectedGeneration: key(104),
          outcome: { state: "confirmed", disposition: "disposed" },
        },
      ],
      selection: {
        kind: "row",
        action: "stopNativeChild",
        locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
        expectedGeneration: key(103),
      },
    });
    expect(exactOutcome).toEqual({ state: "refused", reason: "stale_generation" });
    expect(presentThreadTaskOutcome(exactOutcome!, m).text).toBe(
      "Task changed before stopping. Refresh and try again.",
    );

    const naturalEndOutcome = selectThreadTaskReceiptTargetOutcome({
      targets: [
        {
          ordinal: 0,
          rowKey: key(1),
          action: "forceStop",
          expectedGeneration: key(501),
          outcome: { state: "ended" },
        },
      ],
    });
    expect(naturalEndOutcome).toEqual({ state: "ended" });
    expect(presentThreadTaskOutcome(naturalEndOutcome!, m).text).toBe("Already finished");
  });

  it("flattens root and nested rows with stable row-local inputs and caps displayed Lineage targets", () => {
    const localState = applyFixture(threadTasksFixtures.local);
    const flat = flattenThreadTaskRows(localState, selectThreadTasks(localState));
    expect(flat.length).toBe(localState.cut!.rows.size);
    expect(flat.some((item) => item.nested)).toBe(true);
    expect(flat.some((item) => !item.nested)).toBe(true);

    const visibleIds = Array.from({ length: 20 }, (_, i) => NodeId.make(`visible-${i}`));
    const targets = selectLineageTargetedTaskLocators({
      visibleActiveSubagentIds: [visibleIds[0]!, visibleIds[0]!, ...visibleIds.slice(1)],
    });
    expect(targets).toHaveLength(16);
    expect(targets[0]).toEqual({ kind: "subagent", taskId: visibleIds[0] });
    expect(targets[15]).toEqual({ kind: "subagent", taskId: visibleIds[15] });
  });

  it("surfaces owner unavailability reasons on ready cuts and gates Recent stops on a readable receipt path (P3-1)", () => {
    const epoch = "a3b295b8-ed9c-4fda-a43d-dd447a8665d0";
    const owner = {
      environmentId: EnvironmentId.make("local-owner"),
      threadId: ThreadId.make("thread"),
    };
    const buildZeroRowCut = (
      mode: "direct" | "linked",
      ownerAvailability: "expired" | "provenance_mismatch" | "unsupported" | "complete",
    ) =>
      applyFixture({
        owner,
        mode,
        frames: [
          {
            version: 1,
            epoch,
            revision: 1,
            kind: "reset",
            ownerAvailability,
            totalCount: 0,
          },
          { version: 1, epoch, revision: 1, kind: "ready", totalCount: 0, finalChunkIndex: null },
        ],
      });

    for (const reason of ["expired", "provenance_mismatch", "unsupported"] as const) {
      const selected = selectThreadTasks(buildZeroRowCut("linked", reason));
      expect(selectThreadTasksUnavailableReason(selected)).toBe(reason);
      expect(
        canShowRecentStopsControl({
          mode: "linked",
          readAccessReadable: false,
          selected,
          receiptCount: 0,
        }),
      ).toBe(false);
    }

    const loadingSelected = selectThreadTasks({
      owner,
      mode: "direct",
      connectionId: "c1",
      cut: null,
      sync: { kind: "loading" },
    });
    expect(selectThreadTasksUnavailableReason(loadingSelected)).toBeNull();
    expect(
      canShowRecentStopsControl({
        mode: "direct",
        readAccessReadable: false,
        selected: loadingSelected,
        receiptCount: 0,
      }),
    ).toBe(false);
    expect(
      canShowRecentStopsControl({
        mode: "direct",
        readAccessReadable: true,
        selected: loadingSelected,
        receiptCount: 0,
      }),
    ).toBe(false);

    const completeIdleSelected = selectThreadTasks(buildZeroRowCut("direct", "complete"));
    expect(selectThreadTasksUnavailableReason(completeIdleSelected)).toBeNull();
    expect(selectedTasksEmptyState(completeIdleSelected)).toBe("empty");
    expect(
      canShowRecentStopsControl({
        mode: "direct",
        readAccessReadable: true,
        selected: completeIdleSelected,
        receiptCount: 0,
      }),
    ).toBe(true);
  });
});
