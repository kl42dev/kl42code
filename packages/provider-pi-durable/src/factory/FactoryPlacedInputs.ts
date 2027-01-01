import type { Storage } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  bodyDigestOf,
  DELIVERY_PROOF_SCOPE,
  NATIVE_REQUEST_PREFIX,
  nativeDigestOf,
  nativeRequestKeyOf,
  parseTarget,
  type FactoryIntakeReceipt,
} from "./FactoryControlProof.ts";

export const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Id = Schema.String.check(
  Schema.isMinLength(1),
  Schema.makeFilter((value: string) => value.isWellFormed()),
);
export const Target = Schema.Struct({
  storageId: Id,
  instanceId: Id,
  factoryId: Id,
  role: Schema.Literals(["main", "side"]),
  reservationId: Id,
  conversationId: Id,
});
/** The catalog proof as its ledger records it; only a later comparison with T3 and the catalog proves its IDs. */
export const Claim = Schema.Struct({
  scope: Schema.Literal(DELIVERY_PROOF_SCOPE),
  target: Target,
  revisionId: Id,
  deliveryId: Id,
  receiptId: Id,
  requestKey: Id,
  digest: Digest,
});
/** Recorded in its ledger by the admission commit; holds the body's digest, never the body. */
export const Proof = Schema.Struct({
  version: Schema.Literal(1),
  nativeConversationId: Positive,
  nativeSubmissionId: Positive,
  requestKey: Schema.String,
  bodySha256: Digest,
  proof: Schema.Unknown,
});
export const PROOF_KIND = "t3.factory.proof";
export const BINDING_PREFIX = "t3f:bind:";
export const PROOF_PREFIX = "t3f:proof:";
const decodeProof = Schema.decodeUnknownOption(Proof);
const decodeClaim = Schema.decodeUnknownOption(Claim);

type InputRefusal =
  | "input-keyless"
  | "input-unproven"
  | "input-mismatch"
  | "input-unclaimed"
  | "input-refused";

/** One native admission of a Factory delivery: which submission its key names, its text's digest and its proof. */
interface Admission {
  readonly requestKey: string;
  readonly nativeConversationId: number;
  readonly nativeSubmissionId: number;
  readonly bodySha256: string;
  readonly claim: Omit<typeof Claim.Type, "scope">;
}

/** What a verified survey reports for one queued Factory input. */
interface SurveyedInput {
  readonly nativeConversationId: number;
  readonly nativeSubmissionId: number;
  readonly bodySha256: string;
  readonly claim: unknown;
}

const isFactoryKey = (key: string | undefined): key is string =>
  key !== undefined &&
  key.startsWith(NATIVE_REQUEST_PREFIX) &&
  !key.startsWith(BINDING_PREFIX) &&
  !key.startsWith(PROOF_PREFIX);

/** T3's saved receipt is the one this admission's proof was made for, for this exact store. */
export function receiptMatches(
  receipt: FactoryIntakeReceipt,
  admission: Admission,
  instanceId: string,
  storageId: string,
) {
  const { claim } = admission;
  const target = parseTarget(receipt.targetReservation);
  return (
    target !== null &&
    receipt.receiptId === claim.receiptId &&
    receipt.instanceId === instanceId &&
    claim.target.instanceId === instanceId &&
    claim.target.storageId === storageId &&
    receipt.factoryId === claim.target.factoryId &&
    receipt.revisionId === claim.revisionId &&
    target.role === claim.target.role &&
    target.reservationId === claim.target.reservationId &&
    receipt.delivery === "followUp" &&
    receipt.attachments.length === 0 &&
    bodyDigestOf(receipt.body) === admission.bodySha256 &&
    claim.digest ===
      nativeDigestOf({
        instanceId,
        factoryId: receipt.factoryId,
        revisionId: receipt.revisionId,
        role: target.role,
        reservationId: target.reservationId,
        conversationId: claim.target.conversationId,
        deliveryId: claim.deliveryId,
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        fingerprint: receipt.fingerprint,
        delivery: receipt.delivery,
      })
  );
}

