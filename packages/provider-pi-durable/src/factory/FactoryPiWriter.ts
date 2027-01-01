// @effect-diagnostics nodeBuiltinImport:off -- digests of synthetic bodies for the private native proof.
import * as NodeCrypto from "node:crypto";

import {
  defineEntry,
  InboxDoc,
  ROOT_CONVERSATION_ID,
  type AgentChange,
  type Conversation,
  type ConversationId,
  type EntryId,
  type Harness,
  type Storage,
  type SubmissionId,
  type SubmissionRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  FactoryNativeDeferral,
  FactoryNativeRefusal,
  type FactoryNativeCheck,
  type FactoryNativeProof,
  type FactoryNativeRequest,
  type FactoryNativeTarget,
  type FactoryNativeWriter,
} from "./FactoryCatalog.ts";
import { admitsFreshInput, recoverInterrupted, type InterruptedRun } from "./NativeRelease.ts";
import { pairedStorage, scopeOf } from "./PlacementFence.ts";

type Context = Parameters<Harness["inspect"]>[0];

const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
/** The typed mapping, recorded in the commit that creates its conversation and that conversation's ledger. */
const Binding = Schema.Struct({
  version: Schema.Literal(2),
  nativeConversationId: Positive,
  ledgerConversationId: Positive,
  target: Schema.Unknown,
});
/** Recorded in its ledger by the admission commit; holds the body's digest, never the body. */
const Proof = Schema.Struct({
  version: Schema.Literal(1),
  nativeConversationId: Positive,
  nativeSubmissionId: Positive,
  requestKey: Schema.String,
  bodySha256: Digest,
  proof: Schema.Unknown,
});
const decodeBinding = Schema.decodeUnknownOption(Binding);
const decodeProof = Schema.decodeUnknownOption(Proof);
const Id = Schema.String.check(
  Schema.isMinLength(1),
  Schema.makeFilter((value: string) => value.isWellFormed()),
);
const Target = Schema.Struct({
  storageId: Id,
  instanceId: Id,
  factoryId: Id,
  role: Schema.Literals(["main", "side"]),
  reservationId: Id,
  conversationId: Id,
});
/** The catalog proof as its ledger records it; only the later comparison with T3 and the catalog proves its IDs. */
const Claim = Schema.Struct({
  scope: Schema.Literal("t3-factory-delivery-v2"),
  target: Target,
  revisionId: Id,
  deliveryId: Id,
  receiptId: Id,
  requestKey: Id,
  digest: Digest,
}) satisfies Schema.Schema<FactoryNativeProof>;
const decodeTarget = Schema.decodeUnknownOption(Target);
const decodeClaim = Schema.decodeUnknownOption(Claim);
const BindingEntry = defineEntry<{
  readonly version: 2;
  readonly nativeConversationId: number;
  readonly ledgerConversationId: number;
  readonly target: FactoryNativeTarget;
}>("t3.factory.binding");
const ProofEntry = defineEntry<{
  readonly version: 1;
  readonly nativeConversationId: number;
  readonly nativeSubmissionId: number;
  readonly requestKey: string;
  readonly bodySha256: string;
  readonly proof: FactoryNativeProof;
}>("t3.factory.proof");

const FACTORY = "t3f:";
const BINDING = "t3f:bind:";
const PROOF = "t3f:proof:";
const isId = (n: number) => Number.isSafeInteger(n) && n > 0;
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.isWellFormed();
const bindingKey = (logicalConversationId: string) => `${BINDING}${logicalConversationId}`;
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const refuse = (reason: "wrong-target" | "ambiguous" | "unsupported"): never => {
  throw new FactoryNativeRefusal({ reason });
};
const awaitRecovery = (): never => {
  throw new FactoryNativeDeferral({ reason: "recovery-pending" });
};

export interface FactoryAttributionQuery {
  readonly storageId: string;
  readonly nativeConversationId: number;
  readonly inputIds: readonly number[];
}

