import type { SkillOperationStatus } from "@t3tools/contracts/skillOperations";

import type { SkillRepairFinishDisposition } from "./SkillOperationJournal.ts";
import type { CopyStepKind, CopyUndoSourceMode } from "./skillCopyDecisions.ts";

export type CopyRepairDispositionKind = "restore" | "restore-saved" | "acknowledge";

export type CopyRepairEffectKind =
  | "ensure-git-exclude"
  | "restore-quarantine"
  | "publish-saved-archive"
  | "record-repair-ack";

export type CopyRepairPlacementEffect =
  | "reconcile-before-placement"
  | "reconcile-published-placement"
  | "insert-restore-placement"
  | "delete-before-placement"
  | "none";

export type CopyRepairObservedLeaf =
  | "absent"
  | "reviewed-before-tree"
  | "edited-owned-before-tree"
  | "published-marked-tree"
  | "other-tree"
  | "non-directory"
  | "wrong-case";

export type CopyRepairQuarantineSlotState = "absent" | "intact" | "partial" | "foreign";

export type CopyRepairAuxiliarySlotState = "absent" | "present";

export interface CopyRepairObservedSlots {
  readonly quarantine: CopyRepairQuarantineSlotState;
  readonly stage: CopyRepairAuxiliarySlotState;
  readonly swap: CopyRepairAuxiliarySlotState;
  readonly priorRepairSlotsPresent: boolean;
}

export type CopyRepairCheckoutUnavailableReason =
  | "target-unavailable"
  | "wrong-checkout"
  | "checkout-fallback"
  | "protected"
  | "unreadable"
  | "symlink"
  | "wrong-type"
  | "parent-missing"
  | "changed"
  | "alternate-parent"
  | "unowned-repository"
  | "read-only-task"
  | "scratch"
  | "registered-git-file"
  | "subdirectory-worktree";

export type CopyRepairCheckoutState =
  | {
      readonly kind: "present";
      readonly leaf: CopyRepairObservedLeaf;
      readonly slots: CopyRepairObservedSlots;
    }
  | { readonly kind: "verified-gone" }
  | {
      readonly kind: "present-unregistered";
      readonly remainingSlotPaths?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "unavailable";
      readonly reason: CopyRepairCheckoutUnavailableReason;
    };

export type CopyRepairSavedArchiveState =
  | "not-applicable"
  | "verified"
  | "missing"
  | "unverifiable";

export type CopyRepairPlacementState =
  | "matches-before"
  | "absent"
  | "drifted"
  | "vacant"
  | "occupied-row";

export type CopyRepairActiveChildState =
  | { readonly kind: "none" }
  | { readonly kind: "pending"; readonly opId: string }
  | { readonly kind: "repair-required"; readonly opId: string };

export interface CopyRepairSourceStepSnapshot {
  readonly ordinal: number;
  readonly kind: CopyStepKind;
  readonly state: "pending" | "done";
  readonly receiptKind: "git-exclude" | "tree" | "absent" | "other" | null;
}

export interface CopyRepairDecisionInput {
  readonly originalMode: CopyUndoSourceMode;
  readonly originalStatus: SkillOperationStatus;
  readonly originalRepairsOpId: string | null;
  readonly steps: ReadonlyArray<CopyRepairSourceStepSnapshot>;
  readonly activeRepairChild: CopyRepairActiveChildState;
  readonly needsOwnedGitExclude: boolean;
  readonly placement: CopyRepairPlacementState;
  readonly checkout: CopyRepairCheckoutState;
  readonly savedArchive: CopyRepairSavedArchiveState;
}

export type CopyRepairRefusalReason =
  | "invalid-transition"
  | "target-conflict"
  | "target-occupied"
  | "placement-unavailable"
  | "undo-unavailable"
  | "repair-manual-clear"
  | "checkout-gone"
  | "checkout-unregistered"
  | CopyRepairCheckoutUnavailableReason;

export type CopyRepairRefusalDetail =
  | "status-not-repair-required"
  | "recursive-repair-parent"
  | "invalid-step-prefix"
  | "invalid-state-combination"
  | "active-repair-pending"
  | "prior-repair-single-ack-only"
  | "placement-absent"
  | "placement-drifted"
  | "placement-occupied"
  | "checkout-unavailable"
  | "checkout-gone"
  | "checkout-unregistered"
  | "slots-remaining"
  | "partial-quarantine-remaining"
  | "intact-quarantine-remaining"
  | "leaf-occupied"
  | "archive-unavailable"
  | "no-saved-archive"
  | "no-intact-quarantine";

export interface CopyRepairRefusal {
  readonly reason: CopyRepairRefusalReason;
  readonly detail: CopyRepairRefusalDetail;
  readonly guidance: string;
}

export interface CopyRepairDisclosures {
  readonly checkoutGone: boolean;
  readonly checkoutUnregistered: boolean;
  readonly releasesOwnership: boolean;
  readonly dropsSavedUndo: boolean;
  readonly unpinsSourceUndo: boolean;
  readonly preservesNewerOwnedEdits: boolean;
  readonly unadoptedLeafPreserved: boolean;
  readonly reconciledLeafState:
    | "absent"
    | "before-tree"
    | "edited-before-tree"
    | "published-tree"
    | "unadopted-occupant"
    | "checkout-gone"
    | "checkout-unregistered";
  readonly reviewSummary?: string;
}

export interface CopyRepairDispositionPlan {
  readonly disposition: CopyRepairDispositionKind;
  readonly finishDisposition: SkillRepairFinishDisposition;
  readonly effects: ReadonlyArray<CopyRepairEffectKind>;
  readonly placementEffect: CopyRepairPlacementEffect;
  readonly priorRepairId: string | null;
  readonly requiresSavedArchive: boolean;
  readonly preservesPartialQuarantineSlot: boolean;
  readonly manualClearNotice?: {
    readonly reason: "repair-manual-clear";
    readonly guidance: string;
  };
  readonly disclosures: CopyRepairDisclosures;
}

