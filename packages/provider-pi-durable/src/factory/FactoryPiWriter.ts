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

const BINDING = "t3f:bind:";
const PROOF = "t3f:proof:";
const bindingKey = (logicalConversationId: string) => `${BINDING}${logicalConversationId}`;
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const refuse = (reason: "wrong-target" | "ambiguous" | "unsupported"): never => {
  throw new FactoryNativeRefusal({ reason });
};
const awaitRecovery = (): never => {
  throw new FactoryNativeDeferral({ reason: "recovery-pending" });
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
}): FactoryNativeWriter {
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

  /** One turn at a time, reads included, so a read never interleaves with an admission. */
  const serial = (step: () => Promise<unknown>) => {
    const run = queue.then(step);
    queue = run.catch(() => undefined);
    return run;
  };
  return {
    storageId,
    deliver: (request, check) => serial(() => turn(request, check)),
    lookup: (request, check) => serial(() => find(request, check)),
  };
}
