import {
  CompactionEntry,
  InboxDoc,
  LiveDoc,
  SystemEntry,
  type ContextEdit,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Harness,
  type InboxItem,
  type JsonObject,
  type LiveState,
  type Page,
  type Storage,
  type SubmissionId,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";

import { isReleaseCore, type FactoryRunKey } from "./FactoryControlProof.ts";

type Context = Parameters<Harness["inspect"]>[0];

/** Which store a fenced storage is: its T3 file and instance, and the ID its trusted opener gave it. */
export type StoreScope = Readonly<{
  storeIncarnation: string;
  instanceId: string;
  storageId: string;
}>;

/** The entry kind of a person's release of a kept queue; every one is admitted only for its exact claim. */
export const RELEASE_KIND = "t3.factory.release";
export const INTERRUPTED = new Set(["aborted", "interrupted", "restart_limit"]);
export const ORDINARY_FAILURE = new Set(["model_error"]);
export const ADVANCE_KIND = "t3.factory.after-failure";
export const PAGE = 100;
const SCAN_LIMIT = 100_000;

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
  /** A summary or other context change covers the run, committed or queued. */
  readonly unsafeContext?: true;
}

type StoreReads = { readonly storage: Storage; readonly scanLimit?: number };

export const text = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" && value.isWellFormed();
export const id = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
export const ids = (value: unknown) =>
  Array.isArray(value) && value.findIndex((item) => !id(item)) === -1;
export const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);
export const eligible = (run: InterruptedRun) =>
  ORDINARY_FAILURE.has(run.reason) && run.toolCalls.length === 0;
export const formed = (run: InterruptedRun | undefined) =>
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
  (run.unsafeContext === undefined || run.unsafeContext === true) &&
  Array.isArray(run.toolCalls) &&
  run.toolCalls.findIndex((call) => !id(call?.entry) || !text(call.id) || !text(call.name)) === -1;

/** A stored record names exactly the T3 file, instance and storage ID of `scope`. */
export const inScope = (scope: StoreScope | undefined, data: object) => {
  const stored = data as Record<string, unknown>;
  return (
    scope !== undefined &&
    stored.storeIncarnation === scope.storeIncarnation &&
    stored.instanceId === scope.instanceId &&
    stored.storageId === scope.storageId
  );
};

export const exclusionRequestId = (kind: "release" | "after-failure", taskId: TaskId) =>
  `t3:factory:${kind}:${taskId}`;