export type CopyRepairUnavailableMap = Readonly<
  Partial<Record<CopyRepairDispositionKind, CopyRepairRefusal>>
>;

export type CopyRepairDecision =
  | {
      readonly kind: "offer";
      readonly offered: ReadonlyArray<CopyRepairDispositionPlan>;
      readonly unavailable: CopyRepairUnavailableMap;
    }
  | ({
      readonly kind: "refuse";
      readonly unavailable: CopyRepairUnavailableMap;
    } & CopyRepairRefusal);

export interface CopyRepairVerifiedArchiveIdentity {
  readonly ownerOpId: string;
  readonly stepOrdinal: number;
  readonly sha256: string;
  readonly byteLength: number;
  readonly expectedDescriptorDigest: string;
}

export interface CopyRepairDecisionSnapshot {
  readonly input: CopyRepairDecisionInput;
  readonly verifiedArchive: CopyRepairVerifiedArchiveIdentity | null;
  readonly offeredDispositions: ReadonlyArray<CopyRepairDispositionKind>;
  readonly selected: CopyRepairDispositionPlan;
}

const COPY_REPAIR_CHECKOUT_GONE_DISCLOSURE =
  "Nothing exists at the recorded checkout location: the checkout was deleted or moved. If it was moved, its contents are untouched, T3 no longer manages the skill there, ownership is released, and the saved Undo copy is deleted.";

const CHECKOUT_CLEANUP_CONSEQUENCE =
  "After this acknowledgement, T3 no longer protects this checkout: if a .t3-skill-* folder is moved back into it later, storage cleanup may delete that folder together with the worktree that contains it, so keep anything you want from it somewhere else first.";
const COPY_REPAIR_CHECKOUT_UNREGISTERED_DISCLOSURE = `The checkout folder is still there. T3 no longer manages this checkout and cannot restore into it; none of this operation's .t3-skill-* slots remain, ownership is released, and the saved Undo copy is deleted. Anything left in the skill folder stays as it is and is yours to keep or delete. ${CHECKOUT_CLEANUP_CONSEQUENCE}`;
export const COPY_REPAIR_UNREGISTERED_SLOT_GUIDANCE = `Temporary operation slots remain in the unregistered checkout. Move or delete them manually, then re-run Preview to acknowledge the repair. ${CHECKOUT_CLEANUP_CONSEQUENCE}`;

export const COPY_REPAIR_REFUSAL_GUIDANCE: Readonly<Record<CopyRepairRefusalReason, string>> = {
  "invalid-transition":
    "This operation is not eligible for Copy repair in its current recorded state. Inspect the journal for an operation in repair-required status (targeting the original parent operation, not a repair child) and re-run Preview.",
  "target-conflict":
    "Another active repair or placement change conflicts with this operation. Wait for or resolve the conflicting operation or placement change, then re-run Preview to reach a present, checkout-gone, or checkout-unregistered row.",
  "target-occupied":
    "The original skill leaf is currently occupied on disk and was preserved. Move or remove the existing leaf and re-run Preview to reach the restore or restore-saved row; or move any remaining slots aside to reach the occupied-leaf acknowledgement row.",
  "placement-unavailable":
    "The recorded skill Copy placement row for this operation is no longer present in the placement store. Restore the missing placement record or inspect journal state before retrying Preview to reach a present or checkout-gone row.",
  "undo-unavailable":
    "The saved Undo archive required for restore-saved is missing, expired, corrupt, or failed independent verification. Clear any remaining slots and use the offered acknowledge disposition in the cleared-slots absent-leaf row.",
  "repair-manual-clear":
    "Temporary operation slot directories (.t3-skill-*) still remain in the checkout. Move the remaining slot aside in the checkout and re-run Preview to reach the intact-quarantine restore row, the partial-quarantine restore-saved row, or the cleared-slots rows (restore-saved or acknowledge).",
  "checkout-gone":
    "Nothing exists at the recorded checkout location: the checkout was deleted or moved. Filesystem restore is unavailable; acknowledge the repair (checkout-gone row) so ownership is released and the saved Undo copy is deleted. If it was moved, its contents are untouched and T3 no longer manages the skill there.",
  "checkout-unregistered": `The checkout folder is still there, but T3 no longer manages this checkout, so it cannot restore into it. Clear any remaining .t3-skill-* slot for this operation and acknowledge the repair (checkout-unregistered row) to release ownership and delete the saved Undo copy; anything else in the skill folder stays as it is and is yours to keep or delete. ${CHECKOUT_CLEANUP_CONSEQUENCE}`,
  "target-unavailable":
    "The recorded checkout volume or project registration could not be verified (such as a detached volume or a repointed project whose old directory is gone). Remount the volume or restore the project registration and re-run Preview to reach a present, checkout-gone, or checkout-unregistered row.",
  "wrong-checkout":
    "The recorded thread or worktree no longer resolves to the checkout this operation targeted. Restore the thread binding and re-run Preview to reach the present rows, or re-run Preview if the folder is still on disk to reach the checkout-unregistered row.",
  "checkout-fallback":
    "The recorded worktree is missing and T3 did not fall back to the registered checkout because absence could not be verified safely. Make the containing directory readable on the original device and re-run Preview to reach the checkout-gone row.",
  protected:
    "A checkout ancestor or target path overlaps a protected T3 internal directory and cannot be modified. Remove the overlap with T3's internal directories and re-run Preview to reach a present or checkout-gone row.",
  unreadable:
    "The recorded checkout location or containing directory could not be read due to permissions or I/O errors, so neither presence nor absence could be established. Restore read and traverse permissions and re-run Preview to reach a present, checkout-gone, or checkout-unregistered row.",
  symlink:
    "A symlink appeared along the recorded checkout path and cannot be followed safely. Remove or replace the unexpected symlink and re-run Preview to reach a present, checkout-gone, or checkout-unregistered row.",
  "wrong-type":
    "An unexpected non-directory entry occupies part of the recorded checkout boundary. Move or remove that entry and re-run Preview to reach a present or checkout-gone row.",
  "parent-missing":
    "The neutral .agents/skills parent directory is missing inside the still-present checkout. Recreate .agents/skills (or remove or unregister the checkout) and re-run Preview to reach the cleared-slots absent-leaf row, checkout-gone row, or checkout-unregistered row.",
  changed:
    "The recorded checkout boundary, ancestor, or directory identity changed or was replaced by a different inode. Restore the original directory or remove the replacement entry and re-run Preview to reach a present, checkout-gone, or checkout-unregistered row.",
  "alternate-parent":
    "The neutral .agents/skills parent resolved outside the expected checkout path. Restore .agents/skills as a real directory inside the checkout and re-run Preview to reach the present checkout rows.",
  "unowned-repository":
    "An unowned nested Git repository was detected in the checkout path. Remove or move the nested .git entry and re-run Preview to reach the present checkout rows.",
  "read-only-task":
    "This task folder is outside the registered project root and is read-only. Re-point the task or project registration to the original root and re-run Preview to reach the present checkout rows or checkout-unregistered row.",
  scratch:
    "Scratch folders are not eligible for owned skill mutations. Move the project registration outside the scratch directory and re-run Preview to reach the present checkout rows or checkout-unregistered row.",
  "registered-git-file":
    "The registered project root uses a .git file rather than an owned repository directory. Restore the original .git directory or unregister the project and re-run Preview to reach the present checkout rows or checkout-unregistered row.",
  "subdirectory-worktree":
    "A linked worktree located inside a subdirectory cannot be mutated safely. Restore the original worktree layout or unregister it and re-run Preview to reach the present checkout rows or checkout-unregistered row.",
};

