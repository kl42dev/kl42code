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
  RuntimeRequestId,
  ThreadId,
  type ThreadTaskKey,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { m } from "~/i18n/messages";
import deTranslations from "~/i18n/translations/de.json";
import jaTranslations from "~/i18n/translations/ja.json";
import koTranslations from "~/i18n/translations/ko.json";

import {
  canShowRecentStopsControl,
  isLegacyLineageSubagentStopEligible,
  isLegacyLineageWorkflowStopEligible,
  presentLinkedRecentStopsHint,
  presentThreadTaskOutcome,
  presentThreadTaskReadOnlyReason,
  presentThreadTaskRow,
  presentThreadTaskStopSummary,
  presentThreadTasksStaleNotice,
  presentThreadTasksStopAll,
  presentThreadTasksUnavailable,
  promotePendingRequest,
  resolveTaskThreadNavigation,
  resolveTasksFocusFallback,
  selectThreadTasksUnavailableReason,
  selectedTasksEmptyState,
  taskRowElapsedAgent,
} from "./agentTasks.logic";

const key = (value: number) => value.toString(16).padStart(64, "0");

function applyFixture(fixture: {
  readonly owner: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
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

describe("agentTasks.logic", () => {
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
    expect(taskRowElapsedAgent(timedRow, false)).toBeNull();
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

  it("formats fixture receipts and Stop all policy copy", () => {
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
        canOperateWorkflow: true,
        workflowStatus: "running",
        origin: "provider_native",
        driver: ProviderDriverKind.make("omlx"),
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
      const state = buildZeroRowCut("linked", reason);
      const selected = selectThreadTasks(state);
      expect(selectThreadTasksUnavailableReason(selected)).toBe(reason);
      expect(
        canShowRecentStopsControl({
          state,
          readAccess: { readable: false, actionsSupported: false },
          selected,
          receiptCount: 0,
        }),
      ).toBe(false);
    }

    const loadingState: ThreadTasksState = {
      owner,
      mode: "direct",
      connectionId: "c1",
      cut: null,
      sync: { kind: "loading" },
    };
    const loadingSelected = selectThreadTasks(loadingState);
    expect(selectThreadTasksUnavailableReason(loadingSelected)).toBeNull();
    expect(
      canShowRecentStopsControl({
        state: loadingState,
        readAccess: { readable: false, actionsSupported: false },
        selected: loadingSelected,
        receiptCount: 0,
      }),
    ).toBe(false);
    expect(
      canShowRecentStopsControl({
        state: loadingState,
        readAccess: { readable: true, actionsSupported: true },
        selected: loadingSelected,
        receiptCount: 0,
      }),
    ).toBe(false);

    const completeIdleState = buildZeroRowCut("direct", "complete");
    const completeIdleSelected = selectThreadTasks(completeIdleState);
    expect(selectThreadTasksUnavailableReason(completeIdleSelected)).toBeNull();
    expect(selectedTasksEmptyState(completeIdleSelected)).toBe("empty");
    // Direct with read access and action capability off: hidden at 0 receipts, visible for live summaries.
    expect(
      canShowRecentStopsControl({
        state: completeIdleState,
        readAccess: { readable: true, actionsSupported: false },
        selected: completeIdleSelected,
        receiptCount: 0,
      }),
    ).toBe(false);
    expect(
      canShowRecentStopsControl({
        state: completeIdleState,
        readAccess: { readable: true, actionsSupported: false },
        selected: completeIdleSelected,
        receiptCount: 1,
      }),
    ).toBe(true);
    // Direct with read access and action capability on: paging control offered even at 0 receipts.
    expect(
      canShowRecentStopsControl({
        state: completeIdleState,
        readAccess: { readable: true, actionsSupported: true },
        selected: completeIdleSelected,
        receiptCount: 0,
      }),
    ).toBe(true);
    // Linked view: never offers paging at 0 receipts, still shows live summaries when present.
    const completeLinkedState = buildZeroRowCut("linked", "complete");
    const completeLinkedSelected = selectThreadTasks(completeLinkedState);
    expect(
      canShowRecentStopsControl({
        state: completeLinkedState,
        readAccess: { readable: true, actionsSupported: true },
        selected: completeLinkedSelected,
        receiptCount: 0,
      }),
    ).toBe(false);
    expect(
      canShowRecentStopsControl({
        state: completeLinkedState,
        readAccess: { readable: true, actionsSupported: true },
        selected: completeLinkedSelected,
        receiptCount: 1,
      }),
    ).toBe(true);
  });

  it("reports specific confirmed dispositions such as held in Stop all summaries (P2-2)", () => {
    const heldReceipt = {
      ...threadTaskStopReceiptFixtures.history.receipts[0]!,
      selectionKind: "all" as const,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 1,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    const heldTarget = {
      ordinal: 0,
      rowKey: "a".repeat(64),
      action: "removeQueued" as const,
      expectedGeneration: "b".repeat(64),
      outcome: { state: "confirmed" as const, disposition: "held" as const },
    };
    expect(presentThreadTaskStopSummary(heldReceipt, m, { targets: [heldTarget] }).counts).toBe(
      "1 held",
    );
  });

  it("routes Tasks child threads via direct or authorized peer link and promotes named pending requests (P2-3)", () => {
    const localEnv = EnvironmentId.make("local");
    const peerEnv = EnvironmentId.make("peer");
    const otherEnv = EnvironmentId.make("other");
    const childThread = ThreadId.make("child-1");

    // Direct mode: linked-only peer opens via linked read rather than broken direct route.
    expect(
      resolveTaskThreadNavigation({
        mode: "direct",
        ownerEnvironmentId: localEnv,
        target: { environmentId: peerEnv, threadId: childThread, title: "Peer child" },
        savedEnvironmentIds: new Set([localEnv]),
        connectedEnvironmentIds: new Set([localEnv]),
        linkedPeers: new Map([[peerEnv, "Build host"]]),
      }),
    ).toEqual({
      kind: "linked",
      target: {
        viaEnvironmentId: localEnv,
        environmentId: peerEnv,
        threadId: childThread,
        label: "Build host",
        title: "Peer child",
      },
    });

    // Direct mode: unlinked, unsaved foreign environment is hidden ("none").
    expect(
      resolveTaskThreadNavigation({
        mode: "direct",
        ownerEnvironmentId: localEnv,
        target: { environmentId: otherEnv, threadId: childThread, title: "Unknown child" },
        savedEnvironmentIds: new Set([localEnv]),
        connectedEnvironmentIds: new Set([localEnv]),
        linkedPeers: new Map(),
      }),
    ).toEqual({ kind: "none" });

    // Linked mode: child on the same linked environment opens via the intermediary.
    expect(
      resolveTaskThreadNavigation({
        mode: "linked",
        ownerEnvironmentId: peerEnv,
        viaEnvironmentId: localEnv,
        ownerEnvironmentLabel: "Build host",
        target: { environmentId: peerEnv, threadId: childThread, title: "Grandchild" },
        savedEnvironmentIds: new Set([localEnv]),
        connectedEnvironmentIds: new Set([localEnv]),
        linkedPeers: new Map(),
      }),
    ).toEqual({
      kind: "linked",
      target: {
        viaEnvironmentId: localEnv,
        environmentId: peerEnv,
        threadId: childThread,
        label: "Build host",
        title: "Grandchild",
      },
    });

    // Linked mode: directly connected target upgrades to direct.
    expect(
      resolveTaskThreadNavigation({
        mode: "linked",
        ownerEnvironmentId: peerEnv,
        viaEnvironmentId: localEnv,
        ownerEnvironmentLabel: "Build host",
        target: { environmentId: peerEnv, threadId: childThread, title: "Grandchild" },
        savedEnvironmentIds: new Set([localEnv, peerEnv]),
        connectedEnvironmentIds: new Set([localEnv, peerEnv]),
        linkedPeers: new Map(),
      }),
    ).toEqual({ kind: "direct", environmentId: peerEnv, threadId: childThread });

    // Promoting a non-first pending request moves it to index 0; already-first keeps reference.
    const req1 = { requestId: RuntimeRequestId.make("req-1") };
    const req2 = { requestId: RuntimeRequestId.make("req-2") };
    const list = [req1, req2];
    expect(promotePendingRequest(list, req1.requestId)).toBe(list);
    expect(promotePendingRequest(list, req2.requestId)).toEqual([req2, req1]);
    expect(promotePendingRequest(list, RuntimeRequestId.make("missing"))).toBe(list);
  });

  it("uses resumption wording rather than notification wording for completion wakes in German, Japanese, and Korean catalogs (P3-1)", () => {
    const completionWakeKeys = [
      "5531cbb7c43b7a5b",
      "eff9791a92c70c92",
      "a4cc253cf089111b",
      "d90314e374387ee9",
      "8ca850a7678cb7ec",
    ] as const;

    for (const keyId of completionWakeKeys) {
      expect(deTranslations[keyId]).not.toMatch(/Benachrichtigung/i);
      expect(deTranslations[keyId]).toMatch(/Fortsetzung/i);
      expect(jaTranslations[keyId]).not.toContain("完了通知");
      expect(jaTranslations[keyId]).toContain("再開");
      expect(koTranslations[keyId]).not.toContain("알림");
      expect(koTranslations[keyId]).toContain("재개");
    }
  });

  it("uses neutral non-progress copy after stream retry exhaustion while keeping terminal reasons intact (R2-2)", () => {
    for (const reason of ["offline", "incomplete"] as const) {
      const text = presentThreadTasksUnavailable(reason, "direct", m, { exhausted: true });
      expect(text).toMatch(/not available/i);
      expect(text).not.toMatch(/reconnecting|retrying/i);
    }
    expect(
      presentThreadTasksUnavailable("permission_denied", "direct", m, { exhausted: true }),
    ).toContain("permission");
    expect(presentThreadTasksUnavailable("expired", "linked", m, { exhausted: true })).toContain(
      "expired",
    );
    expect(
      presentThreadTasksUnavailable("unsupported", "direct", m, { exhausted: true }),
    ).toContain("unavailable");
  });

  it("gates action-promising Tasks notices on action capability and row control", () => {
    const linkedStopDetailsCases = [
      {
        access: { readable: true, actionsSupported: true },
        expected: "Connect directly to inspect per-item stop details.",
      },
      { access: { readable: true, actionsSupported: false }, expected: null },
      { access: { readable: false, actionsSupported: true }, expected: null },
    ] as const;
    for (const testCase of linkedStopDetailsCases) {
      expect(presentLinkedRecentStopsHint(testCase.access, m)).toBe(testCase.expected);
    }

    const staleNoticeCases = [
      {
        input: { mode: "direct" as const, actionsSupported: true, exhausted: false },
        expected: "Showing last complete list while reconnecting; stop actions are paused.",
      },
      {
        input: { mode: "direct" as const, actionsSupported: true, exhausted: true },
        expected: "Showing last complete list; stop actions are paused.",
      },
      {
        input: { mode: "direct" as const, actionsSupported: false, exhausted: false },
        expected: "Showing last complete list while reconnecting.",
      },
      {
        input: { mode: "direct" as const, actionsSupported: false, exhausted: true },
        expected: "Showing last complete list.",
      },
      {
        input: { mode: "linked" as const, actionsSupported: true, exhausted: false },
        expected: "Showing last complete list while reconnecting.",
      },
      {
        input: { mode: "linked" as const, actionsSupported: true, exhausted: true },
        expected: "Showing last complete list.",
      },
    ] as const;
    for (const testCase of staleNoticeCases) {
      expect(presentThreadTasksStaleNotice(testCase.input, m)).toBe(testCase.expected);
    }

    const baseNativeRow = {
      key: key(103),
      kind: "native" as const,
      work: "subagent" as const,
      status: "running" as const,
      phase: "running tools",
      disposesNestedWork: true as const,
    };
    const nativeNoteCases: ReadonlyArray<{
      readonly control: ThreadTasksRowV1["control"];
      readonly expectedDetail: string;
    }> = [
      {
        control: {
          kind: "row",
          action: "stopNativeChild",
          locator: { kind: "subagent", taskId: NodeId.make("omp-1") },
          expectedGeneration: key(103),
        },
        expectedDetail: "running tools · Stopping this child also stops its nested work.",
      },
      {
        control: { kind: "readOnly", reason: "read_only" },
        expectedDetail: "running tools",
      },
    ];
    for (const testCase of nativeNoteCases) {
      expect(presentThreadTaskRow({ ...baseNativeRow, control: testCase.control }, m).detail).toBe(
        testCase.expectedDetail,
      );
    }
  });
});
