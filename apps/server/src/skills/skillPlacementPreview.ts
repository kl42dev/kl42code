// @effect-diagnostics-next-line nodeBuiltinImport:off -- Compose proved paths without filesystem access.
import * as NodePath from "node:path";

import * as Ops from "@t3tools/contracts/skillOperations";
import * as Schema from "effect/Schema";

import type { ProvedSetupTarget, ProvedTarget } from "./SkillMutationTarget.ts";
import type { PreparedCopyPacket } from "./skillCopyPacket.ts";
import type { CopyObservedTree, CopyPersistedPlan } from "./skillCopyRecovery.ts";
import type { ObserveSummaryWorkerResult } from "./skillMutationWorkerMain.ts";
import { toSkillWireTargetIdentity } from "./skillOperationHistory.ts";
import {
  COPY_REPAIR_UNREGISTERED_SLOT_GUIDANCE,
  type CopyRepairDispositionKind as Disposition,
  type CopyRepairObservedLeaf,
} from "./skillOperationRepairDecisions.ts";
import type { SetupForwardStepKind, SetupUndoStepKind } from "./skillSetupRecovery.ts";
import { SKILL_TREE_ARCHIVE_MAX_BYTES } from "./skillTreeArchive.ts";

export type ReadyPlacementPreview = Extract<Ops.SkillOperationPreviewResult, { kind: "ready" }>;
type Action = ReadyPlacementPreview["action"];
type Target = Ops.SkillOperationTargetPreview;
type TargetId = Ops.SkillOperationTargetIdentity;
type Image = Target["before"];
type Fingerprint = NonNullable<Image["treeFingerprint"]>;
const canUndo = { available: true } as const;
const cannotUndo = { available: false, reason: "undo-unavailable" } as const;
export const image = (entryKind: Image["entryKind"], fingerprint: Fingerprint | null = null) => ({
  entryKind,
  treeFingerprint: fingerprint,
});
const absent = image("absent");
type TargetChange = Pick<Target, "before" | "after"> &
  Partial<Pick<Target, "gitEffect" | "inverse">>;
const passiveTarget = { gitEffect: "none", inverse: cannotUndo } as const;
function targetAt(identity: TargetId, path: string, change: TargetChange): Target {
  const targetIdentity = toSkillWireTargetIdentity(identity);
  return { ...passiveTarget, targetIdentity, label: NodePath.basename(path), path, ...change };
}

const encodePreview = Schema.encodeUnknownOption(Ops.SkillOperationPreviewResult);
export const isValidPlacementPreview = (preview: Ops.SkillOperationPreviewResult) =>
  encodePreview(preview)._tag === "Some";

const ready = { kind: "ready", operationClass: "filesystem", readiness: [] } as const;
type Token = Pick<ReadyPlacementPreview, "reviewId" | "expiresAt">;
type PreviewBody = Omit<
  ReadyPlacementPreview,
  keyof Token | keyof typeof ready | "undo" | "setupAcknowledgement"
>;
export function placementPreview(body: PreviewBody) {
  return ({ reviewId, expiresAt }: Token): ReadyPlacementPreview => ({
    ...ready,
    reviewId,
    expiresAt,
    undo: body.targets[0]?.inverse ?? cannotUndo,
    ...body,
  });
}

export const copyAction = (mode: CopyPersistedPlan["mode"]): Action => {
  if (mode === "update-copy" || mode === "undo-update-copy")
    return { kind: "update", mode: "copy" };
  if (mode === "install-copy" || mode === "undo-remove-copy") return { kind: "install-copy" };
  return { kind: "remove-copy" };
};

export function copyTarget(
  proof: ProvedTarget,
  before: Image,
  after: Image,
  repair?: Disposition,
  ignoredByLinkRule = false,
) {
  const stageable = proof.git.kind === "owned" && repair !== "acknowledge" && !ignoredByLinkRule;
  return targetAt(proof.targetIdentity, NodePath.join(proof.parent.path, proof.leaf), {
    before,
    after,
    gitEffect: stageable ? "stageable-copy" : "none",
    inverse: repair === undefined ? canUndo : cannotUndo,
  });
}