const ROW2_INTACT_QUARANTINE_GUIDANCE =
  "An earlier repair child already failed while the intact quarantine tree is still in its slot. Move the intact quarantine back to the original skill leaf (and move any other temporary .t3-skill-* slots aside) to reach the reviewed-before-tree row, where acknowledge reconciles placement and keeps ownership; or move the remaining slots aside to reach the absent-leaf (or current-leaf) acknowledgement row, which releases ownership and drops the saved Undo copy.";

const ROW2_INTACT_NO_SECOND_REPAIR_GUIDANCE =
  "A second filesystem repair cannot be started after a failed repair child while the intact quarantine tree is still in its slot. Move the intact quarantine back to the original skill leaf (and clear any other .t3-skill-* slots) to reach the reviewed-before-tree row, where acknowledge keeps ownership; or move the remaining slots aside to reach the absent-leaf (or current-leaf) acknowledgement row.";

const ROW2_SLOTS_GUIDANCE =
  "An earlier repair child already failed and temporary .t3-skill-* slot directories still remain in the checkout. Move every remaining .t3-skill-* slot aside and re-run Preview to reach the single-acknowledgement row (absent, reviewed-before-tree, edited-owned-before-tree, published-marked-tree, or unadopted-occupant).";

const ROW2_NO_SECOND_REPAIR_SLOTS_GUIDANCE =
  "A second filesystem repair cannot be started after a failed repair child. Move every remaining .t3-skill-* slot aside and re-run Preview to reach the single-acknowledgement row.";

const PRIOR_REPAIR_CLEARED_NO_SECOND_REPAIR_GUIDANCE =
  "A second filesystem repair cannot be started after a failed repair child. Use the offered acknowledge disposition in the current single-acknowledgement row (absent, reviewed-before-tree, edited-owned-before-tree, published-marked-tree, or unadopted-occupant).";

const INTACT_QUARANTINE_ABSENT_LEAF_GUIDANCE =
  "An intact quarantine tree is still in its slot while the original skill leaf is absent. Use the offered restore disposition (intact-quarantine row) to put it back with ownership intact, or move the quarantine slot aside and re-run Preview to reach the cleared-slots absent-leaf row (restore-saved or acknowledge).";

const INTACT_QUARANTINE_OCCUPIED_LEAF_GUIDANCE =
  "An intact quarantine tree remains in its slot while the skill leaf is occupied. Move or remove the leaf occupant and re-run Preview to reach the intact-quarantine restore row; or move the quarantine slot aside to reach the cleared-slots occupied-leaf acknowledgement row.";

const PARTIAL_QUARANTINE_RESTORE_SAVED_GUIDANCE =
  "A partially discarded quarantine slot remains in the checkout and will not be restored or deleted by T3. Use the offered restore-saved disposition (partial-quarantine row), or move the partial quarantine slot aside and re-run Preview to reach the cleared-slots rows (restore-saved or acknowledge).";

const PARTIAL_QUARANTINE_MANUAL_NOTICE_GUIDANCE =
  "A partially discarded quarantine slot remains in the checkout and is preserved by restore-saved. Move or delete that leftover .t3-skill-quarantine-* slot manually after restore-saved completes.";

const PARTIAL_QUARANTINE_OCCUPIED_LEAF_GUIDANCE =
  "A partially discarded quarantine slot remains while the skill leaf is occupied. Move the partial quarantine slot aside and re-run Preview to reach the cleared-slots occupied-leaf acknowledgement row; or move the leaf occupant aside to reach the partial-quarantine restore-saved row (when a verified archive exists).";

const PARTIAL_QUARANTINE_NO_ARCHIVE_GUIDANCE =
  "A partially discarded quarantine slot remains and no verified saved archive is available. Move the partial quarantine slot aside in the checkout and re-run Preview to reach the cleared-slots absent-leaf acknowledgement row.";

