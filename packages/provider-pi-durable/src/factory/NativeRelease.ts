import {
  CompactionTask,
  InboxDoc,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type Harness,
  type JsonObject,
  type Storage,
  type SubmissionId,
  type SubmissionRecord,
  type TaskRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  isReleaseCore,
  NATIVE_REQUEST_PREFIX,
  nativeRequestKeyOf,
  releaseCoreDigest,
  type FactoryRunTarget,
  type ReleaseInput,
} from "./FactoryControlProof.ts";
import {
  BindingEntry,
  bindingKey,
  decodeBinding,
  decodeProof,
  ProofEntry,
} from "./FactoryNativeReader.ts";
import { Claim, PROOF_PREFIX, Target } from "./FactoryPlacedInputs.ts";
import {
  ADVANCE_KIND,
  eligible,
  evidence,
  exclusionRequestId,
  formed,
  id,
  inScope,
  INTERRUPTED,
  ORDINARY_FAILURE,
  priorWrite,
  readRun,
  readStore,
  RELEASE_KIND,
  same,
  standing,
  storageHold,
  storageReader,
  text,
  txReader,
  type InterruptedRun,
  type StoreScope,
} from "./FactoryStorageHold.ts";
import {
  fenceOf,
  isPlacementRefusal,
  pairedStorage,
  scopeOf,
  settleHeldHarness,
  type PlacementControl,
  type PlacementRefusal,
} from "./PlacementFence.ts";

export { exclusionRequestId, type InterruptedRun };

type Context = Parameters<Harness["inspect"]>[0];

const LIVE_STATUSES = ["pending", "running", "waiting", "sleeping", "completing"] as const;
// T3 checks at most this many interrupted inputs of one run.
const MAX_RELEASE_INPUTS = 64;

/**
 * A failure or kept queue that blocks new input: a summary or other context change, committed or queued,
 * covers the run itself, the release key holds another or an unprovable write, an ordinary failure awaits
 * `advanceAfterFailure`, any other failure awaits a person's Repeat or Leave and release, or no failure records why it
 * waits (an answered run whose `afterRun` or `onYield` work died). Nothing here wakes.
 */
export interface ParkedQueue {
  readonly conversationId: ConversationId;
  readonly reason:
    | "unsafe-context"
    | "ambiguous-release"
    | "after-failure"
    | "ineligible-failure"
    | "queued-without-failure";
  readonly queued: ReadonlyArray<SubmissionId>;
  readonly run?: InterruptedRun;
}

/**
 * `open`: an established instance never stopped, as after an unclean restart. `released`: the latest Stop, released by
 * a person. Either is proven against the writer's control under its lock at the native commit.
 */
export type ReleaseAuthority =
  | { readonly kind: "open"; readonly generation: number }
  | { readonly kind: "released"; readonly stopId: string; readonly generation: number };

/** A person's permission to run what one interrupted run left queued, bound to the evidence they were shown. */
export interface ReleasePermission {
  /** The one store of the instance this permission may release in; the interrupted run names the same. */
  readonly storageId: string;
  readonly permissionId: string;
  readonly actor: { readonly kind: "person"; readonly id: string };
  readonly instanceId: string;
  readonly epoch: string;
  readonly authority: ReleaseAuthority;
  readonly interrupted: InterruptedRun;
}

export interface NativeStore {
  /** Opened by `openFencedHarness` on `storage`; any other pair is refused before either is used. */
  readonly harness: Harness;
  /** The storage the Harness was opened on, read directly: a request ID lookup returns one row of possibly several. */
  readonly storage: Storage;
  /** Most submissions of one conversation read to prove a request ID unique; a longer search fails closed. */
  readonly scanLimit?: number;
}

export interface ReleaseWriter extends NativeStore {
  /** The control `storage` was opened fenced with; its binding decides instance, owner and generation. */
  readonly control: PlacementControl;
  readonly instanceId: string;
  /** The control generation this writer was bound at. */
  readonly generation: number;
  /** This process's writer epoch; F1 issues none, so it is caller-owned like the lease. */
  readonly epoch: string;
}

