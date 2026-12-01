// oxlint-disable t3code/no-global-process-runtime -- Dedicated child IPC entrypoint outside the server layer.
import { SkillOperationId, SkillOperationTargetIdentity } from "@t3tools/contracts/skillOperations";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { SKILL_MATERIALIZATION_LIMITS as LIMITS } from "../library/librarySkillMaterializationPlan.ts";
import type { ProvedSetupParents, ProvedTarget } from "./SkillMutationTarget.ts";
import * as Tree from "./SkillMutationTree.ts";
import { isSkillTreeNativeError, type SkillTreeNativeError } from "./skillTreeNative.ts";
import { SkillTreeObservationError, type SkillTreeImage } from "./skillTreeObservation.ts";

export const SKILL_WORKER_COMMAND = "__skill-mutation-worker";
export const SKILL_WORKER_MAX_METADATA_BYTES = 256 * 1024;
export const WORKER_CHILD_ERROR_REASONS = [
  "conflict",
  "repair-required",
  "unsupported",
  "io",
  "message-too-large",
  "invalid-job",
] as const;

type TreeSvc = Tree.SkillMutationTree["Service"];
type TreeErr = Effect.Error<ReturnType<TreeSvc["publishCopy"]>>;
type Absent = Parameters<TreeSvc["publishCopy"]>[1];
type CopyPlan = Parameters<TreeSvc["publishCopy"]>[3];
type Preimage = Parameters<TreeSvc["quarantine"]>[1];
type Slot = Effect.Success<ReturnType<TreeSvc["listLeftovers"]>>[number];
type AnyProof = WorkerTargetProof | WorkerSetupProof;
type OpId = SkillOperationId;
export type WorkerTargetProof = Pick<
  ProvedTarget,
  "rootKind" | "boundary" | "parents" | "parent" | "leaf" | "entry" | "sourceDefinition"
>;
export type WorkerSetupProof = Pick<ProvedSetupParents, "boundary" | "parents">;

export type SkillMutationWorkerJob =
  | {
      readonly op: "publishCopy";
      readonly proof: WorkerTargetProof;
      readonly expected: Absent;
      readonly operationId: OpId;
      readonly plan: CopyPlan;
    }
  | { readonly op: "observe"; readonly proof: AnyProof; readonly slot?: Slot }
  | {
      readonly op: "quarantine";
      readonly proof: WorkerTargetProof;
      readonly expected: Preimage;
      readonly operationId: OpId;
    }
  | {
      readonly op: "restore";
      readonly proof: WorkerTargetProof;
      readonly expected: Absent;
      readonly operationId: OpId;
      readonly quarantined: Preimage;
    }
  | {
      readonly op: "discard";
      readonly proof: AnyProof;
      readonly expected: Preimage;
      readonly operationId: OpId;
    }
  | { readonly op: "listLeftovers"; readonly proof: AnyProof };

export type SkillMutationWorkerResult =
  | SkillTreeImage
  | Effect.Success<ReturnType<TreeSvc["observe"]>>
  | Absent
  | ReadonlyArray<Slot>;
export type SkillMutationWorkerSerializedError = {
  readonly reason: (typeof WORKER_CHILD_ERROR_REASONS)[number];
  readonly native?: Pick<SkillTreeNativeError, "call" | "reason" | "code">;
  readonly observation?: Pick<SkillTreeObservationError, "reason">;
};
export type SkillMutationWorkerMessage =
  | { readonly type: "ready"; readonly pid: number; readonly copyMaskProbes: number }
  | { readonly type: "started"; readonly id: number; readonly pid: number }
  | {
      readonly type: "result";
      readonly id: number;
      readonly copyMaskProbes: number;
      readonly ok: boolean;
      readonly value?: SkillMutationWorkerResult;
      readonly error?: SkillMutationWorkerSerializedError;
    };

const MAX_PATH = 4_096;
const MAX_META = SKILL_WORKER_MAX_METADATA_BYTES;
const MAX_RESP = 4 * 1024 * 1024;
const OPS = new Set("publishCopy observe quarantine restore discard listLeftovers".split(" "));
const SLOTS = new Set(["stage", "quarantine", "swap"]);
const isOpId = Schema.is(SkillOperationId);
const isObsError = Schema.is(SkillTreeObservationError);
const PLACEHOLDER = SkillOperationTargetIdentity.make("worker-target");
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const copyDir = ({ path, identity: { dev, ino } }: ProvedTarget["boundary"]) => ({
  path,
  identity: { dev, ino },
});
const tooLong = (s: string) => Buffer.byteLength(s, "utf8") > MAX_PATH;
const unpool = (b: Uint8Array) =>
  b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : new Uint8Array(b);

