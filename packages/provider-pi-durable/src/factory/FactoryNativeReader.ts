import {
  defineEntry,
  InboxDoc,
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type EntryId,
  type Harness,
  type Storage,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  FactoryNativeRefusal,
  type FactoryNativeProof,
  type FactoryNativeTarget,
} from "./FactoryCatalog.ts";
import { bodyDigestOf, NATIVE_REQUEST_PREFIX, nativeRequestKeyOf } from "./FactoryControlProof.ts";
import {
  BINDING_PREFIX as BINDING,
  Claim as ProofClaim,
  Positive,
  Proof,
  PROOF_KIND,
  PROOF_PREFIX as PROOF,
  Target,
} from "./FactoryPlacedInputs.ts";

type Context = Parameters<Harness["inspect"]>[0];

/** The typed mapping, recorded in the commit that creates its conversation and that conversation's ledger. */
export const Binding = Schema.Struct({
  version: Schema.Literal(2),
  nativeConversationId: Positive,
  ledgerConversationId: Positive,
  target: Schema.Unknown,
});
export const decodeBinding = Schema.decodeUnknownOption(Binding);
export const decodeProof = Schema.decodeUnknownOption(Proof);
const Claim = ProofClaim satisfies Schema.Schema<FactoryNativeProof>;
const decodeTarget = Schema.decodeUnknownOption(Target);
const decodeClaim = Schema.decodeUnknownOption(Claim);
export const BindingEntry = defineEntry<{
  readonly version: 2;
  readonly nativeConversationId: number;
  readonly ledgerConversationId: number;
  readonly target: FactoryNativeTarget;
}>("t3.factory.binding");
export const ProofEntry = defineEntry<{
  readonly version: 1;
  readonly nativeConversationId: number;
  readonly nativeSubmissionId: number;
  readonly requestKey: string;
  readonly bodySha256: string;
  readonly proof: FactoryNativeProof;
}>(PROOF_KIND);

export const bindingKey = (logicalConversationId: string) => `${BINDING}${logicalConversationId}`;

export const refuse = (reason: "wrong-target" | "ambiguous" | "unsupported"): never => {
  throw new FactoryNativeRefusal({ reason });
};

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

/** What one survey of a receipts-mode store verified, kept apart from the result its caller may change. */
interface IssuedSurvey {
  readonly harness: Harness;
  readonly storage: Storage;
  readonly window: object;
  readonly queued: FactoryNativeSurvey["admissions"];
}
const issued = new WeakMap<object, IssuedSurvey>();
const frozen = <T>(value: T): T => {
  if (value !== null && typeof value === "object") {
    for (const part of Object.values(value)) frozen(part);
    Object.freeze(value);
  }
  return value;
};

/**
 * Claims the frozen evidence a `survey` of this module issued strictly for `(storage, harness)`, deleting the record
 * only on an exact match so wrong-handle probes never consume a genuine survey and consumed surveys drop references to
 * `Harness` and `Storage`. Never exposes `harness` or `storage`.
 */
export function takeIssuedSurvey(survey: object, storage: Storage, harness: Harness) {
  if (survey === null || typeof survey !== "object") return undefined;
  const record = issued.get(survey);
  if (record === undefined || record.storage !== storage || record.harness !== harness)
    return undefined;
  issued.delete(survey);
  return Object.freeze({ window: record.window, queued: record.queued });
}

/**
 * The read pass of one Factory writer over its fenced Storage, through public Storage reads alone. Only its `survey`
 * issues the evidence a paused receipts-mode reopen may seed its queue from, from these reads and never from a caller.
 */
export function nativeReader(native: {
  readonly harness: Harness;
  readonly storage: Storage;
  readonly context: Context;
  readonly scan: { readonly pageSize: number; readonly maxPages: number };
  readonly instanceId: string;
  readonly storageId: string;
}) {
  const { harness, storage, context, instanceId, storageId, scan: configured } = native;
  const scan = { pageSize: configured?.pageSize, maxPages: configured?.maxPages };
  if (![scan.pageSize, scan.maxPages].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("Invalid Factory reader scan options");
  }
  /** A target of this writer's instance and storage; any other is refused before native work. */
  const foreign = (target: { readonly storageId: string; readonly instanceId: string }) =>
    target.storageId !== storageId || target.instanceId !== instanceId;
  const bindingIds = new Map<
    EntryId,
    {
      ids: readonly number[];
      key: string | undefined;
      binding: typeof Binding.Type;
      target: typeof Target.Type | undefined;
    }
  >();
  let reads = 0;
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
    const record = frozen({
      ids: [binding.nativeConversationId, binding.ledgerConversationId],
      key: target && bindingKey(target.conversationId),
      binding,
      target,
    });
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

  /** Every Factory row must be an input; a repeated key fails its proof's submission ID. */
  function claimedOf(rows: readonly SubmissionRecord[]) {
    const claimed = new Map<string, number>();
    for (const { id, type, requestId } of rows) {
      if (!requestId?.startsWith(NATIVE_REQUEST_PREFIX)) continue;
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
        requestId !== nativeRequestKeyOf(claim.deliveryId) ||
        (row.status === "queued" &&
          (row.entry !== undefined ||
            kept === undefined ||
            bodyDigestOf(kept) !== saved.bodySha256)) ||
        ((row.status === "placed" || row.status === "done") && row.entry === undefined) ||
        JSON.stringify(claim.target) !== JSON.stringify(target) ||
        (row.entry !== undefined &&
          (placed?.conversationId !== id ||
            placed.model?.length !== 1 ||
            message?.role !== "user" ||
            typeof message.content !== "string" ||
            bodyDigestOf(message.content) !== saved.bodySha256))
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
  async function survey(
    query: { readonly storageId: string },
    window: object | undefined,
  ): Promise<FactoryNativeSurvey> {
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
      bindings.push({ nativeConversationId: id, target: structuredClone(target) });
      const factory = rows.filter((row) => claimed.has(row.requestId ?? ""));
      for (const item of await verify(id, ledger, target, factory, proofs)) {
        if (item.kind === "receipt") admissions.push({ ...item, nativeConversationId: id });
      }
    }
    const result = { bindings, admissions, reads: reads - start };
    if (window !== undefined) {
      const queued = frozen(structuredClone(admissions.filter((i) => i.inputStatus === "queued")));
      issued.set(result, Object.freeze({ harness, storage, window, queued }));
    }
    return result;
  }

  return { foreign, boundIds, unique, claimedOf, verify, survey };
}