type ReleaseRefusalReason =
  | PlacementRefusal["reason"]
  | "actor"
  | "malformed"
  | "unpaired"
  | "wrong-owner"
  | "wrong-store"
  | "wrong-epoch"
  | "stale-generation"
  | "release-unproven"
  | "repeated"
  | "collision"
  | "ambiguous"
  | "changed-identity"
  | "missing-evidence"
  | "not-eligible"
  | "unsettled";

export type ReleaseOutcome =
  | { readonly outcome: "released" | "replayed"; readonly submissionId: SubmissionId }
  | { readonly outcome: "refused"; readonly reason: ReleaseRefusalReason };

const refuse = (reason: ReleaseRefusalReason): ReleaseOutcome => ({ outcome: "refused", reason });
const decodeClaim = Schema.decodeUnknownOption(Claim);
const decodeTarget = Schema.decodeUnknownOption(Target);
const writerFormed = (writer: ReleaseWriter) =>
  text(writer?.epoch) && text(writer.instanceId) && id(writer.generation);

// One view of the caller's store, taken before any await: what is checked is what is used.
const storeOf = ({ harness, storage, scanLimit }: NativeStore): NativeStore =>
  scanLimit === undefined ? { harness, storage } : { harness, storage, scanLimit };
const writerOf = (writer: ReleaseWriter): ReleaseWriter => {
  const { control, instanceId, generation, epoch } = writer;
  return { ...storeOf(writer), control, instanceId, generation, epoch };
};
/** The Harness was opened on this fenced storage by `openFencedHarness`, the pin's only proof of the pair. */
const paired = ({ harness, storage }: NativeStore) =>
  storage !== undefined && pairedStorage(harness) === storage;
/** The writer's Harness, storage and control were opened together for its instance. */
const unbound = (writer: ReleaseWriter) =>
  !paired(writer)
    ? "unpaired"
    : fenceOf(writer.storage) !== writer.control || writer.control.instanceId !== writer.instanceId
      ? "wrong-owner"
      : undefined;

async function settled(tx: Tx, conversationId: ConversationId | undefined) {
  const scope = conversationId === undefined ? {} : { conversationId };
  for (const status of LIVE_STATUSES)
    if ((await tx.scanTasks({ ...scope, status }, 1)).items.length > 0) return false;
  return true;
}

/** M-3: every other conversation of the store is accounted for, each unreleased interrupted run as T3 recorded it. */
async function accountedReader(
  store: NativeStore,
  control: PlacementControl | undefined,
  reader: ReturnType<typeof txReader>,
  except: ConversationId,
  context: Context,
) {
  const hold = await storageHold(store, reader, scopeOf(store.storage)!, context);
  return (
    !hold.blocked &&
    hold.interruptedKeys.every(
      (key) => key.conversationId === except || control?.recordedTarget(key).outcome === "found",
    )
  );
}

/** An automatic summary its conversation owns: never a manual or blocking compaction, a run, a tool or `afterRun` work. */
const isBackgroundCompaction = (record: TaskRecord<unknown, unknown, unknown>) =>
  record.kind === CompactionTask.definition.name && record.background && record.owner === undefined;

/**
 * Ends the conversation's background compactions before an advance, whose late summary would place B1 unguarded or
 * cover the failed run. Read-only checks first, so a refused advance aborts nothing; a Stop acts between each step.
 * The caller's Harness is running, so `waitForTask` wakes nothing.
 */
async function settleBackgroundCompactions(
  writer: ReleaseWriter,
  conversationId: ConversationId,
  tasks: Awaited<ReturnType<Harness["inspect"]>>["tasks"],
  check: Pick<Parameters<typeof exclude>[3], "before" | "run">,
  context: Context,
): Promise<ReleaseRefusalReason | undefined> {
  const live = tasks
    .map(({ record }) => record)
    .filter((record) => record.conversationId === conversationId);
  if (live.length === 0) return undefined;
  if (!live.every(isBackgroundCompaction)) return "unsettled";
  const reader = storageReader(writer.storage, context);
  const read = await readRun(reader, conversationId, scopeOf(writer.storage)!);
  if (read.run === undefined) return "missing-evidence";
  const mismatch = check.run(read.run);
  if (mismatch !== undefined) return mismatch;
  if (read.unsafe) return "unsafe-context";
  if (!(await accountedReader(writer, writer.control, reader, conversationId, context)))
    return "storage-held";
  for (const task of live) {
    const before = check.before();
    if (before !== undefined) return before;
    await writer.harness.abortTask(task.id, context);
    const after = check.before();
    if (after !== undefined) return after;
    await writer.harness.waitForTask(task.id, context);
  }
  return check.before();
}

