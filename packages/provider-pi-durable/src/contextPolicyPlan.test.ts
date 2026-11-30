import type { ContextPolicyTarget } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  PI_DURABLE_DEFAULT_COMPACTION_POLICY,
  PI_DURABLE_MIN_DEFAULT_WINDOW_TOKENS,
  piDurableContextPolicyLimits,
  planCompactionPolicy,
  type PiDurableCompactionPlan,
  type PiDurableCompactionSettings,
} from "./contextPolicyPlan.ts";

type PlanCase = {
  readonly name: string;
  readonly target: ContextPolicyTarget;
  readonly windowTokens?: number | undefined;
  readonly expected: PiDurableCompactionPlan;
};

const defaultSettings: PiDurableCompactionSettings = PI_DURABLE_DEFAULT_COMPACTION_POLICY;

it("exports Pi Durable compaction limits and default constants", () => {
  expect(piDurableContextPolicyLimits).toEqual({
    minTokens: 24_576,
    windowReserveTokens: 4_096,
  });
  expect(defaultSettings).toEqual({
    enabled: true,
    reserveTokens: 16_384,
    keepRecentTokens: 20_000,
    backgroundTokens: 32_768,
  });
  expect(PI_DURABLE_MIN_DEFAULT_WINDOW_TOKENS).toBe(
    PI_DURABLE_DEFAULT_COMPACTION_POLICY.reserveTokens +
      PI_DURABLE_DEFAULT_COMPACTION_POLICY.backgroundTokens +
      piDurableContextPolicyLimits.minTokens,
  );
  expect(PI_DURABLE_MIN_DEFAULT_WINDOW_TOKENS).toBe(73_728);
});

