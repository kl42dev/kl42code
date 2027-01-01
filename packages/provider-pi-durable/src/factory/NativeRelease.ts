import {
  CompactionEntry,
  InboxDoc,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  SystemEntry,
  type ConversationId,
  type ContextEdit,
  type Cursor,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Harness,
  type JsonObject,
  type Page,
  type Storage,
  type SubmissionId,
  type SubmissionRecord,
  type TaskId,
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
  fenceOf,
  isPlacementRefusal,
  pairedStorage,
  RELEASE_KIND,
  scopeOf,
  settleHeldHarness,
  type PlacementControl,
  type PlacementRefusal,
  type StoreScope,
} from "./PlacementFence.ts";

type Context = Parameters<Harness["inspect"]>[0];

const INTERRUPTED = new Set(["aborted", "interrupted", "restart_limit"]);
const ORDINARY_FAILURE = new Set(["model_error"]);
const LIVE_STATUSES = ["pending", "running", "waiting", "sleeping", "completing"] as const;
const ADVANCE_KIND = "t3.factory.after-failure";
const PAGE = 100;
const SCAN_LIMIT = 100_000;
// T3 checks at most this many interrupted inputs of one run.
const MAX_RELEASE_INPUTS = 64;

/**
 * One run that ended without an answer, bounded by the entries it left. Its receipts stay as they are; every tool call
 * in the range may have had its effect, whatever its result says.
 */
export interface InterruptedRun extends StoreScope {
  readonly conversationId: ConversationId;
  readonly reason: string;
  readonly taskId: TaskId;
  readonly first: EntryId;
  readonly last: EntryId;
  readonly inputs: ReadonlyArray<SubmissionId>;
  readonly queued: ReadonlyArray<SubmissionId>;
  /**
   * Opaque and versioned: the whole ordered queue as read, with each item's ID, mode, content and entry. A release
   * refuses when it differs at its commit; it is not part of the run's evidence, which a drained queue still matches.
   */
  readonly queueDigest: string;
  readonly toolCalls: ReadonlyArray<{
    readonly entry: EntryId;
    readonly id: string;
    readonly name: string;
  }>;
}

/**
 * A failure or kept queue that blocks new input: a summary or other context change, committed or queued,
 * covers the run itself, the release key holds another or an unprovable write, an ordinary failure awaits
 * `advanceAfterFailure`, any other failure awaits a person, or no failure records why it waits (an answered run whose
 * `afterRun` or `onYield` work died). Nothing here wakes.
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
  | "unsafe-context"
  | "unsettled";

export type ReleaseOutcome =
  | { readonly outcome: "released" | "replayed"; readonly submissionId: SubmissionId }
  | { readonly outcome: "refused"; readonly reason: ReleaseRefusalReason };

const refuse = (reason: ReleaseRefusalReason): ReleaseOutcome => ({ outcome: "refused", reason });
const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" && value.isWellFormed();
const id = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const ids = (value: unknown) => Array.isArray(value) && value.findIndex((item) => !id(item)) === -1;
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const decodeClaim = Schema.decodeUnknownOption(Claim);
const decodeTarget = Schema.decodeUnknownOption(Target);
const eligible = (run: InterruptedRun) =>
  ORDINARY_FAILURE.has(run.reason) && run.toolCalls.length === 0;
const formed = (run: InterruptedRun | undefined) =>
  text(run?.storeIncarnation) &&
  text(run?.instanceId) &&
  text(run?.storageId) &&
  typeof run?.queueDigest === "string" &&
  /^queue-v1:[0-9a-f]{64}$/.test(run.queueDigest) &&
  [run.conversationId, run.taskId, run.first, run.last].every(id) &&
  run.first <= run.last &&
  text(run.reason) &&
  ids(run.inputs) &&
  ids(run.queued) &&
  Array.isArray(run.toolCalls) &&
  run.toolCalls.findIndex((call) => !id(call?.entry) || !text(call.id) || !text(call.name)) === -1;
const writerFormed = (writer: ReleaseWriter) =>
  text(writer?.epoch) && text(writer.instanceId) && id(writer.generation);

/** A stored record names exactly the T3 file, instance and storage ID `store` was opened fenced with. */
const inScope = ({ storage }: NativeStore, data: object) => {
  const scope = scopeOf(storage);
  const stored = data as Record<string, unknown>;
  return (
    scope !== undefined &&
    stored.storeIncarnation === scope.storeIncarnation &&
    stored.instanceId === scope.instanceId &&
    stored.storageId === scope.storageId
  );
};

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

