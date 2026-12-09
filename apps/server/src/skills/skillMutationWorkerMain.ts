// oxlint-disable t3code/no-global-process-runtime -- Dedicated child IPC entrypoint outside the server layer.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Worker verifies Library CAS blobs directly off the server loop.
import * as NodeFS from "node:fs";

import {
  LibraryComponentId,
  LibraryContentDigest as Digest,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import {
  SkillOperationId as OpId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { parseFrontmatter } from "../library/libraryProjectionPlan.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import { SKILL_MATERIALIZATION_LIMITS as LIMITS } from "../library/librarySkillMaterializationPlan.ts";
import { prepareCopyProvenance, type CopyProvenanceFileInput } from "./skillCopyProvenance.ts";
import {
  isSkillParkLeaf,
  isSkillParkOriginalRoot,
  type ProvedSetupParents,
  type ProvedTarget,
} from "./SkillMutationTarget.ts";
import { SkillCheckoutRequestedDestinationSchema } from "./skillCheckoutWitness.ts";
import { SkillTreeIdentity, pickSkillTreeIdentity, sameIdentity } from "./skillIdentity.ts";
import * as Tree from "./SkillMutationTree.ts";
import {
  decodeSkillTreeArchive,
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
  SKILL_TREE_ARCHIVE_MAX_ENTRIES,
  SKILL_TREE_ARCHIVE_MAX_FILES,
  SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES,
  SKILL_TREE_ARCHIVE_VERSION,
} from "./skillTreeArchive.ts";
import {
  isSkillTreeNativeError,
  openSkillTreeNative,
  SkillTreeNativeError,
  type SkillTreeNative,
} from "./skillTreeNative.ts";
import {
  holdDescriptor,
  SkillTreeObservationError,
  SkillTreeObservationLimitKindSchema,
  summarizeSkillTreeImage,
  type LinkObservation,
  type SkillTreeSummary,
} from "./skillTreeObservation.ts";

export const SKILL_WORKER_COMMAND = "__skill-mutation-worker";
const MAX_PATH = 4_096;
const MAX_PORTABLE_PATH = 1_024;
const MAX_TREE_ENTRIES = LIMITS.maxFiles * (LIMITS.maxDepth + 1) + 1;
export const SKILL_WORKER_MAX_METADATA_BYTES =
  LIMITS.maxFiles * (MAX_PORTABLE_PATH + 128) + 64 * 1024;
const MAX_REPLY = MAX_TREE_ENTRIES * (384 + MAX_PORTABLE_PATH) + 4_096;
export const SKILL_WORKER_MAX_REPLY_BYTES = MAX_REPLY;
export const WORKER_CHILD_ERROR_REASONS = [
  "conflict",
  "repair-required",
  "unsupported",
  "io",
  "message-too-large",
  "invalid-job",
  "result-undeliverable",
] as const;

type TreeSvc = Tree.SkillMutationTree["Service"];
type TreeErr = Effect.Error<ReturnType<TreeSvc["publishCopy"]>>;

const { Struct, Union, Literal: Lit, Literals: Lits, optionalKey: opt, Array: Arr } = Schema;
const { NullOr, String: Str, Int, BigInt: Big, decodeUnknownOption: dec } = Schema;
const NonNeg = Int.check(Schema.isGreaterThanOrEqualTo(0));
const Pos = Int.check(Schema.isGreaterThanOrEqualTo(1));
const IdS = SkillTreeIdentity;
const DirS = Struct({ path: Str.check(Schema.isPattern(/^\/[^\0]*$/u)), identity: IdS });
const AbsentS = Struct({ kind: Lit("absent") });
const RootSlotS = Struct({ operationId: OpId, kind: Lits(["stage", "quarantine"]) });
const SlotS = Struct({ operationId: OpId, kind: Lits(["stage", "quarantine", "swap"]) });
const PreS = Struct({ identity: IdS, digest: Digest });
const RootKinds = Lits([
  ".agents/skills",
  ".claude/skills",
  ".config/opencode/skills",
  ".gemini/config/skills",
  ".opencode/skills",
]);
const FileTypes = Lits([
  "File",
  "Directory",
  "SymbolicLink",
  "BlockDevice",
  "CharacterDevice",
  "FIFO",
  "Socket",
  "Unknown",
]);
const EntryS = Union([
  AbsentS,
  Struct({ kind: Lit("present"), type: FileTypes, identity: IdS, linkTarget: opt(Str) }),
]);
const TargetProofS = Struct({
  rootKind: RootKinds,
  boundary: DirS,
  parents: Arr(DirS),
  parent: DirS,
  leaf: Str,
  entry: EntryS,
  sourceDefinition: NullOr(Struct({ name: Str, identity: IdS })),
}).check(Schema.makeFilter((p) => p.parents.length === p.rootKind.split("/").length));
const SetupProofS = Struct({
  rootKind: opt(Schema.Never),
  boundary: DirS,
  parents: Schema.Tuple([NullOr(DirS), NullOr(DirS)]),
});
const SetupImageS = Schema.Tuple([NullOr(IdS), NullOr(IdS)]);
const ParkSeal = Str.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const ParkParentFields = {
  boundary: DirS,
  parkedRoot: Lit(".agents/skills-off"),
  parkedParents: Schema.Tuple([NullOr(DirS), NullOr(DirS)]).check(
    Schema.makeFilter(([agents, off]) => agents !== null || off === null),
  ),
};
const ParkParentAnchorS = Struct(ParkParentFields);
const ParkParentProofS = Struct({
  ...ParkParentFields,
  targetIdentity: SkillOperationTargetIdentity,
  observedAt: ParkSeal,
});
const ParkParentImageS = SetupImageS.check(
  Schema.makeFilter(([agents, off]) => agents !== null || off === null),
);
const ParkEndpointFields = {
  ...ParkParentFields,
  destination: SkillCheckoutRequestedDestinationSchema,
  originalRoot: RootKinds,
  originalParents: Arr(NullOr(DirS)).check(Schema.isMaxLength(3)),
  leaf: Str.check(Schema.makeFilter(isSkillParkLeaf)),
  targetIdentity: SkillOperationTargetIdentity,
  scope: Lits(["environment", "registered", "worktree"]),
  locatorSeal: ParkSeal,
};
const ParkEndpointsS = Struct(ParkEndpointFields);
const ParkMoveS = Struct({
  ...ParkEndpointFields,
  direction: Lits(["park", "restore"]),
  observedAt: ParkSeal,
  sourceIdentity: IdS,
  sourceDefinition: Struct({
    name: Str.check(Schema.makeFilter((name) => name.toLowerCase() === "skill.md")),
    identity: IdS,
  }),
});
const SetupDirectoryTargetS = Lits(["agents", "agents-skills", "claude"]);
const LinkS = Struct({ kind: Lit("link"), target: Str, identity: IdS });
const NonLinkEntryS = Struct({ kind: Lits(["file", "directory", "special"]), identity: IdS });
const LinkObservationS = Union([AbsentS, LinkS, NonLinkEntryS, Struct({ kind: Lit("other") })]);
const SetupDirectoryObservationS = Union([
  AbsentS,
  Struct({
    kind: Lit("directory"),
    identity: IdS,
    mode: Int,
    empty: Schema.Boolean,
    hasOtherEntries: Schema.Boolean,
  }),
  Struct({
    kind: Lit("unexpected"),
    entryKind: Lits(["file", "link", "special", "cross-device", "nested-repository"]),
  }),
]);
const SetupAliasObservationS = Union([
  AbsentS,
  LinkS,
  Struct({ kind: Lits(["file", "directory", "special"]), identity: IdS }),
  Struct({ kind: Lit("unexpected"), entryKind: Lit("cross-device") }),
]);
const SetupObservationS = Struct({
  boundary: IdS,
  agents: SetupDirectoryObservationS,
  agentsSkills: SetupDirectoryObservationS,
  claude: SetupDirectoryObservationS,
  claudeSkills: SetupAliasObservationS,
});
const AnyProofS = Union([TargetProofS, SetupProofS]);
const CopyPlanS = Struct({
  descriptorDigest: Digest,
  files: Arr(Struct({ path: Str, bytes: Schema.Uint8Array, executable: Schema.Boolean })),
});
const CopyLibraryFileDescriptorS = Struct({
  path: Str,
  sha256: Digest,
  size: NonNeg,
  executable: Schema.Boolean,
});
const CopyLibrarySourceS = Struct({
  blobsDir: Str.check(Schema.isPattern(/^\/[^\0]*$/u)),
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  spaceHint: opt(Str),
  files: Arr(CopyLibraryFileDescriptorS),
});
const CopyLibraryPublishPlanS = Struct({
  kind: Lit("library"),
  descriptorDigest: Digest,
  source: CopyLibrarySourceS,
});
const PublishCopyPlanS = Union([CopyPlanS, CopyLibraryPublishPlanS]);
const ArchiveFileNameS = Str.check(
  Schema.makeFilter((name) => {
    if (
      name === "" ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      name.includes("\0") ||
      !name.isWellFormed()
    ) {
      return false;
    }
    return Buffer.byteLength(name, "utf8") <= SKILL_TREE_ARCHIVE_MAX_SEGMENT_BYTES;
  }),
);
const ArchiveFileDestinationS = Struct({
  directory: DirS,
  fileName: ArchiveFileNameS,
});
const ArchiveFileSourceS = Struct({
  directory: DirS,
  fileName: ArchiveFileNameS,
  sha256: Digest,
  byteLength: NonNeg,
});
const PrepareCopyFailureReasonS = Lits([
  "revision-corrupt",
  "invalid-input",
  "invalid-frontmatter",
  "unsupported-layout",
  "limit",
]);
const PrepareCopyResultS = Union([
  Struct({
    ok: Lit(true),
    provenanceKind: Lits(["frontmatter", "db-only"]),
    portableDigest: NullOr(Str),
    descriptorDigest: Digest,
    fileCount: NonNeg,
    totalBytes: NonNeg,
  }),
  Struct({
    ok: Lit(false),
    reason: PrepareCopyFailureReasonS,
    detail: Str,
  }),
]);
const TargetOp = { proof: TargetProofS, operationId: OpId };
const JobS = Union([
  Struct({ op: Lit("createParkParent"), proof: ParkParentProofS, expected: ParkParentImageS }),
  Struct({ op: Lit("moveParkTree"), proof: ParkMoveS, expected: PreS }),
  Struct({ op: Lit("observeParkParent"), proof: ParkParentAnchorS }),
  Struct({ op: Lit("observeParkEndpoints"), proof: ParkEndpointsS }),
  Struct({ op: Lit("prepareCopy"), input: CopyLibrarySourceS }),
  Struct({ op: Lit("publishCopy"), ...TargetOp, expected: AbsentS, plan: PublishCopyPlanS }),
  Struct({
    op: Lit("captureTree"),
    proof: TargetProofS,
    destination: ArchiveFileDestinationS,
    expected: opt(PreS),
    maxArchiveBytes: opt(NonNeg),
  }),
  Struct({
    op: Lit("publishArchive"),
    ...TargetOp,
    expected: AbsentS,
    archive: ArchiveFileSourceS,
  }),
  Struct({
    op: Lit("verifyArchive"),
    archive: ArchiveFileSourceS,
  }),
  Struct({ op: Lit("placeLink"), proof: TargetProofS, expected: AbsentS, materialized: Str }),
  Struct({
    op: Lit("replaceLink"),
    proof: TargetProofS,
    expected: LinkS,
    materialized: Str,
    operationId: OpId,
  }),
  Struct({ op: Lit("removeLink"), proof: TargetProofS, expected: LinkS }),
  Struct({
    op: Lit("observeLink"),
    proof: TargetProofS,
    slot: opt(Struct({ kind: Lit("swap"), operationId: OpId })),
  }),
  Struct({ op: Lit("observe"), proof: TargetProofS, slot: opt(SlotS) }),
  Struct({ op: Lit("observe"), proof: SetupProofS, slot: RootSlotS }),
  Struct({ op: Lit("observeEntries"), proof: TargetProofS, slot: opt(SlotS) }),
  Struct({ op: Lit("observeEntries"), proof: SetupProofS, slot: RootSlotS }),
  Struct({ op: Lit("quarantine"), ...TargetOp, expected: PreS }),
  Struct({ op: Lit("restore"), ...TargetOp, expected: AbsentS, quarantined: PreS }),
  Struct({
    op: Lit("discard"),
    proof: AnyProofS,
    expected: PreS,
    operationId: OpId,
    archive: opt(ArchiveFileSourceS),
  }),
  Struct({ op: Lit("listLeftovers"), proof: AnyProofS }),
  Struct({ op: Lit("createSetupParent"), proof: SetupProofS, expected: SetupImageS }),
  Struct({ op: Lit("createSetupClaudeParent"), proof: SetupProofS, expected: SetupImageS }),
  Struct({
    op: Lit("createSetupClaudeAlias"),
    proof: SetupProofS,
    expected: SetupImageS,
    claudeParent: IdS,
  }),
  Struct({
    op: Lit("removeSetupClaudeAlias"),
    proof: SetupProofS,
    claudeParent: IdS,
    expected: LinkS,
  }),
  Struct({
    op: Lit("removeSetupDirectory"),
    proof: SetupProofS,
    target: SetupDirectoryTargetS,
    expected: IdS,
  }),
  Struct({ op: Lit("observeSetup"), proof: SetupProofS, includeClaude: opt(Schema.Boolean) }),
]);
const EnvelopeS = Struct({ type: Lit("job"), id: Pos, job: Schema.Unknown });
const SerializedErrorS = Struct({
  reason: Lits(WORKER_CHILD_ERROR_REASONS),
  native: opt(Struct({ call: Str, reason: SkillTreeNativeError.fields.reason, code: opt(Str) })),
  observation: opt(
    Struct({
      reason: SkillTreeObservationError.fields.reason,
      limitKind: opt(SkillTreeObservationLimitKindSchema),
    }),
  ),
  fileMayRemain: opt(Lit(true)),
}).check(Schema.makeFilter((e) => !(e.native !== undefined && e.observation !== undefined)));
const StatA = { path: Str, ...IdS.fields, mode: Int };
const StatB = { nlink: Int, size: Big, mtime: Big, ctime: Big };
const TreeEntryS = Union([
  Struct({ ...StatA, ...StatB, kind: Lit("directory"), sha256: Schema.Null }),
  Struct({ ...StatA, ...StatB, kind: Lit("file"), sha256: Digest }),
]);
const TreeImageS = Struct({
  kind: Lit("tree"),
  identity: IdS,
  digest: Digest,
  descriptorDigest: Digest,
  rawFingerprint: Digest,
  entries: Arr(TreeEntryS),
});
const TreeSummaryS = Struct({
  kind: Lit("tree-summary"),
  identity: IdS,
  digest: Digest,
  descriptorDigest: Digest,
  rawFingerprint: Digest,
  entryCount: Int.check(Schema.isBetween({ minimum: 1, maximum: SKILL_TREE_ARCHIVE_MAX_ENTRIES })),
  fileCount: Int.check(Schema.isBetween({ minimum: 0, maximum: SKILL_TREE_ARCHIVE_MAX_FILES })),
  directoryCount: Int.check(
    Schema.isBetween({ minimum: 1, maximum: SKILL_TREE_ARCHIVE_MAX_ENTRIES }),
  ),
  totalBytes: Int.check(Schema.isBetween({ minimum: 0, maximum: LIMITS.maxTotalBytes })),
});
const CapturedArchiveSummaryS = Struct({
  version: Lit(SKILL_TREE_ARCHIVE_VERSION),
  sha256: Digest,
  byteLength: Int.check(
    Schema.isBetween({
      minimum: SKILL_TREE_ARCHIVE_HEADER_BYTES,
      maximum: SKILL_TREE_ARCHIVE_MAX_BYTES,
    }),
  ),
  fileIdentity: IdS,
  entryCount: Int.check(Schema.isBetween({ minimum: 1, maximum: SKILL_TREE_ARCHIVE_MAX_ENTRIES })),
  fileCount: Int.check(Schema.isBetween({ minimum: 0, maximum: SKILL_TREE_ARCHIVE_MAX_FILES })),
  directoryCount: Int.check(
    Schema.isBetween({ minimum: 1, maximum: SKILL_TREE_ARCHIVE_MAX_ENTRIES }),
  ),
});
const CaptureTreeResultS = Union([
  Struct({
    kind: Lit("captured"),
    image: TreeSummaryS,
    archive: CapturedArchiveSummaryS,
  }),
  Struct({
    kind: Lit("too-large"),
    limitBytes: Int.check(Schema.isBetween({ minimum: 0, maximum: SKILL_TREE_ARCHIVE_MAX_BYTES })),
    requiredBytes: Pos,
    path: Str,
  }),
  Struct({
    kind: Lit("not-reproducible"),
    reason: Lit("folded-sibling-collision"),
    path: Str,
    conflictingPath: Str,
  }),
]);
const SkillTreeArchiveErrorReasonS = Lits([
  "truncated",
  "trailing-bytes",
  "invalid-magic",
  "unsupported-version",
  "unsupported-flags",
  "too-large",
  "invalid-entry-count",
  "invalid-entry-kind",
  "invalid-record-reserved",
  "invalid-mode",
  "invalid-root",
  "invalid-directory-payload",
  "invalid-path",
  "duplicate-path",
  "folded-sibling-collision",
  "unsorted-entries",
  "missing-parent",
  "limit-exceeded",
]);
const VerifyArchiveResultS = Union([
  Struct({
    ok: Lit(true),
    version: Lit(SKILL_TREE_ARCHIVE_VERSION),
    sha256: Digest,
    byteLength: Int.check(
      Schema.isBetween({
        minimum: SKILL_TREE_ARCHIVE_HEADER_BYTES,
        maximum: SKILL_TREE_ARCHIVE_MAX_BYTES,
      }),
    ),
    entryCount: Int.check(
      Schema.isBetween({ minimum: 1, maximum: SKILL_TREE_ARCHIVE_MAX_ENTRIES }),
    ),
    fileCount: Int.check(Schema.isBetween({ minimum: 0, maximum: SKILL_TREE_ARCHIVE_MAX_FILES })),
    directoryCount: Int.check(
      Schema.isBetween({ minimum: 1, maximum: SKILL_TREE_ARCHIVE_MAX_ENTRIES }),
    ),
    totalBytes: Int.check(Schema.isBetween({ minimum: 0, maximum: LIMITS.maxTotalBytes })),
  }),
  Struct({
    ok: Lit(false),
    reason: Lits([
      "directory-mismatch",
      "missing",
      "invalid-file",
      "size-mismatch",
      "digest-mismatch",
    ]),
  }),
  Struct({
    ok: Lit(false),
    reason: Lit("invalid-archive"),
    archiveReason: SkillTreeArchiveErrorReasonS,
  }),
]);
const ObserveResultS = Union([
  AbsentS,
  LinkS,
  Struct({ kind: Lits(["file", "directory", "special"]), identity: IdS }),
  TreeImageS,
]);
const ObserveSummaryResultS = Union([
  AbsentS,
  LinkS,
  Struct({ kind: Lits(["file", "directory", "special"]), identity: IdS }),
  TreeSummaryS,
]);
const ParkEndpointsResultS = Struct({
  original: ObserveSummaryResultS,
  parked: ObserveSummaryResultS,
});
export type ParkEndpointsWorkerResult = typeof ParkEndpointsResultS.Type;
const ResHead = { type: Lit("result"), id: Pos, copyMaskProbes: NonNeg };
const WorkerMessageS = Union([
  Struct({ type: Lit("ready"), copyMaskProbes: NonNeg }),
  Struct({ type: Lit("started"), id: Pos }),
  Struct({ ...ResHead, ok: Lit(false), error: SerializedErrorS }),
  Struct({ ...ResHead, ok: Lit(true), value: Schema.Unknown }),
]);

type TargetProof = typeof TargetProofS.Type;
type SetupProof = typeof SetupProofS.Type;
type Job = typeof JobS.Type;
type SerErr = typeof SerializedErrorS.Type;
type CopyLibraryFileDescriptor = typeof CopyLibraryFileDescriptorS.Type;
export type CopyLibrarySource = typeof CopyLibrarySourceS.Type;
export type CopyLibraryPublishPlan = typeof CopyLibraryPublishPlanS.Type;
export type WorkerPublishCopyPlan = typeof PublishCopyPlanS.Type;
export type ArchiveFileDestination = typeof ArchiveFileDestinationS.Type;
export type ArchiveFileSource = typeof ArchiveFileSourceS.Type;
export type CapturedArchiveSummary = typeof CapturedArchiveSummaryS.Type;
export type PublishArchiveWorkerResult = typeof TreeSummaryS.Type;
export type VerifyArchiveWorkerResult = typeof VerifyArchiveResultS.Type;
export type ObserveSummaryWorkerResult = typeof ObserveSummaryResultS.Type;
export type ObserveEntriesWorkerResult = typeof ObserveResultS.Type;
export type CaptureTreeWorkerResult = typeof CaptureTreeResultS.Type;
export type PrepareCopyWorkerResult = typeof PrepareCopyResultS.Type;
export type WorkerRootSlot = typeof RootSlotS.Type;
export type SkillMutationWorkerJob = Job;
export type SkillMutationWorkerSerializedError = SerErr;
export type SkillMutationWorkerMessage = typeof WorkerMessageS.Type;
export type SkillMutationWorkerResult =
  | LinkObservation
  | ObserveSummaryWorkerResult
  | ParkEndpointsWorkerResult
  | ObserveEntriesWorkerResult
  | PublishArchiveWorkerResult
  | VerifyArchiveWorkerResult
  | ReadonlyArray<typeof SlotS.Type>
  | typeof SetupImageS.Type
  | typeof IdS.Type
  | typeof SetupObservationS.Type
  | PrepareCopyWorkerResult
  | CaptureTreeWorkerResult;

const decodeJobS = dec(JobS);
const decodeEnvS = dec(EnvelopeS);
const decodeTree = dec(TreeImageS);
const decodeTreeSummary = dec(TreeSummaryS);
const RESULT_DECODERS = {
  createParkParent: dec(ParkParentImageS),
  moveParkTree: decodeTreeSummary,
  observeParkParent: dec(ParkParentImageS),
  observeParkEndpoints: dec(ParkEndpointsResultS),
  prepareCopy: dec(PrepareCopyResultS),
  publishCopy: decodeTree,
  captureTree: dec(CaptureTreeResultS),
  publishArchive: decodeTreeSummary,
  verifyArchive: dec(VerifyArchiveResultS),
  quarantine: decodeTreeSummary,
  restore: decodeTreeSummary,
  placeLink: dec(LinkS),
  replaceLink: dec(LinkS),
  removeLink: dec(AbsentS),
  observeLink: dec(LinkObservationS),
  observe: dec(ObserveSummaryResultS),
  observeEntries: dec(ObserveResultS),
  discard: dec(AbsentS),
  listLeftovers: dec(Arr(SlotS)),
  createSetupParent: dec(SetupImageS),
  createSetupClaudeParent: dec(IdS),
  createSetupClaudeAlias: dec(LinkS),
  removeSetupClaudeAlias: dec(AbsentS),
  removeSetupDirectory: dec(AbsentS),
  observeSetup: dec(SetupObservationS),
} as const;

const isObsError = Schema.is(SkillTreeObservationError);
const PLACEHOLDER = SkillOperationTargetIdentity.make("worker-target");
const TOO_LARGE = { ok: false, reason: "message-too-large" } as const;
const BAD_JOB = { ok: false, reason: "invalid-job" } as const;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const tooLong = (s: string) => Buffer.byteLength(s, "utf8") > MAX_PATH;
const unpool = (b: Uint8Array) =>
  b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : new Uint8Array(b);
const isTarget = (p: TargetProof | SetupProof): p is TargetProof =>
  "rootKind" in p && p.rootKind !== undefined;
export const isSupportedWorkerHost = (p: NodeJS.Platform, a: NodeJS.Architecture) =>
  (p === "darwin" || p === "linux") && (a === "arm64" || a === "x64");

function measureBytes(v: unknown, limit: number, stage = -1, depth = 0): number {
  if (depth > 8) return Infinity;
  if (v == null || typeof v === "boolean") return 8;
  if (typeof v === "number" || typeof v === "bigint") return 16;
  if (typeof v === "string") return Buffer.byteLength(v, "utf8") + 8;
  if (v instanceof Uint8Array) return v.byteLength + 16;
  if (!isRec(v)) return Infinity;
  let total = 16;
  for (const [k, val] of Array.isArray(v) ? v.entries() : Object.entries(v)) {
    const next =
      stage === 0 && (k === "plan" || k === "input")
        ? 1
        : stage === 1 && k === "files"
          ? 2
          : stage === 2
            ? 3
            : -1;
    const len =
      (typeof k === "string" ? Buffer.byteLength(k, "utf8") + 8 : 0) +
      (stage === 3 && k === "bytes" && val instanceof Uint8Array
        ? 16
        : measureBytes(val, limit, next, depth + 1));
    if ((total += len) > limit) return total;
  }
  return total;
}

function estimateCopyImageBytes(files: ReadonlyArray<{ readonly path: string }>): number {
  const dirs = new Set([""]);
  // Budget a birth time on every entry and on the root identity.
  let bytes = 866;
  for (const { path } of files) {
    bytes += 390 + Buffer.byteLength(path, "utf8");
    for (let s = path.indexOf("/"); s !== -1; s = path.indexOf("/", s + 1)) {
      const p = path.slice(0, s);
      if (!dirs.has(p) && dirs.add(p)) bytes += 319 + Buffer.byteLength(p, "utf8");
    }
  }
  return bytes;
}

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isCopyLibrarySourceWithinLimits(source: CopyLibrarySource): boolean {
  if (
    tooLong(source.blobsDir) ||
    (source.spaceHint !== undefined && tooLong(source.spaceHint)) ||
    source.files.length > LIMITS.maxFiles
  ) {
    return false;
  }
  let total = 0;
  for (const file of source.files) {
    if (
      tooLong(file.path) ||
      file.size > LIMITS.maxFileBytes ||
      (total += file.size) > LIMITS.maxTotalBytes
    ) {
      return false;
    }
  }
  return true;
}

function readVerifiedLibraryBlob(
  blobsDir: string,
  descriptor: CopyLibraryFileDescriptor,
): Uint8Array | null {
  const hex = descriptor.sha256.slice("sha256:".length);
  const baseDir = blobsDir.endsWith("/") ? blobsDir.slice(0, -1) : blobsDir;
  const shardDir = `${baseDir}/${hex.slice(0, 2)}`;
  const blobFile = `${shardDir}/${hex}`;
  let fd = -1;
  try {
    const shardStat = NodeFS.lstatSync(shardDir);
    if (!shardStat.isDirectory()) {
      return null;
    }
    fd = NodeFS.openSync(
      blobFile,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    const stat = NodeFS.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(descriptor.size)) {
      return null;
    }
    // Sentinel byte catches growth after fstat, matching PackageLibrary.readStoredBlob.
    const buffer = Buffer.allocUnsafe(descriptor.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = NodeFS.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) {
        break;
      }
      offset += count;
    }
    if (offset !== descriptor.size) {
      return null;
    }
    const bytes = buffer.subarray(0, descriptor.size);
    if (sha256Digest(bytes) !== descriptor.sha256) {
      return null;
    }
    return bytes;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close failure on read-only descriptor.
      }
    }
  }
}