/** T3's acknowledgement names this exact admission in this store. */
export const acknowledges = (
  delivery: {
    readonly deliveryId: string;
    readonly nativeRequestId: string;
    readonly storageId: string;
    readonly conversationId: string;
    readonly nativeConversationId: number;
    readonly nativeSubmissionId: number;
  },
  admission: Admission,
  storageId: string,
) =>
  delivery.deliveryId === admission.claim.deliveryId &&
  delivery.nativeRequestId === admission.requestKey &&
  delivery.storageId === storageId &&
  delivery.conversationId === admission.claim.target.conversationId &&
  delivery.nativeConversationId === admission.nativeConversationId &&
  delivery.nativeSubmissionId === admission.nativeSubmissionId;

/** One admission's verified fields, or `undefined` when they do not derive from each other for this store. */
function admissionOf(
  fields: Omit<Admission, "claim" | "requestKey">,
  requestKey: string,
  proof: unknown,
  scope: { readonly instanceId: string; readonly storageId: string },
): Admission | undefined {
  const decoded = Option.getOrUndefined(decodeClaim(proof));
  if (decoded === undefined) return undefined;
  const { scope: _, ...claim } = decoded;
  if (
    !isFactoryKey(requestKey) ||
    claim.requestKey !== requestKey ||
    requestKey !== nativeRequestKeyOf(claim.deliveryId) ||
    claim.target.storageId !== scope.storageId ||
    claim.target.instanceId !== scope.instanceId
  )
    return undefined;
  return Object.freeze({ ...fields, requestKey, claim: Object.freeze(claim) });
}

/** A proof entry, input and ledger write must belong to the same atomic batch. */
function planOf(
  batch: Parameters<Storage["commit"]>[0][number],
  scope: { readonly instanceId: string; readonly storageId: string },
) {
  // The digest of each appended entry's single user text, never the text itself.
  const entries = new Map<number, { conversationId: number; text: string | undefined }>();
  for (const write of batch) {
    if (write.type !== "entry") continue;
    const [message, ...rest] = write.value.model ?? [];
    entries.set(write.value.id, {
      conversationId: write.value.conversationId,
      text:
        rest.length === 0 &&
        message?.role === "user" &&
        typeof message.content === "string" &&
        message.content.isWellFormed()
          ? bodyDigestOf(message.content)
          : undefined,
    });
  }
  const placed = batch.flatMap((write) => {
    if (write.type !== "submission") return [];
    const { id, type, status, conversationId, requestId } = write.value;
    if (type !== "input" || status !== "placed") return [];
    const entry = entries.get(write.value.entry);
    const text = entry?.conversationId === conversationId ? entry.text : undefined;
    return [{ id, conversationId, requestId, text }];
  });
  const proofs = new Map<string, Admission>();
  let ambiguous = false;
  for (const write of batch) {
    if (write.type !== "entry" || write.value.kind !== PROOF_KIND) continue;
    const data = Option.getOrUndefined(decodeProof(write.value.data));
    if (data === undefined) continue;
    const ledger = write.value.conversationId;
    const paired = (kind: "input" | "ledger") =>
      batch.filter(
        (other) =>
          other.type === "submission" &&
          (kind === "input"
            ? other.value.type === "input" &&
              other.value.id === data.nativeSubmissionId &&
              other.value.conversationId === data.nativeConversationId &&
              other.value.requestId === data.requestKey
            : other.value.type === "write" &&
              other.value.status === "done" &&
              other.value.conversationId === ledger &&
              other.value.entry === write.value.id &&
              other.value.requestId === PROOF_PREFIX + data.requestKey),
      ).length === 1;
    const admission =
      ledger !== data.nativeConversationId && paired("input") && paired("ledger")
        ? admissionOf(
            {
              nativeConversationId: data.nativeConversationId,
              nativeSubmissionId: data.nativeSubmissionId,
              bodySha256: data.bodySha256,
            },
            data.requestKey,
            data.proof,
            scope,
          )
        : undefined;
    if (admission === undefined) continue;
    if (proofs.has(admission.requestKey)) ambiguous = true;
    proofs.set(admission.requestKey, admission);
  }
  const submissions = batch.flatMap((write) =>
    write.type === "submission" &&
    write.value.type === "input" &&
    isFactoryKey(write.value.requestId)
      ? [{ id: write.value.id, key: write.value.requestId, status: write.value.status }]
      : [],
  );
  return { placed, proofs, ambiguous, submissions };
}
type Plan = ReturnType<typeof planOf>;