type OwnedCopy = {
  readonly proved: ProvedTarget;
  readonly beforeTree: CopyObservedTree;
};

export function copyPreview(
  mode: CopyPersistedPlan["mode"],
  current: ProvedTarget | OwnedCopy,
  publication?: PreparedCopyPacket | Fingerprint,
  ignoredByLinkRule = false,
) {
  let before = absent;
  const proved = "beforeTree" in current ? current.proved : current;
  if ("beforeTree" in current) {
    const tree = current.beforeTree;
    const fingerprint =
      tree.classification === "edited" ? tree.rawFingerprint : tree.descriptorDigest;
    before = image("directory", fingerprint);
  }
  let after: Image = absent;
  let inverse: Target["inverse"] = canUndo;
  if (typeof publication === "string") after = image("directory", publication);
  if (typeof publication === "object") {
    after = preparedCopyImage(publication);
    if (publication.archiveBytes > SKILL_TREE_ARCHIVE_MAX_BYTES)
      inverse = { available: false, reason: "preimage-too-large" };
  }
  const direction = mode.startsWith("undo-") ? "undo" : "forward";
  const targets = [{ ...copyTarget(proved, before, after, undefined, ignoredByLinkRule), inverse }];
  return placementPreview({ action: copyAction(mode), direction, targets });
}

export function repairLeafImage(
  entry: ProvedTarget["entry"],
  leaf: CopyRepairObservedLeaf,
  observedKind: ObserveSummaryWorkerResult["kind"] | undefined,
  fingerprint?: Fingerprint,
): Image {
  if (leaf === "absent") return absent;
  if (observedKind === "tree-summary" || observedKind === "directory")
    return image("directory", fingerprint);
  if (observedKind === "file" || observedKind === "link") return image(observedKind);
  if (observedKind === "special") return image("other");
  const type = entry.kind === "present" ? entry.type : null;
  if (type === "Directory" && leaf !== "non-directory") return image("directory");
  return image(type === "File" ? "file" : type === "SymbolicLink" ? "link" : "other");
}

function preparedCopyImage(packet: PreparedCopyPacket): Image {
  const { files, revisionId } = packet.copyPlan.source;
  // The worker can add provenance to SKILL.md, the only rewritten file.
  const addedBytes = packet.totalBytes - files.reduce((total, file) => total + file.size, 0);
  return {
    ...image("directory", packet.descriptorDigest),
    revisionId,
    files: files.map(({ path, size, executable }) => ({
      relativePath: path,
      bytes: size + (path === "SKILL.md" ? addedBytes : 0),
      executable,
    })),
  };
}

export function setupPreview(
  proved: ProvedSetupTarget,
  steps: ReadonlyArray<SetupForwardStepKind | SetupUndoStepKind>,
  direction: "forward" | "undo",
) {
  const forward = direction === "forward";
  const targets = steps.map((step) => {
    const label = "." + step.replace(/^(create|remove)-/u, "").replace("-skills", "/skills");
    const alias = label === ".claude/skills";
    const entry = image(alias ? "link" : "directory");
    return targetAt(proved.targetIdentity, NodePath.join(proved.boundary.path, label), {
      before: forward ? absent : entry,
      after: forward ? entry : absent,
      gitEffect: forward && alias ? "stageable-alias" : "none",
      inverse: forward ? canUndo : cannotUndo,
    });
  });
  return placementPreview({ action: { kind: "setup" }, direction, targets });
}

export function refusedRepairSlots(action: Action, identity: TargetId, paths: readonly string[]) {
  // The slot scan establishes the presence of a name in a proved parent.
  const entry = image("other");
  const targets = paths.map((path) => targetAt(identity, path, { before: entry, after: entry }));
  const refusal = {
    kind: "refused",
    action,
    direction: "repair",
    targets,
    reason: "repair-manual-clear",
    correctiveAction: COPY_REPAIR_UNREGISTERED_SLOT_GUIDANCE,
  } as const;
  return isValidPlacementPreview(refusal) ? refusal : { ...refusal, targets: [] };
}