function prepareCopyFromLibrarySource(source: CopyLibrarySource):
  | {
      readonly ok: true;
      readonly summary: Extract<PrepareCopyWorkerResult, { readonly ok: true }>;
      readonly finalFiles: ReadonlyArray<CopyProvenanceFileInput>;
    }
  | Extract<PrepareCopyWorkerResult, { readonly ok: false }> {
  if (source.files.length === 0 || source.files.length > LIMITS.maxFiles) {
    return { ok: false, reason: "limit", detail: "Copy file count exceeds supported bounds." };
  }
  let totalInputBytes = 0;
  for (const descriptor of source.files) {
    if (descriptor.size > LIMITS.maxFileBytes) {
      return {
        ok: false,
        reason: "limit",
        detail: `File '${descriptor.path}' exceeds 8 MiB limit.`,
      };
    }
    totalInputBytes += descriptor.size;
    if (totalInputBytes > LIMITS.maxTotalBytes) {
      return { ok: false, reason: "limit", detail: "Total Copy payload exceeds 32 MiB limit." };
    }
  }

  const verifiedFiles: Array<CopyProvenanceFileInput> = [];
  let skillMdBytes: Uint8Array | null = null;
  for (const descriptor of source.files) {
    const bytes = readVerifiedLibraryBlob(source.blobsDir, descriptor);
    if (bytes === null) {
      return {
        ok: false,
        reason: "revision-corrupt",
        detail: `Stored blob for '${descriptor.path}' is missing or failed verification.`,
      };
    }
    verifiedFiles.push({
      path: descriptor.path,
      bytes,
      executable: descriptor.executable,
    });
    if (descriptor.path === "SKILL.md") {
      skillMdBytes = bytes;
    }
  }
  if (skillMdBytes === null) {
    return {
      ok: false,
      reason: "unsupported-layout",
      detail: "Skill package is missing root SKILL.md.",
    };
  }

  const hasBom =
    skillMdBytes.byteLength >= 3 &&
    skillMdBytes[0] === 0xef &&
    skillMdBytes[1] === 0xbb &&
    skillMdBytes[2] === 0xbf;
  let skillMdText: string;
  try {
    skillMdText = STRICT_UTF8_DECODER.decode(hasBom ? skillMdBytes.subarray(3) : skillMdBytes);
  } catch {
    return {
      ok: false,
      reason: "invalid-frontmatter",
      detail: "SKILL.md is not valid UTF-8.",
    };
  }
  const frontmatter = parseFrontmatter(skillMdText);
  if (!frontmatter.ok) {
    return {
      ok: false,
      reason: "invalid-frontmatter",
      detail: "SKILL.md frontmatter is missing or invalid YAML.",
    };
  }
  if ("hooks" in frontmatter.fields) {
    return {
      ok: false,
      reason: "unsupported-layout",
      detail: "SKILL.md contains disallowed embedded hooks.",
    };
  }

  const prepared = prepareCopyProvenance({
    packageId: source.packageId,
    revisionId: source.revisionId,
    componentId: source.componentId,
    ...(source.spaceHint === undefined ? {} : { spaceHint: source.spaceHint }),
    files: verifiedFiles,
  });
  if (!prepared.ok) {
    return prepared;
  }

  const finalFiles = verifiedFiles.map((file) =>
    file.path === "SKILL.md" ? { ...file, bytes: prepared.skillMdBytes } : file,
  );
  return {
    ok: true,
    summary: {
      ok: true,
      provenanceKind: prepared.provenanceKind,
      portableDigest: prepared.portableDigest,
      descriptorDigest: prepared.descriptorDigest,
      fileCount: prepared.fileCount,
      totalBytes: prepared.totalBytes,
    },
    finalFiles,
  };
}

