import type { SkillOperationStatus } from "@t3tools/contracts/skillOperations";

import { SKILL_MATERIALIZATION_LIMITS } from "../library/librarySkillMaterializationPlan.ts";
import {
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
  SKILL_TREE_ARCHIVE_MAX_DEPTH,
  SKILL_TREE_ARCHIVE_MAX_ENTRIES,
  SKILL_TREE_ARCHIVE_MAX_FILE_BYTES,
  SKILL_TREE_ARCHIVE_MAX_FILES,
  SKILL_TREE_ARCHIVE_MAX_PATH_BYTES,
  SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES,
  SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES,
} from "./skillTreeArchive.ts";
import type { SkillTreeObservationLimitKind } from "./skillTreeObservation.ts";

const MIB_BYTES = 1024 * 1024;

function formatMiB(bytes: number): string {
  return `${bytes / MIB_BYTES} MiB`;
}

function formatBoundCount(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
}

export type CopyTreeClassification = "unchanged" | "edited" | "replaced" | "absent" | "not-ours";

export type CopyMutationAction = "update-copy" | "remove-copy";

export type CopyTreeClassificationInput =
  | { readonly ownership: "not-ours" }
  | { readonly ownership: "owned"; readonly disk: { readonly kind: "absent" } }
  | {
      readonly ownership: "owned";
      readonly disk: {
        readonly kind: "non-directory" | "wrong-case" | "different-identity";
        readonly hasIdenticalProvenance?: boolean;
      };
    }
  | {
      readonly ownership: "owned";
      readonly disk: {
        readonly kind: "owned-directory";
        readonly rawFingerprintMatchesInstalled: boolean;
      };
    };

export interface CopyMutationAccessInput {
  readonly action: CopyMutationAction;
  readonly classification: CopyTreeClassification;
  readonly overwriteEdited: boolean;
  readonly alreadyCurrentTarget: boolean;
}

export type CopyMutationAccessDecision =
  | {
      readonly kind: "allow";
      readonly classification: "unchanged" | "edited";
      readonly requiresExactPreimageReview: boolean;
    }
  | {
      readonly kind: "unchanged";
      readonly classification: "unchanged";
      readonly reason: "already-current";
      readonly guidance: string;
    }
  | {
      readonly kind: "refuse";
      readonly classification: "edited" | "replaced" | "absent" | "not-ours";
      readonly reason:
        | "changed-copy"
        | "target-conflict"
        | "target-unavailable"
        | "placement-unavailable";
      readonly guidance: string;
    };

export type CopyStepKind =
  | "ensure-git-exclude"
  | "quarantine-copy"
  | "publish-copy"
  | "publish-archive"
  | "discard-quarantine";

export type CopyUndoSourceMode =
  | "install-copy"
  | "update-copy"
  | "remove-copy"
  | "undo-install-copy"
  | "undo-update-copy"
  | "undo-remove-copy";

export type CopyUndoMode = "undo-install-copy" | "undo-update-copy" | "undo-remove-copy";

export type CopyUndoInverseStepKind = "quarantine-copy" | "publish-archive" | "discard-quarantine";

export type CopyUndoStepArchiveFormat = "none" | "tree-archive-v1" | "inline";

export interface CopyUndoSourceStepSnapshot {
  readonly ordinal: number;
  readonly kind: CopyStepKind;
  readonly state: "pending" | "done";
  readonly receiptKind: "git-exclude" | "tree" | "absent" | "other" | null;
  readonly undoFormat: CopyUndoStepArchiveFormat;
}

export interface CopyUndoPlanInput {
  readonly sourceMode: CopyUndoSourceMode;
  readonly status: SkillOperationStatus;
  readonly undoneByOpId: string | null;
  readonly activeInverseChildStatus: "none" | "applied" | "pending" | "repair-required";
  readonly steps: ReadonlyArray<CopyUndoSourceStepSnapshot>;
}

export type CopyUndoRefusalDetail =
  | "already-undone"
  | "active-inverse-child"
  | "status-not-undoable"
  | "exclude-only-partial"
  | "uninvertible-prefix"
  | "invalid-receipts"
  | "missing-source-archive";