/**
 * One native input's Factory evidence, as observed when read: the receipt its proof names, or a submission that never
 * claimed a Factory key. Carries no text, tool call or decision; one run's inputs are correlated, never its effects.
 */
export type FactoryInputAttribution =
  | {
      readonly kind: "receipt";
      readonly nativeSubmissionId: number;
      readonly inputStatus: "queued" | "placed" | "done" | "unanswered";
      /** The placed transcript entry; an unanswered input without one was withdrawn while queued. */
      readonly entryId: number | undefined;
      /**
       * Whether the placed text matched `bodySha256`. A queued input has none: its one queue item was read as the
       * writer's plain follow-up with text matching `bodySha256`, or the read refused.
       */
      readonly bodyChecked: boolean;
      readonly bodySha256: string;
      readonly claim: Omit<FactoryNativeProof, "scope">;
    }
  | {
      readonly kind: "unattributed";
      readonly nativeSubmissionId: number;
      readonly type: SubmissionRecord["type"];
      readonly status: SubmissionRecord["status"];
    };

/**
 * One interrupted run of this writer's store, as its own latest recovery observed it, with each input's evidence.
 * Carries no text, tool arguments or results, and no decision. Valid only paired with a `compareNative` by the same
 * owner in the same quiescent window, and frozen in T3 before any release.
 */
export interface FactoryRunAttribution {
  readonly storageId: string;
  readonly run: Omit<InterruptedRun, "inputs" | "queued">;
  /** In `run.inputs` order: the inputs the run was answering when it was cut. */
  readonly interrupted: readonly FactoryInputAttribution[];
  /** In `run.queued` order: kept waiting, never part of the interrupted choice. */
  readonly queued: readonly FactoryInputAttribution[];
  /** Any recorded tool call may have had its effect, whatever its name or result, for every input of the run. */
  readonly effects: "possible" | "none-recorded";
}

/** Every surviving binding and Factory admission of one store, as read; carries no text and no tool data. */
export interface FactoryNativeSurvey {
  readonly bindings: ReadonlyArray<{
    readonly nativeConversationId: number;
    readonly target: FactoryNativeTarget;
  }>;
  readonly admissions: ReadonlyArray<
    Extract<FactoryInputAttribution, { kind: "receipt" }> & {
      readonly nativeConversationId: number;
    }
  >;
  /** Storage reads for submission pages, conversations, entries and queues. */
  readonly reads: number;
}

/**
 * Private Factory writer over one Pi Durable 1.6 Harness (`afterFailedRun: "keep"`) whose root holds only bindings, each
 * with a ledger for its proofs. Only the `openFencedHarness` pair opened fenced for the expected T3 file, instance and
 * storage ID, taken from installation and routing and never from the pair, is accepted, before its first read. Scans
 * bounded by `scan` prove keys unique; exhausting it refuses.
 */
