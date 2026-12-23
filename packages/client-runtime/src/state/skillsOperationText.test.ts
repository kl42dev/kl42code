import { SkillOperationReason } from "@t3tools/contracts/skillOperations";
import { expect, it } from "vite-plus/test";
import {
  cleanDisplayText,
  operationReasonGroup,
  correctiveCommand,
} from "./skillsOperationText.ts";

it("strips control characters, collapses whitespace, and bounds display names", () => {
  expect(cleanDisplayText("  A\u0000\u0081\u202e\u2066\u2028\u2029   B C  ", 3)).toBe("A B");
  expect(cleanDisplayText("😀abc", 1)).toBe("😀");
});

it("classifies every wire reason", () => {
  for (const reason of SkillOperationReason.literals) {
    expect(operationReasonGroup(reason)).toMatch(/^[a-z-]+$/u);
  }
  expect(operationReasonGroup("changed-copy")).toBe("edited-copy");
  expect(operationReasonGroup("review-invalid")).toBe("review-used");
});

it("only exposes the exact tracked-link corrective command", () => {
  const command = "git rm --cached .agents/skills/a._@+-9";
  expect(correctiveCommand("tracked-managed-link", command)).toBe(command);
  expect(correctiveCommand("changed", command)).toBeNull();
  for (const suffix of [";", "&", "$", "`", "'", '"', "\n", " ", "/a"]) {
    expect(correctiveCommand("tracked-managed-link", command + suffix)).toBeNull();
  }
});