/**
 * Whether fresh input may enter `conversationId`, read in the commit that would submit it. An idle one needs nothing kept
 * and, after a failed run, a person's release or an eligible failure's advance. Every conversation waits while one of
 * its store is not accounted for. The caller passes one of `store.harness`'s own commits: the pin cannot tie `tx` to it.
 */
export async function admitsFreshInput(
  callerStore: NativeStore,
  tx: Tx,
  conversationId: ConversationId,
  context: Context,
) {
  if (callerStore == null) return false;
  const store = storeOf(callerStore);
  if (!paired(store)) return false;
  const scope = scopeOf(store.storage)!;
  const read = await readRun(txReader(tx), conversationId, scope);
  if (
    !read.running &&
    (read.queued.length > 0 ||
      read.unsafe ||
      (await standing(store, scope, read, context)) !== undefined)
  )
    return false;
  return accountedReader(store, fenceOf(store.storage), txReader(tx), conversationId, context);
}

/**
 * Marks and settles every live task of a Harness opened paused, foreground and background, before anything wakes, then
 * reports interrupted runs and outstanding failures, even with no queued input. Nothing is retried or placed.
 */
export async function recoverInterrupted(callerStore: NativeStore, context: Context) {
  const store = storeOf(callerStore);
  if (!paired(store)) throw new Error("Recover only a Harness opened on its fenced storage");
  const scope = scopeOf(store.storage)!;
  const tasks = await settleHeldHarness(store.harness, context);
  if ((await store.harness.inspect(context)).tasks.length > 0)
    throw new Error("Live work appeared while recovering");
  const reads = await store.harness.commit((tx) => readStore(txReader(tx), scope), context);
  const interrupted: InterruptedRun[] = [];
  const parked: ParkedQueue[] = [];
  for (const read of reads) {
    const { conversationId, queued, run } = read;
    const reason = await standing(store, scope, read, context);
    if (reason === "interrupted") interrupted.push(run!);
    else if (reason !== undefined && reason !== "incomplete")
      parked.push({ conversationId, reason, queued, ...(run && { run }) });
  }
  return {
    tasks: tasks.map((task) => ({
      kind: task.kind,
      background: task.background,
      status: task.state.status,
    })),
    interrupted,
    parked,
  };
}

/**
 * Appends one identified write that omits the run's whole range from later model context, which also places what was
 * kept queued. A stored write is looked up first and answers a lost reply without a commit. Admission wakes the
 * whole Harness, so while it is still paused no task may be live in any conversation.
 */
