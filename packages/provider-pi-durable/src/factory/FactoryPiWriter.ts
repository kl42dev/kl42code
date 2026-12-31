// @effect-diagnostics nodeBuiltinImport:off -- digests of synthetic bodies for the private native proof.
import * as NodeCrypto from "node:crypto";

import {
  defineEntry,
  type AgentChange,
  type Conversation,
  type ConversationId,
  type Harness,
  type Storage,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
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
/** The typed mapping, recorded in the commit that creates its conversation. */
const Binding = Schema.Struct({
  version: Schema.Literal(1),
  nativeConversationId: Positive,
  target: Schema.Unknown,
});
/** Recorded in the admission commit; holds the body's digest, never the body. */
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
  readonly version: 1;
  readonly nativeConversationId: number;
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

const bindingKey = (logicalConversationId: string) => `t3f:bind:${logicalConversationId}`;
const proofKey = (conversationId: number, requestKey: string) =>
  `t3f:proof:${conversationId}:${requestKey}`;
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const refuse = (reason: "ambiguous" | "unsupported"): never => {
  throw new FactoryNativeRefusal({ reason });
};

/**
 * The private Factory writer over one open Pi Durable 1.6 Harness. Bookkeeping lives in the Harness's reserved root,
 * which never receives input, so no mapping or proof reaches a model context. `storage` is the Storage that Harness
 * opened; its public scans prove a found key unique, bounded by `scan`, and an exhausted budget is not evidence.
 */
export function createFactoryPiWriter(options: {
  readonly storageId: string;
  readonly harness: Harness;
  readonly storage: Storage;
  readonly agent: AgentChange;
  readonly context: Context;
  readonly scan: { readonly pageSize: number; readonly maxPages: number };
}): FactoryNativeWriter {
  const { harness, storage, context, agent, scan } = options;
  if (![scan.pageSize, scan.maxPages].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error("Invalid Factory writer scan budget");
  }
  /** Bindings already proven unique by this writer; only this writer creates them. */
  const verified = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();

  /** Exactly one row of `conversationId` carries `requestId`, and it is `expected`. Stops at the second. */
  async function unique(conversationId: ConversationId, requestId: string, expected: number) {
    let cursor;
    let pages = 0;
    let seen = 0;
    do {
      if (pages++ === scan.maxPages) return refuse("ambiguous");
      const page = await storage.scanSubmissions(
        { conversationId },
        scan.pageSize,
        cursor,
        context,
      );
      for (const row of page.items) {
        if (row.requestId === requestId && (row.id !== expected || ++seen > 1)) {
          return refuse("ambiguous");
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    if (seen !== 1) refuse("ambiguous");
  }

  async function readBinding(root: Conversation, logicalConversationId: string) {
    const key = bindingKey(logicalConversationId);
    const found = await root.commit(async (tx) => {
      const row = await tx.submissionByRequest(root.id, key);
      const entry = row?.entry === undefined ? undefined : await tx.entry(BindingEntry, row.entry);
      return row && { row, entry };
    }, context);
    if (found === undefined) return undefined;
    const binding = Option.getOrUndefined(decodeBinding(found.entry?.data));
    if (found.row.type !== "write" || found.entry?.conversationId !== root.id || !binding) {
      return refuse("ambiguous");
    }
    if (verified.get(logicalConversationId) !== found.row.id) {
      await unique(root.id, key, found.row.id);
      verified.set(logicalConversationId, found.row.id);
    }
    return binding;
  }

  async function bind(root: Conversation, target: FactoryNativeTarget, check: FactoryNativeCheck) {
    const existing = await readBinding(root, target.conversationId);
    if (existing !== undefined) return existing;
    await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent,
        init: async (tx, id) => {
          check.guard();
          const entry = await tx.appendEntry(BindingEntry, root.id, {
            data: { version: 1, nativeConversationId: id, target },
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
    root: Conversation,
    conversation: Conversation,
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
    await unique(conversation.id, requestKey, input.id);
    await unique(root.id, proofKey(conversation.id, requestKey), proof.id);
    const entryId = proof.entry;
    const entry = await root.commit((tx) => tx.entry(ProofEntry, entryId), context);
    const saved = Option.getOrUndefined(decodeProof(entry?.data));
    if (
      entry?.conversationId !== root.id ||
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

  async function turn(request: FactoryNativeRequest, check: FactoryNativeCheck) {
    // Steer needs a placement fence (F2a) and attachments need staged bytes (F6b): refused, never dropped.
    if (request.delivery !== "followUp" || request.attachments.length > 0) refuse("unsupported");
    check.guard();
    const root = await harness.root(context);
    const binding = await bind(root, request.proof.target, check);
    check.guard(binding);
    const conversation =
      binding.nativeConversationId === root.id
        ? undefined
        : await harness.conversation(binding.nativeConversationId as ConversationId, context);
    if (conversation === undefined) return refuse("ambiguous");
    const { requestKey } = request.proof;
    const key = proofKey(conversation.id, requestKey);
    const outcome = await conversation.commit(async (tx) => {
      const input = await tx.submissionByRequest(conversation.id, requestKey);
      const proof = await tx.submissionByRequest(root.id, key);
      if (input !== undefined || proof !== undefined) return { input, proof };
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
      const entry = await tx.appendEntry(ProofEntry, root.id, {
        data: { version: 1, ...record, bodySha256: sha256(request.body) },
      });
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: root.id,
        requestId: key,
        entry: entry.id,
      });
      return { admitted: record };
    }, context);
    if ("admitted" in outcome) return outcome.admitted;
    return check.prove(await recover(root, conversation, request, outcome));
  }

  return {
    storageId: options.storageId,
    deliver(request, check) {
      const run = queue.then(() => turn(request, check));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
