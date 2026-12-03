import { assert, describe, it } from "@effect/vitest";

import {
  decideSkillsMaintenanceKeep,
  SKILLS_MAINTENANCE_KEEP_MESSAGES,
  type SkillsMaintenanceCheckoutState,
  type SkillsMaintenanceClaimState,
  type SkillsMaintenanceDecision,
  type SkillsMaintenanceDecisionInput,
  type SkillsMaintenancePermitState,
  type SkillsMaintenanceSlotState,
} from "./skillMaintenanceDecisions.ts";

describe("decideSkillsMaintenanceKeep", () => {
  it("matches every named keep and remove decision row", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: SkillsMaintenanceDecisionInput;
      readonly expected: SkillsMaintenanceDecision;
    }> = [
      {
        name: "permit busy keeps immediately even when checkout and claims were not checked",
        input: {
          permit: "busy",
          checkout: "present",
          claims: "not-checked",
          slots: "not-checked",
        },
        expected: { kind: "keep", reason: "executor-busy" },
      },
      {
        name: "permit busy wins over active claims and leftover slots",
        input: {
          permit: "busy",
          checkout: "present",
          claims: "repair-required",
          slots: "present",
        },
        expected: { kind: "keep", reason: "executor-busy" },
      },
      {
        name: "permit unavailable keeps as cannot-establish-safety",
        input: {
          permit: "unavailable",
          checkout: "present",
          claims: "not-checked",
          slots: "not-checked",
        },
        expected: { kind: "keep", reason: "cannot-establish-safety" },
      },
      {
        name: "pending operation or pending repair child keeps as active-claim",
        input: {
          permit: "obtained",
          checkout: "present",
          claims: "pending",
          slots: "none",
        },
        expected: { kind: "keep", reason: "active-claim" },
      },
      {
        name: "pending claim keeps even when checkout is gone",
        input: {
          permit: "obtained",
          checkout: "gone",
          claims: "pending",
          slots: "not-checked",
        },
        expected: { kind: "keep", reason: "active-claim" },
      },
      {
        name: "repair-required claim keeps as repair-required",
        input: {
          permit: "obtained",
          checkout: "present",
          claims: "repair-required",
          slots: "present",
        },
        expected: { kind: "keep", reason: "repair-required" },
      },
      {
        name: "repair-required claim keeps even when checkout is gone",
        input: {
          permit: "obtained",
          checkout: "gone",
          claims: "repair-required",
          slots: "not-checked",
        },
        expected: { kind: "keep", reason: "repair-required" },
      },
      {
        name: "failed claim read keeps as cannot-establish-safety (R-89)",
        input: {
          permit: "obtained",
          checkout: "present",
          claims: "unobservable",
          slots: "none",
        },
        expected: { kind: "keep", reason: "cannot-establish-safety" },
      },
      {
        name: "unchecked claims after obtaining permit keep as cannot-establish-safety (R-89)",
        input: {
          permit: "obtained",
          checkout: "present",
          claims: "not-checked",
          slots: "none",
        },
        expected: { kind: "keep", reason: "cannot-establish-safety" },
      },
      {
        name: "unobservable checkout keeps as cannot-establish-safety (R-89)",
        input: {
          permit: "obtained",
          checkout: "unobservable",
          claims: "none",
          slots: "not-checked",
        },
        expected: { kind: "keep", reason: "cannot-establish-safety" },
      },
      {
        name: "present checkout with leftover slot and no claim keeps as leftover-slot",
        input: {
          permit: "obtained",
          checkout: "present",
          claims: "none",
          slots: "present",
        },
        expected: { kind: "keep", reason: "leftover-slot" },
      },
      {
        name: "present checkout with failed slot observation keeps as cannot-establish-safety (R-89)",
        input: {
          permit: "obtained",
          checkout: "present",
          claims: "none",
          slots: "unobservable",
        },
        expected: { kind: "keep", reason: "cannot-establish-safety" },
      },
      {
        name: "present checkout with unchecked slots keeps as cannot-establish-safety (R-89)",
        input: {
          permit: "obtained",
          checkout: "present",
          claims: "none",
          slots: "not-checked",
        },
        expected: { kind: "keep", reason: "cannot-establish-safety" },
      },
      {
        name: "present checkout with permit, no claims, and no slots removes",
        input: {
          permit: "obtained",
          checkout: "present",
          claims: "none",
          slots: "none",
        },
        expected: { kind: "remove" },
      },
      {
        name: "gone checkout with permit, no claims, and not-checked slots removes",
        input: {
          permit: "obtained",
          checkout: "gone",
          claims: "none",
          slots: "not-checked",
        },
        expected: { kind: "remove" },
      },
      {
        name: "gone checkout with permit, no claims, and none slots removes",
        input: {
          permit: "obtained",
          checkout: "gone",
          claims: "none",
          slots: "none",
        },
        expected: { kind: "remove" },
      },
      {
        name: "gone checkout with unobservable slots keeps as cannot-establish-safety",
        input: {
          permit: "obtained",
          checkout: "gone",
          claims: "none",
          slots: "unobservable",
        },
        expected: { kind: "keep", reason: "cannot-establish-safety" },
      },
      {
        name: "gone checkout with present slots keeps as leftover-slot",
        input: {
          permit: "obtained",
          checkout: "gone",
          claims: "none",
          slots: "present",
        },
        expected: { kind: "keep", reason: "leftover-slot" },
      },
    ];

    for (const row of cases) {
      assert.deepStrictEqual(decideSkillsMaintenanceKeep(row.input), row.expected, row.name);
    }
  });

  it("removes only on positively safe combinations across the entire Cartesian state space (180 states)", () => {
    const permits: ReadonlyArray<SkillsMaintenancePermitState> = [
      "obtained",
      "busy",
      "unavailable",
    ];
    const checkouts: ReadonlyArray<SkillsMaintenanceCheckoutState> = [
      "present",
      "gone",
      "unobservable",
    ];
    const claimsList: ReadonlyArray<SkillsMaintenanceClaimState> = [
      "none",
      "pending",
      "repair-required",
      "unobservable",
      "not-checked",
    ];
    const slotsList: ReadonlyArray<SkillsMaintenanceSlotState> = [
      "none",
      "present",
      "unobservable",
      "not-checked",
    ];

    let total = 0;
    let removeCount = 0;
    for (const permit of permits) {
      for (const checkout of checkouts) {
        for (const claims of claimsList) {
          for (const slots of slotsList) {
            total += 1;
            const decision = decideSkillsMaintenanceKeep({ permit, checkout, claims, slots });
            const shouldRemove =
              permit === "obtained" &&
              claims === "none" &&
              ((checkout === "present" && slots === "none") ||
                (checkout === "gone" && (slots === "none" || slots === "not-checked")));
            if (shouldRemove) {
              removeCount += 1;
              assert.deepStrictEqual(
                decision,
                { kind: "remove" },
                `expected remove for ${JSON.stringify({ permit, checkout, claims, slots })}`,
              );
            } else {
              assert.strictEqual(
                decision.kind,
                "keep",
                `expected keep for ${JSON.stringify({ permit, checkout, claims, slots })}`,
              );
              if (decision.kind === "keep") {
                assert.isAbove(
                  SKILLS_MAINTENANCE_KEEP_MESSAGES[decision.reason].length,
                  0,
                  `missing message for ${decision.reason}`,
                );
              }
            }
          }
        }
      }
    }
    assert.strictEqual(total, 180);
    assert.strictEqual(removeCount, 3);
  });
});