async function exclude(
  writer: ReleaseWriter,
  conversationId: ConversationId,
  write: {
    readonly requestId: string;
    readonly kind: string;
    readonly data: (run: InterruptedRun) => JsonObject;
  },
  check: {
    readonly replay: (data: unknown) => "replayed" | ReleaseRefusalReason;
    /** Checked only before a new write; a stored one answers first. */
    readonly before: () => ReleaseRefusalReason | undefined;
    readonly run: (run: InterruptedRun) => ReleaseRefusalReason | undefined;
    /** Last, inside the native transaction: the stored data, or the refusal that leaves it unwritten. */
    readonly attest?: (
      tx: Tx,
      run: InterruptedRun,
    ) => Promise<
      | { readonly ok: true; readonly data: JsonObject }
      | { readonly ok: false; readonly refusal: ReleaseOutcome }
    >;
  },
  context: Context,
): Promise<ReleaseOutcome> {
  const prior = await priorWrite(writer, conversationId, write.requestId, write.kind, context);
  if (typeof prior === "string") return refuse(prior);
  if (prior !== undefined) {
    // An advance places what was kept and ends the failure; both still present mean it never moved the queue.
    if (
      write.kind === ADVANCE_KIND &&
      (await writer.harness.snapshot(LiveDoc, conversationId, context))?.runFailure?.taskId ===
        (prior.data as Partial<InterruptedRun>).taskId &&
      (await writer.harness.snapshot(InboxDoc, conversationId, context))?.items?.length
    )
      return refuse("collision");
    const replay = check.replay(prior.data);
    return replay === "replayed" ? { outcome: replay, submissionId: prior.id } : refuse(replay);
  }
  const refusal = check.before();
  if (refusal !== undefined) return refuse(refusal);
  const conversation = await writer.harness.conversation(conversationId, context);
  if (conversation === undefined) return refuse("missing-evidence");
  const inspection = await writer.harness.inspect(context);
  const paused = inspection.scheduling === "paused";
  try {
    if (inspection.scheduling === "running" && write.kind === ADVANCE_KIND) {
      const unsettled = await settleBackgroundCompactions(
        writer,
        conversationId,
        inspection.tasks,
        check,
        context,
      );
      if (unsettled !== undefined) return refuse(unsettled);
    }
    return await conversation.commit(async (tx): Promise<ReleaseOutcome> => {
      if ((await tx.submissionByRequest(conversationId, write.requestId)) !== undefined)
        return refuse("ambiguous");
      if (!(await settled(tx, paused ? undefined : conversationId))) return refuse("unsettled");
      const read = await readRun(txReader(tx), conversationId, scopeOf(writer.storage)!);
      if (read.run === undefined) return refuse("missing-evidence");
      const mismatch = check.run(read.run);
      if (mismatch !== undefined) return refuse(mismatch);
      if (read.unsafe) return refuse("unsafe-context");
      let data = write.data(read.run);
      if (check.attest !== undefined) {
        const attested = await check.attest(tx, read.run);
        if (!attested.ok) return attested.refusal;
        data = attested.data;
      }
      if (!(await accountedReader(writer, writer.control, txReader(tx), conversationId, context)))
        return refuse("storage-held");
      const submissionId = await conversation.submit(tx, {
        type: "write",
        requestId: write.requestId,
        entry: { kind: write.kind, data, edits: read.edits },
      });
      return { outcome: "released", submissionId };
    }, context);
  } catch (error) {
    if (isPlacementRefusal(error)) return refuse(error.reason);
    throw error;
  }
}

function wellFormed(writer: ReleaseWriter, permission: ReleasePermission) {
  const { actor, authority } = permission ?? {};
  return (
    writerFormed(writer) &&
    text(permission?.storageId) &&
    text(permission.permissionId) &&
    text(permission.epoch) &&
    text(permission.instanceId) &&
    text(actor?.kind) &&
    text(actor.id) &&
    ((authority?.kind === "open" && (!("stopId" in authority) || authority.stopId === undefined)) ||
      (authority?.kind === "released" && text(authority.stopId))) &&
    id(authority.generation) &&
    formed(permission.interrupted)
  );
}

/**
 * Releases what one interrupted or failed run left queued, never its inputs, under a person's permission bound to this
 * writer and the run's evidence; an ordinary failure `advanceAfterFailure` handles is refused. Idempotent per run: the
 * same permission returns the same write.
 */
