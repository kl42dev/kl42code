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
  | { readonly kind: "present-unregistered" }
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

const COPY_REPAIR_CHECKOUT_UNREGISTERED_DISCLOSURE =
  "The checkout folder is still there. T3 no longer manages this checkout, so it cannot restore into it or look inside it; ownership is released and the saved Undo copy is deleted. Anything in the skill folder and any .t3-skill-* folder beside it stays as it is and is yours to keep or delete.";

export const COPY_REPAIR_REFUSAL_GUIDANCE: Readonly<Record<CopyRepairRefusalReason, string>> = {
  "invalid-transition":
    "This operation is not eligible for Copy repair in its current recorded state.",
  "target-conflict":
    "Another active repair or placement change conflicts with this operation. Resolve or wait for it before retrying.",
  "target-occupied":
    "The original skill leaf is currently occupied on disk and was preserved. Move or remove the existing leaf before restoring, or acknowledge the current state after clearing any remaining slots.",
  "placement-unavailable":
    "The recorded skill Copy placement row for this operation is no longer present in the placement store.",
  "undo-unavailable":
    "The saved Undo archive required for restore-saved is missing, expired, corrupt, or failed independent verification.",
  "repair-manual-clear":
    "Temporary operation slot directories still remain in the checkout. Move the remaining slot aside in the checkout, then request a fresh repair preview to continue or acknowledge.",
  "checkout-gone":
    "Nothing exists at the recorded checkout location: the checkout was deleted or moved. Filesystem restore is unavailable; acknowledge the repair (checkout-gone row) so ownership is released and the saved Undo copy is deleted. If it was moved, its contents are untouched and T3 no longer manages the skill there.",
  "checkout-unregistered":
    "The checkout folder is still there, but T3 no longer manages this checkout, so it cannot restore into it or look inside it. Acknowledge the repair (checkout-unregistered row) to release ownership and delete the saved Undo copy; anything in the skill folder and any .t3-skill-* folder beside it stays as it is and is yours to keep or delete.",
  "target-unavailable":
    "The recorded checkout or project registration is unavailable and could not be verified.",
  "wrong-checkout":
    "The recorded thread or worktree no longer resolves to the checkout this operation targeted.",
  "checkout-fallback":
    "The recorded worktree is missing and was not fallen back to the registered checkout; absence could not be verified safely.",
  protected:
    "A checkout ancestor or target path overlaps a protected T3 internal directory and cannot be modified.",
  unreadable:
    "The recorded checkout location or containing boundary could not be read or checked for permissions, so neither presence nor absence could be established.",
  symlink: "A symlink appeared along the recorded checkout path and cannot be followed safely.",
  "wrong-type":
    "An unexpected non-directory entry occupies part of the recorded checkout boundary.",
  "parent-missing":
    "The neutral .agents/skills parent directory is missing inside the still-present checkout.",
  changed:
    "The recorded checkout boundary, ancestor, or directory identity changed or was replaced by a different inode.",
  "alternate-parent":
    "The neutral .agents/skills parent resolved outside the expected checkout path.",
  "unowned-repository": "An unowned nested Git repository was detected in the checkout path.",
  "read-only-task": "This task folder is outside the registered project root and is read-only.",
  scratch: "Scratch folders are not eligible for owned skill mutations.",
  "registered-git-file": "The registered project root uses a .git file rather than an owned repo.",
  "subdirectory-worktree":
    "A linked worktree located inside a subdirectory cannot be mutated safely.",
};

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
            guidance: COPY_REPAIR_REFUSAL_GUIDANCE["repair-manual-clear"],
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
      ...makeRefusal("invalid-transition", "status-not-repair-required"),
      unavailable: {},
    };
  }
  if (input.originalRepairsOpId !== null) {
    return {
      kind: "refuse",
      ...makeRefusal("invalid-transition", "recursive-repair-parent"),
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
      ...makeRefusal("target-conflict", "active-repair-pending"),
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
        ...makeRefusal("target-conflict", "placement-drifted"),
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
        ...makeRefusal("target-conflict", "placement-occupied"),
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
    const singleAckRefusal = makeRefusal("target-conflict", "prior-repair-single-ack-only");
    if (anySlotPresent) {
      return {
        kind: "refuse",
        ...makeRefusal("repair-manual-clear", "slots-remaining"),
        unavailable: {
          restore: singleAckRefusal,
          "restore-saved": singleAckRefusal,
          acknowledge: makeRefusal("repair-manual-clear", "slots-remaining"),
        },
      };
    }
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
        restore: singleAckRefusal,
        "restore-saved": singleAckRefusal,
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
    const manualClear = makeRefusal("repair-manual-clear", "intact-quarantine-remaining");
    if (leaf === "absent") {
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
          "restore-saved": manualClear,
          acknowledge: manualClear,
        },
      };
    }
    const occupied = makeRefusal("target-occupied", "leaf-occupied");
    return {
      kind: "refuse",
      ...manualClear,
      unavailable: {
        restore: occupied,
        "restore-saved": occupied,
        acknowledge: manualClear,
      },
    };
  }

  // Partial quarantine after interrupted discard: preserve partial slot; never send to restore/discard.
  if (slots.quarantine === "partial") {
    const partialRefusal = makeRefusal("repair-manual-clear", "partial-quarantine-remaining");
    if (leaf === "absent" && input.savedArchive === "verified") {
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
          restore: partialRefusal,
          acknowledge: partialRefusal,
        },
      };
    }
    const restoreSavedRefusal =
      leaf !== "absent"
        ? makeRefusal("target-occupied", "leaf-occupied")
        : makeRefusal("undo-unavailable", "archive-unavailable");
    return {
      kind: "refuse",
      ...partialRefusal,
      unavailable: {
        restore: partialRefusal,
        "restore-saved": restoreSavedRefusal,
        acknowledge: partialRefusal,
      },
    };
  }

  // All slots absent on present checkout.
  const noIntactQuarantine = makeRefusal("invalid-transition", "no-intact-quarantine");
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
          restore: noIntactQuarantine,
        },
      };
    }
    const restoreSavedRefusal =
      input.originalMode === "install-copy"
        ? makeRefusal("invalid-transition", "no-saved-archive")
        : makeRefusal("undo-unavailable", "archive-unavailable");
    return {
      kind: "offer",
      offered: [acknowledgePlan],
      unavailable: {
        restore: noIntactQuarantine,
        "restore-saved": restoreSavedRefusal,
      },
    };
  }

  // Leaf occupied and all slots absent -> acknowledge only (never overwrite occupied leaf).
  return {
    kind: "offer",
    offered: [acknowledgePlan],
    unavailable: {
      restore: noIntactQuarantine,
      "restore-saved": makeRefusal("target-occupied", "leaf-occupied"),
    },
  };
}

