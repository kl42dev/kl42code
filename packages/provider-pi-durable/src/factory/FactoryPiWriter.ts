import {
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

import {
  FactoryNativeDeferral,
  type FactoryNativeCheck,
  type FactoryNativeProof,
  type FactoryNativeRequest,
  type FactoryNativeTarget,
  type FactoryNativeWriter,
} from "./FactoryCatalog.ts";
import { bodyDigestOf, parseTarget } from "./FactoryControlProof.ts";
import {
  BindingEntry,
  bindingKey,
  decodeBinding,
  decodeProof,
  nativeReader,
  ProofEntry,
  refuse,
  type Binding,
  type FactoryInputAttribution,
  type FactoryNativeSurvey,
} from "./FactoryNativeReader.ts";
import { BINDING_PREFIX as BINDING, PROOF_PREFIX as PROOF } from "./FactoryPlacedInputs.ts";
import { readRun, storageHold, storageReader } from "./FactoryStorageHold.ts";
import { admitsFreshInput, recoverInterrupted, type InterruptedRun } from "./NativeRelease.ts";
import { fenceOf, pairedStorage, scopeOf, surveyWindow } from "./PlacementFence.ts";

export type { FactoryInputAttribution, FactoryNativeSurvey } from "./FactoryNativeReader.ts";

type Context = Parameters<Harness["inspect"]>[0];

const isId = (n: number) => Number.isSafeInteger(n) && n > 0;
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.isWellFormed();

const awaitRecovery = (): never => {
  throw new FactoryNativeDeferral({ reason: "recovery-pending" });
};

export interface FactoryAttributionQuery {
  readonly storageId: string;
  readonly nativeConversationId: number;
  readonly inputIds: readonly number[];
}

/**
 * One interrupted run of this writer's store, as its own latest recovery observed it, with each input's evidence.
 * Carries no text, tool arguments or results, and no decision. Valid only paired with a `compareNative` by the same
 * owner in the same quiescent window, and frozen in T3 before any release.
 */
export interface FactoryRunAttribution {
  readonly storageId: string;
  readonly run: Omit<InterruptedRun, "inputs" | "queued" | "unsafeContext">;
  /** In `run.inputs` order: the inputs the run was answering when it was cut. */
  readonly interrupted: readonly FactoryInputAttribution[];
  /** In `run.queued` order: kept waiting, never part of the interrupted choice. */
  readonly queued: readonly FactoryInputAttribution[];
  /** Any recorded tool call may have had its effect, whatever its name or result, for every input of the run. */
  readonly effects: "possible" | "none-recorded";
  /** A summary or other context change covers the run. */
  readonly unsafeContext?: true;
}

export interface FactoryIdleQuery {
  readonly storageId: string;
  readonly factoryId: string;
  readonly targetReservation: string;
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
  conversationIdle(query: FactoryIdleQuery): Promise<boolean>;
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
  const native = { harness, storage, scanLimit: scan.pageSize * scan.maxPages };
  const { foreign, boundIds, unique, claimedOf, verify, survey } = nativeReader({
    harness,
    storage,
    context,
    scan,
    instanceId,
    storageId,
  });
  /** Bindings already proven unique by this writer; only this writer creates them. */
  const verified = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();
  /** The interrupted runs of this writer's latest recovery, frozen; a copy or an earlier recovery's run is not one. */
  let observed = new WeakSet<InterruptedRun>();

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
      saved.bodySha256 !== bodyDigestOf(request.body)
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
        data: { version: 1, ...record, bodySha256: bodyDigestOf(request.body) },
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
    // A failure a person decides is recorded like an interrupted run.
    const decided = recovered.parked.flatMap(({ reason, run }) =>
      run !== undefined && (reason === "ineligible-failure" || reason === "unsafe-context")
        ? [run]
        : [],
    );
    for (const run of [...recovered.interrupted, ...decided]) {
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
    const { inputs, queued, unsafeContext, ...evidence } = run;
    const inputIds = [...inputs, ...queued];
    if (inputs.length === 0 || !validInputs(inputIds)) return refuse("ambiguous");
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
      ...(unsafeContext === true && { unsafeContext }),
    };
  }

  /** Read-only and never waking a paused store: nothing of the target runs, waits or is held natively. */
  async function idle(
    query: FactoryIdleQuery,
    { role, reservationId }: { role: string; reservationId: string },
  ) {
    const live = await harness.inspect(context);
    if (live.scheduling === "paused" && live.tasks.length + live.submissions.length > 0)
      return false;
    const reader = storageReader(storage, context);
    const hold = await storageHold(native, reader, scope!, context);
    const unrecorded = hold.interruptedKeys.some(
      (key) => fenceOf(storage)?.recordedTarget(key).outcome !== "found",
    );
    if (hold.blocked || unrecorded) return false;
    const bound = new Map<number, EntryId>();
    await unique(ROOT_CONVERSATION_ID, new Map(), BINDING, bound);
    for (const entry of new Set(bound.values())) {
      const { binding, target } = await boundIds(entry);
      if (target === undefined) return refuse("ambiguous");
      if (foreign(target)) return refuse("wrong-target");
      const same =
        target.factoryId === query.factoryId &&
        target.role === role &&
        target.reservationId === reservationId;
      if (!same) continue;
      const id = binding.nativeConversationId as ConversationId;
      const busy =
        live.tasks.some((task) => task.record.conversationId === id) ||
        live.submissions.some((row) => row.conversationId === id);
      if (busy || hold.conversations.has(id)) return false;
      const read = await readRun(reader, id, scope!);
      if (read.running || read.queued.length > 0 || read.unsafe) return false;
    }
    return true;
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
    survey: (query) => serial(() => survey(query, surveyWindow(storage))),
    async conversationIdle(query) {
      const parsed = parseTarget(query?.targetReservation);
      if (!isText(query?.factoryId) || parsed === null)
        throw new Error("Invalid Factory idle query");
      if (query.storageId !== storageId) refuse("wrong-target");
      return serial(() => idle(query, parsed));
    },
  };
}
