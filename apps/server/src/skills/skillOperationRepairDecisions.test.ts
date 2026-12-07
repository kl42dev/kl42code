import { assert, describe, it } from "@effect/vitest";
import {
  SkillOperationPreviewResult,
  SkillOperationReason,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { LibraryMaterializerErrorReason } from "../library/LibraryMaterializer.ts";
import type { readSkillMutationBinding } from "../provider/SkillInventory.ts";
import type {
  SkillOperationExecutorError,
  SkillOperationJournalFailure,
} from "./SkillOperationObservation.ts";
import type { SkillOperationReviewIssueError } from "./SkillOperationReviews.ts";
import type { SkillRepairFinishDisposition } from "./SkillOperationJournal.ts";
import type { CopyUpdateRefusalReason } from "./skillCopy.ts";
import type { CopyUndoRefusalReason } from "./skillCopyUndo.ts";
import type { CopyRepairPreviewRefusalReason } from "./skillOperationRepair.ts";
import type { SetupRefusalReason } from "./skillSetupForward.ts";
import type { SkillSetupUndoRefusalReason } from "./skillSetupUndo.ts";

import {
  COPY_REPAIR_REFUSAL_GUIDANCE,
  decideCopyRepair,
  sameCopyRepairDecisionSnapshot,
  type CopyRepairDecision,
  type CopyRepairDecisionInput,
  type CopyRepairDecisionSnapshot,
  type CopyRepairDispositionKind,
  type CopyRepairObservedLeaf,
  type CopyRepairObservedSlots,
  type CopyRepairSourceStepSnapshot,
  type CopyRepairRefusalReason,
} from "./skillOperationRepairDecisions.ts";
import { refusedRepairSlots } from "./skillPlacementPreview.ts";

const isWirePreview = Schema.is(SkillOperationPreviewResult);
const ABSENT_SLOTS: CopyRepairObservedSlots = {
  quarantine: "absent",
  stage: "absent",
  swap: "absent",
  priorRepairSlotsPresent: false,
};

function updateSteps(
  doneCount: number,
  options?: { readonly includeExclude?: boolean },
): ReadonlyArray<CopyRepairSourceStepSnapshot> {
  const kinds = options?.includeExclude
    ? (["ensure-git-exclude", "quarantine-copy", "publish-copy", "discard-quarantine"] as const)
    : (["quarantine-copy", "publish-copy", "discard-quarantine"] as const);
  return kinds.map((kind, ordinal) => ({
    ordinal,
    kind,
    state: ordinal < doneCount ? "done" : "pending",
    receiptKind:
      ordinal >= doneCount
        ? null
        : kind === "ensure-git-exclude"
          ? "git-exclude"
          : kind === "discard-quarantine"
            ? "absent"
            : "tree",
  }));
}

function removeSteps(doneCount: number): ReadonlyArray<CopyRepairSourceStepSnapshot> {
  const kinds = ["quarantine-copy", "discard-quarantine"] as const;
  return kinds.map((kind, ordinal) => ({
    ordinal,
    kind,
    state: ordinal < doneCount ? "done" : "pending",
    receiptKind: ordinal >= doneCount ? null : kind === "quarantine-copy" ? "tree" : "absent",
  }));
}

function publishOnlySteps(
  kind: "publish-copy" | "publish-archive",
): ReadonlyArray<CopyRepairSourceStepSnapshot> {
  return [{ ordinal: 0, kind, state: "pending", receiptKind: null }];
}

function baseUpdateInput(
  overrides: Partial<CopyRepairDecisionInput> = {},
): CopyRepairDecisionInput {
  return {
    originalMode: "update-copy",
    originalStatus: "repair-required",
    originalRepairsOpId: null,
    steps: updateSteps(1),
    activeRepairChild: { kind: "none" },
    needsOwnedGitExclude: false,
    placement: "matches-before",
    checkout: {
      kind: "present",
      leaf: "absent",
      slots: ABSENT_SLOTS,
    },
    savedArchive: "verified",
    ...overrides,
  };
}

function offeredKinds(decision: CopyRepairDecision): ReadonlyArray<CopyRepairDispositionKind> {
  return decision.kind === "offer" ? decision.offered.map((item) => item.disposition) : [];
}

describe("decideCopyRepair", () => {
  it("refuses invalid status, recursive repair parent, non-contiguous prefix, active pending child, drifted placement, and unavailable checkout", () => {
    const refusalCases: ReadonlyArray<{
      readonly name: string;
      readonly input: CopyRepairDecisionInput;
      readonly expectedReason: string;
      readonly expectedDetail?: string;
    }> = [
      {
        name: "original status is applied (not repair-required)",
        input: baseUpdateInput({ originalStatus: "applied" }),
        expectedReason: "invalid-transition",
        expectedDetail: "status-not-repair-required",
      },
      {
        name: "original status is pending",
        input: baseUpdateInput({ originalStatus: "pending" }),
        expectedReason: "invalid-transition",
        expectedDetail: "status-not-repair-required",
      },
      {
        name: "original status is retired",
        input: baseUpdateInput({ originalStatus: "retired" }),
        expectedReason: "invalid-transition",
        expectedDetail: "status-not-repair-required",
      },
      {
        name: "recursive repair parent (repairsOpId !== null)",
        input: baseUpdateInput({ originalRepairsOpId: "a".repeat(32) }),
        expectedReason: "invalid-transition",
        expectedDetail: "recursive-repair-parent",
      },
      {
        name: "non-contiguous step prefix (done after pending)",
        input: baseUpdateInput({
          steps: [
            { ordinal: 0, kind: "quarantine-copy", state: "pending", receiptKind: null },
            { ordinal: 1, kind: "publish-copy", state: "done", receiptKind: "tree" },
            { ordinal: 2, kind: "discard-quarantine", state: "pending", receiptKind: null },
          ],
        }),
        expectedReason: "invalid-transition",
        expectedDetail: "invalid-step-prefix",
      },
      {
        name: "empty step list",
        input: baseUpdateInput({ steps: [] }),
        expectedReason: "invalid-transition",
        expectedDetail: "invalid-step-prefix",
      },
      {
        name: "active pending repair child already running",
        input: baseUpdateInput({
          activeRepairChild: { kind: "pending", opId: "b".repeat(32) },
        }),
        expectedReason: "target-conflict",
        expectedDetail: "active-repair-pending",
      },
      {
        name: "row-bearing operation with absent placement row",
        input: baseUpdateInput({ placement: "absent" }),
        expectedReason: "placement-unavailable",
      },
      {
        name: "row-bearing operation with drifted placement row",
        input: baseUpdateInput({ placement: "drifted" }),
        expectedReason: "target-conflict",
      },
      {
        name: "row-absent install-copy with occupied placement slot",
        input: baseUpdateInput({
          originalMode: "install-copy",
          steps: publishOnlySteps("publish-copy"),
          placement: "occupied-row",
          savedArchive: "not-applicable",
        }),
        expectedReason: "target-conflict",
      },
      {
        name: "row-bearing operation cannot pass vacant placement",
        input: baseUpdateInput({ placement: "vacant" }),
        expectedReason: "invalid-transition",
      },
      {
        name: "row-absent operation cannot pass matches-before placement",
        input: baseUpdateInput({
          originalMode: "install-copy",
          steps: publishOnlySteps("publish-copy"),
          placement: "matches-before",
          savedArchive: "not-applicable",
        }),
        expectedReason: "invalid-transition",
      },
      {
        name: "checkout unavailable (unreadable probe cannot establish gone)",
        input: baseUpdateInput({
          checkout: { kind: "unavailable", reason: "unreadable" },
        }),
        expectedReason: "unreadable",
      },
      {
        name: "checkout unavailable (switched symlink ancestor or replacement inode)",
        input: baseUpdateInput({
          checkout: { kind: "unavailable", reason: "changed" },
        }),
        expectedReason: "changed",
      },
      {
        name: "checkout unavailable (protected ancestor)",
        input: baseUpdateInput({
          checkout: { kind: "unavailable", reason: "protected" },
        }),
        expectedReason: "protected",
      },
      {
        name: "checkout unavailable (parent-missing)",
        input: baseUpdateInput({
          checkout: { kind: "unavailable", reason: "parent-missing" },
        }),
        expectedReason: "parent-missing",
      },
      {
        name: "impossible intact quarantine reported on install-copy",
        input: baseUpdateInput({
          originalMode: "install-copy",
          steps: publishOnlySteps("publish-copy"),
          placement: "vacant",
          savedArchive: "not-applicable",
          checkout: {
            kind: "present",
            leaf: "absent",
            slots: { ...ABSENT_SLOTS, quarantine: "intact" },
          },
        }),
        expectedReason: "invalid-transition",
      },
    ];

    for (const testCase of refusalCases) {
      const decision = decideCopyRepair(testCase.input);
      assert.strictEqual(decision.kind, "refuse", testCase.name);
      if (decision.kind === "refuse") {
        assert.strictEqual(decision.reason, testCase.expectedReason, testCase.name);
        if (testCase.expectedDetail !== undefined) {
          assert.strictEqual(decision.detail, testCase.expectedDetail, testCase.name);
        }
        assert.isAbove(decision.guidance.length, 0, testCase.name);
      }
    }
  });

  it("offers intact quarantine restore into absent leaf (even when saved archive is missing or unverifiable, R-85) and refuses when leaf is occupied or stage/swap remains", () => {
    // 1. Intact quarantine + absent leaf + verified/missing/unverifiable archive -> restore offered.
    for (const savedArchive of ["verified", "missing", "unverifiable"] as const) {
      for (const needsOwnedGitExclude of [false, true] as const) {
        const decision = decideCopyRepair(
          baseUpdateInput({
            originalMode: "remove-copy",
            steps: removeSteps(1),
            needsOwnedGitExclude,
            savedArchive,
            checkout: {
              kind: "present",
              leaf: "absent",
              slots: { ...ABSENT_SLOTS, quarantine: "intact" },
            },
          }),
        );
        assert.strictEqual(decision.kind, "offer", `${savedArchive}/${needsOwnedGitExclude}`);
        if (decision.kind === "offer") {
          assert.deepStrictEqual(offeredKinds(decision), ["restore"]);
          const plan = decision.offered[0]!;
          assert.strictEqual(plan.disposition, "restore");
          assert.strictEqual(plan.finishDisposition, "restored");
          assert.deepStrictEqual(
            plan.effects,
            needsOwnedGitExclude
              ? ["ensure-git-exclude", "restore-quarantine"]
              : ["restore-quarantine"],
          );
          assert.strictEqual(plan.placementEffect, "reconcile-before-placement");
          assert.isFalse(plan.requiresSavedArchive);
          assert.strictEqual(decision.unavailable.acknowledge?.reason, "repair-manual-clear");
          assert.strictEqual(decision.unavailable["restore-saved"]?.reason, "repair-manual-clear");
        }
      }
    }

    // 2. Intact quarantine + ANY occupied leaf (including reviewed/edited/published/foreign) -> repair-manual-clear.
    const occupiedLeaves: ReadonlyArray<CopyRepairObservedLeaf> = [
      "reviewed-before-tree",
      "edited-owned-before-tree",
      "published-marked-tree",
      "other-tree",
      "non-directory",
      "wrong-case",
    ];
    for (const leaf of occupiedLeaves) {
      const decision = decideCopyRepair(
        baseUpdateInput({
          steps: updateSteps(2),
          checkout: {
            kind: "present",
            leaf,
            slots: { ...ABSENT_SLOTS, quarantine: "intact" },
          },
        }),
      );
      assert.strictEqual(decision.kind, "refuse", `intact quarantine + occupied leaf ${leaf}`);
      if (decision.kind === "refuse") {
        assert.strictEqual(decision.reason, "repair-manual-clear", leaf);
        assert.strictEqual(decision.unavailable.restore?.reason, "target-occupied", leaf);
      }
    }

    // 3. Leftover stage/swap slot or foreign quarantine beside absent or occupied leaf -> repair-manual-clear.
    for (const badSlots of [
      { ...ABSENT_SLOTS, stage: "present" as const },
      { ...ABSENT_SLOTS, swap: "present" as const },
      { ...ABSENT_SLOTS, quarantine: "intact" as const, stage: "present" as const },
      { ...ABSENT_SLOTS, quarantine: "foreign" as const },
    ]) {
      for (const leaf of ["absent", "edited-owned-before-tree", "other-tree"] as const) {
        const decision = decideCopyRepair(
          baseUpdateInput({
            checkout: { kind: "present", leaf, slots: badSlots },
          }),
        );
        assert.strictEqual(decision.kind, "refuse", `${JSON.stringify(badSlots)} / ${leaf}`);
        if (decision.kind === "refuse") {
          assert.strictEqual(decision.reason, "repair-manual-clear");
        }
      }
    }
  });

  it("handles partial discard: preserves partial slot, offers restore-saved with verified archive into absent leaf, and emits repair-manual-clear when occupied or archive unusable", () => {
    // 1. Partial quarantine + absent leaf + verified archive -> restore-saved offered with manual-clear notice;
    // partial slot is preserved (never restore/discard) and acknowledge refuses repair-manual-clear.
    const offerPartial = decideCopyRepair(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        needsOwnedGitExclude: true,
        savedArchive: "verified",
        checkout: {
          kind: "present",
          leaf: "absent",
          slots: { ...ABSENT_SLOTS, quarantine: "partial" },
        },
      }),
    );
    assert.strictEqual(offerPartial.kind, "offer");
    if (offerPartial.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(offerPartial), ["restore-saved"]);
      const plan = offerPartial.offered[0]!;
      assert.strictEqual(plan.disposition, "restore-saved");
      assert.strictEqual(plan.finishDisposition, "restored");
      assert.deepStrictEqual(plan.effects, ["ensure-git-exclude", "publish-saved-archive"]);
      assert.strictEqual(plan.placementEffect, "reconcile-before-placement");
      assert.isTrue(plan.requiresSavedArchive);
      assert.isTrue(plan.preservesPartialQuarantineSlot);
      assert.strictEqual(plan.manualClearNotice?.reason, "repair-manual-clear");
      assert.strictEqual(offerPartial.unavailable.restore?.reason, "repair-manual-clear");
      assert.strictEqual(offerPartial.unavailable.acknowledge?.reason, "repair-manual-clear");
    }

    // 2. Partial quarantine + occupied leaf (QA omitted state: changed/occupied leaf beside quarantine) ->
    // preserve occupied leaf + partial slot, refuse repair-manual-clear (restore-saved unavailable: target-occupied).
    for (const leaf of [
      "published-marked-tree",
      "edited-owned-before-tree",
      "other-tree",
      "non-directory",
    ] as const) {
      const refusedOccupied = decideCopyRepair(
        baseUpdateInput({
          steps: updateSteps(2),
          savedArchive: "verified",
          checkout: {
            kind: "present",
            leaf,
            slots: { ...ABSENT_SLOTS, quarantine: "partial" },
          },
        }),
      );
      assert.strictEqual(refusedOccupied.kind, "refuse", leaf);
      if (refusedOccupied.kind === "refuse") {
        assert.strictEqual(refusedOccupied.reason, "repair-manual-clear", leaf);
        assert.strictEqual(
          refusedOccupied.unavailable["restore-saved"]?.reason,
          "target-occupied",
          leaf,
        );
      }
    }

    // 3. Partial quarantine + absent leaf + missing/unverifiable archive -> repair-manual-clear
    // (restore-saved unavailable: undo-unavailable).
    for (const savedArchive of ["missing", "unverifiable"] as const) {
      const refusedArchive = decideCopyRepair(
        baseUpdateInput({
          originalMode: "remove-copy",
          steps: removeSteps(1),
          savedArchive,
          checkout: {
            kind: "present",
            leaf: "absent",
            slots: { ...ABSENT_SLOTS, quarantine: "partial" },
          },
        }),
      );
      assert.strictEqual(refusedArchive.kind, "refuse", savedArchive);
      if (refusedArchive.kind === "refuse") {
        assert.strictEqual(refusedArchive.reason, "repair-manual-clear");
        assert.strictEqual(refusedArchive.unavailable["restore-saved"]?.reason, "undo-unavailable");
      }
    }
  });

  it("reconciles every cleared-slot present-checkout state, including post-capture owned edits, marked published leaf, unmarked/foreign occupants, and undo-remove-copy", () => {
    // 1. Cleared slots + absent leaf + verified archive (row-bearing) -> BOTH restore-saved AND acknowledge.
    const bothRowBearing = decideCopyRepair(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        savedArchive: "verified",
        checkout: { kind: "present", leaf: "absent", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(bothRowBearing.kind, "offer");
    if (bothRowBearing.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(bothRowBearing), ["restore-saved", "acknowledge"]);
      const restoreSaved = bothRowBearing.offered[0]!;
      const ack = bothRowBearing.offered[1]!;
      assert.strictEqual(restoreSaved.placementEffect, "reconcile-before-placement");
      assert.isFalse(restoreSaved.preservesPartialQuarantineSlot);
      assert.isUndefined(restoreSaved.manualClearNotice);
      assert.strictEqual(ack.placementEffect, "delete-before-placement");
      assert.strictEqual(ack.finishDisposition, "resolved");
      assert.isTrue(ack.disclosures.releasesOwnership);
      assert.isTrue(ack.disclosures.dropsSavedUndo);
    }

    // 2. Cleared slots + absent leaf + verified archive on undo-remove-copy -> restore-saved inserts restorePlacement,
    // acknowledge leaves placement none and unpins source archive.
    const bothUndoRemove = decideCopyRepair(
      baseUpdateInput({
        originalMode: "undo-remove-copy",
        steps: publishOnlySteps("publish-archive"),
        placement: "vacant",
        savedArchive: "verified",
        checkout: { kind: "present", leaf: "absent", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(bothUndoRemove.kind, "offer");
    if (bothUndoRemove.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(bothUndoRemove), ["restore-saved", "acknowledge"]);
      assert.strictEqual(bothUndoRemove.offered[0]?.placementEffect, "insert-restore-placement");
      assert.strictEqual(bothUndoRemove.offered[1]?.placementEffect, "none");
      assert.isFalse(bothUndoRemove.offered[1]?.disclosures.releasesOwnership);
      assert.isTrue(bothUndoRemove.offered[1]?.disclosures.unpinsSourceUndo);
    }

    // 3. Cleared slots + absent leaf + missing archive (row-bearing vs install-copy) -> acknowledge only.
    const absentNoArchive = decideCopyRepair(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        savedArchive: "missing",
        checkout: { kind: "present", leaf: "absent", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(absentNoArchive.kind, "offer");
    if (absentNoArchive.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(absentNoArchive), ["acknowledge"]);
      assert.strictEqual(absentNoArchive.offered[0]?.placementEffect, "delete-before-placement");
      assert.strictEqual(absentNoArchive.unavailable["restore-saved"]?.reason, "undo-unavailable");
    }

    const absentInstallCopy = decideCopyRepair(
      baseUpdateInput({
        originalMode: "install-copy",
        steps: publishOnlySteps("publish-copy"),
        placement: "vacant",
        savedArchive: "not-applicable",
        checkout: { kind: "present", leaf: "absent", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(absentInstallCopy.kind, "offer");
    if (absentInstallCopy.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(absentInstallCopy), ["acknowledge"]);
      assert.strictEqual(absentInstallCopy.offered[0]?.placementEffect, "none");
    }

    // 4. QA omitted state #1: post-capture edit leaving newer tree at owned inode with only old archive ->
    // acknowledge keeps beforePlacement + preserves newer edits without overwriting with old archive!
    const postCaptureEdit = decideCopyRepair(
      baseUpdateInput({
        originalMode: "update-copy",
        steps: updateSteps(0),
        savedArchive: "verified",
        checkout: { kind: "present", leaf: "edited-owned-before-tree", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(postCaptureEdit.kind, "offer");
    if (postCaptureEdit.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(postCaptureEdit), ["acknowledge"]);
      const ack = postCaptureEdit.offered[0]!;
      assert.strictEqual(ack.placementEffect, "reconcile-before-placement");
      assert.isTrue(ack.disclosures.preservesNewerOwnedEdits);
      assert.isFalse(ack.disclosures.unadoptedLeafPreserved);
      assert.isFalse(ack.disclosures.releasesOwnership);
      assert.strictEqual(postCaptureEdit.unavailable["restore-saved"]?.reason, "target-occupied");
    }

    // 5. Reviewed intact before-tree at leaf -> acknowledge reconciles beforePlacement cleanly.
    const beforeTreeIntact = decideCopyRepair(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(0),
        savedArchive: "verified",
        checkout: { kind: "present", leaf: "reviewed-before-tree", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(beforeTreeIntact.kind, "offer");
    if (beforeTreeIntact.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(beforeTreeIntact), ["acknowledge"]);
      assert.strictEqual(
        beforeTreeIntact.offered[0]?.placementEffect,
        "reconcile-before-placement",
      );
      assert.isFalse(beforeTreeIntact.offered[0]?.disclosures.preservesNewerOwnedEdits);
    }

    // 6. Durably marked published tree at leaf on update-copy / undo-update-copy -> reconcile-published-placement.
    const markedPublished = decideCopyRepair(
      baseUpdateInput({
        originalMode: "update-copy",
        steps: updateSteps(2),
        savedArchive: "verified",
        checkout: { kind: "present", leaf: "published-marked-tree", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(markedPublished.kind, "offer");
    if (markedPublished.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(markedPublished), ["acknowledge"]);
      assert.strictEqual(
        markedPublished.offered[0]?.placementEffect,
        "reconcile-published-placement",
      );
      assert.isFalse(markedPublished.offered[0]?.disclosures.unadoptedLeafPreserved);
    }

    // 7. Unmarked publish leaf (publish step still pending!) MUST NEVER be adopted even if input passes published-marked-tree.
    const unmarkedPublished = decideCopyRepair(
      baseUpdateInput({
        originalMode: "update-copy",
        steps: updateSteps(1),
        savedArchive: "verified",
        checkout: { kind: "present", leaf: "published-marked-tree", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(unmarkedPublished.kind, "offer");
    if (unmarkedPublished.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(unmarkedPublished), ["acknowledge"]);
      assert.strictEqual(unmarkedPublished.offered[0]?.placementEffect, "delete-before-placement");
      assert.isTrue(unmarkedPublished.offered[0]?.disclosures.unadoptedLeafPreserved);
      assert.isTrue(unmarkedPublished.offered[0]?.disclosures.releasesOwnership);
    }

    // 8. QA omitted state #3: row whose recorded identity is no longer at leaf (other-tree / non-directory / wrong-case) ->
    // preserve occupant unadopted and delete stale placement row (or none for row-absent).
    for (const leaf of ["other-tree", "non-directory", "wrong-case"] as const) {
      const displacedRow = decideCopyRepair(
        baseUpdateInput({
          originalMode: "remove-copy",
          steps: removeSteps(1),
          savedArchive: "verified",
          checkout: { kind: "present", leaf, slots: ABSENT_SLOTS },
        }),
      );
      assert.strictEqual(displacedRow.kind, "offer", leaf);
      if (displacedRow.kind === "offer") {
        assert.deepStrictEqual(offeredKinds(displacedRow), ["acknowledge"]);
        assert.strictEqual(displacedRow.offered[0]?.placementEffect, "delete-before-placement");
        assert.isTrue(displacedRow.offered[0]?.disclosures.unadoptedLeafPreserved);
        assert.isTrue(displacedRow.offered[0]?.disclosures.releasesOwnership);
      }

      const displacedInstall = decideCopyRepair(
        baseUpdateInput({
          originalMode: "install-copy",
          steps: publishOnlySteps("publish-copy"),
          placement: "vacant",
          savedArchive: "not-applicable",
          checkout: { kind: "present", leaf, slots: ABSENT_SLOTS },
        }),
      );
      assert.strictEqual(displacedInstall.kind, "offer", `install-copy/${leaf}`);
      if (displacedInstall.kind === "offer") {
        assert.deepStrictEqual(offeredKinds(displacedInstall), ["acknowledge"]);
        assert.strictEqual(displacedInstall.offered[0]?.placementEffect, "none");
        assert.isTrue(displacedInstall.offered[0]?.disclosures.unadoptedLeafPreserved);
        assert.isFalse(displacedInstall.offered[0]?.disclosures.releasesOwnership);
      }
    }
  });

  it("enforces verified-gone checkout acknowledge and single-acknowledgement rule for prior repair-required children", () => {
    const priorId = "c".repeat(32);

    // 1. Verified-gone checkout (no prior repair child) -> distinct checkout-gone acknowledge with zero FS mutations.
    const goneRowBearing = decideCopyRepair(
      baseUpdateInput({
        originalMode: "update-copy",
        checkout: { kind: "verified-gone" },
        savedArchive: "verified",
      }),
    );
    assert.strictEqual(goneRowBearing.kind, "offer");
    if (goneRowBearing.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(goneRowBearing), ["acknowledge"]);
      const ack = goneRowBearing.offered[0]!;
      assert.strictEqual(ack.finishDisposition, "checkout-gone");
      assert.deepStrictEqual(ack.effects, ["record-repair-ack"]);
      assert.strictEqual(ack.placementEffect, "delete-before-placement");
      assert.isNull(ack.priorRepairId);
      assert.isTrue(ack.disclosures.checkoutGone);
      assert.isTrue(ack.disclosures.releasesOwnership);
      assert.isTrue(ack.disclosures.dropsSavedUndo);
      assert.include(ack.disclosures.reviewSummary ?? "", "deleted or moved");
      assert.include(ack.disclosures.reviewSummary ?? "", "contents are untouched");
      assert.include(ack.disclosures.reviewSummary ?? "", "no longer manages");
      assert.include(ack.disclosures.reviewSummary ?? "", "saved Undo copy is deleted");
      assert.strictEqual(goneRowBearing.unavailable.restore?.reason, "checkout-gone");
      assert.strictEqual(goneRowBearing.unavailable["restore-saved"]?.reason, "checkout-gone");
      assert.include(COPY_REPAIR_REFUSAL_GUIDANCE["checkout-gone"], "deleted or moved");
      assert.include(COPY_REPAIR_REFUSAL_GUIDANCE["checkout-gone"], "contents are untouched");
      assert.include(COPY_REPAIR_REFUSAL_GUIDANCE["checkout-gone"], "no longer manages");
      assert.include(COPY_REPAIR_REFUSAL_GUIDANCE["checkout-gone"], "saved Undo copy is deleted");
    }

    // 2. Verified-gone checkout with prior failed repair child -> single acknowledge covers BOTH.
    const goneWithPrior = decideCopyRepair(
      baseUpdateInput({
        originalMode: "undo-remove-copy",
        steps: publishOnlySteps("publish-archive"),
        placement: "vacant",
        activeRepairChild: { kind: "repair-required", opId: priorId },
        checkout: { kind: "verified-gone" },
        savedArchive: "verified",
      }),
    );
    assert.strictEqual(goneWithPrior.kind, "offer");
    if (goneWithPrior.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(goneWithPrior), ["acknowledge"]);
      const ack = goneWithPrior.offered[0]!;
      assert.strictEqual(ack.finishDisposition, "checkout-gone");
      assert.strictEqual(ack.placementEffect, "none");
      assert.strictEqual(ack.priorRepairId, priorId);
      assert.isTrue(ack.disclosures.checkoutGone);
      assert.isTrue(ack.disclosures.unpinsSourceUndo);
    }

    // 3. Present checkout with prior failed repair child AND remaining slot (original or prior) -> repair-manual-clear.
    for (const slots of [
      { ...ABSENT_SLOTS, priorRepairSlotsPresent: true },
      { ...ABSENT_SLOTS, quarantine: "intact" as const },
      { ...ABSENT_SLOTS, quarantine: "partial" as const },
    ]) {
      const blockedPrior = decideCopyRepair(
        baseUpdateInput({
          activeRepairChild: { kind: "repair-required", opId: priorId },
          checkout: { kind: "present", leaf: "absent", slots },
        }),
      );
      assert.strictEqual(blockedPrior.kind, "refuse", JSON.stringify(slots));
      if (blockedPrior.kind === "refuse") {
        assert.strictEqual(blockedPrior.reason, "repair-manual-clear");
        assert.strictEqual(blockedPrior.unavailable.restore?.reason, "target-conflict");
        assert.strictEqual(blockedPrior.unavailable["restore-saved"]?.reason, "target-conflict");
      }
    }

    // 4. Present checkout with prior failed repair child AND all slots absent -> single acknowledge ONLY (no second FS repair).
    const clearedPrior = decideCopyRepair(
      baseUpdateInput({
        activeRepairChild: { kind: "repair-required", opId: priorId },
        checkout: { kind: "present", leaf: "reviewed-before-tree", slots: ABSENT_SLOTS },
      }),
    );
    assert.strictEqual(clearedPrior.kind, "offer");
    if (clearedPrior.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(clearedPrior), ["acknowledge"]);
      const ack = clearedPrior.offered[0]!;
      assert.strictEqual(ack.finishDisposition, "resolved");
      assert.strictEqual(ack.priorRepairId, priorId);
      assert.strictEqual(ack.placementEffect, "reconcile-before-placement");
      assert.strictEqual(clearedPrior.unavailable.restore?.reason, "target-conflict");
      assert.strictEqual(clearedPrior.unavailable["restore-saved"]?.reason, "target-conflict");
    }

    // Sanity check: guidance catalog is non-empty.
    assert.isAbove(COPY_REPAIR_REFUSAL_GUIDANCE["repair-manual-clear"].length, 0);
    assert.isAbove(COPY_REPAIR_REFUSAL_GUIDANCE["checkout-gone"].length, 0);
  });

  it("compares whole decision snapshots across all inputs, archive identity, and offered dispositions (R-88)", () => {
    const makeSnapshot = (
      input: CopyRepairDecisionInput,
      disposition: CopyRepairDispositionKind,
      verifiedArchive: CopyRepairDecisionSnapshot["verifiedArchive"],
    ): CopyRepairDecisionSnapshot => {
      const decision = decideCopyRepair(input);
      assert.strictEqual(decision.kind, "offer");
      if (decision.kind !== "offer") throw new Error("expected offer");
      const selected = decision.offered.find((item) => item.disposition === disposition);
      assert.isDefined(selected);
      return {
        input,
        verifiedArchive,
        offeredDispositions: offeredKinds(decision),
        selected: selected!,
      };
    };

    const verifiedMeta = {
      ownerOpId: "a".repeat(32),
      stepOrdinal: 0,
      sha256: `sha256:${"1".repeat(64)}`,
      byteLength: 512,
      expectedDescriptorDigest: `sha256:${"2".repeat(64)}`,
    };

    const baseInput = baseUpdateInput({
      originalMode: "remove-copy",
      steps: removeSteps(1),
      checkout: { kind: "present", leaf: "absent", slots: ABSENT_SLOTS },
      savedArchive: "verified",
    });
    const baseAck = makeSnapshot(baseInput, "acknowledge", verifiedMeta);

    // Exact match returns true.
    assert.isTrue(
      sameCopyRepairDecisionSnapshot(baseAck, makeSnapshot(baseInput, "acknowledge", verifiedMeta)),
    );

    // QA finding 1 row: reviewed while archive unverifiable (offered ["acknowledge"]) vs
    // Apply when archive verifies (offered ["restore-saved", "acknowledge"]) -> MUST differ!
    const unverifiableAck = makeSnapshot(
      { ...baseInput, savedArchive: "unverifiable" },
      "acknowledge",
      null,
    );
    assert.deepStrictEqual(unverifiableAck.offeredDispositions, ["acknowledge"]);
    assert.deepStrictEqual(baseAck.offeredDispositions, ["restore-saved", "acknowledge"]);
    assert.isFalse(sameCopyRepairDecisionSnapshot(unverifiableAck, baseAck));

    // Verified archive sha256 or byteLength drift -> MUST differ!
    assert.isFalse(
      sameCopyRepairDecisionSnapshot(baseAck, {
        ...baseAck,
        verifiedArchive: { ...verifiedMeta, sha256: `sha256:${"9".repeat(64)}` },
      }),
    );
    assert.isFalse(
      sameCopyRepairDecisionSnapshot(baseAck, {
        ...baseAck,
        verifiedArchive: { ...verifiedMeta, byteLength: 513 },
      }),
    );

    // Intact restore reviewed with archive verified vs Apply with archive missing -> MUST differ!
    const restoreVerified = makeSnapshot(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        checkout: {
          kind: "present",
          leaf: "absent",
          slots: { ...ABSENT_SLOTS, quarantine: "intact" },
        },
        savedArchive: "verified",
      }),
      "restore",
      verifiedMeta,
    );
    const restoreMissing = makeSnapshot(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        checkout: {
          kind: "present",
          leaf: "absent",
          slots: { ...ABSENT_SLOTS, quarantine: "intact" },
        },
        savedArchive: "missing",
      }),
      "restore",
      null,
    );
    assert.isFalse(sameCopyRepairDecisionSnapshot(restoreVerified, restoreMissing));

    // R-88 (A.29): Git exclude flag drift does NOT invalidate an acknowledge review,
    // because acknowledge never touches .git/info/exclude; restore and restore-saved still compare it.
    const excludeNeededAck = makeSnapshot(
      { ...baseInput, needsOwnedGitExclude: true },
      "acknowledge",
      verifiedMeta,
    );
    assert.isTrue(sameCopyRepairDecisionSnapshot(baseAck, excludeNeededAck));

    const restoreSavedNoExclude = makeSnapshot(
      { ...baseInput, needsOwnedGitExclude: false },
      "restore-saved",
      verifiedMeta,
    );
    const restoreSavedNeedsExclude = makeSnapshot(
      { ...baseInput, needsOwnedGitExclude: true },
      "restore-saved",
      verifiedMeta,
    );
    assert.isFalse(sameCopyRepairDecisionSnapshot(restoreSavedNoExclude, restoreSavedNeedsExclude));

    const restoreNoExclude = makeSnapshot(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        checkout: {
          kind: "present",
          leaf: "absent",
          slots: { ...ABSENT_SLOTS, quarantine: "intact" },
        },
        savedArchive: "verified",
        needsOwnedGitExclude: false,
      }),
      "restore",
      verifiedMeta,
    );
    const restoreNeedsExclude = makeSnapshot(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        checkout: {
          kind: "present",
          leaf: "absent",
          slots: { ...ABSENT_SLOTS, quarantine: "intact" },
        },
        savedArchive: "verified",
        needsOwnedGitExclude: true,
      }),
      "restore",
      verifiedMeta,
    );
    assert.isFalse(sameCopyRepairDecisionSnapshot(restoreNoExclude, restoreNeedsExclude));
  });

  it("offers single metadata-only acknowledge with checkout-unregistered disclosure for present-unregistered checkouts (R-90)", () => {
    const priorId = "c".repeat(32);

    // Row-bearing mode with saved undo data.
    const unregRowBearing = decideCopyRepair(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        checkout: { kind: "present-unregistered" },
        savedArchive: "unverifiable",
      }),
    );
    assert.strictEqual(unregRowBearing.kind, "offer");
    if (unregRowBearing.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(unregRowBearing), ["acknowledge"]);
      const ack = unregRowBearing.offered[0]!;
      assert.strictEqual(ack.finishDisposition, "checkout-unregistered");
      assert.deepStrictEqual(ack.effects, ["record-repair-ack"]);
      assert.strictEqual(ack.placementEffect, "delete-before-placement");
      assert.isNull(ack.priorRepairId);
      assert.isFalse(ack.disclosures.checkoutGone);
      assert.isTrue(ack.disclosures.checkoutUnregistered);
      assert.isTrue(ack.disclosures.releasesOwnership);
      assert.isTrue(ack.disclosures.dropsSavedUndo);
      assert.strictEqual(ack.disclosures.reconciledLeafState, "checkout-unregistered");
      const summary = ack.disclosures.reviewSummary ?? "";
      assert.include(summary, "still there");
      assert.include(summary, "no longer manages");
      assert.include(summary, "cannot restore into it");
      assert.include(summary, ".t3-skill-*");
      assert.strictEqual(unregRowBearing.unavailable.restore?.reason, "checkout-unregistered");
      assert.strictEqual(
        unregRowBearing.unavailable["restore-saved"]?.reason,
        "checkout-unregistered",
      );
    }

    // Row-less undo-remove-copy with a prior failed repair child -> retires both, unpins source, placementEffect none.
    const unregWithPrior = decideCopyRepair(
      baseUpdateInput({
        originalMode: "undo-remove-copy",
        steps: publishOnlySteps("publish-archive"),
        activeRepairChild: { kind: "repair-required", opId: priorId },
        placement: "vacant",
        checkout: { kind: "present-unregistered" },
        savedArchive: "not-applicable",
      }),
    );
    assert.strictEqual(unregWithPrior.kind, "offer");
    if (unregWithPrior.kind === "offer") {
      assert.deepStrictEqual(offeredKinds(unregWithPrior), ["acknowledge"]);
      const ack = unregWithPrior.offered[0]!;
      assert.strictEqual(ack.finishDisposition, "checkout-unregistered");
      assert.strictEqual(ack.placementEffect, "none");
      assert.strictEqual(ack.priorRepairId, priorId);
      assert.isTrue(ack.disclosures.unpinsSourceUndo);
      assert.isFalse(ack.disclosures.releasesOwnership);
    }
  });

  it("guides every refusal toward a concrete action and named row, including both paths for row 2 with intact quarantine (R-92)", () => {
    const priorId = "d".repeat(32);

    // Row 2 with intact quarantine: guidance names BOTH move-back -> reviewed-before-tree (keeps ownership)
    // AND move-aside -> acknowledgement row (releases ownership).
    const row2Intact = decideCopyRepair(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        activeRepairChild: { kind: "repair-required", opId: priorId },
        checkout: {
          kind: "present",
          leaf: "absent",
          slots: { ...ABSENT_SLOTS, quarantine: "intact" },
        },
      }),
    );
    assert.strictEqual(row2Intact.kind, "refuse");
    if (row2Intact.kind === "refuse") {
      assert.strictEqual(row2Intact.reason, "repair-manual-clear");
      for (const text of [
        row2Intact.guidance,
        row2Intact.unavailable.acknowledge?.guidance ?? "",
        row2Intact.unavailable.restore?.guidance ?? "",
        row2Intact.unavailable["restore-saved"]?.guidance ?? "",
      ]) {
        assert.include(text, "reviewed-before-tree");
        assert.include(text, "keeps ownership");
        assert.include(text, "move");
        assert.include(text, "acknowledgement");
      }
    }

    // Row 2 with non-intact slot (e.g. partial quarantine): names moving slots aside -> single-acknowledgement row.
    const row2Partial = decideCopyRepair(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        activeRepairChild: { kind: "repair-required", opId: priorId },
        checkout: {
          kind: "present",
          leaf: "absent",
          slots: { ...ABSENT_SLOTS, quarantine: "partial" },
        },
      }),
    );
    assert.strictEqual(row2Partial.kind, "refuse");
    if (row2Partial.kind === "refuse") {
      assert.include(row2Partial.guidance, "single-acknowledgement row");
      assert.include(row2Partial.unavailable.restore?.guidance ?? "", "single-acknowledgement row");
    }

    // Every entry in COPY_REPAIR_REFUSAL_GUIDANCE names a concrete action leading to a named row or state.
    for (const [reason, guidance] of Object.entries(COPY_REPAIR_REFUSAL_GUIDANCE)) {
      assert.isAbove(guidance.length, 20, reason);
      assert.match(guidance, /row|rows|retired|repair-required/iu, `${reason}: ${guidance}`);
    }
  });

  it("refuses checkout-unregistered acknowledge naming remaining slot paths until cleared (R-96a)", () => {
    const slotPath = "/wt/outer/nested/.t3-skill-quarantine-0123456789abcdef0123456789abcdef";
    const blocked = decideCopyRepair(
      baseUpdateInput({
        originalMode: "remove-copy",
        steps: removeSteps(1),
        checkout: {
          kind: "present-unregistered",
          remainingSlotPaths: [slotPath],
        } as unknown as Parameters<typeof decideCopyRepair>[0]["checkout"],
        savedArchive: "unverifiable",
      }),
    );
    assert.strictEqual(blocked.kind, "refuse");
    if (blocked.kind === "refuse") {
      assert.strictEqual(blocked.reason, "repair-manual-clear");
      assert.strictEqual(blocked.detail, "slots-remaining");
      assert.include(blocked.guidance, slotPath);
      assert.strictEqual(blocked.unavailable.acknowledge?.reason, "repair-manual-clear");
      assert.include(blocked.unavailable.acknowledge?.guidance ?? "", slotPath);
      assert.strictEqual(blocked.unavailable.restore?.reason, "checkout-unregistered");
      assert.strictEqual(blocked.unavailable["restore-saved"]?.reason, "checkout-unregistered");
    }
  });

  it("keeps bounded manual-clear guidance with separate observed paths and refuses an oversized slot path (R-99g)", () => {
    const targetIdentity = SkillOperationTargetIdentity.make("skill:v1:" + "a".repeat(64));
    const path = "/" + "é".repeat(1500) + "/slot";
    const secondPath = path + "-2";
    const build = (paths: ReadonlyArray<string>) =>
      refusedRepairSlots({ kind: "remove-copy" }, targetIdentity, paths);
    const several = build([path, secondPath]);
    assert.deepStrictEqual(
      several.targets.map((target) => target.path),
      [path, secondPath],
    );
    assert.isTrue(isWirePreview(several));
    assert.notInclude(several.correctiveAction ?? "", path);
    assert.include(several.correctiveAction ?? "", "manually");
    assert.include(
      several.correctiveAction,
      "storage cleanup may delete that folder together with the worktree that contains it",
    );
    assert.include(several.correctiveAction, "keep anything you want from it somewhere else first");
    assert.notInclude(several.correctiveAction, "ownership is released");
    assert.notInclude(several.correctiveAction, "slots remain,");
    const over = build([path, "/" + "é".repeat(2048)]);
    assert.deepStrictEqual(over, { ...several, targets: [] });
    assert.isTrue(isWirePreview(over));
  });
});

it("fits all current placement, binding, journal and materializer refusals into the wire reasons", () => {
  type InternalReason =
    | SetupRefusalReason
    | SkillSetupUndoRefusalReason
    | CopyUpdateRefusalReason
    | CopyUndoRefusalReason
    | CopyRepairRefusalReason
    | CopyRepairPreviewRefusalReason
    | SkillRepairFinishDisposition
    | SkillOperationReviewIssueError["reason"]
    | SkillOperationExecutorError["reason"]
    | Extract<SkillOperationJournalFailure, { _tag: "SkillOperationJournalRefused" }>["reason"]
    | Effect.Error<ReturnType<typeof readSkillMutationBinding>>["reason"]
    | LibraryMaterializerErrorReason;
  const exhaustive: Exclude<InternalReason, SkillOperationReason> extends never ? true : never =
    true;
  assert.isTrue(exhaustive);
  const valid = Schema.is(SkillOperationReason);
  for (const reason of Object.keys(COPY_REPAIR_REFUSAL_GUIDANCE)) {
    assert.isTrue(valid(reason), reason);
  }
});
