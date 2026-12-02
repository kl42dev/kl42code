// oxlint-disable t3code/no-global-process-runtime -- Dedicated child IPC entrypoint outside the server layer.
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

import { SKILL_MATERIALIZATION_LIMITS as LIMITS } from "../library/librarySkillMaterializationPlan.ts";
import {
  prepareCopyProvenance,
  type PrepareCopyProvenanceInput,
  type PrepareCopyProvenanceResult,
} from "./skillCopyProvenance.ts";
import type { ProvedSetupParents, ProvedTarget } from "./SkillMutationTarget.ts";
import * as Tree from "./SkillMutationTree.ts";
import { isSkillTreeNativeError, SkillTreeNativeError } from "./skillTreeNative.ts";
import { SkillTreeObservationError } from "./skillTreeObservation.ts";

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
const IdS = Struct({ dev: Big, ino: Big });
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
const SetupDirectoryTargetS = Lits(["agents", "agents-skills", "claude"]);
const LinkS = Struct({ kind: Lit("link"), target: Str, identity: IdS });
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
const PrepareCopyInputS = Struct({
  packageId: LibraryPackageId,
  revisionId: LibraryRevisionId,
  componentId: LibraryComponentId,
  spaceHint: opt(Str),
  files: Arr(Struct({ path: Str, bytes: Schema.Uint8Array, executable: Schema.Boolean })),
});
const PrepareCopyFailureReasonS = Lits([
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
    skillMdBytes: Schema.Uint8Array,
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
  Struct({ op: Lit("prepareCopy"), input: PrepareCopyInputS }),
  Struct({ op: Lit("publishCopy"), ...TargetOp, expected: AbsentS, plan: CopyPlanS }),
  Struct({ op: Lit("observe"), proof: TargetProofS, slot: opt(SlotS) }),
  Struct({ op: Lit("observe"), proof: SetupProofS, slot: RootSlotS }),
  Struct({ op: Lit("quarantine"), ...TargetOp, expected: PreS }),
  Struct({ op: Lit("restore"), ...TargetOp, expected: AbsentS, quarantined: PreS }),
  Struct({ op: Lit("discard"), proof: AnyProofS, expected: PreS, operationId: OpId }),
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
  observation: opt(Struct({ reason: SkillTreeObservationError.fields.reason })),
}).check(Schema.makeFilter((e) => !(e.native !== undefined && e.observation !== undefined)));
const StatA = { path: Str, dev: Big, ino: Big, mode: Int };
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
const ObserveResultS = Union([
  AbsentS,
  LinkS,
  Struct({ kind: Lits(["file", "directory", "special"]), identity: IdS }),
  TreeImageS,
]);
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
export type WorkerRootSlot = typeof RootSlotS.Type;
export type SkillMutationWorkerJob = Job;
export type SkillMutationWorkerSerializedError = SerErr;
export type SkillMutationWorkerMessage = typeof WorkerMessageS.Type;
export type SkillMutationWorkerResult =
  | typeof ObserveResultS.Type
  | ReadonlyArray<typeof SlotS.Type>
  | typeof SetupImageS.Type
  | typeof IdS.Type
  | typeof SetupObservationS.Type
  | PrepareCopyProvenanceResult;