const NO_INTACT_QUARANTINE_ABSENT_WITH_ARCHIVE_GUIDANCE =
  "No intact quarantine slot exists to restore. Use the offered restore-saved or acknowledge disposition in the cleared-slots absent-leaf row.";

const NO_INTACT_QUARANTINE_ABSENT_ACK_ONLY_GUIDANCE =
  "No intact quarantine slot exists to restore. Use the offered acknowledge disposition in the cleared-slots absent-leaf row.";

const NO_INTACT_QUARANTINE_OCCUPIED_GUIDANCE =
  "No intact quarantine slot exists to restore. Use the offered acknowledge disposition in the current occupied-leaf row, or move the leaf aside and re-run Preview to reach the cleared-slots absent-leaf row.";

const NO_SAVED_ARCHIVE_INSTALL_GUIDANCE =
  "This install-copy operation has no saved Undo archive. Use the offered acknowledge disposition in the cleared-slots absent-leaf row.";

const OCCUPIED_LEAF_ACK_ROW_GUIDANCE =
  "The original skill leaf is currently occupied on disk and was preserved. Use the offered acknowledge disposition in the current occupied-leaf row (reviewed-before-tree, edited-owned-before-tree, published-marked-tree, or unadopted-occupant), or move or remove the leaf and re-run Preview to reach the cleared-slots absent-leaf row (restore-saved or acknowledge).";

function makeRefusal(
  reason: CopyRepairRefusalReason,
  detail: CopyRepairRefusalDetail,
  guidance = COPY_REPAIR_REFUSAL_GUIDANCE[reason],
): CopyRepairRefusal {
  return { reason, detail, guidance };
}

function isRowBearingMode(mode: CopyUndoSourceMode): boolean {
  return (
    mode === "update-copy" ||
    mode === "remove-copy" ||
    mode === "undo-install-copy" ||
    mode === "undo-update-copy"
  );
}

function hasValidContiguousPrefix(steps: ReadonlyArray<CopyRepairSourceStepSnapshot>): boolean {
  if (steps.length === 0) {
    return false;
  }
  let seenPending = false;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (step.ordinal !== index) {
      return false;
    }
    if (step.state === "done") {
      if (seenPending) {
        return false;
      }
    } else {
      seenPending = true;
    }
  }
  return true;
}

function hasDurablyMarkedPublishStep(
  mode: CopyUndoSourceMode,
  steps: ReadonlyArray<CopyRepairSourceStepSnapshot>,
): boolean {
  if (mode !== "update-copy" && mode !== "undo-update-copy") {
    return false;
  }
  const expectedKind: CopyStepKind = mode === "update-copy" ? "publish-copy" : "publish-archive";
  return steps.some(
    (step) => step.kind === expectedKind && step.state === "done" && step.receiptKind === "tree",
  );
}

function hasOwnSavedUndoData(
  mode: CopyUndoSourceMode,
  savedArchive: CopyRepairSavedArchiveState,
): boolean {
  if (mode === "install-copy" || mode === "undo-remove-copy") {
    return false;
  }
  return savedArchive !== "not-applicable";
}

function buildPresentAcknowledgePlan(input: {
  readonly originalMode: CopyUndoSourceMode;
  readonly hasBeforePlacement: boolean;
  readonly hasMarkedPublish: boolean;
  readonly savedArchive: CopyRepairSavedArchiveState;
  readonly leaf: CopyRepairObservedLeaf;
  readonly priorRepairId: string | null;
}): CopyRepairDispositionPlan {
  const effectiveLeaf: CopyRepairObservedLeaf =
    input.leaf === "published-marked-tree" && !input.hasMarkedPublish ? "other-tree" : input.leaf;
  const dropsSavedUndo = hasOwnSavedUndoData(input.originalMode, input.savedArchive);
  const unpinsSourceUndo = input.originalMode === "undo-remove-copy";

  if (effectiveLeaf === "absent") {
    return {
      disposition: "acknowledge",
      finishDisposition: "resolved",
      effects: ["record-repair-ack"],
      placementEffect: input.hasBeforePlacement ? "delete-before-placement" : "none",
      priorRepairId: input.priorRepairId,
      requiresSavedArchive: false,
      preservesPartialQuarantineSlot: false,
      disclosures: {
        checkoutGone: false,
        checkoutUnregistered: false,
        releasesOwnership: input.hasBeforePlacement,
        dropsSavedUndo,
        unpinsSourceUndo,
        preservesNewerOwnedEdits: false,
        unadoptedLeafPreserved: false,
        reconciledLeafState: "absent",
      },
    };
  }

  if (effectiveLeaf === "reviewed-before-tree" || effectiveLeaf === "edited-owned-before-tree") {
    const preservesNewerOwnedEdits = effectiveLeaf === "edited-owned-before-tree";
    return {
      disposition: "acknowledge",
      finishDisposition: "resolved",
      effects: ["record-repair-ack"],
      placementEffect: "reconcile-before-placement",
      priorRepairId: input.priorRepairId,
      requiresSavedArchive: false,
      preservesPartialQuarantineSlot: false,
      disclosures: {
        checkoutGone: false,
        checkoutUnregistered: false,
        releasesOwnership: false,
        dropsSavedUndo,
        unpinsSourceUndo,
        preservesNewerOwnedEdits,
        unadoptedLeafPreserved: false,
        reconciledLeafState: preservesNewerOwnedEdits ? "edited-before-tree" : "before-tree",
      },
    };
  }

  if (effectiveLeaf === "published-marked-tree") {
    return {
      disposition: "acknowledge",
      finishDisposition: "resolved",
      effects: ["record-repair-ack"],
      placementEffect: "reconcile-published-placement",
      priorRepairId: input.priorRepairId,
      requiresSavedArchive: false,
      preservesPartialQuarantineSlot: false,
      disclosures: {
        checkoutGone: false,
        checkoutUnregistered: false,
        releasesOwnership: false,
        dropsSavedUndo,
        unpinsSourceUndo,
        preservesNewerOwnedEdits: false,
        unadoptedLeafPreserved: false,
        reconciledLeafState: "published-tree",
      },
    };
  }

  // "other-tree" | "non-directory" | "wrong-case": preserve occupant unadopted and release stale row if any.
  return {
    disposition: "acknowledge",
    finishDisposition: "resolved",
    effects: ["record-repair-ack"],
    placementEffect: input.hasBeforePlacement ? "delete-before-placement" : "none",
    priorRepairId: input.priorRepairId,
    requiresSavedArchive: false,
    preservesPartialQuarantineSlot: false,
    disclosures: {
      checkoutGone: false,
      checkoutUnregistered: false,
      releasesOwnership: input.hasBeforePlacement,
      dropsSavedUndo,
      unpinsSourceUndo,
      preservesNewerOwnedEdits: false,
      unadoptedLeafPreserved: true,
      reconciledLeafState: "unadopted-occupant",
    },
  };
}