export type CopyUndoRunnablePlanDecision =
  | {
      readonly kind: "run-undo";
      readonly undoMode: "undo-install-copy";
      readonly requiresSourceArchive: false;
      readonly sourceArchiveStepOrdinal: null;
      readonly capturesOwnPreimage: true;
      readonly treeSteps: readonly ["quarantine-copy", "discard-quarantine"];
      readonly placementEffect: "delete";
    }
  | {
      readonly kind: "run-undo";
      readonly undoMode: "undo-update-copy";
      readonly requiresSourceArchive: true;
      readonly sourceArchiveStepOrdinal: number;
      readonly capturesOwnPreimage: true;
      readonly treeSteps: readonly ["quarantine-copy", "publish-archive", "discard-quarantine"];
      readonly placementEffect: "update";
    }
  | {
      readonly kind: "run-undo";
      readonly undoMode: "undo-remove-copy";
      readonly requiresSourceArchive: true;
      readonly sourceArchiveStepOrdinal: number;
      readonly capturesOwnPreimage: false;
      readonly treeSteps: readonly ["publish-archive"];
      readonly placementEffect: "insert";
    };

export type CopyUndoPlanDecision =
  | CopyUndoRunnablePlanDecision
  | {
      readonly kind: "refuse";
      readonly reason: "already-undone" | "target-conflict" | "undo-unavailable";
      readonly detail: CopyUndoRefusalDetail;
      readonly guidance: string;
    };

export const COPY_REFUSAL_GUIDANCE = {
  "already-current":
    "This owned skill Copy is already at the requested revision with no local edits.",
  "changed-copy":
    "Local edits were detected in this skill Copy. Review the changed files and confirm again with overwriteEdited enabled to overwrite or remove them.",
  "target-conflict":
    "The directory at this skill leaf was replaced by a different entry and is no longer owned by this placement. The replacement was preserved.",
  "target-unavailable":
    "The owned skill Copy directory is no longer present on disk at the recorded checkout path.",
  "placement-unavailable": "This placement is not an active owned Copy in the verified checkout.",
  "preimage-too-large": `The current skill directory exceeds the ${formatMiB(SKILL_TREE_ARCHIVE_MAX_BYTES)} Undo archive limit and cannot be safely captured before replacement or removal. Move large files out or update the directory manually.`,
  "not-reproducible":
    "The current skill directory contains two entries in the same folder whose names collide after case and Unicode folding. Rename one of the colliding entries before updating or removing.",
  "undo-capacity":
    "The journal Undo storage budget or in-flight capture limit is exhausted. Wait for active operations to settle or clear pending repair debt before retrying.",
  "undo-unavailable": `Saved Undo archive bytes for this operation are missing, invalid, expired, or over the ${formatMiB(SKILL_TREE_ARCHIVE_MAX_BYTES)} Undo limit.`,
  "already-undone": "This operation has already been undone.",
  "active-inverse-child":
    "An Undo for this operation is already running or awaiting explicit repair.",
  "exclude-only-partial":
    "Only permanent Git slot exclude rules were written before the operation stopped; no skill Copy was changed, so there is nothing to undo.",
  "uninvertible-prefix":
    "This operation stopped with an incomplete prefix that must be resolved through explicit repair rather than Undo.",
  "status-not-undoable": "Only applied operations without unresolved repair debt can be undone.",
  "invalid-receipts":
    "The recorded step receipts for this operation are incomplete or inconsistent, so Undo cannot proceed.",
  "missing-source-archive":
    "The recorded operation is missing its saved preimage archive reference, so Undo is unavailable.",
  changed:
    "The checkout, placement, or skill tree changed after Preview. Request a fresh Preview and confirm again.",
  protected:
    "A checkout ancestor or target path overlaps a protected T3 internal directory and cannot be modified.",
} as const;

/** Decision (a): classify a Copy leaf on disk against its stored placement ownership. */
export function classifyCopyTree(input: CopyTreeClassificationInput): CopyTreeClassification {
  if (input.ownership === "not-ours") {
    return "not-ours";
  }
  if (input.disk.kind === "absent") {
    return "absent";
  }
  if (input.disk.kind !== "owned-directory") {
    return "replaced";
  }
  return input.disk.rawFingerprintMatchesInstalled ? "unchanged" : "edited";
}

