import {
  CompactionTask,
  ConversationBusy,
  ConversationIdle,
  defineDoc,
  defineEntry,
  InboxDoc,
  LiveDoc,
  type Conversation,
  type SubmissionId,
  type SubmissionRecord,
  type Tx,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  PiDurableDeliveryIdentity,
  PiDurableImageAttachment,
  PiDurableSteerSeal,
  type PiDurableAdmissionKey,
  type PiDurableBinding,
  type PiDurableDeliveryProof,
  type PiDurableInput,
  type PiDurableMaintenanceInput,
  type PiDurableProtectedSteer,
} from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

import {
  maintenanceFingerprint,
  piDurableLinkedStartKey,
} from "../protocol/admissionFingerprint.ts";
import { HostError } from "../protocol/management.ts";
import { replaceInstructions, type InstructionRevision } from "./instructions.ts";

const MAX_STEERS_PER_RUN = 32;
const Fingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const StoredAdmission = Schema.Struct({
  version: Schema.Literal(1),
  mode: Schema.Literals(["start", "steer"]),
  identity: PiDurableDeliveryIdentity,
  fingerprint: Fingerprint,
  // File and extraction paths in the prepared prompt can change after admission.
  attachedMessageFingerprint: Schema.optionalKey(Fingerprint),
  afterEntry: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  currentRunOnly: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  steerSeal: Schema.optionalKey(PiDurableSteerSeal),
  attachments: Schema.optionalKey(Schema.mutable(Schema.Array(PiDurableImageAttachment.fields.id))),
});
type StoredAdmission = typeof StoredAdmission.Type;
const isStoredAdmission = Schema.is(StoredAdmission);
export const decodeStoredAdmission = Schema.decodeUnknownOption(StoredAdmission);

type BoundInput = { submissionId: SubmissionId; admission: StoredAdmission };

type MaintenanceBinding = { deliveryId: string; taskId: number };