export function createFactoryPiWriter(options: {
  readonly storeIncarnation: string;
  readonly instanceId: string;
  readonly storageId: string;
  readonly harness: Harness;
  readonly storage: Storage;
  readonly agent: AgentChange;
  readonly context: Context;
  readonly scan: { readonly pageSize: number; readonly maxPages: number };
}): FactoryNativeWriter & {
  attribute(query: FactoryAttributionQuery): Promise<FactoryInputAttribution[]>;
  /** Each call invalidates earlier observations. After live settlement, reopen paused before recovering again. */
  recoverInterrupted(): ReturnType<typeof recoverInterrupted>;
  attributeRun(query: {
    readonly storageId: string;
    readonly run: InterruptedRun;
  }): Promise<FactoryRunAttribution>;
  survey(query: { readonly storageId: string }): Promise<FactoryNativeSurvey>;
} {
  // One view of the caller's options: what is checked here is what every later call uses.
  const {
    harness,
    storage,
    context,
    agent,
    storeIncarnation,
    instanceId,
    storageId,
    scan: configured,
  } = options ?? {};
  const scan = { pageSize: configured?.pageSize, maxPages: configured?.maxPages };
  if (
    ![storeIncarnation, instanceId, storageId].every(isText) ||
    ![scan.pageSize, scan.maxPages].every((n) => Number.isSafeInteger(n) && n > 0)
  ) {
    throw new Error("Invalid Factory writer options");
  }
  const paired = pairedStorage(harness);
  const scope = scopeOf(storage);
  if (paired === undefined || scope === undefined) return refuse("unsupported");
  if (
    paired !== storage ||
    scope.storeIncarnation !== storeIncarnation ||
    scope.instanceId !== instanceId ||
    scope.storageId !== storageId
  ) {
    return refuse("wrong-target");
  }
  /** A target of this writer's instance and storage; any other is refused before native work. */
  const foreign = (target: { readonly storageId: string; readonly instanceId: string }) =>
    target.storageId !== storageId || target.instanceId !== instanceId;
  const native = { harness, storage, scanLimit: scan.pageSize * scan.maxPages };
  /** Bindings already proven unique by this writer; only this writer creates them. */
  const verified = new Map<string, number>();
  const bindingIds = new Map<
    EntryId,
    {
      ids: readonly number[];
      key: string | undefined;
      binding: typeof Binding.Type;
      target: typeof Target.Type | undefined;
    }
  >();
  let queue: Promise<unknown> = Promise.resolve();
  let reads = 0;
  /** The interrupted runs of this writer's latest recovery, frozen; a copy or an earlier recovery's run is not one. */
  let observed = new WeakSet<InterruptedRun>();
  const read = (id: EntryId) => {
    reads++;
    return storage.entry(id, context);
  };

  // Root entries are immutable. Repeated scans only fetch the IDs of newly added bindings.
  async function boundIds(entry: EntryId) {
    const known = bindingIds.get(entry);
    if (known !== undefined) return known;
    const saved = (await read(entry))?.entry;
    if (!BindingEntry.is(saved) || saved.conversationId !== ROOT_CONVERSATION_ID)
      return refuse("ambiguous");
    const binding = Option.getOrUndefined(decodeBinding(saved.data));
    if (binding === undefined) return refuse("ambiguous");
    const target = Option.getOrUndefined(decodeTarget(binding.target));
    const record = {
      ids: [binding.nativeConversationId, binding.ledgerConversationId],
      key: target && bindingKey(target.conversationId),
      binding,
      target,
    };
    bindingIds.set(entry, record);
    return record;
  }

  /**
   * Scans every submission of `conversationId` within the budget and returns how many there are. Each key of
   * `expected` must occur exactly once, as that row. With `only`, every row must be a completed write under it.
   */
  async function unique(
    conversationId: ConversationId,
    expected: ReadonlyMap<string, number>,
    only?: string,
    bound?: Map<number, EntryId>,
    collect?: SubmissionRecord[],
  ) {
    const seen = new Set<string>();
    const occupied = new Set<number | string>([conversationId]);
    let rows = 0;
    let cursor;
    let pages = 0;
    do {
      if (pages++ === scan.maxPages) return refuse("ambiguous");
      const page = await storage.scanSubmissions(
        { conversationId },
        scan.pageSize,
        cursor,
        context,
      );
      reads++;
      collect?.push(...page.items);
      for (const { id, requestId, type, status, entry } of page.items) {
        rows++;
        if (
          only !== undefined &&
          (type !== "write" || status !== "done" || !requestId?.startsWith(only))
        ) {
          return refuse("ambiguous");
        }
        if (only === BINDING) {
          if (entry === undefined) return refuse("ambiguous");
          const { ids, key } = await boundIds(entry);
          if (bound !== undefined) {
            if (key === undefined || key !== requestId || occupied.has(key))
              return refuse("ambiguous");
            occupied.add(key);
          }
          for (const boundId of ids) {
            if (occupied.has(boundId)) return refuse("ambiguous");
            occupied.add(boundId);
            bound?.set(boundId, entry);
          }
        }
        if (requestId === undefined || !expected.has(requestId)) continue;
        if (expected.get(requestId) !== id || seen.has(requestId)) return refuse("ambiguous");
        seen.add(requestId);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    if (seen.size !== expected.size) refuse("ambiguous");
    return rows;
  }

  async function readBinding(root: Conversation, logicalConversationId: string) {
    const key = bindingKey(logicalConversationId);
    const found = await root.commit(async (tx) => {
      const row = await tx.submissionByRequest(root.id, key);
      const entry = row?.entry === undefined ? undefined : await tx.entry(BindingEntry, row.entry);
      return row && { row, entry };
    }, context);
    if (found === undefined) return undefined;
    const { row, entry } = found;
    const binding = Option.getOrUndefined(decodeBinding(entry?.data));
    if (
      row.type !== "write" ||
      entry?.conversationId !== root.id ||
      binding === undefined ||
      new Set([root.id, binding.nativeConversationId, binding.ledgerConversationId]).size !== 3
    ) {
      return refuse("ambiguous");
    }
    if (verified.get(logicalConversationId) !== row.id) {
      await unique(root.id, new Map([[key, row.id]]), BINDING);
      verified.set(logicalConversationId, row.id);
    }
    return binding;
  }

  async function bind(root: Conversation, target: FactoryNativeTarget, check: FactoryNativeCheck) {
    // A binding this writer could not verify within its budget after a restart is never created.
    if ((await unique(root.id, new Map(), BINDING)) >= scan.pageSize * scan.maxPages) {
      return refuse("ambiguous");
    }
    await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent,
        init: async (tx, id) => {
          check.guard();
          const ledger = await tx.createConversation({ ownership: { kind: "ownerless" } });
          const entry = await tx.appendEntry(BindingEntry, root.id, {
            data: { version: 2, nativeConversationId: id, ledgerConversationId: ledger.id, target },
          });
          await tx.createSubmission({
            type: "write",
            status: "done",
            conversationId: root.id,
            requestId: bindingKey(target.conversationId),
            entry: entry.id,
          });
        },
      },
      context,
    );
    // Admission uses only a binding read back from committed storage.
    return (await readBinding(root, target.conversationId)) ?? refuse("ambiguous");
  }

  /** Read-only: both halves of a committed admission must agree; `check.prove` then compares the stored proof. */
  async function recover(
    conversation: Conversation,
    ledger: ConversationId,
    request: FactoryNativeRequest,
    found: {
      readonly input: SubmissionRecord | undefined;
      readonly proof: SubmissionRecord | undefined;
    },
  ) {
    const { input, proof } = found;
    const { requestKey } = request.proof;
    if (input?.type !== "input" || proof?.type !== "write" || proof.entry === undefined) {
      return refuse("ambiguous");
    }
    await unique(conversation.id, new Map([[requestKey, input.id]]));
    await unique(ledger, new Map([[PROOF + requestKey, proof.id]]), PROOF);
    const entryId = proof.entry;
    const entry = await conversation.commit((tx) => tx.entry(ProofEntry, entryId), context);
    const saved = Option.getOrUndefined(decodeProof(entry?.data));
    if (
      entry?.conversationId !== ledger ||
      saved?.nativeConversationId !== conversation.id ||
      saved.nativeSubmissionId !== input.id ||
      saved.requestKey !== requestKey ||
      saved.bodySha256 !== sha256(request.body)
    ) {
      return refuse("ambiguous");
    }
    return {
      nativeConversationId: conversation.id,
      nativeSubmissionId: input.id,
      requestKey,
      proof: saved.proof,
    };
  }

  /** The bound conversation and its ledger, once `check` accepted the verified binding. */
  async function conversationsOf(binding: typeof Binding.Type, check: FactoryNativeCheck) {
    check.guard(binding);
    const conversation = await harness.conversation(
      binding.nativeConversationId as ConversationId,
      context,
    );
    const ledger = await harness.conversation(
      binding.ledgerConversationId as ConversationId,
      context,
    );
    if (conversation === undefined || ledger === undefined) return refuse("ambiguous");
    return { conversation, ledger };
  }

  /** Both halves of an admission, by index, inside one commit. */
  const halves = async (tx: Tx, conversation: Conversation, ledger: Conversation, key: string) => ({
    input: await tx.submissionByRequest(conversation.id, key),
    proof: await tx.submissionByRequest(ledger.id, PROOF + key),
  });

  /**
   * Read-only: never creates the root, a binding or a ledger, never submits and never inspects scheduling, so a paused
   * store stays paused. Undefined when no binding or neither half exists; anything else is proven as on recovery.
   */
  async function find(request: FactoryNativeRequest, check: FactoryNativeCheck) {
    if (foreign(request.proof.target)) refuse("wrong-target");
    check.guard();
    const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
    const binding = root && (await readBinding(root, request.proof.target.conversationId));
    if (binding === undefined) return undefined;
    const { conversation, ledger } = await conversationsOf(binding, check);
    const key = request.proof.requestKey;
    const found = await conversation.commit((tx) => halves(tx, conversation, ledger, key), context);
    if (found.input === undefined && found.proof === undefined) return undefined;
    const record = check.prove(await recover(conversation, ledger.id, request, found));
    return { record, inputStatus: found.input?.status };
  }

  async function turn(request: FactoryNativeRequest, check: FactoryNativeCheck) {
    // Steer needs a placement fence (F2a) and attachments need staged bytes (F6b): refused, never dropped.
    if (request.delivery !== "followUp" || request.attachments.length > 0) refuse("unsupported");
    if (foreign(request.proof.target)) refuse("wrong-target");
    check.guard();
    // A submit resumes the whole paused Harness, even when its commit rolls back. Until every live task and input
    // of a reopened store is reconciled, only read-only recovery may run here.
    const live = await harness.inspect(context);
    const wakes = live.scheduling === "paused" && live.tasks.length + live.submissions.length > 0;
    const root = wakes
      ? await harness.conversation(ROOT_CONVERSATION_ID, context)
      : await harness.root(context, { init: () => check.guard() });
    if (root === undefined) return awaitRecovery();
    const existing = await readBinding(root, request.proof.target.conversationId);
    if (wakes && existing === undefined) return awaitRecovery();
    const binding = existing ?? (await bind(root, request.proof.target, check));
    const { conversation, ledger } = await conversationsOf(binding, check);
    const { requestKey } = request.proof;
    const outcome = await conversation.commit(async (tx) => {
      const { input, proof } = await halves(tx, conversation, ledger, requestKey);
      if (input !== undefined || proof !== undefined) return { input, proof };
      // Fresh input placed over an unreleased failure or a kept queue would advance it and carry the failed range.
      if (wakes || !(await admitsFreshInput(native, tx, conversation.id, context)))
        return awaitRecovery();
      check.guard(binding);
      // Before the commit's first table write; on an idle conversation it is placed at once.
      const id = await conversation.submit(tx, {
        type: "input",
        requestId: requestKey,
        content: request.body,
        whenBusy: "followUp",
        onAbort: "keep",
      });
      const record = {
        nativeConversationId: conversation.id,
        nativeSubmissionId: id,
        requestKey,
        proof: request.proof satisfies FactoryNativeProof,
      };
      check.prove(record);
      const entry = await tx.appendEntry(ProofEntry, ledger.id, {
        data: { version: 1, ...record, bodySha256: sha256(request.body) },
      });
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: ledger.id,
        requestId: PROOF + requestKey,
        entry: entry.id,
      });
      return { admitted: record };
    }, context);
    if ("admitted" in outcome) return outcome.admitted;
    return check.prove(await recover(conversation, ledger.id, request, outcome));
  }

  const validInputs = (ids: readonly number[]) =>
    ids.length > 0 &&
    ids.length <= native.scanLimit &&
    ids.every(isId) &&
    new Set(ids).size === ids.length;

  /**
   * Read-only reverse attribution through public Storage reads alone: no Harness call, commit or wake. The caller
   * holds the store quiescent (paused, or every live task settled with nothing woken) and names inputs of one
   * conversation of this writer's exact Storage; each status is what that read observed. One bounded pass each over
   * the root, the conversation, its ledger and its queue proves every key; broken Factory evidence refuses the list.
   */
  async function attribute(query: FactoryAttributionQuery) {
    const { nativeConversationId: id, inputIds } = query;
    const ids = inputIds.length <= native.scanLimit ? [...inputIds] : [];
    if (!isId(id) || !validInputs(ids)) throw new Error("Invalid Factory attribution query");
    if (query.storageId !== storageId) refuse("wrong-target");
    return serial(() => readInputs(id, ids));
  }

  async function readInputs(id: number, inputIds: readonly number[]) {
    const rows: SubmissionRecord[] = [];
    for (const inputId of inputIds) {
      const row = await storage.submission(inputId as SubmissionId, context);
      if (row === undefined) return refuse("ambiguous");
      if (row.conversationId !== id) return refuse("wrong-target");
      rows.push(row);
    }
    const claimed = claimedOf(rows);
    const bound = new Map<number, EntryId>();
    await unique(ROOT_CONVERSATION_ID, new Map(), BINDING, bound);
    const entry = bound.get(id);
    const { binding, target } = entry === undefined ? {} : await boundIds(entry);
    if (binding?.nativeConversationId !== id || target === undefined) return refuse("ambiguous");
    if (foreign(target)) return refuse("wrong-target");
    const ledger = binding.ledgerConversationId as ConversationId;
    const proofs = new Map<string, SubmissionRecord>();
    if (claimed.size > 0) {
      await unique(id as ConversationId, claimed);
      for (const key of claimed.keys()) {
        const proof = await storage.submissionByRequest(ledger, PROOF + key, context);
        if (proof === undefined) return refuse("ambiguous");
        proofs.set(PROOF + key, proof);
      }
      await unique(ledger, new Map([...proofs].map(([key, row]) => [key, row.id])), PROOF);
    }
    return verify(id, ledger, target, rows, proofs);
  }

  async function observe() {
    observed = new WeakSet();
    const recovered = await recoverInterrupted(native, context);
    for (const run of recovered.interrupted) {
      for (const part of [...run.toolCalls, run.toolCalls, run.inputs, run.queued, run])
        Object.freeze(part);
      observed.add(run);
    }
    return recovered;
  }

  /**
   * Read-only, under `attribute`'s quiescence: one observed run and one read pass over its inputs and kept queue.
   * Refuses unless nothing was appended to the conversation since, each input is still unanswered in the run's range
   * and each kept one still queued without an entry.
   */
  async function attributeRun(query: {
    readonly storageId: string;
    readonly run: InterruptedRun;
  }): Promise<FactoryRunAttribution> {
    const { run } = query;
    if (query.storageId !== storageId) return refuse("wrong-target");
    if (!observed.has(run)) return refuse("ambiguous");
    const { inputs, queued, ...evidence } = run;
    const inputIds = [...inputs, ...queued];
    if (inputs.length === 0 || !validInputs(inputIds)) return refuse("ambiguous");
    reads++;
    const latest = await storage.scanEntries(
      { conversationId: run.conversationId, order: "descending" },
      1,
      undefined,
      context,
    );
    if (latest.items[0]?.id !== run.last) return refuse("ambiguous");
    const items = await readInputs(run.conversationId, inputIds);
    const status = (item: FactoryInputAttribution) =>
      item.kind === "receipt" ? item.inputStatus : item.status;
    // `readInputs` already refuses a queued receipt with an entry; a keyless row exposes none.
    const inRun = (item: FactoryInputAttribution) =>
      status(item) === "unanswered" &&
      (item.kind === "unattributed" ||
        (item.entryId !== undefined && item.entryId >= run.first && item.entryId <= run.last));
    const interrupted = items.slice(0, inputs.length);
    const kept = items.slice(inputs.length);
    if (!interrupted.every(inRun) || !kept.every((item) => status(item) === "queued"))
      return refuse("ambiguous");
    return {
      storageId,
      run: evidence,
      interrupted,
      queued: kept,
      effects: run.toolCalls.length > 0 ? "possible" : "none-recorded",
    };
  }

  /** Every Factory row must be an input; a repeated key fails its proof's submission ID. */
  function claimedOf(rows: readonly SubmissionRecord[]) {
    const claimed = new Map<string, number>();
    for (const { id, type, requestId } of rows) {
      if (!requestId?.startsWith(FACTORY)) continue;
      if (type !== "input") return refuse("ambiguous");
      claimed.set(requestId, id);
    }
    return claimed;
  }

  /** The current queue of one conversation through Storage alone, exactly that incarnation. */
  async function queueOf(conversationId: ConversationId) {
    const { kind, version, history, fork } = InboxDoc.definition;
    reads++;
    const found = await storage.findDocument(
      { kind, scope: { kind: "conversation", conversationId } },
      "current",
      context,
    );
    if (found === undefined) return refuse("ambiguous");
    reads++;
    const stored = await storage.document(found.id, "current", context);
    const { record } = stored ?? {};
    if (
      record?.id !== found.id ||
      record.kind !== kind ||
      record.key !== undefined ||
      record.retiredAt !== undefined ||
      record.scope?.kind !== "conversation" ||
      record.history !== history ||
      record.fork !== fork ||
      record.scope.conversationId !== conversationId ||
      stored?.version !== version ||
      !Array.isArray(stored.value?.items)
    ) {
      return refuse("ambiguous");
    }
    const queue = new Map<number, string | undefined>();
    for (const item of stored.value.items as readonly unknown[]) {
      if (item === null || typeof item !== "object") continue;
      const { id, mode, content, onAbort, ...rest } = item as Record<string, unknown>;
      if (typeof id !== "number") continue;
      // Unrelated native work may share the queue. A duplicated ID can never prove a receipt.
      queue.set(
        id,
        !queue.has(id) &&
          mode === "followUp" &&
          onAbort === "keep" &&
          typeof content === "string" &&
          content.isWellFormed() &&
          Object.keys(rest).length === 0
          ? content
          : undefined,
      );
    }
    return queue;
  }

  /** Checks each Factory row of one bound conversation against its proof in `proofs`, and a queued one in its queue. */
  async function verify(
    id: number,
    ledger: ConversationId,
    target: typeof Target.Type,
    rows: readonly SubmissionRecord[],
    proofs: ReadonlyMap<string, SubmissionRecord>,
  ) {
    const attributed: FactoryInputAttribution[] = [];
    let inbox: Awaited<ReturnType<typeof queueOf>> | undefined;
    for (const row of rows) {
      const { id: nativeSubmissionId, requestId } = row;
      const proof = requestId === undefined ? undefined : proofs.get(PROOF + requestId);
      if (proof === undefined || row.type !== "input") {
        attributed.push({
          kind: "unattributed",
          nativeSubmissionId,
          type: row.type,
          status: row.status,
        });
        continue;
      }
      const entry = proof.entry === undefined ? undefined : (await read(proof.entry))?.entry;
      const saved = ProofEntry.is(entry)
        ? Option.getOrUndefined(decodeProof(entry.data))
        : undefined;
      const decoded = Option.getOrUndefined(decodeClaim(saved?.proof));
      if (decoded === undefined) return refuse("ambiguous");
      const { scope: _, ...claim } = decoded;
      const placed = row.entry === undefined ? undefined : (await read(row.entry))?.entry;
      const [message] = placed?.model ?? [];
      if (row.status === "queued") inbox ??= await queueOf(id as ConversationId);
      const kept = inbox?.get(nativeSubmissionId);
      if (
        entry?.conversationId !== ledger ||
        saved?.nativeConversationId !== id ||
        saved.nativeSubmissionId !== nativeSubmissionId ||
        saved.requestKey !== requestId ||
        claim.requestKey !== requestId ||
        requestId !== FACTORY + claim.deliveryId ||
        (row.status === "queued" &&
          (row.entry !== undefined || kept === undefined || sha256(kept) !== saved.bodySha256)) ||
        ((row.status === "placed" || row.status === "done") && row.entry === undefined) ||
        JSON.stringify(claim.target) !== JSON.stringify(target) ||
        (row.entry !== undefined &&
          (placed?.conversationId !== id ||
            placed.model?.length !== 1 ||
            message?.role !== "user" ||
            typeof message.content !== "string" ||
            sha256(message.content) !== saved.bodySha256))
      ) {
        return refuse("ambiguous");
      }
      attributed.push({
        kind: "receipt",
        nativeSubmissionId,
        inputStatus: row.status,
        entryId: row.entry,
        bodyChecked: row.entry !== undefined,
        bodySha256: saved.bodySha256,
        claim,
      });
    }
    return attributed;
  }

  /**
   * Read-only, under the same quiescence as `attribute`: every binding of the root and every Factory admission of each
   * bound conversation, the root, each conversation, ledger and kept queue read once within the budget. A repeated key,
   * an input without its proof, a proof without its input or an exhausted budget refuses; keyless work is left out.
   */
  async function survey(query: { readonly storageId: string }): Promise<FactoryNativeSurvey> {
    if (query.storageId !== storageId) refuse("wrong-target");
    const start = reads;
    const bound = new Map<number, EntryId>();
    await unique(ROOT_CONVERSATION_ID, new Map(), BINDING, bound);
    const bindings = [];
    const admissions = [];
    for (const entry of new Set(bound.values())) {
      const { binding, target } = await boundIds(entry);
      if (target === undefined) return refuse("ambiguous");
      if (foreign(target)) return refuse("wrong-target");
      const id = binding.nativeConversationId;
      const ledger = binding.ledgerConversationId as ConversationId;
      for (const conversationId of [id as ConversationId, ledger]) {
        reads++;
        if ((await storage.conversation(conversationId, context))?.id !== conversationId)
          return refuse("ambiguous");
      }
      const rows: SubmissionRecord[] = [];
      await unique(id as ConversationId, new Map(), undefined, undefined, rows);
      const claimed = claimedOf(rows);
      const written: SubmissionRecord[] = [];
      await unique(ledger, new Map(), PROOF, undefined, written);
      const proofs = new Map(written.map((row) => [row.requestId!, row]));
      if (
        written.length !== claimed.size ||
        [...claimed.keys()].some((k) => !proofs.has(PROOF + k))
      )
        return refuse("ambiguous");
      bindings.push({ nativeConversationId: id, target });
      const factory = rows.filter((row) => claimed.has(row.requestId ?? ""));
      for (const item of await verify(id, ledger, target, factory, proofs)) {
        if (item.kind === "receipt") admissions.push({ ...item, nativeConversationId: id });
      }
    }
    return { bindings, admissions, reads: reads - start };
  }

  /** One turn at a time, reads included, so a read never interleaves with an admission. */
  const serial = <T>(step: () => Promise<T>) => {
    const run = queue.then(step);
    queue = run.catch(() => undefined);
    return run;
  };
  return {
    storageId,
    async deliver(request, check) {
      const saved = structuredClone(request);
      return serial(() => turn(saved, check));
    },
    async lookup(request, check) {
      const saved = structuredClone(request);
      return serial(() => find(saved, check));
    },
    attribute,
    recoverInterrupted: () => serial(observe),
    attributeRun: (query) => serial(() => attributeRun(query)),
    survey: (query) => serial(() => survey(query)),
  };
}