/** Decision (a): determine whether an Update or Removal may proceed from the tree classification. */
export function decideCopyMutationAccess(
  input: CopyMutationAccessInput,
): CopyMutationAccessDecision {
  if (input.classification === "not-ours") {
    return {
      kind: "refuse",
      classification: "not-ours",
      reason: "placement-unavailable",
      guidance: COPY_REFUSAL_GUIDANCE["placement-unavailable"],
    };
  }
  if (input.classification === "absent") {
    return {
      kind: "refuse",
      classification: "absent",
      reason: "target-unavailable",
      guidance: COPY_REFUSAL_GUIDANCE["target-unavailable"],
    };
  }
  if (input.classification === "replaced") {
    return {
      kind: "refuse",
      classification: "replaced",
      reason: "target-conflict",
      guidance: COPY_REFUSAL_GUIDANCE["target-conflict"],
    };
  }
  if (input.classification === "edited") {
    if (!input.overwriteEdited) {
      return {
        kind: "refuse",
        classification: "edited",
        reason: "changed-copy",
        guidance: COPY_REFUSAL_GUIDANCE["changed-copy"],
      };
    }
    return {
      kind: "allow",
      classification: "edited",
      requiresExactPreimageReview: true,
    };
  }
  if (input.action === "update-copy" && input.alreadyCurrentTarget) {
    return {
      kind: "unchanged",
      classification: "unchanged",
      reason: "already-current",
      guidance: COPY_REFUSAL_GUIDANCE["already-current"],
    };
  }
  return {
    kind: "allow",
    classification: "unchanged",
    requiresExactPreimageReview: false,
  };
}

function hasValidContiguousPrefix(
  steps: ReadonlyArray<CopyUndoSourceStepSnapshot>,
): { readonly ok: true; readonly doneCount: number } | { readonly ok: false } {
  if (steps.length === 0) {
    return { ok: false };
  }
  let doneCount = 0;
  let seenPending = false;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.ordinal !== index) {
      return { ok: false };
    }
    if (step.state === "done") {
      if (seenPending) {
        return { ok: false };
      }
      doneCount += 1;
    } else {
      seenPending = true;
    }
  }
  return { ok: true, doneCount };
}