const decodeJobS = dec(JobS);
const decodeEnvS = dec(EnvelopeS);
const decodeTree = dec(TreeImageS);
const RESULT_DECODERS = {
  prepareCopy: dec(PrepareCopyResultS),
  publishCopy: decodeTree,
  quarantine: decodeTree,
  restore: decodeTree,
  observe: dec(ObserveResultS),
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
  let bytes = 796;
  for (const { path } of files) {
    bytes += 355 + Buffer.byteLength(path, "utf8");
    for (let s = path.indexOf("/"); s !== -1; s = path.indexOf("/", s + 1)) {
      const p = path.slice(0, s);
      if (!dirs.has(p) && dirs.add(p)) bytes += 284 + Buffer.byteLength(p, "utf8");
    }
  }
  return bytes;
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
    const { files, spaceHint } = job.input;
    if (files.length > LIMITS.maxFiles || (spaceHint !== undefined && tooLong(spaceHint))) {
      return TOO_LARGE;
    }
    let total = 0;
    for (const f of files) {
      const n = f.bytes.byteLength;
      if (tooLong(f.path) || n > LIMITS.maxFileBytes || (total += n) > LIMITS.maxTotalBytes)
        return TOO_LARGE;
    }
    const input: PrepareCopyProvenanceInput = {
      ...job.input,
      files: files.map((f) => ({ ...f, bytes: unpool(f.bytes) })),
    };
    return { ok: true, job: { op: "prepareCopy", input } };
  }
  const p = job.proof;
  if (
    tooLong(p.boundary.path) ||
    p.parents.some((d) => d !== null && tooLong(d.path)) ||
    (isTarget(p) && (tooLong(p.parent.path) || tooLong(p.leaf))) ||
    (job.op === "removeSetupClaudeAlias" && tooLong(job.expected.target))
  )
    return TOO_LARGE;
  if (job.op !== "publishCopy") return { ok: true, job };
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
const serErr = (reason: TreeErr["reason"], cause: unknown): SerErr => {
  if (isSkillTreeNativeError(cause)) {
    const { call, reason: r, code } = cause;
    return { reason, native: code === undefined ? { call, reason: r } : { call, reason: r, code } };
  }
  return isObsError(cause) ? { reason, observation: { reason: cause.reason } } : { reason };
};
const send = (message: SkillMutationWorkerMessage, onSent?: () => void) => {
  if (typeof process.send !== "function") process.exit(1);
  try {
    process.send(message, (err) => (err !== null ? process.exit(1) : onSent?.()));
  } catch {
    process.exit(1);
  }
};
const runJobInChild = (t: TreeSvc, j: Job): Effect.Effect<SkillMutationWorkerResult, TreeErr> => {
  if (j.op === "prepareCopy") return Effect.succeed(prepareCopyProvenance(j.input));
  if (j.op === "publishCopy") return t.publishCopy(toT(j.proof), j.expected, j.operationId, j.plan);
  if (j.op === "quarantine") return t.quarantine(toT(j.proof), j.expected, j.operationId);
  if (j.op === "restore") return t.restore(toT(j.proof), j.expected, j.operationId, j.quarantined);
  if (j.op === "discard") return t.discard(toP(j.proof), j.expected, j.operationId);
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
  return isTarget(j.proof)
    ? j.slot === undefined
      ? t.observe(toT(j.proof))
      : t.observe(toT(j.proof), j.slot)
    : t.observe(toS(j.proof), j.slot as WorkerRootSlot);
};

export async function runSkillMutationWorker(options?: {
  readonly maxReplyBytes?: number;
  readonly readCopyMask?: () => number;
}) {
  if (typeof process.send !== "function") return void (process.exitCode = 1);
  const maxReplyBytes = options?.maxReplyBytes ?? SKILL_WORKER_MAX_REPLY_BYTES;
  const readMask = options?.readCopyMask ?? Tree.readCopyMask;
  let maskError: SerErr | undefined;
  let tree: TreeSvc | null = null;
  if (isSupportedWorkerHost(process.platform, process.arch)) {
    let copyMask: number | undefined;
    try {
      copyMask = readMask();
    } catch (caught) {
      maskError = serErr("io", caught);
    }
    tree = Effect.runSync(
      Tree.SkillMutationTree.pipe(
        Effect.provide(Tree.layer),
        Effect.provideService(Tree.SkillCopyMask, copyMask),
      ),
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
        decoded.job.op === "createSetupParent" ||
        decoded.job.op === "createSetupClaudeParent";
      if (requiresCopyMask && maskError) return replyErr(id, maskError);
      inFlight = true;
      send({ type: "started", id }, () => {
        // Flush the started frame before synchronous native FFI work blocks this child's event loop.
        setImmediate(() => {
          const exit = Effect.runSyncExit(runJobInChild(tree, decoded.job));
          inFlight = false;
          if (Exit.isFailure(exit)) {
            const f = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
            return replyErr(id, f ? serErr(f.reason, f.cause) : { reason: "io" });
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