function buildRestoreSavedPlan(input: {
  readonly originalMode: CopyUndoSourceMode;
  readonly hasBeforePlacement: boolean;
  readonly needsOwnedGitExclude: boolean;
  readonly preservesPartialQuarantineSlot: boolean;
}): CopyRepairDispositionPlan {
  const effects: ReadonlyArray<CopyRepairEffectKind> = input.needsOwnedGitExclude
    ? ["ensure-git-exclude", "publish-saved-archive"]
    : ["publish-saved-archive"];
  return {
    disposition: "restore-saved",
    finishDisposition: "restored",
    effects,
    placementEffect: input.hasBeforePlacement
      ? "reconcile-before-placement"
      : "insert-restore-placement",
    priorRepairId: null,
    requiresSavedArchive: true,
    preservesPartialQuarantineSlot: input.preservesPartialQuarantineSlot,
    ...(input.preservesPartialQuarantineSlot
      ? {
          manualClearNotice: {
            reason: "repair-manual-clear" as const,
            guidance: PARTIAL_QUARANTINE_MANUAL_NOTICE_GUIDANCE,
          },
        }
      : {}),
    disclosures: {
      checkoutGone: false,
      checkoutUnregistered: false,
      releasesOwnership: false,
      dropsSavedUndo: false,
      unpinsSourceUndo: input.originalMode === "undo-remove-copy",
      preservesNewerOwnedEdits: false,
      unadoptedLeafPreserved: false,
      reconciledLeafState: "before-tree",
    },
  };
}