export const exclusionRequestId = (kind: "release" | "after-failure", taskId: TaskId) =>
  `t3:factory:${kind}:${taskId}`;

/** What a person is shown and a release binds, in one fixed shape. */
const evidence = (run: InterruptedRun) => ({
  storageId: run.storageId,
  conversationId: run.conversationId,
  taskId: run.taskId,
  reason: run.reason,
  first: run.first,
  last: run.last,
  inputs: [...run.inputs],
  queued: [...run.queued],
  toolCalls: run.toolCalls.map(({ entry, id, name }) => ({ entry, id, name })),
});

/** A queued write lands before the release: safe only when display-only or a summary of accepted context. */
const safeWrite = ({ kind, head, model, edits }: JsonObject, first: EntryId) =>
  edits === undefined &&
  (head === undefined
    ? model === undefined
    : kind === CompactionEntry.kind && id(head) && head <= first);

type Scan = (query: EntryQuery, cursor: Cursor | undefined) => Promise<Page<EntryRecord, Cursor>>;

// Sorted keys, so equal queue documents encode to equal bytes whatever order their fields were written in.
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        )
      : value;
async function queueDigest(items: ReadonlyArray<unknown>) {
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(items)));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `queue-v1:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

// Pi selects the first system entry after a head (or from the start), even if an edit later omits it.
async function needsBaseline(scan: Scan, conversationId: ConversationId, first: EntryId) {
  if (first === 0) return true;
  const query = {
    conversationId,
    maxEntryId: (first - 1) as EntryId,
    order: "descending",
  } as const;
  for (let cursor: Cursor | undefined; ;) {
    const page = await scan(query, cursor);
    for (const entry of page.items) {
      if (entry.head !== undefined) return true;
      if (SystemEntry.is(entry)) return false;
    }
    if ((cursor = page.next) === undefined) break;
  }
  return true;
}

/**
 * The omissions that take `[first, last]` out of later model context and the tool calls in it. A summary there whose
 * kept range starts at or before `first` covers only earlier, accepted context and stays, with the baseline system
 * prompt after it, which leads every later request. One starting later covers part of the run, so no omission is safe.
 */
async function omissions(
  scan: Scan,
  conversationId: ConversationId,
  first: EntryId,
  last: EntryId,
) {
  const edits: ContextEdit[] = [];
  const toolCalls: Array<InterruptedRun["toolCalls"][number]> = [];
  let unsafe = false;
  let baseline: boolean | undefined;
  const query: EntryQuery = {
    conversationId,
    minEntryId: first,
    maxEntryId: last,
    order: "ascending",
  };
  for (let page = await scan(query, undefined); ; page = await scan(query, page.next)) {
    for (const entry of page.items) {
      if (entry.head !== undefined) {
        unsafe ||= entry.head > first;
        baseline = true;
        continue;
      }
      if (
        SystemEntry.is(entry) &&
        (baseline ?? (await needsBaseline(scan, conversationId, first)))
      ) {
        baseline = false;
        continue;
      }
      if (!entry.model?.length) continue;
      edits.push({ target: entry.id, action: "omit" });
      for (const message of entry.model)
        if (message.role === "assistant")
          for (const block of message.content)
            if (block.type === "toolCall")
              toolCalls.push({ entry: entry.id, id: block.id, name: block.name });
    }
    if (page.next === undefined) return { edits, toolCalls, unsafe };
  }
}

async function readRun(tx: Tx, conversationId: ConversationId, scope: StoreScope) {
  const live = await tx.doc(LiveDoc, conversationId);
  const items = (await tx.doc(InboxDoc, conversationId)).items ?? [];
  const queued = items.map((item) => item.id);
  const failure = live.runFailure;
  const last = await tx.latestEntryId(conversationId);
  if (live.run !== undefined || failure?.first === undefined || last === undefined)
    return { queued };
  const scan: Scan = (query, cursor) => tx.scanEntries(query, PAGE, cursor);
  const range = await omissions(scan, conversationId, failure.first, last);
  const { edits, toolCalls } = range;
  const unsafe =
    range.unsafe ||
    items.some((item) => item.mode === "write" && !safeWrite(item.entry, failure.first!));
  const run: InterruptedRun = {
    ...scope,
    conversationId,
    reason: failure.reason,
    taskId: failure.taskId,
    first: failure.first,
    last,
    inputs: [...failure.inputs],
    queued,
    queueDigest: await queueDigest(items),
    toolCalls,
  };
  return { queued, run, edits, unsafe };
}

async function settled(tx: Tx, conversationId: ConversationId | undefined) {
  const scope = conversationId === undefined ? {} : { conversationId };
  for (const status of LIVE_STATUSES)
    if ((await tx.scanTasks({ ...scope, status }, 1)).items.length > 0) return false;
  return true;
}

/**
 * The one completed write of `kind` under `requestId`, read without a commit, so a lookup never wakes scheduling.
 * The index returns one row of possibly several: a hit is proven unique over every submission of the conversation.
 * Its entry must omit exactly what native history holds from its `first` entry up to itself, with the same tool calls,
 * and the queue it names must have moved. A duplicate, an exhausted search or a bad limit is never a match.
 */
async function priorWrite(
  store: NativeStore,
  conversationId: ConversationId,
  requestId: string,
  kind: string,
  context: Context,
) {
  const { storage, scanLimit = SCAN_LIMIT } = store;
  if (!id(scanLimit)) return "malformed";
  const indexed = await storage.submissionByRequest(conversationId, requestId, context);
  if (indexed === undefined) return undefined;
  const at = indexed.type === "write" && indexed.status === "done" ? indexed.entry : undefined;
  const entry = id(at) ? (await storage.entry(conversationId, at, context))?.entry : undefined;
  const data = (entry?.data ?? {}) as Partial<InterruptedRun>;
  const queued = new Set(ids(data.queued) ? data.queued : []);
  const kept = data.queued?.[0];
  const writes = new Set<EntryId>();
  let advanced: EntryId | undefined;
  let matches = 0;
  let scanned = 0;
  for (let cursor: Cursor | undefined; ;) {
    const page = await storage.scanSubmissions({ conversationId }, PAGE, cursor, context);
    scanned += page.items.length;
    matches += page.items.filter((item) => item.requestId === requestId).length;
    if (matches > 1 || scanned > scanLimit) return "ambiguous";
    for (const item of page.items) {
      if (item.id === kept) advanced = item.entry;
      if (
        item.type === "write" &&
        queued.has(item.id) &&
        item.entry !== undefined &&
        at !== undefined &&
        item.entry < at
      )
        writes.add(item.entry);
    }
    if ((cursor = page.next) === undefined) break;
  }
  const { first, last } = data;
  if (entry?.kind !== kind || !id(at) || !id(first) || !id(last) || !ids(data.queued))
    return "collision";
  if (first > last || last >= at) return "collision";
  if (kept !== undefined && (advanced === undefined || advanced <= last || advanced === at))
    return "collision";
  // Pi places queued writes before the release even when an input came first in the queue.
  const previous = await storage.scanEntries(
    { conversationId, order: "descending", maxEntryId: (at - 1) as EntryId },
    writes.size + 1,
    undefined,
    context,
  );
  if (
    previous.items.length !== writes.size + 1 ||
    previous.items.at(-1)?.id !== last ||
    previous.items.some((item) => item.id !== last && !writes.has(item.id))
  )
    return "collision";
  const scan: Scan = (query, cursor) => storage.scanEntries(query, PAGE, cursor, context);
  const range = await omissions(scan, conversationId, first, (at - 1) as EntryId);
  if (range.unsafe || !same(range.edits, entry.edits ?? [])) return "collision";
  if (kind === ADVANCE_KIND) {
    if (range.toolCalls.length > 0 || data.toolCalls !== undefined) return "collision";
  } else if (!same(range.toolCalls, data.toolCalls)) return "collision";
  return { id: indexed.id, data };
}

/** A verified release that left `run`'s failure in place: nothing stayed queued, and it names this run and a person. */
function releases(
  store: NativeStore,
  prior: Awaited<ReturnType<typeof priorWrite>>,
  run: InterruptedRun,
) {
  if (typeof prior !== "object") return false;
  const data = prior.data as Partial<InterruptedRun> & Record<string, unknown>;
  const person =
    [data.permissionId, data.actor, data.instanceId, data.epoch].every(text) &&
    isReleaseCore(data.core) &&
    inScope(store, data) &&
    id(data.generation) &&
    (data.authority === "open" || (data.authority === "released" && text(data.stopId)));
  const bound = { ...data, last: run.last, queued: [] } as InterruptedRun;
  // Only an originally empty queue can be compared with the drained queue. A queued write changes its digest.
  return (
    person &&
    formed(bound) &&
    (data.queued?.length !== 0 || data.queueDigest === run.queueDigest) &&
    same(evidence(bound), evidence(run))
  );
}

// A summary can drain the entire queue without starting a run. Pi then retains the old failure.
// priorWrite proves the queued write moved, even though its ID remains in the advance record.
async function pendingAdvance(store: NativeStore, run: InterruptedRun, context: Context) {
  const requestId = exclusionRequestId("after-failure", run.taskId);
  const prior = await priorWrite(store, run.conversationId, requestId, ADVANCE_KIND, context);
  if (prior === undefined) return "after-failure";
  if (typeof prior !== "object" || run.queued.length > 0) return "ambiguous-release";
  const { conversationId, taskId, reason, first } = prior.data;
  if (
    !inScope(store, prior.data) ||
    conversationId !== run.conversationId ||
    taskId !== run.taskId ||
    reason !== run.reason ||
    first !== run.first
  )
    return "ambiguous-release";
  return undefined;
}

/**
 * Whether fresh input may enter `conversationId`, read in the commit that would submit it. A busy conversation queues it.
 * An idle one takes it only with nothing kept and, when its last run failed, a verified exclusion of that run: a
 * person's release, or the advance of an eligible ordinary failure. Anything else waits. The pin cannot tie `tx` to a
 * Harness: the caller passes one of `store.harness`'s own commits.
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
  const live = await tx.doc(LiveDoc, conversationId);
  if (live.run !== undefined) return true;
  const { queued, run, unsafe } = await readRun(tx, conversationId, scopeOf(store.storage)!);
  if (queued.length > 0 || unsafe) return false;
  if (run === undefined) return live.runFailure === undefined;
  if (INTERRUPTED.has(run.reason)) {
    const requestId = exclusionRequestId("release", run.taskId);
    return releases(
      store,
      await priorWrite(store, conversationId, requestId, RELEASE_KIND, context),
      run,
    );
  }
  return eligible(run) && (await pendingAdvance(store, run, context)) === undefined;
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
  const reads = await store.harness.commit(async (tx) => {
    const found: Array<Awaited<ReturnType<typeof readRun>> & { conversationId: ConversationId }> =
      [];
    for (let page = await tx.scanConversations({}, PAGE); ;) {
      for (const { id } of page.items)
        found.push({ conversationId: id, ...(await readRun(tx, id, scope)) });
      if (page.next === undefined) return found;
      page = await tx.scanConversations({}, PAGE, page.next);
    }
  }, context);
  const interrupted: InterruptedRun[] = [];
  const parked: ParkedQueue[] = [];
  for (const { conversationId, queued, run, unsafe } of reads) {
    const park = (reason: ParkedQueue["reason"]) =>
      parked.push({ conversationId, reason, queued, ...(run && { run }) });
    if (run === undefined) {
      if (queued.length > 0) park("queued-without-failure");
    } else if (!INTERRUPTED.has(run.reason)) {
      if (unsafe) park("unsafe-context");
      else if (!eligible(run)) park("ineligible-failure");
      else {
        const reason = await pendingAdvance(store, run, context);
        if (reason !== undefined) park(reason);
      }
    } else {
      const requestId = exclusionRequestId("release", run.taskId);
      const prior = await priorWrite(store, conversationId, requestId, RELEASE_KIND, context);
      if (prior === undefined) {
        if (unsafe) park("unsafe-context");
        else interrupted.push(run);
      } else if (!releases(store, prior, run)) park("ambiguous-release");
    }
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
  const paused = (await writer.harness.inspect(context)).scheduling === "paused";
  try {
    return await conversation.commit(async (tx): Promise<ReleaseOutcome> => {
      if ((await tx.submissionByRequest(conversationId, write.requestId)) !== undefined)
        return refuse("ambiguous");
      if (!(await settled(tx, paused ? undefined : conversationId))) return refuse("unsettled");
      const read = await readRun(tx, conversationId, scopeOf(writer.storage)!);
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
 * Releases what one interrupted run left queued, never the interrupted input itself, under a person's permission
 * bound to this writer and the run's evidence. Idempotent per run: the same permission returns the same write.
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
  if (permission.storageId !== claimed.storageId || !inScope(writer, claimed))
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
        if (!INTERRUPTED.has(run.reason)) return "not-eligible";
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
  if (!inScope(writer, failure)) return refuse("wrong-store");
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
          inScope(writer, stored as object) &&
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
