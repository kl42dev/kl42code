import { assert, describe, it } from "@effect/vitest";
import type { SkillOperationStatus } from "@t3tools/contracts/skillOperations";

import {
  COPY_REFUSAL_GUIDANCE,
  classifyCopyTree,
  copyObservationLimitRefusal,
  decideCopyMutationAccess,
  decideCopyUndoPlan,
  isCopySummaryOverArchiveCap,
  minimumCopyArchiveBytes,
  type CopyMutationAction,
  type CopyTreeClassification,
  type CopyTreeClassificationInput,
  type CopyUndoPlanInput,
  type CopyUndoSourceStepSnapshot,
} from "./skillCopyDecisions.ts";
import {
  SKILL_TREE_ARCHIVE_MAX_BYTES,
  SKILL_TREE_ARCHIVE_MAX_DEPTH,
  SKILL_TREE_ARCHIVE_MAX_ENTRIES,
  SKILL_TREE_ARCHIVE_MAX_FILE_BYTES,
  SKILL_TREE_ARCHIVE_MAX_FILES,
  SKILL_TREE_ARCHIVE_MAX_PATH_BYTES,
  SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES,
} from "./skillTreeArchive.ts";

describe("skillCopyDecisions", () => {
  describe("Decision (a): Copy tree classification and mutation permissions", () => {
    const classificationCases: ReadonlyArray<{
      readonly label: string;
      readonly input: CopyTreeClassificationInput;
      readonly expected: CopyTreeClassification;
    }> = [
      {
        label: "not-ours ownership record",
        input: { ownership: "not-ours" },
        expected: "not-ours",
      },
      {
        label: "owned placement absent on disk",
        input: { ownership: "owned", disk: { kind: "absent" } },
        expected: "absent",
      },
      {
        label: "owned placement replaced by non-directory",
        input: { ownership: "owned", disk: { kind: "non-directory" } },
        expected: "replaced",
      },
      {
        label: "owned placement replaced by wrong-case leaf spelling (R-64)",
        input: { ownership: "owned", disk: { kind: "wrong-case" } },
        expected: "replaced",
      },
      {
        label: "owned placement replaced by different directory inode",
        input: { ownership: "owned", disk: { kind: "different-identity" } },
        expected: "replaced",
      },
      {
        label: "owned placement replaced by different inode carrying identical provenance (kept)",
        input: {
          ownership: "owned",
          disk: { kind: "different-identity", hasIdenticalProvenance: true },
        },
        expected: "replaced",
      },
      {
        label: "owned directory with matching installed raw fingerprint",
        input: {
          ownership: "owned",
          disk: { kind: "owned-directory", rawFingerprintMatchesInstalled: true },
        },
        expected: "unchanged",
      },
      {
        label: "owned directory with locally edited raw fingerprint",
        input: {
          ownership: "owned",
          disk: { kind: "owned-directory", rawFingerprintMatchesInstalled: false },
        },
        expected: "edited",
      },
    ];

    it.each(classificationCases)("classifies $label as $expected", ({ input, expected }) => {
      assert.strictEqual(classifyCopyTree(input), expected);
    });

    const permissionCases: ReadonlyArray<{
      readonly label: string;
      readonly action: CopyMutationAction;
      readonly classification: CopyTreeClassification;
      readonly overwriteEdited: boolean;
      readonly alreadyCurrentTarget: boolean;
      readonly expectedKind: "allow" | "unchanged" | "refuse";
      readonly expectedReason?: string;
      readonly expectedExactPreimageReview?: boolean;
    }> = [
      {
        label: "update unchanged to new revision (default)",
        action: "update-copy",
        classification: "unchanged",
        overwriteEdited: false,
        alreadyCurrentTarget: false,
        expectedKind: "allow",
        expectedExactPreimageReview: false,
      },
      {
        label: "update unchanged to new revision (overwriteEdited=true)",
        action: "update-copy",
        classification: "unchanged",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "allow",
        expectedExactPreimageReview: false,
      },
      {
        label: "update unchanged to already-current revision yields unchanged without review",
        action: "update-copy",
        classification: "unchanged",
        overwriteEdited: false,
        alreadyCurrentTarget: true,
        expectedKind: "unchanged",
        expectedReason: "already-current",
      },
      {
        label:
          "update unchanged to already-current revision with overwriteEdited=true still unchanged",
        action: "update-copy",
        classification: "unchanged",
        overwriteEdited: true,
        alreadyCurrentTarget: true,
        expectedKind: "unchanged",
        expectedReason: "already-current",
      },
      {
        label: "update edited Copy refused by default",
        action: "update-copy",
        classification: "edited",
        overwriteEdited: false,
        alreadyCurrentTarget: false,
        expectedKind: "refuse",
        expectedReason: "changed-copy",
      },
      {
        label: "update edited Copy at same revision refused by default",
        action: "update-copy",
        classification: "edited",
        overwriteEdited: false,
        alreadyCurrentTarget: true,
        expectedKind: "refuse",
        expectedReason: "changed-copy",
      },
      {
        label:
          "update edited Copy permitted with explicit overwriteEdited and exact preimage review",
        action: "update-copy",
        classification: "edited",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "allow",
        expectedExactPreimageReview: true,
      },
      {
        label: "update edited Copy back to same revision permitted with explicit overwriteEdited",
        action: "update-copy",
        classification: "edited",
        overwriteEdited: true,
        alreadyCurrentTarget: true,
        expectedKind: "allow",
        expectedExactPreimageReview: true,
      },
      {
        label: "remove unchanged Copy permitted by default",
        action: "remove-copy",
        classification: "unchanged",
        overwriteEdited: false,
        alreadyCurrentTarget: false,
        expectedKind: "allow",
        expectedExactPreimageReview: false,
      },
      {
        label: "remove edited Copy refused by default",
        action: "remove-copy",
        classification: "edited",
        overwriteEdited: false,
        alreadyCurrentTarget: false,
        expectedKind: "refuse",
        expectedReason: "changed-copy",
      },
      {
        label:
          "remove edited Copy permitted with explicit overwriteEdited and exact preimage review",
        action: "remove-copy",
        classification: "edited",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "allow",
        expectedExactPreimageReview: true,
      },
      {
        label: "update replaced Copy refused even with overwriteEdited=true",
        action: "update-copy",
        classification: "replaced",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "refuse",
        expectedReason: "target-conflict",
      },
      {
        label: "remove replaced Copy refused even with overwriteEdited=true",
        action: "remove-copy",
        classification: "replaced",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "refuse",
        expectedReason: "target-conflict",
      },
      {
        label: "update absent Copy refused even with overwriteEdited=true",
        action: "update-copy",
        classification: "absent",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "refuse",
        expectedReason: "target-unavailable",
      },
      {
        label: "remove absent Copy refused even with overwriteEdited=true",
        action: "remove-copy",
        classification: "absent",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "refuse",
        expectedReason: "target-unavailable",
      },
      {
        label: "update not-ours placement refused even with overwriteEdited=true",
        action: "update-copy",
        classification: "not-ours",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "refuse",
        expectedReason: "placement-unavailable",
      },
      {
        label: "remove not-ours placement refused even with overwriteEdited=true",
        action: "remove-copy",
        classification: "not-ours",
        overwriteEdited: true,
        alreadyCurrentTarget: false,
        expectedKind: "refuse",
        expectedReason: "placement-unavailable",
      },
    ];

    it.each(permissionCases)(
      "$label",
      ({
        action,
        classification,
        overwriteEdited,
        alreadyCurrentTarget,
        expectedKind,
        expectedReason,
        expectedExactPreimageReview,
      }) => {
        const decision = decideCopyMutationAccess({
          action,
          classification,
          overwriteEdited,
          alreadyCurrentTarget,
        });
        assert.strictEqual(decision.kind, expectedKind);
        if (decision.kind === "allow") {
          assert.strictEqual(decision.requiresExactPreimageReview, expectedExactPreimageReview);
        } else {
          assert.strictEqual(decision.reason, expectedReason);
          assert.isAbove(decision.guidance.length, 0);
        }
      },
    );
  });

  describe("Decision (b): Copy Undo inverse effects from source status and proved prefix", () => {
    const excludeStep = (
      ordinal: number,
      state: "pending" | "done" = "done",
      undoFormat: "none" | "tree-archive-v1" | "inline" = "none",
    ): CopyUndoSourceStepSnapshot => ({
      ordinal,
      kind: "ensure-git-exclude",
      state,
      receiptKind: state === "done" ? "git-exclude" : null,
      undoFormat,
    });
    const publishCopyStep = (
      ordinal: number,
      state: "pending" | "done" = "done",
      undoFormat: "none" | "tree-archive-v1" | "inline" = "none",
    ): CopyUndoSourceStepSnapshot => ({
      ordinal,
      kind: "publish-copy",
      state,
      receiptKind: state === "done" ? "tree" : null,
      undoFormat,
    });
    const publishArchiveStep = (
      ordinal: number,
      state: "pending" | "done" = "done",
      undoFormat: "none" | "tree-archive-v1" | "inline" = "none",
    ): CopyUndoSourceStepSnapshot => ({
      ordinal,
      kind: "publish-archive",
      state,
      receiptKind: state === "done" ? "tree" : null,
      undoFormat,
    });
    const quarantineStep = (
      ordinal: number,
      state: "pending" | "done" = "done",
      undoFormat: "none" | "tree-archive-v1" | "inline" = "tree-archive-v1",
    ): CopyUndoSourceStepSnapshot => ({
      ordinal,
      kind: "quarantine-copy",
      state,
      receiptKind: state === "done" ? "tree" : null,
      undoFormat,
    });
    const discardStep = (
      ordinal: number,
      state: "pending" | "done" = "done",
      undoFormat: "none" | "tree-archive-v1" | "inline" = "none",
    ): CopyUndoSourceStepSnapshot => ({
      ordinal,
      kind: "discard-quarantine",
      state,
      receiptKind: state === "done" ? "absent" : null,
      undoFormat,
    });

    const runnableCases: ReadonlyArray<{
      readonly label: string;
      readonly input: CopyUndoPlanInput;
      readonly expected: {
        readonly undoMode: "undo-install-copy" | "undo-update-copy" | "undo-remove-copy";
        readonly requiresSourceArchive: boolean;
        readonly sourceArchiveStepOrdinal: number | null;
        readonly capturesOwnPreimage: boolean;
        readonly treeSteps: ReadonlyArray<
          "quarantine-copy" | "publish-archive" | "discard-quarantine"
        >;
        readonly placementEffect: "delete" | "update" | "insert";
      };
    }> = [
      {
        label: "applied 1-step install-copy runs removal with own capture",
        input: {
          sourceMode: "install-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [publishCopyStep(0)],
        },
        expected: {
          undoMode: "undo-install-copy",
          requiresSourceArchive: false,
          sourceArchiveStepOrdinal: null,
          capturesOwnPreimage: true,
          treeSteps: ["quarantine-copy", "discard-quarantine"],
          placementEffect: "delete",
        },
      },
      {
        label:
          "applied 2-step install-copy (with ensure-git-exclude) runs removal with own capture",
        input: {
          sourceMode: "install-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [excludeStep(0), publishCopyStep(1)],
        },
        expected: {
          undoMode: "undo-install-copy",
          requiresSourceArchive: false,
          sourceArchiveStepOrdinal: null,
          capturesOwnPreimage: true,
          treeSteps: ["quarantine-copy", "discard-quarantine"],
          placementEffect: "delete",
        },
      },
      {
        label:
          "applied 3-step update-copy runs archive update with own capture (archive at ordinal 0)",
        input: {
          sourceMode: "update-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0), publishCopyStep(1), discardStep(2)],
        },
        expected: {
          undoMode: "undo-update-copy",
          requiresSourceArchive: true,
          sourceArchiveStepOrdinal: 0,
          capturesOwnPreimage: true,
          treeSteps: ["quarantine-copy", "publish-archive", "discard-quarantine"],
          placementEffect: "update",
        },
      },
      {
        label: "applied 4-step update-copy (with ensure-git-exclude) reads archive at ordinal 1",
        input: {
          sourceMode: "update-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [excludeStep(0), quarantineStep(1), publishCopyStep(2), discardStep(3)],
        },
        expected: {
          undoMode: "undo-update-copy",
          requiresSourceArchive: true,
          sourceArchiveStepOrdinal: 1,
          capturesOwnPreimage: true,
          treeSteps: ["quarantine-copy", "publish-archive", "discard-quarantine"],
          placementEffect: "update",
        },
      },
      {
        label:
          "applied 2-step remove-copy runs publish-archive with NO own capture (archive at ordinal 0)",
        input: {
          sourceMode: "remove-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0), discardStep(1)],
        },
        expected: {
          undoMode: "undo-remove-copy",
          requiresSourceArchive: true,
          sourceArchiveStepOrdinal: 0,
          capturesOwnPreimage: false,
          treeSteps: ["publish-archive"],
          placementEffect: "insert",
        },
      },
      {
        label: "applied 3-step remove-copy (with ensure-git-exclude) reads archive at ordinal 1",
        input: {
          sourceMode: "remove-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [excludeStep(0), quarantineStep(1), discardStep(2)],
        },
        expected: {
          undoMode: "undo-remove-copy",
          requiresSourceArchive: true,
          sourceArchiveStepOrdinal: 1,
          capturesOwnPreimage: false,
          treeSteps: ["publish-archive"],
          placementEffect: "insert",
        },
      },
      {
        label: "applied undo-install-copy can itself be undone by publishing its saved archive",
        input: {
          sourceMode: "undo-install-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0), discardStep(1)],
        },
        expected: {
          undoMode: "undo-remove-copy",
          requiresSourceArchive: true,
          sourceArchiveStepOrdinal: 0,
          capturesOwnPreimage: false,
          treeSteps: ["publish-archive"],
          placementEffect: "insert",
        },
      },
      {
        label: "applied undo-update-copy can itself be undone by archive update with own capture",
        input: {
          sourceMode: "undo-update-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0), publishArchiveStep(1), discardStep(2)],
        },
        expected: {
          undoMode: "undo-update-copy",
          requiresSourceArchive: true,
          sourceArchiveStepOrdinal: 0,
          capturesOwnPreimage: true,
          treeSteps: ["quarantine-copy", "publish-archive", "discard-quarantine"],
          placementEffect: "update",
        },
      },
      {
        label: "applied undo-remove-copy can itself be undone by removal with own capture",
        input: {
          sourceMode: "undo-remove-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [publishArchiveStep(0)],
        },
        expected: {
          undoMode: "undo-install-copy",
          requiresSourceArchive: false,
          sourceArchiveStepOrdinal: null,
          capturesOwnPreimage: true,
          treeSteps: ["quarantine-copy", "discard-quarantine"],
          placementEffect: "delete",
        },
      },
    ];

    it.each(runnableCases)("$label", ({ input, expected }) => {
      const decision = decideCopyUndoPlan(input);
      assert.strictEqual(decision.kind, "run-undo");
      if (decision.kind === "run-undo") {
        assert.deepStrictEqual(decision, { kind: "run-undo", ...expected });
        assert.strictEqual(
          decision.capturesOwnPreimage,
          decision.treeSteps.some((step) => step === "quarantine-copy"),
        );
      }
    });

    const nonUndoableStatuses: ReadonlyArray<SkillOperationStatus> = [
      "pending",
      "conflict",
      "repair-required",
      "retired",
    ];

    it.each(nonUndoableStatuses)("refuses source with status %s", (status) => {
      const decision = decideCopyUndoPlan({
        sourceMode: "update-copy",
        status,
        undoneByOpId: null,
        activeInverseChildStatus: "none",
        steps: [quarantineStep(0), publishCopyStep(1), discardStep(2)],
      });
      assert.strictEqual(decision.kind, "refuse");
      if (decision.kind === "refuse") {
        assert.strictEqual(decision.reason, "undo-unavailable");
        assert.strictEqual(decision.detail, "status-not-undoable");
      }
    });

    const refusalCases: ReadonlyArray<{
      readonly label: string;
      readonly input: CopyUndoPlanInput;
      readonly expectedReason: "already-undone" | "target-conflict" | "undo-unavailable";
      readonly expectedDetail: string;
    }> = [
      {
        label: "already undone via undoneByOpId",
        input: {
          sourceMode: "install-copy",
          status: "applied",
          undoneByOpId: "b".repeat(32),
          activeInverseChildStatus: "none",
          steps: [publishCopyStep(0)],
        },
        expectedReason: "already-undone",
        expectedDetail: "already-undone",
      },
      {
        label: "already undone via applied inverse child",
        input: {
          sourceMode: "remove-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "applied",
          steps: [quarantineStep(0), discardStep(1)],
        },
        expectedReason: "already-undone",
        expectedDetail: "already-undone",
      },
      {
        label: "pending inverse child conflicts",
        input: {
          sourceMode: "update-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "pending",
          steps: [quarantineStep(0), publishCopyStep(1), discardStep(2)],
        },
        expectedReason: "target-conflict",
        expectedDetail: "active-inverse-child",
      },
      {
        label: "repair-required inverse child conflicts",
        input: {
          sourceMode: "update-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "repair-required",
          steps: [quarantineStep(0), publishCopyStep(1), discardStep(2)],
        },
        expectedReason: "target-conflict",
        expectedDetail: "active-inverse-child",
      },
      {
        label: "partial install-copy with exclude-only prefix has no invertible Copy effect",
        input: {
          sourceMode: "install-copy",
          status: "partial",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [excludeStep(0, "done"), publishCopyStep(1, "pending")],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "exclude-only-partial",
      },
      {
        label: "partial update-copy with exclude-only prefix has no invertible Copy effect",
        input: {
          sourceMode: "update-copy",
          status: "partial",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [
            excludeStep(0, "done"),
            quarantineStep(1, "pending"),
            publishCopyStep(2, "pending"),
            discardStep(3, "pending"),
          ],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "exclude-only-partial",
      },
      {
        label: "partial remove-copy with exclude-only prefix has no invertible Copy effect",
        input: {
          sourceMode: "remove-copy",
          status: "partial",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [excludeStep(0, "done"), quarantineStep(1, "pending"), discardStep(2, "pending")],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "exclude-only-partial",
      },
      {
        label: "partial update-copy with incomplete quarantine prefix is uninvertible",
        input: {
          sourceMode: "update-copy",
          status: "partial",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [
            quarantineStep(0, "done"),
            publishCopyStep(1, "pending"),
            discardStep(2, "pending"),
          ],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "uninvertible-prefix",
      },
      {
        label: "applied update-copy missing tree archive on quarantine step",
        input: {
          sourceMode: "update-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0, "done", "none"), publishCopyStep(1), discardStep(2)],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "missing-source-archive",
      },
      {
        label: "applied remove-copy missing tree archive on quarantine step",
        input: {
          sourceMode: "remove-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0, "done", "none"), discardStep(1)],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "missing-source-archive",
      },
      {
        label: "applied install-copy with non-tree receipt is rejected",
        input: {
          sourceMode: "install-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [
            {
              ordinal: 0,
              kind: "publish-copy",
              state: "done",
              receiptKind: "absent",
              undoFormat: "none",
            },
          ],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "invalid-receipts",
      },
      {
        label: "applied install-copy with unexpected inline undo reference is rejected (R-87)",
        input: {
          sourceMode: "install-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [publishCopyStep(0, "done", "inline")],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "invalid-receipts",
      },
      {
        label: "applied install-copy with inline undo on ensure-git-exclude is rejected (R-87)",
        input: {
          sourceMode: "install-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [excludeStep(0, "done", "inline"), publishCopyStep(1)],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "invalid-receipts",
      },
      {
        label: "applied update-copy with inline undo format on quarantine step is rejected (R-87)",
        input: {
          sourceMode: "update-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0, "done", "inline"), publishCopyStep(1), discardStep(2)],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "invalid-receipts",
      },
      {
        label: "applied remove-copy with inline undo format on quarantine step is rejected (R-87)",
        input: {
          sourceMode: "remove-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0, "done", "inline"), discardStep(1)],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "invalid-receipts",
      },
      {
        label: "applied update-copy with unexpected inline undo on discard step is rejected (R-87)",
        input: {
          sourceMode: "update-copy",
          status: "applied",
          undoneByOpId: null,
          activeInverseChildStatus: "none",
          steps: [quarantineStep(0), publishCopyStep(1), discardStep(2, "done", "inline")],
        },
        expectedReason: "undo-unavailable",
        expectedDetail: "invalid-receipts",
      },
    ];

    it.each(refusalCases)("$label", ({ input, expectedReason, expectedDetail }) => {
      const decision = decideCopyUndoPlan(input);
      assert.strictEqual(decision.kind, "refuse");
      if (decision.kind === "refuse") {
        assert.strictEqual(decision.reason, expectedReason);
        assert.strictEqual(decision.detail, expectedDetail);
        assert.isAbove(decision.guidance.length, 0);
      }
    });
  });

  describe("Archive size lower bound helper", () => {
    it("never overestimates and rejects trees guaranteed above 16 MiB", () => {
      assert.strictEqual(minimumCopyArchiveBytes({ entryCount: 1, totalBytes: 0 }), 30);
      assert.strictEqual(minimumCopyArchiveBytes({ entryCount: 2, totalBytes: 100 }), 141);
      assert.isFalse(
        isCopySummaryOverArchiveCap({
          entryCount: 2,
          totalBytes: SKILL_TREE_ARCHIVE_MAX_BYTES - 100,
        }),
      );
      assert.isTrue(
        isCopySummaryOverArchiveCap({ entryCount: 2, totalBytes: SKILL_TREE_ARCHIVE_MAX_BYTES }),
      );
      for (const message of Object.values(COPY_REFUSAL_GUIDANCE)) {
        assert.isAbove(message.trim().length, 0);
      }
    });

    it("renders Copy observation limit guidance from the archive codec constants (P3-1)", () => {
      const pathRefusal = copyObservationLimitRefusal("path-length");
      assert.strictEqual(pathRefusal.reason, "limit");
      assert.include(
        pathRefusal.guidance,
        `${String(SKILL_TREE_ARCHIVE_MAX_PATH_BYTES).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")}-byte full relative path`,
      );
      assert.include(pathRefusal.guidance, `${SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES} bytes`);
      assert.notInclude(pathRefusal.guidance, "255-byte archive path");

      const segmentRefusal = copyObservationLimitRefusal("segment-length");
      assert.strictEqual(segmentRefusal.reason, "limit");
      assert.include(
        segmentRefusal.guidance,
        `${SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES}-byte segment`,
      );
      assert.include(
        segmentRefusal.guidance,
        `${String(SKILL_TREE_ARCHIVE_MAX_PATH_BYTES).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")} bytes`,
      );

      const fileRefusal = copyObservationLimitRefusal("file-bytes");
      assert.strictEqual(fileRefusal.reason, "preimage-too-large");
      assert.include(
        fileRefusal.guidance,
        `${SKILL_TREE_ARCHIVE_MAX_FILE_BYTES / (1024 * 1024)} MiB`,
      );

      const archiveRefusal = copyObservationLimitRefusal("archive-bytes");
      assert.strictEqual(archiveRefusal.reason, "preimage-too-large");
      assert.include(
        archiveRefusal.guidance,
        `${SKILL_TREE_ARCHIVE_MAX_BYTES / (1024 * 1024)} MiB`,
      );

      const totalRefusal = copyObservationLimitRefusal("total-bytes");
      assert.strictEqual(totalRefusal.reason, "preimage-too-large");
      assert.include(totalRefusal.guidance, "32 MiB");
      assert.include(totalRefusal.guidance, `${SKILL_TREE_ARCHIVE_MAX_BYTES / (1024 * 1024)} MiB`);

      const filesRefusal = copyObservationLimitRefusal("file-count");
      assert.strictEqual(filesRefusal.reason, "limit");
      assert.include(filesRefusal.guidance, `${SKILL_TREE_ARCHIVE_MAX_FILES}-file`);

      const entriesRefusal = copyObservationLimitRefusal("entry-count");
      assert.strictEqual(entriesRefusal.reason, "limit");
      assert.include(
        entriesRefusal.guidance,
        `${String(SKILL_TREE_ARCHIVE_MAX_ENTRIES).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")}-entry`,
      );

      const depthRefusal = copyObservationLimitRefusal("depth");
      assert.strictEqual(depthRefusal.reason, "limit");
      assert.include(depthRefusal.guidance, `${SKILL_TREE_ARCHIVE_MAX_DEPTH}-level`);
    });
  });
});