/** Pure Copy repair decision: maps recorded state + fresh checkout observation to offered dispositions or typed refusal. */
export function decideCopyRepair(input: CopyRepairDecisionInput): CopyRepairDecision {
  if (input.originalStatus !== "repair-required") {
    return {
      kind: "refuse",
      ...makeRefusal(
        "invalid-transition",
        "status-not-repair-required",
        "This operation is not in repair-required status. Inspect the journal for an operation in repair-required status before requesting a repair preview.",
      ),
      unavailable: {},
    };
  }
  if (input.originalRepairsOpId !== null) {
    return {
      kind: "refuse",
      ...makeRefusal(
        "invalid-transition",
        "recursive-repair-parent",
        "Repair cannot target a repair child directly. Request a repair preview for its original parent operation to reach the single-acknowledgement rows (or row 2 if slots remain).",
      ),
      unavailable: {},
    };
  }
  if (!hasValidContiguousPrefix(input.steps)) {
    return {
      kind: "refuse",
      ...makeRefusal("invalid-transition", "invalid-step-prefix"),
      unavailable: {},
    };
  }
  if (input.activeRepairChild.kind === "pending") {
    return {
      kind: "refuse",
      ...makeRefusal(
        "target-conflict",
        "active-repair-pending",
        "Another repair child is currently pending for this operation. Wait for the pending repair to settle (or run startup recovery) and re-run Preview to reach either a retired parent or the single-acknowledgement rows.",
      ),
      unavailable: {},
    };
  }

  const hasBeforePlacement = isRowBearingMode(input.originalMode);
  if (hasBeforePlacement) {
    if (input.placement === "absent") {
      return {
        kind: "refuse",
        ...makeRefusal("placement-unavailable", "placement-absent"),
        unavailable: {},
      };
    }
    if (input.placement === "drifted") {
      return {
        kind: "refuse",
        ...makeRefusal(
          "target-conflict",
          "placement-drifted",
          "The recorded Copy placement row changed since the failed operation. Reconcile or inspect the conflicting placement change and re-run Preview to reach a present or checkout-gone row.",
        ),
        unavailable: {},
      };
    }
    if (input.placement !== "matches-before") {
      return {
        kind: "refuse",
        ...makeRefusal("invalid-transition", "invalid-state-combination"),
        unavailable: {},
      };
    }
  } else {
    if (input.placement === "occupied-row") {
      return {
        kind: "refuse",
        ...makeRefusal(
          "target-conflict",
          "placement-occupied",
          "Another Copy placement row now occupies this skill slot. Remove or resolve the occupying placement row and re-run Preview to reach the vacant-slot repair rows.",
        ),
        unavailable: {},
      };
    }
    if (input.placement !== "vacant") {
      return {
        kind: "refuse",
        ...makeRefusal("invalid-transition", "invalid-state-combination"),
        unavailable: {},
      };
    }
  }

  if (input.checkout.kind === "unavailable") {
    return {
      kind: "refuse",
      ...makeRefusal(input.checkout.reason, "checkout-unavailable"),
      unavailable: {},
    };
  }

  const priorRepairId =
    input.activeRepairChild.kind === "repair-required" ? input.activeRepairChild.opId : null;

  if (input.checkout.kind === "verified-gone") {
    const goneRefusal = makeRefusal("checkout-gone", "checkout-gone");
    const ackPlan: CopyRepairDispositionPlan = {
      disposition: "acknowledge",
      finishDisposition: "checkout-gone",
      effects: ["record-repair-ack"],
      placementEffect: hasBeforePlacement ? "delete-before-placement" : "none",
      priorRepairId,
      requiresSavedArchive: false,
      preservesPartialQuarantineSlot: false,
      disclosures: {
        checkoutGone: true,
        checkoutUnregistered: false,
        releasesOwnership: hasBeforePlacement,
        dropsSavedUndo: hasOwnSavedUndoData(input.originalMode, input.savedArchive),
        unpinsSourceUndo: input.originalMode === "undo-remove-copy",
        preservesNewerOwnedEdits: false,
        unadoptedLeafPreserved: false,
        reconciledLeafState: "checkout-gone",
        reviewSummary: COPY_REPAIR_CHECKOUT_GONE_DISCLOSURE,
      },
    };
    return {
      kind: "offer",
      offered: [ackPlan],
      unavailable: {
        restore: goneRefusal,
        "restore-saved": goneRefusal,
      },
    };
  }

  if (input.checkout.kind === "present-unregistered") {
    const unregRefusal = makeRefusal("checkout-unregistered", "checkout-unregistered");
    const remainingSlots = input.checkout.remainingSlotPaths ?? [];
    if (remainingSlots.length > 0) {
      const slotRefusal: CopyRepairRefusal = {
        reason: "repair-manual-clear",
        detail: "slots-remaining",
        guidance: `Temporary operation slot ${remainingSlots.join(", ")} still remains in the unregistered checkout. Move or delete ${remainingSlots.length === 1 ? "that folder" : "those folders"} manually, then re-run Preview to reach the checkout-unregistered row.`,
      };
      return {
        kind: "refuse",
        ...slotRefusal,
        unavailable: {
          restore: unregRefusal,
          "restore-saved": unregRefusal,
          acknowledge: slotRefusal,
        },
      };
    }
    const ackPlan: CopyRepairDispositionPlan = {
      disposition: "acknowledge",
      finishDisposition: "checkout-unregistered",
      effects: ["record-repair-ack"],
      placementEffect: hasBeforePlacement ? "delete-before-placement" : "none",
      priorRepairId,
      requiresSavedArchive: false,
      preservesPartialQuarantineSlot: false,
      disclosures: {
        checkoutGone: false,
        checkoutUnregistered: true,
        releasesOwnership: hasBeforePlacement,
        dropsSavedUndo: hasOwnSavedUndoData(input.originalMode, input.savedArchive),
        unpinsSourceUndo: input.originalMode === "undo-remove-copy",
        preservesNewerOwnedEdits: false,
        unadoptedLeafPreserved: false,
        reconciledLeafState: "checkout-unregistered",
        reviewSummary: COPY_REPAIR_CHECKOUT_UNREGISTERED_DISCLOSURE,
      },
    };
    return {
      kind: "offer",
      offered: [ackPlan],
      unavailable: {
        restore: unregRefusal,
        "restore-saved": unregRefusal,
      },
    };
  }

  const { leaf, slots } = input.checkout;

  if (
    !hasBeforePlacement &&
    (slots.quarantine === "intact" ||
      slots.quarantine === "partial" ||
      leaf === "reviewed-before-tree" ||
      leaf === "edited-owned-before-tree")
  ) {
    return {
      kind: "refuse",
      ...makeRefusal("invalid-transition", "invalid-state-combination"),
      unavailable: {},
    };
  }
  if (input.originalMode === "install-copy" && input.savedArchive === "verified") {
    return {
      kind: "refuse",
      ...makeRefusal("invalid-transition", "invalid-state-combination"),
      unavailable: {},
    };
  }

  const hasMarkedPublish = hasDurablyMarkedPublishStep(input.originalMode, input.steps);
  const anySlotPresent =
    slots.quarantine !== "absent" ||
    slots.stage !== "absent" ||
    slots.swap !== "absent" ||
    slots.priorRepairSlotsPresent;

  // Single-acknowledgement rule for an earlier failed repair child: no recursive repair chain.
  if (priorRepairId !== null) {
    if (anySlotPresent) {
      // R-92: when the intact quarantine tree is still in its slot, name BOTH move-back
      // (reviewed-before-tree row, keeping ownership) and move-aside (acknowledgement row).
      const hasIntactQuarantine = slots.quarantine === "intact";
      const row2ManualClear = makeRefusal(
        "repair-manual-clear",
        hasIntactQuarantine ? "intact-quarantine-remaining" : "slots-remaining",
        hasIntactQuarantine ? ROW2_INTACT_QUARANTINE_GUIDANCE : ROW2_SLOTS_GUIDANCE,
      );
      const row2SingleAckRefusal = makeRefusal(
        "target-conflict",
        "prior-repair-single-ack-only",
        hasIntactQuarantine
          ? ROW2_INTACT_NO_SECOND_REPAIR_GUIDANCE
          : ROW2_NO_SECOND_REPAIR_SLOTS_GUIDANCE,
      );
      return {
        kind: "refuse",
        ...row2ManualClear,
        unavailable: {
          restore: row2SingleAckRefusal,
          "restore-saved": row2SingleAckRefusal,
          acknowledge: row2ManualClear,
        },
      };
    }
    const clearedSingleAckRefusal = makeRefusal(
      "target-conflict",
      "prior-repair-single-ack-only",
      PRIOR_REPAIR_CLEARED_NO_SECOND_REPAIR_GUIDANCE,
    );
    return {
      kind: "offer",
      offered: [
        buildPresentAcknowledgePlan({
          originalMode: input.originalMode,
          hasBeforePlacement,
          hasMarkedPublish,
          savedArchive: input.savedArchive,
          leaf,
          priorRepairId,
        }),
      ],
      unavailable: {
        restore: clearedSingleAckRefusal,
        "restore-saved": clearedSingleAckRefusal,
      },
    };
  }

  // Remaining stage/swap slots or foreign quarantine always require manual clearing first.
  if (slots.stage === "present" || slots.swap === "present" || slots.quarantine === "foreign") {
    const manualClear = makeRefusal("repair-manual-clear", "slots-remaining");
    return {
      kind: "refuse",
      ...manualClear,
      unavailable: {
        restore: manualClear,
        "restore-saved": manualClear,
        acknowledge: manualClear,
      },
    };
  }

  // Intact checkout quarantine: restore into positively absent original leaf (even if archive lost, R-85).
  if (slots.quarantine === "intact") {
    if (leaf === "absent") {
      const intactManualClear = makeRefusal(
        "repair-manual-clear",
        "intact-quarantine-remaining",
        INTACT_QUARANTINE_ABSENT_LEAF_GUIDANCE,
      );
      const effects: ReadonlyArray<CopyRepairEffectKind> = input.needsOwnedGitExclude
        ? ["ensure-git-exclude", "restore-quarantine"]
        : ["restore-quarantine"];
      return {
        kind: "offer",
        offered: [
          {
            disposition: "restore",
            finishDisposition: "restored",
            effects,
            placementEffect: "reconcile-before-placement",
            priorRepairId: null,
            requiresSavedArchive: false,
            preservesPartialQuarantineSlot: false,
            disclosures: {
              checkoutGone: false,
              checkoutUnregistered: false,
              releasesOwnership: false,
              dropsSavedUndo: false,
              unpinsSourceUndo: false,
              preservesNewerOwnedEdits: false,
              unadoptedLeafPreserved: false,
              reconciledLeafState: "before-tree",
            },
          },
        ],
        unavailable: {
          "restore-saved": intactManualClear,
          acknowledge: intactManualClear,
        },
      };
    }
    const intactOccupiedClear = makeRefusal(
      "repair-manual-clear",
      "intact-quarantine-remaining",
      INTACT_QUARANTINE_OCCUPIED_LEAF_GUIDANCE,
    );
    const occupied = makeRefusal("target-occupied", "leaf-occupied");
    return {
      kind: "refuse",
      ...intactOccupiedClear,
      unavailable: {
        restore: occupied,
        "restore-saved": occupied,
        acknowledge: intactOccupiedClear,
      },
    };
  }

  // Partial quarantine after interrupted discard: preserve partial slot; never send to restore/discard.
  if (slots.quarantine === "partial") {
    if (leaf === "absent" && input.savedArchive === "verified") {
      const partialRestoreRefusal = makeRefusal(
        "repair-manual-clear",
        "partial-quarantine-remaining",
        PARTIAL_QUARANTINE_RESTORE_SAVED_GUIDANCE,
      );
      return {
        kind: "offer",
        offered: [
          buildRestoreSavedPlan({
            originalMode: input.originalMode,
            hasBeforePlacement,
            needsOwnedGitExclude: input.needsOwnedGitExclude,
            preservesPartialQuarantineSlot: true,
          }),
        ],
        unavailable: {
          restore: partialRestoreRefusal,
          acknowledge: partialRestoreRefusal,
        },
      };
    }
    const partialBlockedRefusal = makeRefusal(
      "repair-manual-clear",
      "partial-quarantine-remaining",
      leaf !== "absent"
        ? PARTIAL_QUARANTINE_OCCUPIED_LEAF_GUIDANCE
        : PARTIAL_QUARANTINE_NO_ARCHIVE_GUIDANCE,
    );
    const restoreSavedRefusal =
      leaf !== "absent"
        ? makeRefusal("target-occupied", "leaf-occupied")
        : makeRefusal("undo-unavailable", "archive-unavailable");
    return {
      kind: "refuse",
      ...partialBlockedRefusal,
      unavailable: {
        restore: partialBlockedRefusal,
        "restore-saved": restoreSavedRefusal,
        acknowledge: partialBlockedRefusal,
      },
    };
  }

  // All slots absent on present checkout.
  const acknowledgePlan = buildPresentAcknowledgePlan({
    originalMode: input.originalMode,
    hasBeforePlacement,
    hasMarkedPublish,
    savedArchive: input.savedArchive,
    leaf,
    priorRepairId: null,
  });

  if (leaf === "absent") {
    if (input.savedArchive === "verified") {
      const restoreSavedPlan = buildRestoreSavedPlan({
        originalMode: input.originalMode,
        hasBeforePlacement,
        needsOwnedGitExclude: input.needsOwnedGitExclude,
        preservesPartialQuarantineSlot: false,
      });
      return {
        kind: "offer",
        offered: [restoreSavedPlan, acknowledgePlan],
        unavailable: {
          restore: makeRefusal(
            "invalid-transition",
            "no-intact-quarantine",
            NO_INTACT_QUARANTINE_ABSENT_WITH_ARCHIVE_GUIDANCE,
          ),
        },
      };
    }
    const restoreSavedRefusal =
      input.originalMode === "install-copy"
        ? makeRefusal("invalid-transition", "no-saved-archive", NO_SAVED_ARCHIVE_INSTALL_GUIDANCE)
        : makeRefusal("undo-unavailable", "archive-unavailable");
    return {
      kind: "offer",
      offered: [acknowledgePlan],
      unavailable: {
        restore: makeRefusal(
          "invalid-transition",
          "no-intact-quarantine",
          NO_INTACT_QUARANTINE_ABSENT_ACK_ONLY_GUIDANCE,
        ),
        "restore-saved": restoreSavedRefusal,
      },
    };
  }

  // Leaf occupied and all slots absent -> acknowledge only (never overwrite occupied leaf).
  return {
    kind: "offer",
    offered: [acknowledgePlan],
    unavailable: {
      restore: makeRefusal(
        "invalid-transition",
        "no-intact-quarantine",
        NO_INTACT_QUARANTINE_OCCUPIED_GUIDANCE,
      ),
      "restore-saved": makeRefusal(
        "target-occupied",
        "leaf-occupied",
        OCCUPIED_LEAF_ACK_ROW_GUIDANCE,
      ),
    },
  };
}