export function decodeWorkerJob(
  raw: unknown,
): { readonly ok: true; readonly job: SkillMutationWorkerJob } | typeof TOO_LARGE | typeof BAD_JOB {
  if (!isRec(raw) || typeof raw.op !== "string") return BAD_JOB;
  const maxMeta = SKILL_WORKER_MAX_METADATA_BYTES;
  if (
    measureBytes(raw, maxMeta, raw.op === "publishCopy" || raw.op === "prepareCopy" ? 0 : -1) >
    maxMeta
  )
    return TOO_LARGE;
  const decoded = decodeJobS(raw);
  if (Option.isNone(decoded)) return BAD_JOB;
  const job = decoded.value;
  if (job.op === "prepareCopy") {
    return isCopyLibrarySourceWithinLimits(job.input) ? { ok: true, job } : TOO_LARGE;
  }
  if (job.op === "verifyArchive") {
    if (
      tooLong(job.archive.directory.path) ||
      job.archive.byteLength > SKILL_TREE_ARCHIVE_MAX_BYTES
    ) {
      return TOO_LARGE;
    }
    return { ok: true, job };
  }
  if (
    job.op === "createParkParent" ||
    job.op === "moveParkTree" ||
    job.op === "observeParkParent" ||
    job.op === "observeParkEndpoints"
  ) {
    const { proof } = job;
    if (
      tooLong(proof.boundary.path) ||
      proof.parkedParents.some((parent) => parent !== null && tooLong(parent.path))
    )
      return TOO_LARGE;
    if ("originalParents" in proof) {
      if (proof.originalParents.some((parent) => parent !== null && tooLong(parent.path)))
        return TOO_LARGE;
      if (
        (proof.destination.kind === "environment") !== (proof.scope === "environment") ||
        (proof.destination.kind === "registered" && proof.scope !== "registered") ||
        !isSkillParkOriginalRoot(proof.destination.kind, proof.originalRoot) ||
        proof.originalParents.length !== proof.originalRoot.split("/").length ||
        proof.originalParents.some(
          (parent, index, parents) => parent !== null && parents[index - 1] === null,
        ) ||
        (job.op === "moveParkTree" &&
          (proof.originalParents.includes(null) || proof.parkedParents.includes(null)))
      )
        return BAD_JOB;
    }
    return { ok: true, job };
  }
  const p = job.proof;
  if (
    tooLong(p.boundary.path) ||
    p.parents.some((d) => d !== null && tooLong(d.path)) ||
    (isTarget(p) && (tooLong(p.parent.path) || tooLong(p.leaf))) ||
    ((job.op === "placeLink" || job.op === "replaceLink") && tooLong(job.materialized)) ||
    ((job.op === "replaceLink" || job.op === "removeLink" || job.op === "removeSetupClaudeAlias") &&
      tooLong(job.expected.target))
  )
    return TOO_LARGE;
  if (job.op === "captureTree") {
    if (
      tooLong(job.destination.directory.path) ||
      (job.maxArchiveBytes !== undefined && job.maxArchiveBytes > SKILL_TREE_ARCHIVE_MAX_BYTES)
    ) {
      return TOO_LARGE;
    }
    return { ok: true, job };
  }
  if (job.op === "publishArchive") {
    if (
      tooLong(job.archive.directory.path) ||
      job.archive.byteLength > SKILL_TREE_ARCHIVE_MAX_BYTES
    ) {
      return TOO_LARGE;
    }
    return { ok: true, job };
  }
  if (job.op === "discard") {
    if (
      job.archive !== undefined &&
      (tooLong(job.archive.directory.path) || job.archive.byteLength > SKILL_TREE_ARCHIVE_MAX_BYTES)
    ) {
      return TOO_LARGE;
    }
    return { ok: true, job };
  }
  if (job.op !== "publishCopy") return { ok: true, job };
  if ("source" in job.plan) {
    if (
      !isCopyLibrarySourceWithinLimits(job.plan.source) ||
      estimateCopyImageBytes(job.plan.source.files) > MAX_REPLY
    ) {
      return TOO_LARGE;
    }
    return { ok: true, job };
  }
  const { descriptorDigest, files } = job.plan;
  if (files.length > LIMITS.maxFiles) return TOO_LARGE;
  let total = 0;
  for (const f of files) {
    const n = f.bytes.byteLength;
    if (tooLong(f.path) || n > LIMITS.maxFileBytes || (total += n) > LIMITS.maxTotalBytes)
      return TOO_LARGE;
  }
  if (estimateCopyImageBytes(files) > MAX_REPLY) return TOO_LARGE;
  const plan = { descriptorDigest, files: files.map((f) => ({ ...f, bytes: unpool(f.bytes) })) };
  return { ok: true, job: { ...job, plan } };
}

