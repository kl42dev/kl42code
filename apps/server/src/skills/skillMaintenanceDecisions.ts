export type SkillsMaintenancePermitState = "obtained" | "busy" | "unavailable";

export type SkillsMaintenanceCheckoutState = "present" | "gone" | "unobservable";

export type SkillsMaintenanceClaimState =
  | "none"
  | "pending"
  | "repair-required"
  | "unobservable"
  | "not-checked";

export type SkillsMaintenanceSlotState = "none" | "present" | "unobservable" | "not-checked";

export type SkillsMaintenanceKeepReason =
  | "executor-busy"
  | "active-claim"
  | "repair-required"
  | "leftover-slot"
  | "cannot-establish-safety";

export type SkillsMaintenanceDecisionInput = {
  readonly permit: SkillsMaintenancePermitState;
  readonly checkout: SkillsMaintenanceCheckoutState;
  readonly claims: SkillsMaintenanceClaimState;
  readonly slots: SkillsMaintenanceSlotState;
};

export type SkillsMaintenanceDecision =
  | { readonly kind: "remove" }
  | { readonly kind: "keep"; readonly reason: SkillsMaintenanceKeepReason };

export const SKILLS_MAINTENANCE_KEEP_MESSAGES: Record<SkillsMaintenanceKeepReason, string> = {
  "executor-busy": "a Skills operation is in progress",
  "active-claim": "a Skills operation is active in this checkout",
  "repair-required": "a Skills operation requires repair in this checkout",
  "leftover-slot": "leftover Skills operation files remain in this checkout",
  "cannot-establish-safety": "Skills safety state could not be verified",
};

/**
 * Fail-closed keep-or-remove decision for automated checkout cleanup (R-89); never mutates.
 * Covers executor-produced claims and slots excluded by the held permit; a same-user non-Skills
 * writer racing between observation and deletion is outside it (SECURITY.md; same window as base).
 */
export function decideSkillsMaintenanceKeep(
  input: SkillsMaintenanceDecisionInput,
): SkillsMaintenanceDecision {
  if (input.permit === "busy") {
    return { kind: "keep", reason: "executor-busy" };
  }
  if (input.permit === "unavailable") {
    return { kind: "keep", reason: "cannot-establish-safety" };
  }

  if (input.claims === "pending") {
    return { kind: "keep", reason: "active-claim" };
  }
  if (input.claims === "repair-required") {
    return { kind: "keep", reason: "repair-required" };
  }
  if (input.claims !== "none") {
    return { kind: "keep", reason: "cannot-establish-safety" };
  }

  if (input.checkout === "unobservable") {
    return { kind: "keep", reason: "cannot-establish-safety" };
  }
  if (input.checkout === "gone") {
    if (input.slots === "present") {
      return { kind: "keep", reason: "leftover-slot" };
    }
    if (input.slots === "unobservable") {
      return { kind: "keep", reason: "cannot-establish-safety" };
    }
    return { kind: "remove" };
  }

  if (input.slots === "present") {
    return { kind: "keep", reason: "leftover-slot" };
  }
  if (input.slots !== "none") {
    return { kind: "keep", reason: "cannot-establish-safety" };
  }
  return { kind: "remove" };
}