export const NativeBindings = defineDoc<{
  run?: BoundInput;
  steers?: BoundInput[];
  maintenance?: MaintenanceBinding;
}>({
  kind: "t3.bindings",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export const NativeUserEntry = defineEntry<StoredAdmission>("t3.input");
const SteerReceiptEntry = defineEntry<StoredAdmission>("t3.steer-receipt");
const steerReceiptKey = (deliveryId: string) => `t3:steer-receipt:${deliveryId}`;
const SteerSealEntry = defineEntry<PiDurableSteerSeal>("t3.steer-seal");
const steerSealKey = (deliveryId: string) => `t3:steer-seal:${deliveryId}`;
const isSteerSeal = Schema.is(PiDurableSteerSeal);
const INPUT_KEY_PREFIX = "t3:input:";
const inputKey = (deliveryId: string) => INPUT_KEY_PREFIX + deliveryId;
const linkedInputKey = (linkedStartKey: string) => `t3:linked-input:${linkedStartKey}`;
const linkedAliasKey = (deliveryId: string) => `t3:linked-input-alias:${deliveryId}`;
const LinkedAlias = Schema.Struct({
  deliveryId: PiDurableDeliveryIdentity.fields.deliveryId,
  linkedStartKey: Schema.String.check(
    Schema.isPattern(/^pi-durable-linked-start-v1:[0-9a-f]{64}$/),
  ),
});
const LinkedAliasEntry = defineEntry<typeof LinkedAlias.Type>("t3.linked-input");
const isLinkedAlias = Schema.is(LinkedAlias);

export const nativeThreadId = ({ storageId, conversationId }: PiDurableBinding) =>
  `${storageId}#${conversationId}`;

export function publicReceipt(record: SubmissionRecord) {
  const deliveryId = record.requestId?.startsWith(INPUT_KEY_PREFIX)
    ? record.requestId.slice(INPUT_KEY_PREFIX.length)
    : undefined;
  return {
    id: record.id,
    ...(deliveryId === undefined ? {} : { deliveryId }),
    status: record.status,
    ...(record.entry === undefined ? {} : { entry: record.entry }),
    ...(record.answer === undefined ? {} : { answer: record.answer }),
    ...(record.reason === undefined
      ? {}
      : {
          reason: /^[a-z0-9_-]{1,64}$/.test(record.reason) ? record.reason : "other",
        }),
  };
}

export function isDeliveryBookkeeping(record: SubmissionRecord) {
  const requestId = record.requestId;
  return (
    record.type === "write" &&
    requestId !== undefined &&
    (requestId.startsWith("t3:steer-receipt:") ||
      requestId.startsWith("t3:steer-seal:") ||
      requestId.startsWith("t3:linked-input-alias:"))
  );
}

async function nativeInputRecord(tx: Tx, conversation: Conversation, deliveryId: string) {
  const direct = await tx.submissionByRequest(conversation.id, inputKey(deliveryId));
  if (direct !== undefined) return direct;
  const alias = await tx.submissionByRequest(conversation.id, linkedAliasKey(deliveryId));
  if (alias === undefined) return;
  const link =
    alias.entry === undefined ? undefined : await tx.entry(LinkedAliasEntry, alias.entry);
  if (
    link?.conversationId !== conversation.id ||
    !isLinkedAlias(link.data) ||
    link.data.deliveryId !== deliveryId
  ) {
    throw new HostError({ code: "incompatible-storage" });
  }
  const record = await tx.submissionByRequest(
    conversation.id,
    linkedInputKey(link.data.linkedStartKey),
  );
  if (record === undefined) throw new HostError({ code: "incompatible-storage" });
  return record;
}

async function findAdmission(tx: Tx, conversation: Conversation, deliveryId: string) {
  const record = await nativeInputRecord(tx, conversation, deliveryId);
  if (record === undefined || record.type !== "input") return undefined;
  const admission =
    record.entry === undefined
      ? (await tx.submissionByRequest(conversation.id, steerReceiptKey(deliveryId)))?.entry
      : record.entry;
  const details = admission === undefined ? undefined : await tx.entry(admission);
  if (
    details?.conversationId !== conversation.id ||
    !(NativeUserEntry.is(details) || SteerReceiptEntry.is(details)) ||
    !isStoredAdmission(details.data) ||
    details.data.identity.deliveryId !== deliveryId ||
    record.requestId !==
      (details.data.steerSeal === undefined
        ? inputKey(deliveryId)
        : linkedInputKey(details.data.steerSeal.linkedStartKey))
  ) {
    throw new HostError({ code: "incompatible-storage" });
  }
  return { record, admission: details.data };
}

function boundReceipt(record: SubmissionRecord, admission: StoredAdmission) {
  const { identity, mode, afterEntry } = admission;
  return { ...publicReceipt(record), deliveryId: identity.deliveryId, identity, mode, afterEntry };
}

function steerSeal(
  binding: PiDurableBinding,
  identity: PiDurableProtectedSteer["identity"],
  fingerprint: string,
  reason: PiDurableSteerSeal["reason"],
  revision: number,
): PiDurableSteerSeal {
  return {
    version: 1,
    kind: "steer-seal",
    identity,
    binding,
    fingerprint,
    revision,
    reason,
    linkedStartKey: piDurableLinkedStartKey(identity.deliveryId),
  };
}

export async function lookupProtectedSteer(
  tx: Tx,
  conversation: Conversation,
  binding: PiDurableBinding,
  { deliveryId, fingerprint }: PiDurableAdmissionKey,
): Promise<PiDurableDeliveryProof | null> {
  const seal = await tx.submissionByRequest(conversation.id, steerSealKey(deliveryId));
  if (seal !== undefined) {
    const entry = seal.entry === undefined ? undefined : await tx.entry(SteerSealEntry, seal.entry);
    const proof = entry?.data;
    if (
      entry?.conversationId !== conversation.id ||
      !isSteerSeal(proof) ||
      proof.identity.deliveryId !== deliveryId ||
      proof.binding.storageId !== binding.storageId ||
      proof.binding.conversationId !== binding.conversationId
    ) {
      throw new HostError({ code: "incompatible-storage" });
    }
    if (proof.fingerprint !== fingerprint) throw new HostError({ code: "admission-conflict" });
    return proof;
  }

  const existing = await findAdmission(tx, conversation, deliveryId);
  if (existing === undefined) return null;
  const { record, admission } = existing;
  if (admission.currentRunOnly === undefined || admission.fingerprint !== fingerprint) {
    throw new HostError({ code: "admission-conflict" });
  }
  const { identity, afterEntry } = admission;
  const proof = { version: 1 as const, binding, identity, fingerprint };
  const receipt = { id: record.id, deliveryId, mode: "steer" as const, identity, afterEntry };
  if (record.entry !== undefined) {
    return {
      ...proof,
      kind: "admission",
      revision: 2,
      receipt: { ...receipt, status: "placed", entry: record.entry },
    };
  }
  if (record.status === "queued") {
    return { ...proof, kind: "admission", revision: 1, receipt: { ...receipt, status: "queued" } };
  }
  if (record.status === "unanswered" && record.reason === "t3_follow_up") {
    return steerSeal(binding, identity, fingerprint, "unplaced", 2);
  }
  if (record.status === "unanswered" && record.reason === "aborted") {
    return { ...proof, kind: "declined", revision: 2, reason: "aborted" };
  }
  throw new HostError({ code: "incompatible-storage" });
}

async function recordSteerSeal(tx: Tx, conversation: Conversation, proof: PiDurableSteerSeal) {
  const entry = await tx.appendEntry(SteerSealEntry, conversation.id, { data: proof });
  await tx.createSubmission({
    type: "write",
    status: "done",
    conversationId: conversation.id,
    requestId: steerSealKey(proof.identity.deliveryId),
    entry: entry.id,
  });
}

function sameSteerSeal(
  left: PiDurableSteerSeal | undefined,
  right: PiDurableSteerSeal | undefined,
) {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.fingerprint === right.fingerprint &&
    left.linkedStartKey === right.linkedStartKey &&
    left.reason === right.reason &&
    left.revision === right.revision &&
    left.binding.storageId === right.binding.storageId &&
    left.binding.conversationId === right.binding.conversationId &&
    left.identity.deliveryId === right.identity.deliveryId &&
    left.identity.runId === right.identity.runId &&
    left.identity.attemptId === right.identity.attemptId &&
    left.identity.providerTurnId === right.identity.providerTurnId &&
    left.identity.messageId === right.identity.messageId
  );
}

async function validateLinkedStart(
  tx: Tx,
  conversation: Conversation,
  binding: PiDurableBinding,
  input: PiDurableInput,
  seal: PiDurableSteerSeal,
) {
  if (
    input.mode !== "start" ||
    seal.linkedStartKey !== piDurableLinkedStartKey(seal.identity.deliveryId) ||
    seal.binding.storageId !== binding.storageId ||
    seal.binding.conversationId !== binding.conversationId ||
    input.identity.deliveryId === seal.identity.deliveryId ||
    input.identity.runId === seal.identity.runId ||
    input.identity.attemptId === seal.identity.attemptId ||
    input.identity.messageId !== seal.identity.messageId
  ) {
    throw new HostError({ code: "admission-conflict" });
  }
  const previous = await lookupProtectedSteer(tx, conversation, binding, {
    deliveryId: seal.identity.deliveryId,
    fingerprint: seal.fingerprint,
  });
  if (previous === null && seal.reason === "never-authorized" && seal.revision === 1) return true;
  if (previous?.kind !== "steer-seal" || !sameSteerSeal(previous, seal)) {
    throw new HostError({ code: "admission-conflict" });
  }
  return false;
}

async function recordSteerReceipt(tx: Tx, conversation: Conversation, admission: StoredAdmission) {
  const entry = await tx.appendEntry(SteerReceiptEntry, conversation.id, { data: admission });
  await tx.createSubmission({
    type: "write",
    status: "done",
    conversationId: conversation.id,
    requestId: steerReceiptKey(admission.identity.deliveryId),
    entry: entry.id,
  });
}

export async function admitProtectedSteer(
  tx: Tx,
  conversation: Conversation,
  binding: PiDurableBinding,
  steer: PiDurableProtectedSteer,
  fingerprint: string,
  authorizeRoute: () => void,
  authorizePlacement: () => void,
) {
  const { identity, target } = steer;
  const lookup = { deliveryId: identity.deliveryId, fingerprint };
  if (await lookupProtectedSteer(tx, conversation, binding, lookup)) return;
  const original = await findAdmission(tx, conversation, target.deliveryId);
  if (original === undefined) throw new HostError({ code: "binding-missing" });
  const root = original.admission;
  if (
    root.mode !== "start" ||
    root.identity.runId !== identity.runId ||
    root.identity.attemptId !== identity.attemptId ||
    root.identity.providerTurnId !== identity.providerTurnId ||
    (root.attachedMessageFingerprint ?? root.fingerprint) !== target.fingerprint ||
    original.record.entry === undefined
  ) {
    throw new HostError({ code: "admission-conflict" });
  }

  const live = await tx.doc(LiveDoc, conversation.id);
  const bindings = await tx.doc(NativeBindings, conversation.id);
  const inbox = await tx.doc(InboxDoc, conversation.id);
  const ownerEntry = original.record.entry;
  let reason: PiDurableSteerSeal["reason"] | undefined;
  if (live.run === undefined) {
    if (original.record.status === "placed") throw new HostError({ code: "binding-missing" });
    reason = "idle";
  } else if (live.run.first !== ownerEntry) {
    const ownerId = bindings.run?.admission.identity.deliveryId;
    const owner =
      ownerId === undefined ? undefined : await findAdmission(tx, conversation, ownerId);
    if (
      owner?.admission.mode !== "start" ||
      owner.record.id !== bindings.run?.submissionId ||
      owner.record.entry === undefined ||
      owner.record.entry !== live.run.first ||
      original.record.status === "placed"
    ) {
      throw new HostError({ code: "binding-missing" });
    }
    reason = "foreign-owner";
  } else if (bindings.run?.submissionId !== original.record.id) {
    throw new HostError({ code: "binding-missing" });
  } else if (live.run.afterRun !== undefined || live.run.yield !== undefined) {
    reason = "ended";
  } else if ((bindings.steers?.length ?? 0) >= MAX_STEERS_PER_RUN) {
    reason = "capacity";
  }

  if (reason !== undefined) {
    authorizeRoute();
    const proof = steerSeal(binding, identity, fingerprint, reason, 1);
    await recordSteerSeal(tx, conversation, proof);
    return;
  }
  if (inbox.items.some((item) => item.mode !== "write" && item.currentRunOnly !== undefined)) {
    throw new HostError({ code: "session-busy" });
  }
  const admission: StoredAdmission = {
    version: 1,
    mode: "steer",
    identity,
    fingerprint,
    currentRunOnly: ownerEntry,
    afterEntry: (await tx.latestEntryId(conversation.id)) ?? 0,
  };
  authorizeRoute();
  authorizePlacement();
  const id = await conversation.submit(tx, {
    type: "input",
    requestId: inputKey(identity.deliveryId),
    content: steer.text,
    entry: { kind: NativeUserEntry.kind, data: admission },
    whenBusy: "steer",
    currentRunOnly: ownerEntry,
  });
  (bindings.steers ??= []).push({ submissionId: id, admission });
  await recordSteerReceipt(tx, conversation, admission);
}

export async function lookupNativeAdmission(
  tx: Tx,
  conversation: Conversation,
  deliveryId: string,
  fingerprint: string,
) {
  const existing = await findAdmission(tx, conversation, deliveryId);
  if (existing === undefined) return;
  if (
    (existing.admission.attachedMessageFingerprint ?? existing.admission.fingerprint) !==
    fingerprint
  ) {
    throw new HostError({ code: "admission-conflict" });
  }
  return boundReceipt(existing.record, existing.admission);
}

export async function admitNativeInput(
  tx: Tx,
  conversation: Conversation,
  input: PiDurableInput,
  fingerprints: Pick<StoredAdmission, "fingerprint" | "attachedMessageFingerprint">,
  authorizeAdmission: () => void,
  content: UserInput = input.text,
  instructions?: InstructionRevision,
  linked?: { readonly binding: PiDurableBinding; readonly steerSeal: PiDurableSteerSeal },
) {
  const { identity, mode } = input;
  if (await tx.submissionByRequest(conversation.id, steerSealKey(identity.deliveryId))) {
    throw new HostError({ code: "admission-conflict" });
  }
  const previous = await findAdmission(tx, conversation, identity.deliveryId);
  if (previous !== undefined) {
    const { attachedMessageFingerprint } = fingerprints;
    if (
      previous.admission.attachedMessageFingerprint !== attachedMessageFingerprint ||
      (attachedMessageFingerprint === undefined &&
        previous.admission.fingerprint !== fingerprints.fingerprint) ||
      !sameSteerSeal(previous.admission.steerSeal, linked?.steerSeal)
    ) {
      throw new HostError({ code: "admission-conflict" });
    }
    return false;
  }

  const requestId =
    linked === undefined
      ? inputKey(identity.deliveryId)
      : linkedInputKey(linked.steerSeal.linkedStartKey);
  if (linked !== undefined && (await tx.submissionByRequest(conversation.id, requestId))) {
    throw new HostError({ code: "admission-conflict" });
  }
  const installSeal =
    linked !== undefined &&
    (await validateLinkedStart(tx, conversation, linked.binding, input, linked.steerSeal));
  authorizeAdmission();
  const doc = await tx.doc(NativeBindings, conversation.id);
  const live = await tx.doc(LiveDoc, conversation.id);
  const inbox = await tx.doc(InboxDoc, conversation.id);
  if (mode === "start") {
    if (live.run || inbox.items.length || live.compactions?.length) {
      throw new HostError({ code: "session-busy" });
    }
  } else {
    const root = doc.run?.admission.identity;
    const ownsRun = [doc.run, ...(doc.steers ?? [])].some(
      (input) => input !== undefined && live.run?.inputs.includes(input.submissionId),
    );
    if (
      !ownsRun ||
      live.run?.afterRun !== undefined ||
      root?.runId !== identity.runId ||
      root.attemptId !== identity.attemptId ||
      root.providerTurnId !== identity.providerTurnId ||
      (doc.steers?.length ?? 0) >= MAX_STEERS_PER_RUN
    ) {
      throw new HostError({ code: "session-busy" });
    }
  }
  const admission: StoredAdmission = {
    version: 1,
    identity,
    mode,
    ...fingerprints,
    ...(linked === undefined ? {} : { steerSeal: linked.steerSeal }),
    afterEntry: (await tx.latestEntryId(conversation.id)) ?? 0,
    ...(input.attachments?.length ? { attachments: input.attachments.map(({ id }) => id) } : {}),
  };
  if (mode === "start" && instructions !== undefined) {
    await replaceInstructions(tx, conversation.id, instructions, authorizeAdmission);
  }
  authorizeAdmission();
  let id;
  try {
    id = await conversation.submit(tx, {
      type: "input",
      requestId,
      content,
      entry: { kind: NativeUserEntry.kind, data: admission },
      ...(mode === "start"
        ? { whenBusy: "reject" }
        : { whenBusy: "steer", whenIdle: "reject", onAbort: "withdraw" }),
    });
  } catch (cause) {
    if (cause instanceof ConversationBusy || cause instanceof ConversationIdle) {
      throw new HostError({ code: "session-busy" });
    }
    throw cause;
  }
  const bound = { submissionId: id, admission };
  if (mode === "start") {
    doc.run = bound;
    doc.steers = [];
    delete doc.maintenance;
    if (linked !== undefined) {
      const { steerSeal } = linked;
      if (installSeal) await recordSteerSeal(tx, conversation, steerSeal);
      const alias = await tx.appendEntry(LinkedAliasEntry, conversation.id, {
        data: { deliveryId: identity.deliveryId, linkedStartKey: steerSeal.linkedStartKey },
      });
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: conversation.id,
        requestId: linkedAliasKey(identity.deliveryId),
        entry: alias.id,
      });
    }
  } else {
    // A withdrawn steer has no user entry to index its identity.
    (doc.steers ??= []).push(bound);
    await recordSteerReceipt(tx, conversation, admission);
  }
  return true;
}