export const isSupportedWorkerHost = (p: NodeJS.Platform, a: NodeJS.Architecture) =>
  (p === "darwin" || p === "linux") && (a === "arm64" || a === "x64");

function measureBytes(value: unknown, limit: number, stage = -1, depth = 0): number {
  if (depth > 8) return Number.POSITIVE_INFINITY;
  if (value == null || typeof value === "boolean") return 8;
  if (typeof value === "number" || typeof value === "bigint") return 16;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8") + 8;
  if (value instanceof Uint8Array) return value.byteLength + 16;
  if (!isRec(value)) return Number.POSITIVE_INFINITY;
  let total = 16;
  for (const [k, v] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    const next =
      stage === 0 && k === "plan" ? 1 : stage === 1 && k === "files" ? 2 : stage === 2 ? 3 : -1;
    const keyLen = typeof k === "string" ? Buffer.byteLength(k, "utf8") + 8 : 0;
    const valLen =
      stage === 3 && k === "bytes" && v instanceof Uint8Array
        ? 16
        : measureBytes(v, limit, next, depth + 1);
    if ((total += keyLen + valLen) > limit) return total;
  }
  return total;
}

export function stripWorkerJob(job: SkillMutationWorkerJob): SkillMutationWorkerJob {
  const p = job.proof;
  const proof: AnyProof =
    "rootKind" in p
      ? {
          rootKind: p.rootKind,
          boundary: copyDir(p.boundary),
          parents: p.parents.map(copyDir),
          parent: copyDir(p.parent),
          leaf: p.leaf,
          entry: p.entry,
          sourceDefinition: p.sourceDefinition,
        }
      : {
          boundary: copyDir(p.boundary),
          parents: [p.parents[0] && copyDir(p.parents[0]), p.parents[1] && copyDir(p.parents[1])],
        };
  if (job.op !== "publishCopy") return { ...job, proof } as SkillMutationWorkerJob;
  return {
    ...job,
    proof: proof as WorkerTargetProof,
    plan: {
      descriptorDigest: job.plan.descriptorDigest,
      files: job.plan.files.map((f) => ({
        path: f.path,
        bytes: unpool(f.bytes),
        executable: f.executable,
      })),
    },
  };
}

export function validateWorkerJob(raw: unknown): "ok" | "message-too-large" | "invalid-job" {
  if (!isRec(raw) || typeof raw.op !== "string" || !OPS.has(raw.op)) return "invalid-job";
  const isCopy = raw.op === "publishCopy";
  if (measureBytes(raw, MAX_META, isCopy ? 0 : -1) > MAX_META) return "message-too-large";
  if (!isRec(raw.proof) || !isRec(raw.proof.boundary) || !Array.isArray(raw.proof.parents))
    return "invalid-job";
  const bPath = raw.proof.boundary.path;
  if (typeof bPath !== "string" || !bPath.startsWith("/") || bPath.includes("\0"))
    return "invalid-job";
  if (tooLong(bPath)) return "message-too-large";
  const isTarget = "rootKind" in raw.proof;
  if (isCopy) {
    if (!isTarget || !isOpId(raw.operationId) || !isRec(raw.plan) || !Array.isArray(raw.plan.files))
      return "invalid-job";
    if (raw.plan.files.length > LIMITS.maxFiles) return "message-too-large";
    let total = 0;
    for (const f of raw.plan.files) {
      if (!isRec(f) || typeof f.path !== "string" || !(f.bytes instanceof Uint8Array))
        return "invalid-job";
      if (typeof f.executable !== "boolean") return "invalid-job";
      const n = f.bytes.byteLength;
      if (tooLong(f.path) || n > LIMITS.maxFileBytes || (total += n) > LIMITS.maxTotalBytes)
        return "message-too-large";
    }
    return "ok";
  }
  if (raw.op === "observe") {
    const s = raw.slot;
    const valid =
      s === undefined ||
      (isRec(s) && typeof s.kind === "string" && SLOTS.has(s.kind) && isOpId(s.operationId));
    return valid && (isTarget || (isRec(s) && s.kind !== "swap")) ? "ok" : "invalid-job";
  }
  if (raw.op === "listLeftovers") return "ok";
  if (!isOpId(raw.operationId) || !isRec(raw.expected) || (raw.op !== "discard" && !isTarget))
    return "invalid-job";
  return raw.op === "restore" && !isRec(raw.quarantined) ? "invalid-job" : "ok";
}

export const validateWorkerResult = (op: SkillMutationWorkerJob["op"], value: unknown): boolean =>
  measureBytes(value, MAX_RESP) <= MAX_RESP &&
  (op === "listLeftovers"
    ? Array.isArray(value)
    : isRec(value) &&
      typeof value.kind === "string" &&
      (op === "discard"
        ? value.kind === "absent"
        : op === "observe" || (value.kind === "tree" && Array.isArray(value.entries))));