/** Under the placement lock: T3's verdict on one admission, as this exact store's control reads it. */
export type ReceiptVerdict = (admission: Admission, storageId: string) => InputRefusal | undefined;

/** Check under the control lock, learn only from each batch Pi confirms durable. */
export interface InputGate {
  readonly check: (verdict: ReceiptVerdict) => InputRefusal | undefined;
  readonly committed: (index: number) => void;
}

/**
 * The receipts-mode state of one opened fenced storage: the admissions of its still-queued Factory inputs, learned
 * only from this storage's own committed batches or from one verified survey of it. Nothing here is durable.
 */
export function placedInputs(scope: { readonly instanceId: string; readonly storageId: string }) {
  const pending = new Map<string, Admission>();
  let commits = 0;
  let touched = false;
  const surveys = new WeakMap<object, { start: number; admissions: Admission[] | undefined }>();

  const learn = (plan: Plan) => {
    if (plan.placed.length > 0 || plan.proofs.size > 0) touched = true;
    // In write order: a queued admission is kept while it waits; any later state of that submission retires it.
    for (const { id, key, status } of plan.submissions) {
      const admission = plan.proofs.get(key);
      if (status === "queued") {
        if (admission?.nativeSubmissionId === id) pending.set(key, admission);
      } else if (pending.get(key)?.nativeSubmissionId === id) pending.delete(key);
    }
  };

  return {
    gate(batches: Parameters<Storage["commit"]>[0]): InputGate {
      const plans = batches.map((batch) => planOf(batch, scope));
      return {
        check: (verdict) => {
          // A refused suffix must never supply evidence for an earlier placement.
          const proofs = new Map<string, Admission>();
          for (const plan of plans) {
            if (plan.ambiguous) return "input-unproven";
            for (const [key, admission] of plan.proofs) {
              if (proofs.has(key) || pending.has(key)) return "input-unproven";
              proofs.set(key, admission);
            }
            for (const { id, conversationId, requestId, text } of plan.placed) {
              if (!isFactoryKey(requestId)) return "input-keyless";
              const admission = proofs.get(requestId) ?? pending.get(requestId);
              if (
                admission === undefined ||
                admission.nativeSubmissionId !== id ||
                admission.nativeConversationId !== conversationId ||
                text === undefined
              )
                return "input-unproven";
              if (text !== admission.bodySha256) return "input-mismatch";
              const refused = verdict(admission, scope.storageId);
              if (refused !== undefined) return refused;
            }
          }
          return undefined;
        },
        committed: (index) => {
          commits++;
          learn(plans[index]!);
        },
      };
    },
    /** Opens a survey window: the returned recorder keeps a copy of what the paired writer verified. */
    survey() {
      const start = commits;
      return (result: object, queued: readonly SurveyedInput[]) => {
        const admissions: Admission[] = [];
        const ids = new Set<number>();
        for (const item of queued) {
          const claim = item.claim as { readonly requestKey?: unknown } | null;
          const admission =
            typeof claim?.requestKey === "string"
              ? admissionOf(
                  {
                    nativeConversationId: item.nativeConversationId,
                    nativeSubmissionId: item.nativeSubmissionId,
                    bodySha256: item.bodySha256,
                  },
                  claim.requestKey,
                  { scope: DELIVERY_PROOF_SCOPE, ...claim },
                  scope,
                )
              : undefined;
          if (
            admission === undefined ||
            ids.has(admission.nativeSubmissionId) ||
            admissions.some((other) => other.requestKey === admission.requestKey)
          ) {
            surveys.set(result, { start, admissions: undefined });
            return;
          }
          ids.add(admission.nativeSubmissionId);
          admissions.push(admission);
        }
        surveys.set(result, { start, admissions });
      };
    },
    /** Restores the queued admissions from the survey this storage recorded, before any input moved or was restored. */
    seed(result: object) {
      const recorded = surveys.get(result);
      surveys.delete(result);
      if (
        recorded?.admissions === undefined ||
        touched ||
        commits !== recorded.start ||
        pending.size > 0
      )
        return false;
      for (const admission of recorded.admissions) pending.set(admission.requestKey, admission);
      return true;
    },
  };
}
export type PlacedInputs = ReturnType<typeof placedInputs>;