function sameCheckoutState(left: CopyRepairCheckoutState, right: CopyRepairCheckoutState): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "verified-gone" || left.kind === "present-unregistered") {
    return true;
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

/** R-88: single comparison of the whole reviewed repair decision against the fresh Apply decision. */
export function sameCopyRepairDecisionSnapshot(
  reviewed: CopyRepairDecisionSnapshot,
  current: CopyRepairDecisionSnapshot,
): boolean {
  return (
    reviewed.input.originalMode === current.input.originalMode &&
    reviewed.input.originalStatus === current.input.originalStatus &&
    reviewed.input.originalRepairsOpId === current.input.originalRepairsOpId &&
    sameSourceSteps(reviewed.input.steps, current.input.steps) &&
    sameActiveRepairChild(reviewed.input.activeRepairChild, current.input.activeRepairChild) &&
    reviewed.input.needsOwnedGitExclude === current.input.needsOwnedGitExclude &&
    reviewed.input.placement === current.input.placement &&
    sameCheckoutState(reviewed.input.checkout, current.input.checkout) &&
    reviewed.input.savedArchive === current.input.savedArchive &&
    sameVerifiedArchiveIdentity(reviewed.verifiedArchive, current.verifiedArchive) &&
    sameStringList(reviewed.offeredDispositions, current.offeredDispositions) &&
    sameDispositionPlan(reviewed.selected, current.selected)
  );
}