const toTarget = (proof: WorkerTargetProof): ProvedTarget => ({
  ...proof,
  projectId: null,
  checkoutKey: null,
  git: { kind: "none", reason: "environment" },
  projectWideLink: "unavailable",
  operationClasses: [],
  targetIdentity: PLACEHOLDER,
  observedAt: "",
});
const toProof = (p: AnyProof): ProvedTarget | ProvedSetupParents =>
  "rootKind" in p ? toTarget(p) : { ...p, targetIdentity: PLACEHOLDER };
function serErr(reason: TreeErr["reason"], cause: unknown): SkillMutationWorkerSerializedError {
  if (isSkillTreeNativeError(cause)) {
    const { call, reason: r, code } = cause;
    return { reason, native: code === undefined ? { call, reason: r } : { call, reason: r, code } };
  }
  return isObsError(cause) ? { reason, observation: { reason: cause.reason } } : { reason };
}
const send = (message: SkillMutationWorkerMessage, onSent?: () => void) => {
  if (typeof process.send !== "function") process.exit(1);
  process.send(message, (error) => {
    if (error !== null) process.exit(1);
    onSent?.();
  });
};

const runJobInChild = (
  tree: TreeSvc,
  job: SkillMutationWorkerJob,
): Effect.Effect<SkillMutationWorkerResult, TreeErr> => {
  if (job.op === "publishCopy")
    return tree.publishCopy(toTarget(job.proof), job.expected, job.operationId, job.plan);
  if (job.op === "observe")
    return "rootKind" in job.proof
      ? job.slot
        ? tree.observe(toTarget(job.proof), job.slot)
        : tree.observe(toTarget(job.proof))
      : tree.observe(
          { ...job.proof, targetIdentity: PLACEHOLDER },
          job.slot as Slot & { readonly kind: "stage" | "quarantine" },
        );
  if (job.op === "quarantine")
    return tree.quarantine(toTarget(job.proof), job.expected, job.operationId);
  if (job.op === "restore")
    return tree.restore(toTarget(job.proof), job.expected, job.operationId, job.quarantined);
  if (job.op === "discard") return tree.discard(toProof(job.proof), job.expected, job.operationId);
  return tree.listLeftovers(toProof(job.proof));
};

export async function runSkillMutationWorker(): Promise<void> {
  if (typeof process.send !== "function") {
    process.exitCode = 1;
    return;
  }
  const supported = isSupportedWorkerHost(process.platform, process.arch);
  let maskError: SkillMutationWorkerSerializedError | undefined;
  let tree: TreeSvc | null = null;
  if (supported) {
    let copyMask: number | undefined;
    try {
      copyMask = Tree.readCopyMask();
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
  const replyErr = (id: number, error: SkillMutationWorkerSerializedError) =>
    send({ type: "result", id, ok: false, error, copyMaskProbes: Tree.getCopyMaskProbeCount() });
  process.once("disconnect", () => process.exit(0));
  process.on("message", (raw: unknown) => {
    const id = isRec(raw) && typeof raw.id === "number" ? raw.id : -1;
    if (!isRec(raw) || raw.type !== "job" || !Number.isSafeInteger(id) || id <= 0 || inFlight)
      return replyErr(id, { reason: "invalid-job" });
    const status = validateWorkerJob(raw.job);
    if (status !== "ok") return replyErr(id, { reason: status });
    if (!supported || !tree) return replyErr(id, { reason: "unsupported" });
    const job = raw.job as SkillMutationWorkerJob;
    if (job.op === "publishCopy" && maskError) return replyErr(id, maskError);
    inFlight = true;
    send({ type: "started", id, pid: process.pid }, () => {
      // Flush the started frame before synchronous native FFI work blocks this child's event loop.
      setImmediate(() => {
        const exit = Effect.runSyncExit(runJobInChild(tree, job));
        inFlight = false;
        const copyMaskProbes = Tree.getCopyMaskProbeCount();
        if (Exit.isFailure(exit)) {
          const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          return replyErr(id, failure ? serErr(failure.reason, failure.cause) : { reason: "io" });
        }
        if (measureBytes(exit.value, MAX_RESP) > MAX_RESP)
          return replyErr(id, { reason: "message-too-large" });
        send({ type: "result", id, ok: true, value: exit.value, copyMaskProbes });
      });
    });
  });
  send({ type: "ready", pid: process.pid, copyMaskProbes: Tree.getCopyMaskProbeCount() });
  await new Promise<never>(() => {});
}
