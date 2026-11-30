import type { ContextPolicyTarget } from "@t3tools/contracts";

export const piDurableContextPolicyLimits = {
  minTokens: 24576,
  windowReserveTokens: 4096,
} as const;

export const PI_DURABLE_DEFAULT_COMPACTION_POLICY = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
  backgroundTokens: 32768,
} as const;

export const PI_DURABLE_MIN_DEFAULT_WINDOW_TOKENS = 73728 as const;

export type PiDurableCompactionSettings =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly reserveTokens: number;
      readonly keepRecentTokens: 20000;
      readonly backgroundTokens: number;
    };

export type PiDurableCompactionPlan =
  | { readonly kind: "ready"; readonly settings: PiDurableCompactionSettings }
  | { readonly kind: "pending"; readonly reason: "unknownWindow" }
  | { readonly kind: "parked"; readonly reason: "outOfRange" | "collapsedPoints" };

function isValidThresholdPoint(value: number): boolean {
  return Number.isSafeInteger(value) && value >= piDurableContextPolicyLimits.minTokens;
}

export function planCompactionPolicy(
  target: ContextPolicyTarget,
  windowTokens?: number,
): PiDurableCompactionPlan {
  if (target.mode === "defaults") {
    return { kind: "ready", settings: { ...PI_DURABLE_DEFAULT_COMPACTION_POLICY } };
  }
  if (target.mode === "off") {
    return { kind: "ready", settings: { enabled: false } };
  }

  const { atTokens, backgroundAtTokens } = target;
  if (
    !isValidThresholdPoint(atTokens) ||
    (backgroundAtTokens !== undefined && !isValidThresholdPoint(backgroundAtTokens))
  ) {
    return { kind: "parked", reason: "outOfRange" };
  }

  if (windowTokens === undefined) {
    if (backgroundAtTokens !== undefined && backgroundAtTokens >= atTokens) {
      return { kind: "parked", reason: "collapsedPoints" };
    }
    return { kind: "pending", reason: "unknownWindow" };
  }

  if (!Number.isSafeInteger(windowTokens) || windowTokens <= 0) {
    return { kind: "parked", reason: "outOfRange" };
  }

  const upperBound = windowTokens - 1 - piDurableContextPolicyLimits.windowReserveTokens;
  if (
    atTokens > upperBound ||
    (backgroundAtTokens !== undefined && backgroundAtTokens > upperBound)
  ) {
    return { kind: "parked", reason: "outOfRange" };
  }

  if (backgroundAtTokens !== undefined && backgroundAtTokens >= atTokens) {
    return { kind: "parked", reason: "collapsedPoints" };
  }

  // Pi compacts when usage exceeds window - reserveTokens, so one more token makes each point the first that triggers.
  return {
    kind: "ready",
    settings: {
      enabled: true,
      reserveTokens: windowTokens - atTokens + 1,
      keepRecentTokens: PI_DURABLE_DEFAULT_COMPACTION_POLICY.keepRecentTokens,
      backgroundTokens: backgroundAtTokens === undefined ? 0 : atTokens - backgroundAtTokens,
    },
  };
}
