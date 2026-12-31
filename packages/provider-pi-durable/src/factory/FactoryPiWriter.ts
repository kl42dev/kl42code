// @effect-diagnostics nodeBuiltinImport:off -- digests of synthetic bodies for the private native proof.
import * as NodeCrypto from "node:crypto";

import {
  defineEntry,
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
const Target = Schema.Struct({
  storageId: Schema.String,
  instanceId: Schema.String,
  factoryId: Schema.String,
  role: Schema.Literals(["main", "side"]),
  reservationId: Schema.String,
  conversationId: Schema.String,
});
/** The catalog proof as its ledger records it; only the later comparison with T3 and the catalog proves its IDs. */
const Claim = Schema.Struct({
  target: Target,
  revisionId: Schema.String,
  deliveryId: Schema.String,
  receiptId: Schema.String,
  requestKey: Schema.String,
  digest: Digest,
});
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
      /** Whether the placed text matched `bodySha256`; a queued input's digest is the proof's claim alone. */
      readonly bodyChecked: boolean;
      readonly bodySha256: string;
      readonly claim: typeof Claim.Type;
    }
  | {
      readonly kind: "unattributed";
      readonly nativeSubmissionId: number;
      readonly type: SubmissionRecord["type"];
      readonly status: SubmissionRecord["status"];
    };

/**
 * Private Factory writer over one Pi Durable 1.6 Harness, which keeps `afterFailedRun: "keep"` and reserves its root
 * for bindings. Each binding owns a ledger for its proofs, so no transcript or model context holds bookkeeping.
 * `storage` is the Storage that Harness opened; scans bounded by `scan` prove keys unique, and exhausting it refuses.
 */
export function createFactoryPiWriter(options: {
  readonly storageId: string;
  readonly harness: Harness;
  readonly storage: Storage;
  readonly agent: AgentChange;
  readonly context: Context;
  readonly scan: { readonly pageSize: number; readonly maxPages: number };
}): FactoryNativeWriter & {
  attribute(query: FactoryAttributionQuery): Promise<FactoryInputAttribution[]>;
} {
  const { harness, storage, context, agent, scan, storageId } = options;
  if (
    storageId === "" ||
    !storageId.isWellFormed() ||
    ![scan.pageSize, scan.maxPages].every((n) => Number.isSafeInteger(n) && n > 0)
  ) {
    throw new Error("Invalid Factory writer options");
  }
  /** Bindings already proven unique by this writer; only this writer creates them. */
  const verified = new Map<string, number>();
  const bindingIds = new Map<EntryId, readonly number[]>();
  let queue: Promise<unknown> = Promise.resolve();

  // Root entries are immutable. Repeated scans only fetch the IDs of newly added bindings.
  async function boundIds(entry: EntryId) {
    const known = bindingIds.get(entry);
    if (known !== undefined) return known;
    const saved = (await storage.entry(entry, context))?.entry;
    if (!BindingEntry.is(saved) || saved.conversationId !== ROOT_CONVERSATION_ID)
      return refuse("ambiguous");
    const binding = Option.getOrUndefined(decodeBinding(saved.data));
    if (binding === undefined) return refuse("ambiguous");
    const ids = [binding.nativeConversationId, binding.ledgerConversationId];
    bindingIds.set(entry, ids);
    return ids;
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
  ) {
    const seen = new Set<string>();
    const occupied = new Set<number>([conversationId]);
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
          for (const boundId of await boundIds(entry)) {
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
    if (request.proof.target.storageId !== storageId) refuse("wrong-target");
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
    if (request.proof.target.storageId !== storageId) refuse("wrong-target");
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
      if (wakes) return awaitRecovery();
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

  /**
   * Read-only reverse attribution through public Storage reads alone: no Harness call, commit or wake. The caller
   * holds the store quiescent (paused, or every live task settled with nothing woken) and names inputs of one
   * conversation of this writer's exact Storage; each status is what that read observed. One bounded pass each over
   * the root, the conversation and its ledger proves every key unique; any broken Factory evidence refuses the list.
   */
  async function attribute(query: FactoryAttributionQuery) {
    const { nativeConversationId: id, inputIds } = query;
    if (
      !isId(id) ||
      inputIds.length === 0 ||
      inputIds.length > scan.pageSize * scan.maxPages ||
      !inputIds.every(isId) ||
      new Set(inputIds).size !== inputIds.length
    ) {
      throw new Error("Invalid Factory attribution query");
    }
    if (query.storageId !== storageId) refuse("wrong-target");
    const rows: SubmissionRecord[] = [];
    for (const inputId of inputIds) {
      const row = await storage.submission(inputId as SubmissionId, context);
      if (row === undefined) return refuse("ambiguous");
      if (row.conversationId !== id) return refuse("wrong-target");
      rows.push(row);
    }
    const claimed = new Map<string, number>();
    for (const { id: inputId, type, requestId } of rows) {
      if (!requestId?.startsWith(FACTORY)) continue;
      if (type !== "input") return refuse("ambiguous");
      claimed.set(requestId, inputId);
    }
    let ledger: ConversationId | undefined;
    let target: typeof Target.Type | undefined;
    const proofs = new Map<string, SubmissionRecord>();
    if (claimed.size > 0) {
      const bound = new Map<number, EntryId>();
      await unique(ROOT_CONVERSATION_ID, new Map(), BINDING, bound);
      const entry = bound.get(id);
      const binding = Option.getOrUndefined(
        decodeBinding(
          entry === undefined ? undefined : (await storage.entry(entry, context))?.entry.data,
        ),
      );
      target = Option.getOrUndefined(decodeTarget(binding?.target));
      if (binding?.nativeConversationId !== id || target === undefined) return refuse("ambiguous");
      if (target.storageId !== storageId) return refuse("wrong-target");
      ledger = binding.ledgerConversationId as ConversationId;
      await unique(id as ConversationId, claimed);
      for (const key of claimed.keys()) {
        const proof = await storage.submissionByRequest(ledger, PROOF + key, context);
        if (proof === undefined) return refuse("ambiguous");
        proofs.set(PROOF + key, proof);
      }
      await unique(ledger, new Map([...proofs].map(([key, row]) => [key, row.id])), PROOF);
    }
    const attributed: FactoryInputAttribution[] = [];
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
      const entry =
        proof.entry === undefined ? undefined : (await storage.entry(proof.entry, context))?.entry;
      const saved = ProofEntry.is(entry)
        ? Option.getOrUndefined(decodeProof(entry.data))
        : undefined;
      const claim = Option.getOrUndefined(decodeClaim(saved?.proof));
      const placed =
        row.entry === undefined ? undefined : (await storage.entry(row.entry, context))?.entry;
      const [message] = placed?.model ?? [];
      if (
        entry?.conversationId !== ledger ||
        saved?.nativeConversationId !== id ||
        saved.nativeSubmissionId !== nativeSubmissionId ||
        saved.requestKey !== requestId ||
        claim?.requestKey !== requestId ||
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

  /** One turn at a time, reads included, so a read never interleaves with an admission. */
  const serial = <T>(step: () => Promise<T>) => {
    const run = queue.then(step);
    queue = run.catch(() => undefined);
    return run;
  };
  return {
    storageId,
    deliver: (request, check) => serial(() => turn(request, check)),
    lookup: (request, check) => serial(() => find(request, check)),
    attribute: (query) => serial(() => attribute(query)),
  };
}