const StoredMaintenance = Schema.Struct({
  version: Schema.Literal(1),
  identity: PiDurableDeliveryIdentity,
  fingerprint: StoredAdmission.fields.fingerprint,
  afterEntry: StoredAdmission.fields.afterEntry,
  taskId: Schema.Int.check(Schema.isGreaterThan(0)),
});
const isStoredMaintenance = Schema.is(StoredMaintenance);
const MaintenanceEntry = defineEntry<typeof StoredMaintenance.Type>("t3.maintenance");

const maintenanceKey = (deliveryId: string) => `t3:compact:${deliveryId}`;

export async function lookupNativeMaintenance(
  tx: Tx,
  conversation: Conversation,
  deliveryId: string,
  fingerprint: string,
) {
  const existing = await tx.submissionByRequest(conversation.id, maintenanceKey(deliveryId));
  if (existing === undefined) return null;
  const row =
    existing.entry === undefined ? undefined : await tx.entry(MaintenanceEntry, existing.entry);
  if (row?.conversationId !== conversation.id || !isStoredMaintenance(row.data)) {
    throw new HostError({ code: "incompatible-storage" });
  }
  if (row.data.fingerprint !== fingerprint || row.data.identity.deliveryId !== deliveryId) {
    throw new HostError({ code: "admission-conflict" });
  }
  const { taskId, afterEntry, identity } = row.data;
  return { taskId, afterEntry, identity, fingerprint };
}