export const decodeWorkerMessage = dec(WorkerMessageS);
export const decodeWorkerResult = (
  op: Job["op"],
  raw: unknown,
): Option.Option<SkillMutationWorkerResult> =>
  measureBytes(raw, MAX_REPLY) <= MAX_REPLY ? RESULT_DECODERS[op](raw) : Option.none();

const toT = (p: TargetProof): ProvedTarget => ({
  ...p,
  projectId: null,
  checkoutKey: null,
  git: { kind: "none", reason: "environment" },
  projectWideLink: "unavailable",
  operationClasses: [],
  targetIdentity: PLACEHOLDER,
  observedAt: "",
});
const toS = (p: SetupProof): ProvedSetupParents => ({
  boundary: p.boundary,
  parents: p.parents,
  targetIdentity: PLACEHOLDER,
});
const toP = (p: TargetProof | SetupProof) => (isTarget(p) ? toT(p) : toS(p));
const serErr = (
  reason: TreeErr["reason"] | "result-undeliverable",
  cause: unknown,
  fileMayRemain?: true,
): SerErr => {
  const remainder = fileMayRemain ? { fileMayRemain: true as const } : {};
  if (isSkillTreeNativeError(cause)) {
    const { call, reason: r, code } = cause;
    return {
      reason,
      native: code === undefined ? { call, reason: r } : { call, reason: r, code },
      ...remainder,
    };
  }
  return isObsError(cause)
    ? {
        reason,
        observation:
          cause.limitKind === undefined
            ? { reason: cause.reason }
            : { reason: cause.reason, limitKind: cause.limitKind },
        ...remainder,
      }
    : { reason, ...remainder };
};
const send = (message: SkillMutationWorkerMessage, onSent?: () => void) => {
  if (typeof process.send !== "function") process.exit(1);
  try {
    process.send(message, (err) => (err !== null ? process.exit(1) : onSent?.()));
  } catch {
    process.exit(1);
  }
};
type ChildJobError = {
  readonly reason: TreeErr["reason"] | "result-undeliverable";
  readonly cause?: unknown;
  readonly fileMayRemain?: true;
};