function sameCheckoutState(left: CopyRepairCheckoutState, right: CopyRepairCheckoutState): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "verified-gone") {
    return true;
  }
  if (left.kind === "present-unregistered" && right.kind === "present-unregistered") {
    const leftSlots = left.remainingSlotPaths ?? [];
    const rightSlots = right.remainingSlotPaths ?? [];
    return (
      leftSlots.length === rightSlots.length &&
      leftSlots.every((slotPath, index) => slotPath === rightSlots[index])
    );
  }
  if (left.kind === "unavailable" && right.kind === "unavailable") {
    return left.reason === right.reason;
  }
  if (left.kind === "present" && right.kind === "present") {
    return (
      left.leaf === right.leaf &&
      left.slots.quarantine === right.slots.quarantine &&
      left.slots.stage === right.slots.stage &&
      left.slots.swap === right.slots.swap &&
      left.slots.priorRepairSlotsPresent === right.slots.priorRepairSlotsPresent
    );
  }
  return false;
}

function sameActiveRepairChild(
  left: CopyRepairActiveChildState,
  right: CopyRepairActiveChildState,
): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "none") {
    return true;
  }
  return right.kind !== "none" && left.opId === right.opId;
}

function sameSourceSteps(
  left: ReadonlyArray<CopyRepairSourceStepSnapshot>,
  right: ReadonlyArray<CopyRepairSourceStepSnapshot>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.ordinal !== b.ordinal ||
      a.kind !== b.kind ||
      a.state !== b.state ||
      a.receiptKind !== b.receiptKind
    ) {
      return false;
    }
  }
  return true;
}