/** Decision (b): choose inverse effects from a Copy source operation's status and proved prefix. */
export function decideCopyUndoPlan(input: CopyUndoPlanInput): CopyUndoPlanDecision {
  if (input.undoneByOpId !== null || input.activeInverseChildStatus === "applied") {
    return {
      kind: "refuse",
      reason: "already-undone",
      detail: "already-undone",
      guidance: COPY_REFUSAL_GUIDANCE["already-undone"],
    };
  }
  if (
    input.activeInverseChildStatus === "pending" ||
    input.activeInverseChildStatus === "repair-required"
  ) {
    return {
      kind: "refuse",
      reason: "target-conflict",
      detail: "active-inverse-child",
      guidance: COPY_REFUSAL_GUIDANCE["active-inverse-child"],
    };
  }
  if (
    input.status === "pending" ||
    input.status === "conflict" ||
    input.status === "repair-required" ||
    input.status === "retired"
  ) {
    return {
      kind: "refuse",
      reason: "undo-unavailable",
      detail: "status-not-undoable",
      guidance: COPY_REFUSAL_GUIDANCE["status-not-undoable"],
    };
  }

  const prefix = hasValidContiguousPrefix(input.steps);
  if (!prefix.ok) {
    return {
      kind: "refuse",
      reason: "undo-unavailable",
      detail: "uninvertible-prefix",
      guidance: COPY_REFUSAL_GUIDANCE["uninvertible-prefix"],
    };
  }

  if (input.status === "partial") {
    const first = input.steps[0];
    if (
      prefix.doneCount === 1 &&
      first !== undefined &&
      first.kind === "ensure-git-exclude" &&
      first.receiptKind === "git-exclude"
    ) {
      return {
        kind: "refuse",
        reason: "undo-unavailable",
        detail: "exclude-only-partial",
        guidance: COPY_REFUSAL_GUIDANCE["exclude-only-partial"],
      };
    }
    return {
      kind: "refuse",
      reason: "undo-unavailable",
      detail: "uninvertible-prefix",
      guidance: COPY_REFUSAL_GUIDANCE["uninvertible-prefix"],
    };
  }

  // status === "applied": every step in the operation must be marked done.
  if (prefix.doneCount !== input.steps.length) {
    return {
      kind: "refuse",
      reason: "undo-unavailable",
      detail: "invalid-receipts",
      guidance: COPY_REFUSAL_GUIDANCE["invalid-receipts"],
    };
  }

  let tail = input.steps;
  if (tail[0]?.kind === "ensure-git-exclude") {
    if (tail[0].receiptKind !== "git-exclude" || tail[0].undoFormat !== "none") {
      return {
        kind: "refuse",
        reason: "undo-unavailable",
        detail: "invalid-receipts",
        guidance: COPY_REFUSAL_GUIDANCE["invalid-receipts"],
      };
    }
    tail = tail.slice(1);
  }

  if (input.sourceMode === "install-copy" || input.sourceMode === "undo-remove-copy") {
    const expectedPublishKind: CopyStepKind =
      input.sourceMode === "install-copy" ? "publish-copy" : "publish-archive";
    const publishStep = tail[0];
    if (
      tail.length !== 1 ||
      publishStep === undefined ||
      publishStep.kind !== expectedPublishKind ||
      publishStep.receiptKind !== "tree" ||
      publishStep.undoFormat !== "none"
    ) {
      return {
        kind: "refuse",
        reason: "undo-unavailable",
        detail: "invalid-receipts",
        guidance: COPY_REFUSAL_GUIDANCE["invalid-receipts"],
      };
    }
    return {
      kind: "run-undo",
      undoMode: "undo-install-copy",
      requiresSourceArchive: false,
      sourceArchiveStepOrdinal: null,
      capturesOwnPreimage: true,
      treeSteps: ["quarantine-copy", "discard-quarantine"],
      placementEffect: "delete",
    };
  }

  if (input.sourceMode === "update-copy" || input.sourceMode === "undo-update-copy") {
    const expectedPublishKind: CopyStepKind =
      input.sourceMode === "update-copy" ? "publish-copy" : "publish-archive";
    const quarantineStep = tail[0];
    const publishStep = tail[1];
    const discardStep = tail[2];
    if (
      tail.length !== 3 ||
      quarantineStep === undefined ||
      publishStep === undefined ||
      discardStep === undefined ||
      quarantineStep.kind !== "quarantine-copy" ||
      quarantineStep.receiptKind !== "tree" ||
      quarantineStep.undoFormat === "inline" ||
      publishStep.kind !== expectedPublishKind ||
      publishStep.receiptKind !== "tree" ||
      publishStep.undoFormat !== "none" ||
      discardStep.kind !== "discard-quarantine" ||
      discardStep.receiptKind !== "absent" ||
      discardStep.undoFormat !== "none"
    ) {
      return {
        kind: "refuse",
        reason: "undo-unavailable",
        detail: "invalid-receipts",
        guidance: COPY_REFUSAL_GUIDANCE["invalid-receipts"],
      };
    }
    if (quarantineStep.undoFormat !== "tree-archive-v1") {
      return {
        kind: "refuse",
        reason: "undo-unavailable",
        detail: "missing-source-archive",
        guidance: COPY_REFUSAL_GUIDANCE["missing-source-archive"],
      };
    }
    return {
      kind: "run-undo",
      undoMode: "undo-update-copy",
      requiresSourceArchive: true,
      sourceArchiveStepOrdinal: quarantineStep.ordinal,
      capturesOwnPreimage: true,
      treeSteps: ["quarantine-copy", "publish-archive", "discard-quarantine"],
      placementEffect: "update",
    };
  }

  // sourceMode === "remove-copy" || "undo-install-copy"
  const quarantineStep = tail[0];
  const discardStep = tail[1];
  if (
    tail.length !== 2 ||
    quarantineStep === undefined ||
    discardStep === undefined ||
    quarantineStep.kind !== "quarantine-copy" ||
    quarantineStep.receiptKind !== "tree" ||
    quarantineStep.undoFormat === "inline" ||
    discardStep.kind !== "discard-quarantine" ||
    discardStep.receiptKind !== "absent" ||
    discardStep.undoFormat !== "none"
  ) {
    return {
      kind: "refuse",
      reason: "undo-unavailable",
      detail: "invalid-receipts",
      guidance: COPY_REFUSAL_GUIDANCE["invalid-receipts"],
    };
  }
  if (quarantineStep.undoFormat !== "tree-archive-v1") {
    return {
      kind: "refuse",
      reason: "undo-unavailable",
      detail: "missing-source-archive",
      guidance: COPY_REFUSAL_GUIDANCE["missing-source-archive"],
    };
  }
  return {
    kind: "run-undo",
    undoMode: "undo-remove-copy",
    requiresSourceArchive: true,
    sourceArchiveStepOrdinal: quarantineStep.ordinal,
    capturesOwnPreimage: false,
    treeSteps: ["publish-archive"],
    placementEffect: "insert",
  };
}