const ZERO_SUMMARY_DIGEST = sha256Digest("");
const identityWithBirthTime = { dev: 0n, ino: 0n, birthtimeNs: 0n };
const TREE_SUMMARY_REPLY_BYTES = measureBytes(
  {
    kind: "tree-summary",
    identity: identityWithBirthTime,
    digest: ZERO_SUMMARY_DIGEST,
    descriptorDigest: ZERO_SUMMARY_DIGEST,
    rawFingerprint: ZERO_SUMMARY_DIGEST,
    entryCount: 1,
    fileCount: 0,
    directoryCount: 1,
    totalBytes: 0,
  } satisfies SkillTreeSummary,
  Infinity,
);
const VERIFY_ARCHIVE_MAX_REPLY_BYTES = Math.max(
  measureBytes(
    {
      ok: true,
      version: SKILL_TREE_ARCHIVE_VERSION,
      sha256: ZERO_SUMMARY_DIGEST,
      byteLength: SKILL_TREE_ARCHIVE_MAX_BYTES,
      entryCount: SKILL_TREE_ARCHIVE_MAX_ENTRIES,
      fileCount: SKILL_TREE_ARCHIVE_MAX_FILES,
      directoryCount: SKILL_TREE_ARCHIVE_MAX_ENTRIES,
      totalBytes: LIMITS.maxTotalBytes,
    } satisfies VerifyArchiveWorkerResult,
    Infinity,
  ),
  measureBytes(
    {
      ok: false,
      reason: "invalid-archive",
      archiveReason: "folded-sibling-collision",
    } satisfies VerifyArchiveWorkerResult,
    Infinity,
  ),
);