export async function releaseQueued(
  callerWriter: ReleaseWriter,
  callerPermission: ReleasePermission,
  context: Context,
): Promise<ReleaseOutcome> {
  // One view of the caller's objects, taken before any await: what is checked is what is stored.
  let writer: ReleaseWriter;
  let permission: ReleasePermission;
  try {
    writer = writerOf(callerWriter);
    permission = structuredClone(callerPermission);
  } catch {
    return refuse("malformed");
  }
  if (!wellFormed(writer, permission)) return refuse("malformed");
  const { actor, authority, interrupted: claimed } = permission;
  if (actor.kind !== "person") return refuse("actor");
  const unpaired = unbound(writer);
  if (unpaired !== undefined) return refuse(unpaired);
  if (permission.instanceId !== writer.instanceId) return refuse("wrong-owner");
  if (permission.storageId !== claimed.storageId || !inScope(scopeOf(writer.storage), claimed))
    return refuse("wrong-store");
  const { control } = writer;
  const data = {
    permissionId: permission.permissionId,
    actor: actor.id,
    instanceId: permission.instanceId,
    storeIncarnation: claimed.storeIncarnation,
    epoch: permission.epoch,
    authority: authority.kind,
    generation: authority.generation,
    ...(authority.kind === "released" && { stopId: authority.stopId }),
    ...evidence(claimed),
    queueDigest: claimed.queueDigest,
  };
  return exclude(
    writer,
    claimed.conversationId,
    {
      requestId: exclusionRequestId("release", claimed.taskId),
      kind: RELEASE_KIND,
      data: () => data,
    },
    {
      replay: (stored) => {
        if (typeof stored === "object" && stored !== null) {
          const { core, ...rest } = stored as Record<string, unknown>;
          if (isReleaseCore(core) && same(rest, data)) return "replayed";
        }
        const storedId = (stored as { permissionId?: unknown } | null)?.permissionId;
        return storedId === data.permissionId ? "changed-identity" : "repeated";
      },
      before: () => {
        if (permission.epoch !== writer.epoch || writer.epoch !== control.ownerEpoch)
          return "wrong-epoch";
        if (authority.kind === "released" && control.generation === 0) return "release-unproven";
        if (authority.generation !== control.generation || writer.generation !== control.generation)
          return "stale-generation";
        return control.check([data]);
      },
      run: (run) => {
        if (!INTERRUPTED.has(run.reason) && eligible(run) && !run.unsafeContext)
          return "not-eligible";
        return same(evidence(run), evidence(claimed)) && run.queueDigest === claimed.queueDigest
          ? undefined
          : "changed-identity";
      },
      // The inputs as their native rows and ledger proofs say, in run order, bound to the run T3 recorded for this store.
      attest: async (tx, run) => {
        const missing = { ok: false, refusal: refuse("missing-evidence") } as const;
        const mismatch = { ok: false, refusal: refuse("run-mismatch") } as const;
        if (run.inputs.length < 1 || run.inputs.length > MAX_RELEASE_INPUTS) return missing;
        const rows: SubmissionRecord[] = [];
        for (const inputId of run.inputs) {
          const row = await tx.submission(inputId);
          if (row === undefined || row.conversationId !== run.conversationId) return missing;
          if (row.requestId?.startsWith(NATIVE_REQUEST_PREFIX)) {
            const entry = "entry" in row ? row.entry : undefined;
            if (
              row.type !== "input" ||
              (entry !== undefined && (!id(entry) || entry < run.first || entry > run.last))
            )
              return missing;
          }
          rows.push(row);
        }
        const keyed = (row: SubmissionRecord) => row.requestId?.startsWith(NATIVE_REQUEST_PREFIX);
        let target: FactoryRunTarget | null = null;
        let ledger: ConversationId | undefined;
        if (rows.some(keyed)) {
          const { conversationId, taskId, first } = run;
          const lookedUp = control.recordedTarget({ conversationId, taskId, first });
          if (lookedUp.outcome === "refused")
            return { ok: false, refusal: refuse(lookedUp.reason) };
          target = lookedUp.target;
          if (
            target === null ||
            target.storageId !== run.storageId ||
            target.instanceId !== writer.instanceId
          )
            return mismatch;
          // An index lookup returns one row per key. Only the Factory writer creates these keys, once per target and
          // admission (FactoryPiWriter, receipts mode); a second row under one key was written around it.
          const root = await tx.submissionByRequest(
            ROOT_CONVERSATION_ID,
            bindingKey(target.conversationId),
          );
          const saved =
            root?.type === "write" && root.status === "done" && id(root.entry)
              ? await tx.entry(BindingEntry, root.entry)
              : undefined;
          const binding =
            saved?.conversationId === ROOT_CONVERSATION_ID
              ? Option.getOrUndefined(decodeBinding(saved.data))
              : undefined;
          if (
            binding === undefined ||
            binding.nativeConversationId !== run.conversationId ||
            !same(Option.getOrUndefined(decodeTarget(binding.target)), target) ||
            binding.ledgerConversationId === ROOT_CONVERSATION_ID ||
            binding.ledgerConversationId === run.conversationId
          )
            return mismatch;
          ledger = binding.ledgerConversationId as ConversationId;
        }
        const inputs: ReleaseInput[] = [];
        for (const row of rows) {
          const { requestId } = row;
          if (ledger === undefined || requestId === undefined || !keyed(row)) {
            inputs.push({
              kind: "keyless",
              nativeSubmissionId: row.id,
              type: row.type,
              status: row.status,
            });
            continue;
          }
          const written = await tx.submissionByRequest(ledger, PROOF_PREFIX + requestId);
          const saved =
            written?.type === "write" && written.status === "done" && id(written.entry)
              ? await tx.entry(ProofEntry, written.entry)
              : undefined;
          const proof =
            saved?.conversationId === ledger
              ? Option.getOrUndefined(decodeProof(saved.data))
              : undefined;
          const claim =
            proof === undefined ? undefined : Option.getOrUndefined(decodeClaim(proof.proof));
          if (
            proof === undefined ||
            claim === undefined ||
            proof.nativeConversationId !== run.conversationId ||
            proof.nativeSubmissionId !== row.id ||
            proof.requestKey !== requestId ||
            claim.requestKey !== requestId ||
            nativeRequestKeyOf(claim.deliveryId) !== requestId ||
            !same(claim.target, target)
          )
            return missing;
          inputs.push({
            kind: "keyed",
            nativeSubmissionId: row.id,
            status: row.status,
            entryId: ("entry" in row ? row.entry : undefined) ?? null,
            requestKey: requestId,
            receiptId: claim.receiptId,
            revisionId: claim.revisionId,
          });
        }
        const core = releaseCoreDigest(run, {
          reason: run.reason,
          last: run.last,
          target,
          inputs,
          toolCalls: run.toolCalls.map(({ entry, id, name }) => ({ entry, id, name })),
          effects: run.toolCalls.length > 0 ? "possible" : "none-recorded",
        });
        const attested = { ...data, core };
        const refusal = control.checkRelease([attested]);
        return refusal === undefined
          ? { ok: true, data: attested }
          : { ok: false, refusal: refuse(refusal) };
      },
    },
    context,
  );
}

