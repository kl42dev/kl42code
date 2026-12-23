import type { SkillOperationReason } from "@t3tools/contracts/skillOperations";
import type { SkillsOperationReasonGroup } from "./skillsManagerTypes.ts";

export function cleanDisplayText(text: string, maxChars: number) {
  return Array.from(
    text
      .replace(/[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu, "")
      .replace(/\s+/gu, " ")
      .trim(),
  )
    .slice(0, maxChars)
    .join("");
}

const groups = {
  "invalid-plan": "other",
  "target-conflict": "occupied",
  "undo-capacity": "capacity",
  "undo-unavailable": "undo-unavailable",
  "invalid-transition": "other",
  "request-conflict": "other",
  "storage-error": "storage",
  "team-host": "permission",
  "route-forbidden": "permission",
  "scope-required": "permission",
  "target-unavailable": "unavailable-here",
  scratch: "unavailable-here",
  "wrong-checkout": "unavailable-here",
  "checkout-fallback": "unavailable-here",
  "read-only-task": "unavailable-here",
  "unowned-repository": "needs-owned-git",
  "registered-git-file": "git-tracked",
  "subdirectory-worktree": "other",
  "link-requires-owned-git": "needs-owned-git",
  "alternate-parent": "other",
  "parent-missing": "other",
  "invalid-leaf": "invalid-skill",
  symlink: "other",
  "wrong-type": "other",
  protected: "other",
  changed: "changed",
  unreadable: "other",
  "snapshot-expired": "changed",
  "snapshot-mismatch": "changed",
  "lexical-evidence": "other",
  "missing-evidence": "other",
  "truncated-evidence": "other",
  "unknown-tag": "other",
  "ambiguous-copy": "other",
  "revision-not-found": "revision-unavailable",
  "revision-corrupt": "revision-unavailable",
  "revision-unavailable": "revision-unavailable",
  "component-not-found": "revision-unavailable",
  "not-skill": "invalid-skill",
  "invalid-input": "invalid-skill",
  "invalid-frontmatter": "invalid-skill",
  "unsupported-layout": "invalid-skill",
  "unsafe-path": "invalid-skill",
  limit: "other",
  "library-storage-error": "revision-unavailable",
  "cache-conflict": "revision-unavailable",
  io: "storage",
  "worker-unavailable": "worker",
  "worker-lost": "worker",
  "result-undeliverable": "worker",
  "target-occupied": "occupied",
  "physical-conflict": "occupied",
  "session-capacity": "capacity",
  "total-capacity": "capacity",
  "invalid-evidence": "other",
  expired: "review-expired",
  "generation-ended": "other",
  "preimage-too-large": "undo-unavailable",
  "not-reproducible": "undo-unavailable",
  "already-undone": "already-current",
  "ownership-removed": "undo-unavailable",
  "parent-changed": "changed",
  "alias-tracked-in-git": "git-tracked",
  "directory-not-empty": "other",
  "worktree-setup-unsupported": "unavailable-here",
  "claude-alias-unsupported": "claude-alias",
  "claude-alias-requires-owned-git": "needs-owned-git",
  "core-symlinks-disabled": "unsupported-platform",
  "claude-directory-conflict": "claude-alias",
  "claude-entry-conflict": "claude-alias",
  "claude-foreign-alias": "claude-alias",
  "claude-staged-conflict": "claude-alias",
  "review-invalid": "review-used",
  "review-expired": "review-expired",
  "review-used": "review-used",
  "preview-too-large": "capacity",
  "already-configured": "already-configured",
  "already-current": "already-current",
  "stale-grant": "permission",
  "placement-unavailable": "unavailable-here",
  "unsupported-platform": "unsupported-platform",
  "claude-alias-missing": "claude-alias",
  "claude-symlinks-disabled": "unsupported-platform",
  "git-exclude-unavailable": "git-ignore",
  "git-exclude-busy": "git-ignore",
  "git-exclude-ineffective": "git-ignore",
  "git-slot-busy": "git-ignore",
  "git-index-conflict": "git-ignore",
  "tracked-managed-link": "git-tracked",
  "changed-copy": "edited-copy",
  "repair-required": "repair-required",
  "repair-manual-clear": "repair-required",
  "checkout-gone": "checkout-gone",
  "checkout-unregistered": "checkout-gone",
  restored: "restored",
  resolved: "restored",
  "link-unavailable": "link-unavailable",
  "cursor-invalid": "other",
  busy: "busy",
} satisfies Record<SkillOperationReason, SkillsOperationReasonGroup>;

export const operationReasonGroup = (reason: SkillOperationReason) => groups[reason];

export function correctiveCommand(reason: SkillOperationReason, text?: string) {
  return reason === "tracked-managed-link" &&
    text &&
    /^git rm --cached \.agents\/skills\/[A-Za-z0-9._@+-]+$/u.exec(text)?.[0] === text
    ? text
    : null;
}