function mapArchiveFileNativeError(error: unknown): ChildJobError {
  if (isSkillTreeNativeError(error)) {
    const reason =
      error.reason === "unsupported" || error.reason === "io" ? error.reason : "conflict";
    return { reason, cause: error };
  }
  return { reason: "io" };
}

function readVerifiedArchiveFile(
  loadNative: typeof openSkillTreeNative,
  source: ArchiveFileSource,
):
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: ChildJobError } {
  try {
    using scope = new DisposableStack();
    const { native } = scope.use(loadNative(process.platform, process.arch));
    const dirFd = holdDescriptor(native, native.openRoot(source.directory.path), scope);
    const dirStat = native.stat(dirFd);
    if (dirStat.kind !== "directory" || !sameIdentity(dirStat, source.directory.identity)) {
      return { ok: false, error: { reason: "conflict" } };
    }
    const fileFd = holdDescriptor(native, native.openFile(dirFd, source.fileName), scope);
    const fileStat = native.stat(fileFd);
    if (
      fileStat.kind !== "file" ||
      fileStat.nlink !== 1 ||
      fileStat.dev !== dirStat.dev ||
      fileStat.size !== BigInt(source.byteLength)
    ) {
      return { ok: false, error: { reason: "conflict" } };
    }
    // Sentinel byte catches file growth after fstat without trusting the caller's size alone.
    const buffer = Buffer.allocUnsafe(source.byteLength + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = native.read(fileFd, buffer.subarray(offset));
      if (read === 0) {
        break;
      }
      offset += read;
    }
    if (offset !== source.byteLength) {
      return { ok: false, error: { reason: "conflict" } };
    }
    const bytes = buffer.subarray(0, source.byteLength);
    if (sha256Digest(bytes) !== source.sha256) {
      return { ok: false, error: { reason: "conflict" } };
    }
    return { ok: true, bytes };
  } catch (caught) {
    return { ok: false, error: mapArchiveFileNativeError(caught) };
  }
}

function verifyArchiveFile(
  loadNative: typeof openSkillTreeNative,
  source: ArchiveFileSource,
):
  | { readonly ok: true; readonly result: VerifyArchiveWorkerResult }
  | { readonly ok: false; readonly error: ChildJobError } {
  try {
    using scope = new DisposableStack();
    const { native } = scope.use(loadNative(process.platform, process.arch));
    let dirFd: number;
    try {
      dirFd = holdDescriptor(native, native.openRoot(source.directory.path), scope);
    } catch (caught) {
      if (
        isSkillTreeNativeError(caught) &&
        (caught.reason === "missing" || caught.reason === "changed")
      ) {
        return { ok: true, result: { ok: false, reason: "directory-mismatch" } };
      }
      throw caught;
    }
    const dirStat = native.stat(dirFd);
    if (dirStat.kind !== "directory" || !sameIdentity(dirStat, source.directory.identity)) {
      return { ok: true, result: { ok: false, reason: "directory-mismatch" } };
    }

    let fileFd: number;
    try {
      fileFd = holdDescriptor(native, native.openFile(dirFd, source.fileName), scope);
    } catch (caught) {
      if (isSkillTreeNativeError(caught)) {
        if (caught.reason === "missing") {
          return { ok: true, result: { ok: false, reason: "missing" } };
        }
        if (caught.reason === "changed") {
          return { ok: true, result: { ok: false, reason: "invalid-file" } };
        }
      }
      throw caught;
    }
    const fileStat = native.stat(fileFd);
    if (fileStat.kind !== "file" || fileStat.nlink !== 1 || fileStat.dev !== dirStat.dev) {
      return { ok: true, result: { ok: false, reason: "invalid-file" } };
    }
    if (fileStat.size !== BigInt(source.byteLength)) {
      return { ok: true, result: { ok: false, reason: "size-mismatch" } };
    }

    // Sentinel byte catches file growth after fstat on the same held descriptor.
    const buffer = Buffer.allocUnsafe(source.byteLength + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = native.read(fileFd, buffer.subarray(offset));
      if (read === 0) {
        break;
      }
      offset += read;
    }
    if (offset !== source.byteLength) {
      return { ok: true, result: { ok: false, reason: "size-mismatch" } };
    }
    const bytes = buffer.subarray(0, source.byteLength);
    const actualDigest = sha256Digest(bytes);
    if (actualDigest !== source.sha256) {
      return { ok: true, result: { ok: false, reason: "digest-mismatch" } };
    }
    const decoded = decodeSkillTreeArchive(bytes);
    if (!decoded.ok) {
      return {
        ok: true,
        result: { ok: false, reason: "invalid-archive", archiveReason: decoded.reason },
      };
    }
    let totalBytes = 0;
    for (const entry of decoded.archive.entries) {
      if (entry.kind === "file") {
        totalBytes += entry.bytes.byteLength;
      }
    }
    return {
      ok: true,
      result: {
        ok: true,
        version: decoded.archive.version,
        sha256: actualDigest,
        byteLength: decoded.archive.byteLength,
        entryCount: decoded.archive.entryCount,
        fileCount: decoded.archive.fileCount,
        directoryCount: decoded.archive.directoryCount,
        totalBytes,
      },
    };
  } catch (caught) {
    return { ok: false, error: mapArchiveFileNativeError(caught) };
  }
}

