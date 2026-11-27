import {
  EnvironmentId,
  ThreadId,
  ThreadTaskRequestId,
  type ThreadTasksStopAllV1,
  type ThreadTaskStopSummaryV1,
  type ThreadTaskStopTargetV1,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import deTranslations from "../../i18n/translations/de.json";
import {
  threadTaskFeedbackMessage,
  threadTaskReceiptSummaryLabel,
  threadTasksStaleNotice,
  threadTasksStopAllPolicyNote,
} from "./threadTasksPresentation";

const ZERO_TOTALS = {
  accepted: 0,
  outstanding: 0,
  confirmed: 0,
  ended: 0,
  refused: 0,
  unsupported: 0,
  failed: 0,
} as const;

function makeReceipt(
  totals: Partial<ThreadTaskStopSummaryV1["totals"]>,
  overrides: Partial<ThreadTaskStopSummaryV1> = {},
): ThreadTaskStopSummaryV1 {
  return {
    operationId: ThreadTaskRequestId.make("11111111-1111-4111-8111-111111111111"),
    revision: 1,
    selectionKind: "all",
    settled: true,
    requestedAt: DateTime.makeUnsafe("2026-10-22T00:00:00.000Z"),
    totals: { ...ZERO_TOTALS, ...totals },
    ...overrides,
  };
}

describe("threadTasksPresentation Stop all preview and receipt summaries", () => {
  it("shows included target classes and complete hold policy before Stop all press", () => {
    const stopAll: ThreadTasksStopAllV1 = {
      actionSetStamp: "a".repeat(64),
      queuePolicy: "hold",
      targets: [
        { kind: "run", count: 1 },
        { kind: "queue", count: 3 },
        { kind: "completionWake", count: 1 },
        { kind: "watch", count: 2 },
      ],
      excludedCount: 2,
    };
    const holdNote = threadTasksStopAllPolicyNote(stopAll);
    expect(holdNote).toContain("1 turn");
    expect(holdNote).toContain("3 queued items");
    expect(holdNote).toContain("1 automatic wake");
    expect(holdNote).toContain("2 pull request watches");
    expect(holdNote).toContain("Waiting messages and queued scheduled runs are held");
    expect(holdNote).toContain("automatic wakes are removed");
    expect(holdNote).toContain("2 items are not included in Stop all.");

    const clearNote = threadTasksStopAllPolicyNote({ ...stopAll, queuePolicy: "clear" });
    expect(clearNote).toContain("1 turn");
    expect(clearNote).toContain(
      "Waiting messages, queued scheduled runs, and automatic wakes are removed.",
    );
  });

  it("never reports zero as 1 target stopped, never calls hold-only work stopped, and reports all mixed buckets and dispositions", () => {
    // All-zero receipt is never "1 target stopped".
    const zeroLabel = threadTaskReceiptSummaryLabel(makeReceipt({}));
    expect(zeroLabel).toBe("No targets changed");
    expect(zeroLabel).not.toContain("1 target");

    // Summary-only confirmed receipt without target dispositions never overstates "stopped".
    const summaryOnlyConfirmed = threadTaskReceiptSummaryLabel(makeReceipt({ confirmed: 2 }));
    expect(summaryOnlyConfirmed).not.toMatch(/stopped/i);
    expect(summaryOnlyConfirmed).toContain("2 confirmed");

    // Hold-only receipt with target dispositions reports held, never stopped.
    const holdTargets: ReadonlyArray<ThreadTaskStopTargetV1> = [
      {
        ordinal: 0,
        rowKey: "1".repeat(64),
        action: "holdQueued",
        outcome: { state: "confirmed", disposition: "held" },
      },
      {
        ordinal: 1,
        rowKey: "2".repeat(64),
        action: "holdQueued",
        outcome: { state: "confirmed", disposition: "held" },
      },
    ];
    const holdSummary = threadTaskReceiptSummaryLabel(makeReceipt({ confirmed: 2 }), undefined, {
      targets: holdTargets,
    });
    expect(holdSummary).toContain("2 held");
    expect(holdSummary).not.toMatch(/stopped/i);

    // Single-target receipt surfaces the exact typed outcome (e.g., stale refusal or detached).
    const staleSingle = threadTaskReceiptSummaryLabel(
      makeReceipt({ refused: 1 }, { selectionKind: "row" }),
      undefined,
      {
        targets: [
          {
            ordinal: 0,
            rowKey: "3".repeat(64),
            action: "removeQueued",
            outcome: { state: "refused", reason: "stale_generation" },
          },
        ],
      },
    );
    expect(staleSingle).toBe("Changed before stop could run");

    const detachedSingle = threadTaskReceiptSummaryLabel(
      makeReceipt({ confirmed: 1 }, { selectionKind: "row" }),
      undefined,
      {
        targets: [
          {
            ordinal: 0,
            rowKey: "4".repeat(64),
            action: "forceStop",
            outcome: { state: "confirmed", disposition: "detached" },
          },
        ],
      },
    );
    expect(detachedSingle).toBe("Detached; process may still be shutting down");

    // Mixed receipt surfaces outstanding, confirmed, and refused together without hiding buckets.
    const mixed = threadTaskReceiptSummaryLabel(
      makeReceipt({ outstanding: 1, confirmed: 2, refused: 1 }),
    );
    expect(mixed).toContain("1 stop awaiting confirmation");
    expect(mixed).toContain("2 confirmed");
    expect(mixed).toContain("1 target changed or was refused");

    // Mixed confirmed dispositions distinguish held, removed, paused, detached, and interrupted.
    const mixedTargets: ReadonlyArray<ThreadTaskStopTargetV1> = [
      {
        ordinal: 0,
        rowKey: "1".repeat(64),
        action: "holdQueued",
        outcome: { state: "confirmed", disposition: "held" },
      },
      {
        ordinal: 1,
        rowKey: "2".repeat(64),
        action: "removeQueued",
        outcome: { state: "confirmed", disposition: "removed" },
      },
      {
        ordinal: 2,
        rowKey: "3".repeat(64),
        action: "interruptTurn",
        outcome: { state: "confirmed", disposition: "interrupted" },
      },
    ];
    const mixedDispositionSummary = threadTaskReceiptSummaryLabel(
      makeReceipt({ confirmed: 3 }),
      undefined,
      { targets: mixedTargets },
    );
    expect(mixedDispositionSummary).toContain("1 held");
    expect(mixedDispositionSummary).toContain("1 removed");
    expect(mixedDispositionSummary).toContain("1 stopped");
  });

  it("uses neutral copy for unknown outcomes without promising reconnect while preserving ambiguous copy", () => {
    const operationId = ThreadTaskRequestId.make("55555555-5555-4555-8555-555555555554");
    const unknownText = threadTaskFeedbackMessage({ kind: "unknown", operationId });
    expect(unknownText).toBe("Status unknown");
    expect(unknownText.toLowerCase()).not.toContain("reconnect");

    const ambiguousText = threadTaskFeedbackMessage({
      kind: "ambiguous",
      request: {
        environmentId: EnvironmentId.make("local"),
        threadId: ThreadId.make("thread-1"),
        selection: { kind: "all", actionSetStamp: "a".repeat(64) },
        requestId: operationId,
      },
      reason: "unavailable",
    });
    expect(ambiguousText).toBe(
      "Connection dropped before confirmation. It will check again on reconnect.",
    );
  });

  it("uses grammatical German for the older-server Tasks fallback notice (P3-1)", () => {
    const notice = deTranslations["8ad1091388836d5a"];
    expect(notice).not.toBe("Aufgaben erfordert einen neueren Server.");
    expect(notice).toBe("Für die Aufgabenansicht ist eine neuere Serverversion erforderlich.");
  });

  it("mentions paused actions in stale notices only when direct and action-capable", () => {
    const cases = [
      {
        input: { mode: "direct" as const, actionsSupported: true, exhausted: false },
        expected: "Reconnecting… Actions are paused until Tasks refreshes.",
      },
      {
        input: { mode: "direct" as const, actionsSupported: true, exhausted: true },
        expected: "Showing last complete list; actions are paused.",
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
    for (const testCase of cases) {
      expect(threadTasksStaleNotice(testCase.input)).toBe(testCase.expected);
    }
  });
});