/**
 * After an ordinary model failure under an open instance, the writer's one automatic step: omit the failed range and
 * place what was kept. A run with any tool call, an interrupted run and a held instance wait for a person.
 */
export async function advanceAfterFailure(
  callerWriter: ReleaseWriter,
  callerFailure: Pick<InterruptedRun, keyof StoreScope | "conversationId" | "taskId">,
  context: Context,
): Promise<ReleaseOutcome> {
  let writer: ReleaseWriter;
  let failure: typeof callerFailure;
  try {
    writer = writerOf(callerWriter);
    const { storeIncarnation, instanceId, storageId, conversationId, taskId } = callerFailure;
    failure = { storeIncarnation, instanceId, storageId, conversationId, taskId };
  } catch {
    return refuse("malformed");
  }
  if (
    !writerFormed(writer) ||
    !text(failure.storeIncarnation) ||
    !text(failure.instanceId) ||
    !text(failure.storageId) ||
    !id(failure.conversationId) ||
    !id(failure.taskId)
  )
    return refuse("malformed");
  const unpaired = unbound(writer);
  if (unpaired !== undefined) return refuse(unpaired);
  if (!inScope(scopeOf(writer.storage), failure)) return refuse("wrong-store");
  const { instanceId, storeIncarnation } = failure;
  return exclude(
    writer,
    failure.conversationId,
    {
      requestId: exclusionRequestId("after-failure", failure.taskId),
      kind: ADVANCE_KIND,
      data: (run) => {
        const { storageId, conversationId, taskId, reason, first, last, queued } = evidence(run);
        return {
          instanceId,
          storeIncarnation,
          storageId,
          conversationId,
          taskId,
          reason,
          first,
          last,
          queued,
        };
      },
    },
    {
      replay: (stored) => {
        const { conversationId, taskId, reason } = stored as Partial<InterruptedRun>;
        const bound =
          inScope(scopeOf(writer.storage), stored as object) &&
          conversationId === failure.conversationId &&
          taskId === failure.taskId;
        return bound && ORDINARY_FAILURE.has(String(reason)) ? "replayed" : "changed-identity";
      },
      before: () =>
        writer.epoch !== writer.control.ownerEpoch
          ? "wrong-epoch"
          : writer.generation !== writer.control.generation
            ? "stale-generation"
            : writer.control.check(),
      run: (run) => {
        if (!eligible(run)) return "not-eligible";
        return run.taskId === failure.taskId ? undefined : "changed-identity";
      },
    },
    context,
  );
}