function writeExclusiveArchiveFile(
  native: SkillTreeNative,
  dirFd: number,
  dirDev: bigint,
  fileName: string,
  bytes: Uint8Array,
):
  | { readonly ok: true; readonly identity: SkillTreeIdentity }
  | { readonly ok: false; readonly error: ChildJobError } {
  let created = false;
  let createdIdentity: SkillTreeIdentity | null = null;
  try {
    {
      using fileScope = new DisposableStack();
      const fileFd = holdDescriptor(native, native.create(dirFd, fileName, 0o600), fileScope);
      created = true;
      const opened = native.stat(fileFd);
      if (opened.kind !== "file" || opened.nlink !== 1 || opened.dev !== dirDev) {
        throw new SkillTreeNativeError({ call: "fstat", reason: "changed" });
      }
      createdIdentity = pickSkillTreeIdentity(opened);
      const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let offset = 0; offset < buffer.byteLength;) {
        const written = native.write(fileFd, buffer.subarray(offset));
        if (written === 0) {
          throw new SkillTreeNativeError({ call: "write", reason: "io" });
        }
        offset += written;
      }
      native.chmod(fileFd, 0o600);
      native.sync(fileFd);
    }
    native.sync(dirFd);
    return { ok: true, identity: createdIdentity };
  } catch (caught) {
    let fileMayRemain = created;
    if (createdIdentity !== null) {
      try {
        const current = native.statAt(dirFd, fileName);
        if (current?.kind === "file" && sameIdentity(current, createdIdentity)) {
          native.unlink(dirFd, fileName, "file");
          native.sync(dirFd);
          fileMayRemain = false;
        } else if (current === null) {
          fileMayRemain = false;
        }
      } catch {
        // Preserve the primary write error; fileMayRemain stays true because removal was not proved.
      }
    }
    const mapped = mapArchiveFileNativeError(caught);
    return {
      ok: false,
      error: fileMayRemain ? { ...mapped, fileMayRemain: true } : mapped,
    };
  }
}

const runJobInChild = (
  t: TreeSvc,
  j: Job,
  loadNative: typeof openSkillTreeNative,
  maxReplyBytes: number,
): Effect.Effect<SkillMutationWorkerResult, ChildJobError> => {
  if (j.op === "observeParkParent") return t.observeParkParent(j.proof);
  if (j.op === "observeParkEndpoints") {
    return Effect.map(t.observeParkEndpoints(j.proof), ({ original, parked }) => ({
      original: original.kind === "tree" ? summarizeSkillTreeImage(original) : original,
      parked: parked.kind === "tree" ? summarizeSkillTreeImage(parked) : parked,
    }));
  }
  if (j.op === "createParkParent") {
    const reply = [identityWithBirthTime, j.expected[0] === null ? null : identityWithBirthTime];
    if (measureBytes(reply, maxReplyBytes) > maxReplyBytes)
      return Effect.fail({ reason: "result-undeliverable" as const });
    return t.createParkParent(j.proof, j.expected);
  }
  if (j.op === "moveParkTree") {
    if (TREE_SUMMARY_REPLY_BYTES > maxReplyBytes)
      return Effect.fail({ reason: "result-undeliverable" as const });
    return Effect.map(t.moveParkTree(j.proof, j.expected), summarizeSkillTreeImage);
  }
  if (j.op === "prepareCopy") {
    const prepared = prepareCopyFromLibrarySource(j.input);
    return Effect.succeed(prepared.ok ? prepared.summary : prepared);
  }
  if (j.op === "publishCopy") {
    if ("source" in j.plan) {
      const prepared = prepareCopyFromLibrarySource(j.plan.source);
      if (!prepared.ok || prepared.summary.descriptorDigest !== j.plan.descriptorDigest) {
        return Effect.fail({ reason: "conflict" as const });
      }
      return t.publishCopy(toT(j.proof), j.expected, j.operationId, {
        descriptorDigest: prepared.summary.descriptorDigest,
        files: prepared.finalFiles,
      });
    }
    return t.publishCopy(toT(j.proof), j.expected, j.operationId, j.plan);
  }
  if (j.op === "captureTree") {
    return Effect.acquireUseRelease(
      Effect.try({
        try: () => {
          const scope = new DisposableStack();
          try {
            const { native } = scope.use(loadNative(process.platform, process.arch));
            const dirFd = holdDescriptor(
              native,
              native.openRoot(j.destination.directory.path),
              scope,
            );
            const dirStat = native.stat(dirFd);
            if (
              dirStat.kind !== "directory" ||
              !sameIdentity(dirStat, j.destination.directory.identity)
            ) {
              throw new SkillTreeNativeError({ call: "fstat", reason: "changed" });
            }
            if (native.statAt(dirFd, j.destination.fileName) !== null) {
              throw new SkillTreeNativeError({ call: "openat", reason: "exists" });
            }
            return { scope, native, dirFd, dirDev: dirStat.dev };
          } catch (caught) {
            scope.dispose();
            throw caught;
          }
        },
        catch: mapArchiveFileNativeError,
      }),
      ({ native, dirFd, dirDev }) =>
        Effect.gen(function* () {
          const captured = yield* t.captureTree(toT(j.proof), {
            ...(j.expected === undefined ? {} : { expected: j.expected }),
            ...(j.maxArchiveBytes === undefined ? {} : { maxArchiveBytes: j.maxArchiveBytes }),
          });
          if (captured.kind !== "captured") {
            return captured;
          }

          const replyTemplate: CaptureTreeWorkerResult = {
            kind: "captured",
            image: summarizeSkillTreeImage(captured.image),
            archive: {
              version: captured.archive.version,
              sha256: captured.archive.sha256,
              byteLength: captured.archive.byteLength,
              fileIdentity: { dev: 0n, ino: 0n, birthtimeNs: 0n },
              entryCount: captured.archive.entryCount,
              fileCount: captured.archive.fileCount,
              directoryCount: captured.archive.directoryCount,
            },
          };
          // R-80: prove the reply fits before creating or writing the capture file; bigint values have constant measureBytes.
          if (measureBytes(replyTemplate, maxReplyBytes) > maxReplyBytes) {
            return yield* Effect.fail({ reason: "result-undeliverable" as const });
          }

          const written = writeExclusiveArchiveFile(
            native,
            dirFd,
            dirDev,
            j.destination.fileName,
            captured.archive.bytes,
          );
          if (!written.ok) {
            return yield* Effect.fail(written.error);
          }

          return {
            ...replyTemplate,
            archive: {
              ...replyTemplate.archive,
              fileIdentity: written.identity,
            },
          };
        }),
      ({ scope }) =>
        Effect.sync(() => {
          try {
            scope.dispose();
          } catch {
            // Preserve the job's primary outcome if closing the held archive directory fails.
          }
        }),
    );
  }
  if (j.op === "publishArchive") {
    // R-80: prove the constant-size summary reply fits before reading or staging anything.
    if (TREE_SUMMARY_REPLY_BYTES > maxReplyBytes) {
      return Effect.fail({ reason: "result-undeliverable" as const });
    }
    const loaded = readVerifiedArchiveFile(loadNative, j.archive);
    if (!loaded.ok) {
      return Effect.fail(loaded.error);
    }
    return Effect.map(
      t.publishArchive(toT(j.proof), j.expected, j.operationId, loaded.bytes),
      summarizeSkillTreeImage,
    );
  }
  if (j.op === "verifyArchive") {
    // R-80: prove the constant-size verification reply fits before opening or reading any file.
    if (VERIFY_ARCHIVE_MAX_REPLY_BYTES > maxReplyBytes) {
      return Effect.fail({ reason: "result-undeliverable" as const });
    }
    const verified = verifyArchiveFile(loadNative, j.archive);
    return verified.ok ? Effect.succeed(verified.result) : Effect.fail(verified.error);
  }
  if (j.op === "quarantine") {
    // R-80: prove the constant-size summary reply fits before moving the leaf into quarantine.
    if (TREE_SUMMARY_REPLY_BYTES > maxReplyBytes) {
      return Effect.fail({ reason: "result-undeliverable" as const });
    }
    return Effect.map(
      t.quarantine(toT(j.proof), j.expected, j.operationId),
      summarizeSkillTreeImage,
    );
  }
  if (j.op === "restore") {
    // R-80: prove the constant-size summary reply fits before restoring from quarantine.
    if (TREE_SUMMARY_REPLY_BYTES > maxReplyBytes) {
      return Effect.fail({ reason: "result-undeliverable" as const });
    }
    return Effect.map(
      t.restore(toT(j.proof), j.expected, j.operationId, j.quarantined),
      summarizeSkillTreeImage,
    );
  }
  if (j.op === "discard") {
    if (measureBytes({ kind: "absent" }, maxReplyBytes) > maxReplyBytes) {
      return Effect.fail({ reason: "result-undeliverable" as const });
    }
    // R-85 sharpened: verify the operation's own saved archive inside the discard job immediately
    // before native deletion so nothing awaits between the parent's final Git gate and discard.
    if (j.archive !== undefined) {
      const verified = verifyArchiveFile(loadNative, j.archive);
      if (!verified.ok) {
        return Effect.fail(verified.error);
      }
      if (
        !verified.result.ok ||
        verified.result.byteLength !== j.archive.byteLength ||
        verified.result.sha256 !== j.archive.sha256
      ) {
        return Effect.fail({ reason: "repair-required" as const });
      }
    }
    return t.discard(toP(j.proof), j.expected, j.operationId);
  }
  if (j.op === "listLeftovers") return t.listLeftovers(toP(j.proof));
  if (j.op === "createSetupParent") return t.createSetupParent(toS(j.proof), j.expected);
  if (j.op === "createSetupClaudeParent")
    return t.createSetupClaudeParent(toS(j.proof), j.expected);
  if (j.op === "createSetupClaudeAlias")
    return t.createSetupClaudeAlias(toS(j.proof), j.expected, j.claudeParent);
  if (j.op === "removeSetupClaudeAlias")
    return t.removeSetupClaudeAlias(toS(j.proof), j.claudeParent, j.expected);
  if (j.op === "removeSetupDirectory")
    return t.removeSetupDirectory(toS(j.proof), j.target, j.expected);
  if (j.op === "observeSetup")
    return t.observeSetup(
      toS(j.proof),
      j.includeClaude === undefined ? undefined : { includeClaude: j.includeClaude },
    );
  if (j.op === "placeLink") return t.placeLink(toT(j.proof), j.expected, j.materialized);
  if (j.op === "replaceLink")
    return t.replaceLink(toT(j.proof), j.expected, j.materialized, j.operationId);
  if (j.op === "removeLink") return t.removeLink(toT(j.proof), j.expected);
  if (j.op === "observeLink") return t.observeLink(toT(j.proof), j.slot);
  const observed = isTarget(j.proof)
    ? j.slot === undefined
      ? t.observe(toT(j.proof))
      : t.observe(toT(j.proof), j.slot)
    : t.observe(toS(j.proof), j.slot as WorkerRootSlot);
  if (j.op === "observeEntries") {
    return observed;
  }
  return Effect.map(observed, (result) =>
    result.kind === "tree" ? summarizeSkillTreeImage(result) : result,
  );
};