export async function admitNativeCompaction(
  tx: Tx,
  conversation: Conversation,
  input: PiDurableMaintenanceInput,
  authorize: () => void,
) {
  const { identity, instructions } = input;
  const requestId = maintenanceKey(identity.deliveryId);
  const fingerprint = maintenanceFingerprint(input);
  const existing = await lookupNativeMaintenance(
    tx,
    conversation,
    identity.deliveryId,
    fingerprint,
  );
  if (existing !== null) return { ...existing, admitted: false };
  const live = await tx.doc(LiveDoc, conversation.id);
  const inbox = await tx.doc(InboxDoc, conversation.id);
  const doc = await tx.doc(NativeBindings, conversation.id);
  if (live.run || live.compactions?.length || inbox.items.length) {
    throw new HostError({ code: "session-busy" });
  }

  const afterEntry = (await tx.latestEntryId(conversation.id)) ?? 0;
  authorize();
  const taskId = await tx.createTask(
    CompactionTask,
    { reason: "manual" as const, ...(instructions === undefined ? {} : { instructions }) },
    { ownership: { kind: "conversation" }, conversationId: conversation.id, background: false },
  );
  (live.compactions ??= []).push({ taskId, trigger: "manual", blocking: false, attempt: 1 });
  delete doc.run;
  delete doc.steers;
  doc.maintenance = { deliveryId: identity.deliveryId, taskId };
  const entry = await tx.appendEntry(MaintenanceEntry, conversation.id, {
    data: { version: 1, identity, fingerprint, afterEntry, taskId },
  });
  await tx.createSubmission({
    type: "write",
    status: "done",
    conversationId: conversation.id,
    requestId,
    entry: entry.id,
  });
  return { taskId, afterEntry, admitted: true };
}

export async function ownsNativeWork(
  tx: Tx,
  conversation: Conversation,
  deliveryId: string,
  background: boolean,
) {
  const bindings = await tx.doc(NativeBindings, conversation.id);
  const live = await tx.doc(LiveDoc, conversation.id);
  if (bindings.maintenance?.deliveryId === deliveryId) {
    return (
      background ||
      live.compactions?.some(({ taskId }) => taskId === bindings.maintenance?.taskId) === true
    );
  }
  const root = bindings.run;
  if (root?.admission.identity.deliveryId !== deliveryId) return false;
  if (background) return true;
  const run = live.run;
  if (run === undefined) return false;
  const cohort = [root, ...(bindings.steers ?? [])];
  if (cohort.some(({ submissionId }) => run.inputs.includes(submissionId))) return true;
  if (run.afterRun === undefined || run.first === undefined) return false;
  for (const { submissionId } of cohort) {
    if ((await tx.submission(submissionId))?.entry === run.first) return true;
  }
  return false;
}