const PLAN_CASES: readonly PlanCase[] = [
  // Defaults and Off with and without a window
  {
    name: "defaults without window",
    target: { mode: "defaults" },
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
        backgroundTokens: 32_768,
      },
    },
  },
  {
    name: "defaults with 64k window",
    target: { mode: "defaults" },
    windowTokens: 64_000,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
        backgroundTokens: 32_768,
      },
    },
  },
  {
    name: "defaults with 80k window",
    target: { mode: "defaults" },
    windowTokens: 80_000,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
        backgroundTokens: 32_768,
      },
    },
  },
  {
    name: "defaults ignores invalid window",
    target: { mode: "defaults" },
    windowTokens: 0,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
        backgroundTokens: 32_768,
      },
    },
  },
  {
    name: "off without window",
    target: { mode: "off" },
    expected: { kind: "ready", settings: { enabled: false } },
  },
  {
    name: "off with 64k window",
    target: { mode: "off" },
    windowTokens: 64_000,
    expected: { kind: "ready", settings: { enabled: false } },
  },
  {
    name: "off ignores invalid window",
    target: { mode: "off" },
    windowTokens: Number.NaN,
    expected: { kind: "ready", settings: { enabled: false } },
  },

  // 64,000 window with single and dual thresholds
  {
    name: "64k single threshold with omitted background",
    target: { mode: "threshold", atTokens: 48_000 },
    windowTokens: 64_000,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 16_000,
        keepRecentTokens: 20_000,
        backgroundTokens: 0,
      },
    },
  },
  {
    name: "64k dual threshold",
    target: { mode: "threshold", atTokens: 48_000, backgroundAtTokens: 32_000 },
    windowTokens: 64_000,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 16_000,
        keepRecentTokens: 20_000,
        backgroundTokens: 16_000,
      },
    },
  },

  // Exact inclusive bounds and first invalid neighbours on every edge
  {
    name: "atTokens at inclusive minTokens",
    target: { mode: "threshold", atTokens: 24_576 },
    windowTokens: 64_000,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 39_424,
        keepRecentTokens: 20_000,
        backgroundTokens: 0,
      },
    },
  },
  {
    name: "atTokens one below minTokens",
    target: { mode: "threshold", atTokens: 24_575 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "backgroundAtTokens at inclusive minTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 24_576 },
    windowTokens: 64_000,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 24_000,
        keepRecentTokens: 20_000,
        backgroundTokens: 15_424,
      },
    },
  },
  {
    name: "backgroundAtTokens one below minTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 24_575 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "atTokens at inclusive upper bound (64k - 1 - 4096)",
    target: { mode: "threshold", atTokens: 59_903 },
    windowTokens: 64_000,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 4_097,
        keepRecentTokens: 20_000,
        backgroundTokens: 0,
      },
    },
  },
  {
    name: "atTokens one above upper bound (64k - 4096)",
    target: { mode: "threshold", atTokens: 59_904 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "smallest valid window for minTokens",
    target: { mode: "threshold", atTokens: 24_576 },
    windowTokens: 28_673,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 4_097,
        keepRecentTokens: 20_000,
        backgroundTokens: 0,
      },
    },
  },
  {
    name: "window one below smallest valid window",
    target: { mode: "threshold", atTokens: 24_576 },
    windowTokens: 28_672,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "dual threshold at inclusive upper bound and one-token gap",
    target: { mode: "threshold", atTokens: 59_903, backgroundAtTokens: 59_902 },
    windowTokens: 64_000,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 4_097,
        keepRecentTokens: 20_000,
        backgroundTokens: 1,
      },
    },
  },
  {
    name: "backgroundAtTokens equal to atTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 40_000 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "collapsedPoints" },
  },
  {
    name: "backgroundAtTokens one above atTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 40_001 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "collapsedPoints" },
  },
  {
    name: "max safe integer window and inclusive upper bound",
    target: {
      mode: "threshold",
      atTokens: Number.MAX_SAFE_INTEGER - 1 - 4_096,
      backgroundAtTokens: 24_576,
    },
    windowTokens: Number.MAX_SAFE_INTEGER,
    expected: {
      kind: "ready",
      settings: {
        enabled: true,
        reserveTokens: 4_097,
        keepRecentTokens: 20_000,
        backgroundTokens: Number.MAX_SAFE_INTEGER - 1 - 4_096 - 24_576,
      },
    },
  },

  // Invalid window and point values (zero, negative, fractional, non-finite, non-safe-integer)
  {
    name: "zero window",
    target: { mode: "threshold", atTokens: 32_000 },
    windowTokens: 0,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "negative window",
    target: { mode: "threshold", atTokens: 32_000 },
    windowTokens: -64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "fractional window",
    target: { mode: "threshold", atTokens: 32_000 },
    windowTokens: 64_000.5,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "NaN window",
    target: { mode: "threshold", atTokens: 32_000 },
    windowTokens: Number.NaN,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "Infinite window",
    target: { mode: "threshold", atTokens: 32_000 },
    windowTokens: Number.POSITIVE_INFINITY,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "negative Infinite window",
    target: { mode: "threshold", atTokens: 32_000 },
    windowTokens: Number.NEGATIVE_INFINITY,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "non-safe-integer window",
    target: { mode: "threshold", atTokens: 32_000 },
    windowTokens: Number.MAX_SAFE_INTEGER + 1,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "zero atTokens",
    target: { mode: "threshold", atTokens: 0 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "negative atTokens",
    target: { mode: "threshold", atTokens: -24_576 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "fractional atTokens",
    target: { mode: "threshold", atTokens: 32_000.5 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "NaN atTokens",
    target: { mode: "threshold", atTokens: Number.NaN },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "Infinite atTokens",
    target: { mode: "threshold", atTokens: Number.POSITIVE_INFINITY },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "non-safe-integer atTokens",
    target: { mode: "threshold", atTokens: Number.MAX_SAFE_INTEGER + 1 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "zero backgroundAtTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 0 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "negative backgroundAtTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: -24_576 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "fractional backgroundAtTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 30_000.5 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "NaN backgroundAtTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: Number.NaN },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "Infinite backgroundAtTokens",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: Number.POSITIVE_INFINITY },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "non-safe-integer backgroundAtTokens",
    target: {
      mode: "threshold",
      atTokens: 40_000,
      backgroundAtTokens: Number.MAX_SAFE_INTEGER + 1,
    },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },

  // Precedence cases of Correction 7
  {
    name: "valid single threshold with omitted window is pending",
    target: { mode: "threshold", atTokens: 40_000 },
    expected: { kind: "pending", reason: "unknownWindow" },
  },
  {
    name: "valid dual threshold with explicit undefined window is pending",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 24_576 },
    windowTokens: undefined,
    expected: { kind: "pending", reason: "unknownWindow" },
  },
  {
    name: "out-of-range atTokens with unknown window parks outOfRange",
    target: { mode: "threshold", atTokens: 24_575 },
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "out-of-range backgroundAtTokens with unknown window parks outOfRange",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 24_575 },
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "below-min collapsed points with unknown window park outOfRange",
    target: { mode: "threshold", atTokens: 24_575, backgroundAtTokens: 24_575 },
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "collapsed equal points with unknown window park collapsedPoints",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 40_000 },
    expected: { kind: "parked", reason: "collapsedPoints" },
  },
  {
    name: "collapsed reversed points with unknown window park collapsedPoints",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 40_001 },
    expected: { kind: "parked", reason: "collapsedPoints" },
  },
  {
    name: "invalid window with collapsed points parks outOfRange",
    target: { mode: "threshold", atTokens: 40_000, backgroundAtTokens: 40_000 },
    windowTokens: 0,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "atTokens above upper bound with collapsed points parks outOfRange",
    target: { mode: "threshold", atTokens: 59_904, backgroundAtTokens: 59_904 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
  {
    name: "backgroundAtTokens above upper bound parks outOfRange before collapsedPoints",
    target: { mode: "threshold", atTokens: 50_000, backgroundAtTokens: 59_904 },
    windowTokens: 64_000,
    expected: { kind: "parked", reason: "outOfRange" },
  },
];

it.each(PLAN_CASES)("planCompactionPolicy: $name", (testCase) => {
  const actual =
    "windowTokens" in testCase
      ? planCompactionPolicy(testCase.target, testCase.windowTokens)
      : planCompactionPolicy(testCase.target);
  expect(actual).toEqual(testCase.expected);
});