export async function runSkillMutationWorker(options?: {
  readonly maxReplyBytes?: number;
  readonly readCopyMask?: () => number;
  readonly loadNative?: typeof openSkillTreeNative;
}) {
  if (typeof process.send !== "function") return void (process.exitCode = 1);
  const maxReplyBytes = options?.maxReplyBytes ?? SKILL_WORKER_MAX_REPLY_BYTES;
  const readMask = options?.readCopyMask ?? Tree.readCopyMask;
  const loadNative = options?.loadNative ?? openSkillTreeNative;
  let maskError: SerErr | undefined;
  let tree: TreeSvc | null = null;
  if (isSupportedWorkerHost(process.platform, process.arch)) {
    let copyMask: number | undefined;
    try {
      copyMask = readMask();
    } catch (caught) {
      maskError = serErr("io", caught);
    }
    const baseTree = Tree.SkillMutationTree.pipe(
      Effect.provide(Tree.layer),
      Effect.provideService(Tree.SkillCopyMask, copyMask),
    );
    tree = Effect.runSync(
      options?.loadNative === undefined
        ? baseTree
        : Effect.provideService(baseTree, Tree.LoadSkillTreeNative, options.loadNative),
    );
  }
  let inFlight = false;
  const probes = Tree.getCopyMaskProbeCount;
  const replyErr = (id: number, error: SerErr) =>
    send({ type: "result", id, ok: false, error, copyMaskProbes: probes() });
  process.once("disconnect", () => process.exit(0));
  process.on("message", (raw: unknown) => {
    let id = -1;
    try {
      if (isRec(raw) && typeof raw.id === "number" && Number.isSafeInteger(raw.id) && raw.id > 0)
        id = raw.id;
      const env = decodeEnvS(raw);
      if (Option.isNone(env) || inFlight) return replyErr(id, { reason: "invalid-job" });
      const decoded = decodeWorkerJob(env.value.job);
      if (!decoded.ok) return replyErr(id, { reason: decoded.reason });
      if (tree === null) return replyErr(id, { reason: "unsupported" });
      const requiresCopyMask =
        decoded.job.op === "publishCopy" ||
        decoded.job.op === "createParkParent" ||
        decoded.job.op === "createSetupParent" ||
        decoded.job.op === "createSetupClaudeParent";
      if (requiresCopyMask && maskError) return replyErr(id, maskError);
      inFlight = true;
      send({ type: "started", id }, () => {
        // Flush the started frame before synchronous native FFI work blocks this child's event loop.
        setImmediate(() => {
          const exit = Effect.runSyncExit(
            runJobInChild(tree, decoded.job, loadNative, maxReplyBytes),
          );
          inFlight = false;
          if (Exit.isFailure(exit)) {
            const f = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
            return replyErr(id, f ? serErr(f.reason, f.cause, f.fileMayRemain) : { reason: "io" });
          }
          if (measureBytes(exit.value, maxReplyBytes) > maxReplyBytes)
            return replyErr(id, { reason: "result-undeliverable" });
          send({ type: "result", id, ok: true, value: exit.value, copyMaskProbes: probes() });
        });
      });
    } catch {
      replyErr(id, { reason: "invalid-job" });
    }
  });
  send({ type: "ready", copyMaskProbes: probes() });
  await new Promise<never>(() => {});
}
