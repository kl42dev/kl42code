// @effect-diagnostics nodeBuiltinImport:off -- the host fingerprints delivery content before its native commit.
import * as NodeCrypto from "node:crypto";
import {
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
  type PiDurableBinding,
  type PiDurableInput,
} from "@t3tools/contracts/piDurableHost";
import * as Schema from "effect/Schema";

import { HostError } from "../protocol/management.ts";
import { replaceInstructions, type InstructionRevision } from "./instructions.ts";

const MAX_STEERS_PER_RUN = 32;

const StoredAdmission = Schema.Struct({
  version: Schema.Literal(1),
  mode: Schema.Literals(["start", "steer"]),
  identity: PiDurableDeliveryIdentity,
  fingerprint: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  afterEntry: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  attachments: Schema.optionalKey(Schema.mutable(Schema.Array(PiDurableImageAttachment.fields.id))),
});
type StoredAdmission = typeof StoredAdmission.Type;
const isStoredAdmission = Schema.is(StoredAdmission);
export const decodeStoredAdmission = Schema.decodeUnknownOption(StoredAdmission);

type BoundInput = { submissionId: SubmissionId; admission: StoredAdmission };

export const NativeBindings = defineDoc<{ run?: BoundInput; steers?: BoundInput[] }>({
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
const INPUT_KEY_PREFIX = "t3:input:";
const inputKey = (deliveryId: string) => INPUT_KEY_PREFIX + deliveryId;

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

async function findAdmission(tx: Tx, conversation: Conversation, deliveryId: string) {
  const record = await tx.submissionByRequest(conversation.id, inputKey(deliveryId));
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
    details.data.identity.deliveryId !== deliveryId
  ) {
    throw new HostError({ code: "incompatible-storage" });
  }
  return { record, admission: details.data };
}

function boundReceipt(record: SubmissionRecord, admission: StoredAdmission) {
  const { identity, mode, afterEntry } = admission;
  return { ...publicReceipt(record), identity, mode, afterEntry };
}

export async function lookupNativeAdmission(
  tx: Tx,
  conversation: Conversation,
  deliveryId: string,
) {
  const existing = await findAdmission(tx, conversation, deliveryId);
  return existing === undefined ? undefined : boundReceipt(existing.record, existing.admission);
}

export async function admitNativeInput(
  tx: Tx,
  conversation: Conversation,
  binding: PiDurableBinding,
  instanceId: string,
  input: PiDurableInput,
  authorizeAdmission: () => void,
  content: UserInput = input.text,
  instructions?: InstructionRevision,
) {
  const { identity, mode, text } = input;
  const fingerprint = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        instanceId,
        binding.storageId,
        binding.conversationId,
        mode,
        identity.deliveryId,
        identity.runId,
        identity.attemptId,
        identity.providerTurnId,
        identity.messageId,
        text,
        ...(input.attachments?.length ? [input.attachments] : []),
      ]),
    )
    .digest("hex");
  const previous = await findAdmission(tx, conversation, identity.deliveryId);
  if (previous !== undefined) {
    if (previous.admission.fingerprint !== fingerprint) {
      throw new HostError({ code: "admission-conflict" });
    }
    return;
  }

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
    fingerprint,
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
      requestId: inputKey(identity.deliveryId),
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
  } else {
    (doc.steers ??= []).push(bound);
    // A withdrawn steer may never get a user entry. A native write receipt indexes its identity only.
    const entry = await tx.appendEntry(SteerReceiptEntry, conversation.id, { data: admission });
    await tx.createSubmission({
      type: "write",
      status: "done",
      conversationId: conversation.id,
      requestId: steerReceiptKey(identity.deliveryId),
      entry: entry.id,
    });
  }
}