function sameVerifiedArchiveIdentity(
  left: CopyRepairVerifiedArchiveIdentity | null,
  right: CopyRepairVerifiedArchiveIdentity | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.ownerOpId === right.ownerOpId &&
    left.stepOrdinal === right.stepOrdinal &&
    left.sha256 === right.sha256 &&
    left.byteLength === right.byteLength &&
    left.expectedDescriptorDigest === right.expectedDescriptorDigest
  );
}

function sameStringList(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function sameDisclosures(left: CopyRepairDisclosures, right: CopyRepairDisclosures): boolean {
  return (
    left.checkoutGone === right.checkoutGone &&
    left.checkoutUnregistered === right.checkoutUnregistered &&
    left.releasesOwnership === right.releasesOwnership &&
    left.dropsSavedUndo === right.dropsSavedUndo &&
    left.unpinsSourceUndo === right.unpinsSourceUndo &&
    left.preservesNewerOwnedEdits === right.preservesNewerOwnedEdits &&
    left.unadoptedLeafPreserved === right.unadoptedLeafPreserved &&
    left.reconciledLeafState === right.reconciledLeafState &&
    (left.reviewSummary ?? null) === (right.reviewSummary ?? null)
  );
}

function sameDispositionPlan(
  left: CopyRepairDispositionPlan,
  right: CopyRepairDispositionPlan,
): boolean {
  return (
    left.disposition === right.disposition &&
    left.finishDisposition === right.finishDisposition &&
    sameStringList(left.effects, right.effects) &&
    left.placementEffect === right.placementEffect &&
    left.priorRepairId === right.priorRepairId &&
    left.requiresSavedArchive === right.requiresSavedArchive &&
    left.preservesPartialQuarantineSlot === right.preservesPartialQuarantineSlot &&
    (left.manualClearNotice?.reason ?? null) === (right.manualClearNotice?.reason ?? null) &&
    (left.manualClearNotice?.guidance ?? null) === (right.manualClearNotice?.guidance ?? null) &&
    sameDisclosures(left.disclosures, right.disclosures)
  );
}

/**
 * R-88 (A.29): single comparison of the reviewed repair decision against the fresh Apply decision.
 * Acknowledge makes no Git change and does not depend on .git/info/exclude, so exclude-only drift
 * does not invalidate an acknowledge review; filesystem repairs (restore, restore-saved) still compare it.
 */
export function sameCopyRepairDecisionSnapshot(
  reviewed: CopyRepairDecisionSnapshot,
  current: CopyRepairDecisionSnapshot,
): boolean {
  const isAcknowledge =
    reviewed.selected.disposition === "acknowledge" &&
    current.selected.disposition === "acknowledge";
  return (
    reviewed.input.originalMode === current.input.originalMode &&
    reviewed.input.originalStatus === current.input.originalStatus &&
    reviewed.input.originalRepairsOpId === current.input.originalRepairsOpId &&
    sameSourceSteps(reviewed.input.steps, current.input.steps) &&
    sameActiveRepairChild(reviewed.input.activeRepairChild, current.input.activeRepairChild) &&
    (isAcknowledge || reviewed.input.needsOwnedGitExclude === current.input.needsOwnedGitExclude) &&
    reviewed.input.placement === current.input.placement &&
    sameCheckoutState(reviewed.input.checkout, current.input.checkout) &&
    reviewed.input.savedArchive === current.input.savedArchive &&
    sameVerifiedArchiveIdentity(reviewed.verifiedArchive, current.verifiedArchive) &&
    sameStringList(reviewed.offeredDispositions, current.offeredDispositions) &&
    sameDispositionPlan(reviewed.selected, current.selected)
  );
}