/** What a person is shown and a release binds, in one fixed shape. */
export const evidence = (run: InterruptedRun) => ({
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

/** The native reads a run needs, from one commit's `tx` or, outside any commit, from a storage directly. */
export const txReader = (tx: Tx) => ({
  live: (conversationId: ConversationId) => tx.doc(LiveDoc, conversationId),
  queue: async (conversationId: ConversationId) =>
    ((await tx.doc(InboxDoc, conversationId)).items ?? []) as ReadonlyArray<InboxItem>,
  latest: (conversationId: ConversationId) => tx.latestEntryId(conversationId),
  scan: ((query, cursor) => tx.scanEntries(query, PAGE, cursor)) as Scan,
  conversations: (cursor: Cursor | undefined) => tx.scanConversations({}, PAGE, cursor),
});
type RunReader = ReturnType<typeof txReader>;

export function storageReader(storage: Storage, context: Context): RunReader {
  const doc = async (kind: string, conversationId: ConversationId) => {
    const scope = { kind: "conversation", conversationId } as const;
    const found = await storage.findDocument({ kind, scope }, "current", context);
    return found && (await storage.document(found.id, "current", context))?.value;
  };
  return {
    live: async (conversationId) =>
      ((await doc(LiveDoc.definition.kind, conversationId)) ?? {}) as LiveState,
    queue: async (conversationId) =>
      ((await doc(InboxDoc.definition.kind, conversationId))?.items ?? []) as InboxItem[],
    latest: async (conversationId) =>
      (await storage.scanEntries({ conversationId }, 1, undefined, context)).items[0]?.id,
    scan: (query, cursor) => storage.scanEntries(query, PAGE, cursor, context),
    conversations: (cursor) => storage.scanConversations({}, PAGE, cursor, context),
  };
}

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

export async function readRun(
  reader: RunReader,
  conversationId: ConversationId,
  scope: StoreScope,
) {
  const live = await reader.live(conversationId);
  const items = await reader.queue(conversationId);
  const queued = items.map((item) => item.id);
  const failure = live.runFailure;
  const last = await reader.latest(conversationId);
  // Plain facts only: a `tx` draft is unreadable once its commit ends.
  const running = live.run !== undefined;
  const failed = failure !== undefined;
  if (
    running ||
    !failed ||
    !id(failure.first) ||
    !id(failure.taskId) ||
    !text(failure.reason) ||
    !ids(failure.inputs) ||
    !id(last) ||
    failure.first > last
  )
    return { running, failed, queued };
  const { first } = failure;
  const range = await omissions(reader.scan, conversationId, first, last);
  const { edits, toolCalls } = range;
  const unsafe =
    range.unsafe || items.some((item) => item.mode === "write" && !safeWrite(item.entry, first));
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
    ...(unsafe && { unsafeContext: true as const }),
  };
  return { running, failed, queued, run, edits, unsafe };
}
type Read = Awaited<ReturnType<typeof readRun>>;

/**
 * The one completed write of `kind` under `requestId`, read without a commit, so a lookup never wakes scheduling.
 * The index returns one row of possibly several: a hit is proven unique over every submission of the conversation.
 * Its entry must omit exactly what native history holds from its `first` entry up to itself, with the same tool calls,
 * and the queue it names must have moved. A duplicate, an exhausted search or a bad limit is never a match.
 */
export async function priorWrite(
  store: StoreReads,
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
  scope: StoreScope,
  prior: Awaited<ReturnType<typeof priorWrite>>,
  run: InterruptedRun,
) {
  if (typeof prior !== "object") return false;
  const data = prior.data as Partial<InterruptedRun> & Record<string, unknown>;
  const person =
    [data.permissionId, data.actor, data.instanceId, data.epoch].every(text) &&
    isReleaseCore(data.core) &&
    inScope(scope, data) &&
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
async function pendingAdvance(
  store: StoreReads,
  scope: StoreScope,
  run: InterruptedRun,
  context: Context,
) {
  const requestId = exclusionRequestId("after-failure", run.taskId);
  const prior = await priorWrite(store, run.conversationId, requestId, ADVANCE_KIND, context);
  if (prior === undefined) return "after-failure";
  if (typeof prior !== "object" || run.queued.length > 0) return "ambiguous-release";
  const { conversationId, taskId, reason, first } = prior.data;
  if (
    !inScope(scope, prior.data) ||
    conversationId !== run.conversationId ||
    taskId !== run.taskId ||
    reason !== run.reason ||
    first !== run.first
  )
    return "ambiguous-release";
  return undefined;
}

/**
 * What one conversation still needs: nothing, an unreleased interrupted run awaiting a person, a failure no record
 * explains (`incomplete`), or the reason its queue is parked.
 */
export async function standing(
  store: StoreReads,
  scope: StoreScope,
  { running, failed, queued, run, unsafe }: Read,
  context: Context,
) {
  if (running) return undefined;
  if (run === undefined)
    return queued.length > 0 ? "queued-without-failure" : failed ? "incomplete" : undefined;
  if (eligible(run)) return unsafe ? "unsafe-context" : pendingAdvance(store, scope, run, context);
  // A person's release answers an interrupted run and, after Repeat or Leave, any other failure.
  const requestId = exclusionRequestId("release", run.taskId);
  const prior = await priorWrite(store, run.conversationId, requestId, RELEASE_KIND, context);
  if (prior === undefined)
    return unsafe
      ? "unsafe-context"
      : INTERRUPTED.has(run.reason)
        ? "interrupted"
        : "ineligible-failure";
  return releases(scope, prior, run) ? undefined : "ambiguous-release";
}

/** Every conversation of the store with what its native state shows. */
export async function readStore(reader: RunReader, scope: StoreScope) {
  const found: Array<Read & { conversationId: ConversationId }> = [];
  for (
    let page = await reader.conversations(undefined);
    ;
    page = await reader.conversations(page.next)
  ) {
    for (const { id } of page.items)
      found.push({ conversationId: id, ...(await readRun(reader, id, scope)) });
    if (page.next === undefined) return found;
  }
}

/**
 * Whether one conversation of the store is not accounted for, which holds every queue of the store: no complete run
 * record, or a release the record does not prove. A complete failure, also under an unsafe context, holds only its own
 * queue. An unreleased interrupted run counts only once T3 recorded its key.
 */
export async function storageHold(
  store: StoreReads,
  reader: RunReader,
  scope: StoreScope,
  context: Context,
) {
  const interruptedKeys: FactoryRunKey[] = [];
  const conversations = new Map<
    ConversationId,
    {
      readonly reason: Exclude<Awaited<ReturnType<typeof standing>>, undefined>;
      readonly taskId: TaskId;
    }
  >();
  const complete = (run: InterruptedRun | undefined): run is InterruptedRun =>
    run !== undefined && formed(run) && run.inputs.length > 0;
  for (const read of await readStore(reader, scope)) {
    const reason = await standing(store, scope, read, context);
    if (reason === undefined) continue;
    const { run } = read;
    if (!complete(run)) return { blocked: true, interruptedKeys: [], conversations };
    conversations.set(read.conversationId, { reason, taskId: run.taskId });
    if (reason === "interrupted" || (reason === "unsafe-context" && INTERRUPTED.has(run.reason))) {
      const { conversationId, taskId, first } = run;
      interruptedKeys.push({ storageId: scope.storageId, conversationId, taskId, first });
    } else if (
      reason !== "after-failure" &&
      reason !== "ineligible-failure" &&
      reason !== "unsafe-context"
    )
      return { blocked: true, interruptedKeys: [], conversations };
  }
  return { blocked: false, interruptedKeys, conversations };
}