/** Strict mathematical lower bound on the encoded T3SKARC archive byte size for an observed tree. */
export function minimumCopyArchiveBytes(summary: {
  readonly entryCount: number;
  readonly totalBytes: number;
}): number {
  const nonRootEntries = Math.max(0, summary.entryCount - 1);
  return (
    SKILL_TREE_ARCHIVE_HEADER_BYTES +
    summary.entryCount * SKILL_TREE_ARCHIVE_RECORD_HEADER_BYTES +
    nonRootEntries +
    summary.totalBytes
  );
}

export function isCopySummaryOverArchiveCap(
  summary: { readonly entryCount: number; readonly totalBytes: number },
  maxBytes: number = SKILL_TREE_ARCHIVE_MAX_BYTES,
): boolean {
  return minimumCopyArchiveBytes(summary) > maxBytes;
}

export function copyObservationLimitRefusal(limitKind?: SkillTreeObservationLimitKind): {
  readonly reason: "preimage-too-large" | "limit";
  readonly guidance: string;
} {
  if (limitKind === "file-bytes") {
    return {
      reason: "preimage-too-large",
      guidance: `A file in this skill directory exceeds the ${formatMiB(SKILL_TREE_ARCHIVE_MAX_FILE_BYTES)} per-file limit and cannot be safely captured before replacement or removal. Move large files out or update the directory manually.`,
    };
  }
  if (limitKind === "total-bytes") {
    return {
      reason: "preimage-too-large",
      guidance: `The current skill directory exceeds the ${formatMiB(SKILL_MATERIALIZATION_LIMITS.maxTotalBytes)} tree byte limit (and ${formatMiB(SKILL_TREE_ARCHIVE_MAX_BYTES)} Undo archive limit) and cannot be safely captured before replacement or removal. Move large files out or update the directory manually.`,
    };
  }
  if (limitKind === "file-count") {
    return {
      reason: "limit",
      guidance: `The current skill directory exceeds the ${formatBoundCount(SKILL_TREE_ARCHIVE_MAX_FILES)}-file limit and cannot be safely captured before replacement or removal. Reduce the number of files or update the directory manually.`,
    };
  }
  if (limitKind === "entry-count") {
    return {
      reason: "limit",
      guidance: `The current skill directory exceeds the ${formatBoundCount(SKILL_TREE_ARCHIVE_MAX_ENTRIES)}-entry tree limit and cannot be safely captured before replacement or removal. Reduce the number of entries or update the directory manually.`,
    };
  }
  if (limitKind === "depth") {
    return {
      reason: "limit",
      guidance: `The current skill directory exceeds the ${formatBoundCount(SKILL_TREE_ARCHIVE_MAX_DEPTH)}-level directory depth limit and cannot be safely captured before replacement or removal. Flatten nested folders or update the directory manually.`,
    };
  }
  if (limitKind === "path-length") {
    return {
      reason: "limit",
      guidance: `A member path in this skill directory exceeds the ${formatBoundCount(SKILL_TREE_ARCHIVE_MAX_PATH_BYTES)}-byte full relative path limit (${formatBoundCount(SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES)} bytes per path segment) and cannot be safely captured before replacement or removal. Shorten long paths or update the directory manually.`,
    };
  }
  if (limitKind === "segment-length") {
    return {
      reason: "limit",
      guidance: `A path segment in this skill directory exceeds the ${formatBoundCount(SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES)}-byte segment limit (full relative path limit ${formatBoundCount(SKILL_TREE_ARCHIVE_MAX_PATH_BYTES)} bytes) and cannot be safely captured before replacement or removal. Shorten the long file or folder name or update the directory manually.`,
    };
  }
  return {
    reason: "preimage-too-large",
    guidance: COPY_REFUSAL_GUIDANCE["preimage-too-large"],
  };
}
