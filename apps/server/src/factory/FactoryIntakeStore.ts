// @effect-diagnostics nodeBuiltinImport:off - A private synchronous SQLite file shared with the Factory daemon; each transaction is a few statements.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  actorOf,
  authorityOf,
  canonicalEvidence,
  claimProof,
  CONTROL_VERSION,
  type Control,
  decodeCore,
  Delivery,
  DeliveryFact,
  type FactoryCatalogDeliveryFact,
  type FactoryDeliveryDisposition,
  type FactoryDeliveryRefusal,
  type FactoryIntakeReceipt,
  type FactoryReceiptCancellation,
  type FactoryRelease,
  FactoryIntakeFileRefusal,
  fileIdentity,
  fileVersion,
  holdOf,
  isCount,
  isStorageId,
  isText,
  nativeDigestOf,
  nativeRequestKeyOf,
  type OpenedFile,
  Ordinal,
  outcomeOf,
  OwnerProof,
  parseTarget,
  receiptOf,
  REFUSALS,
  releaseKeyOf,
  releaseOf,
  requireIdentity,
  requireOpenedFile,
  requireSqlText,
  readinessOf as storedReadinessOf,
  reservationDigestOf,
  ResumeAuthority,
  type Row,
  StopEvidence,
  Text,
  type DispatchWaitCategory,
  waitCategoryOf,
} from "@t3tools/provider-pi-durable/factory-control";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  closedVersion,
  createV2,
  decodeEnvelope,
  type FactoryActor,
  type FactoryIntakeEnvelope,
  FactoryIntakeStoreError,
  fingerprintOf,
  isFileRefusal,
  isNotDatabase,
} from "./FactoryIntakeSchema.ts";
import {
  checkInterruptedReport,
  type FactoryInterruptedRefusal,
  type FactoryInterruptedReport,
  insertInterruptedRuns,
  interruptedHistory,
  interruptedReportOf,
  isObservationId,
} from "./FactoryInterruptedRuns.ts";
import type { FactoryRunIdentities } from "./FactoryRunIdentity.ts";

export type {
  FactoryActor,
  FactoryIntakeEnvelope,
  FactoryStagedAttachmentRef,
} from "./FactoryIntakeSchema.ts";
export type {
  FactoryDeliveryDisposition,
  FactoryDeliveryRefusal,
  FactoryIntakeReceipt,
  FactoryReceiptCancellation,
  FactoryRelease,
} from "@t3tools/provider-pi-durable/factory-control";
export { FactoryIntakeFileRefusal } from "@t3tools/provider-pi-durable/factory-control";
export { FactoryIntakeStoreError, upgradeV1Copy } from "./FactoryIntakeSchema.ts";
export type {
  FactoryInterruptedRefusal,
  FactoryInterruptedReport,
  FactoryInterruptedStoreReport,
} from "./FactoryInterruptedRuns.ts";

/** `resolved` is the held latest Stop with the current owner's proven resolution. */
export interface FactoryStop {
  readonly instanceId: string;
  readonly stopId: string;
  readonly generation: number;
  readonly sequence: number;
  readonly actor: FactoryActor;
  readonly status: "pending" | "resolved" | "released";
}

export type FactoryAcceptResult =
  | { readonly outcome: "saved" | "replayed"; readonly receipt: FactoryIntakeReceipt }
  | { readonly outcome: "conflict"; readonly receiptId: string };

export type FactoryOwnerProof = typeof OwnerProof.Type;

const Adoption = Schema.Struct({
  epoch: Text,
  expectedOrdinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type FactoryStopEvidence = typeof StopEvidence.Type;
const decodeEvidence = Schema.decodeUnknownSync(StopEvidence);

export type FactoryResumeAuthority = typeof ResumeAuthority.Type;
const ResumeRequest = Schema.Struct({
  instanceId: Schema.String,
  stopId: Schema.String,
  generation: Ordinal,
  releaseId: Text,
  authority: ResumeAuthority,
});
export type FactoryResumeRequest = typeof ResumeRequest.Type;
const decodeResume = Schema.decodeUnknownSync(ResumeRequest);

const InterruptionChoice = Schema.Literals(["repeat", "leave"]);
export type FactoryInterruptionChoice = typeof InterruptionChoice.Type;
/** Only a verified person decides; schedules and agents cannot be expressed. */
const InterruptionDecisionRequest = Schema.Struct({
  instanceId: Schema.String,
  decisionId: Text,
  receiptId: Text,
  choice: InterruptionChoice,
  authority: ResumeAuthority,
});
export type FactoryInterruptionDecisionRequest = typeof InterruptionDecisionRequest.Type;
const decodeDecision = Schema.decodeUnknownSync(InterruptionDecisionRequest);

/** A person's choice for one recorded interrupted receipt; only `repeat` names new work. */
export interface FactoryInterruptionDecision {
  readonly instanceId: string;
  readonly decisionId: string;
  readonly receiptId: string;
  readonly choice: FactoryInterruptionChoice;
  readonly authority: FactoryResumeAuthority;
  readonly repeatReceiptId: string | null;
}

/** `receipt` is the saved receipt a `repeat` created, which waits for the ordinary checks. */
export type FactoryInterruptionDecisionResult =
  | {
      readonly outcome: "decided" | "replayed";
      readonly decision: FactoryInterruptionDecision;
      readonly receipt: FactoryIntakeReceipt | null;
    }
  | { readonly outcome: "unknown" | "conflict" }
  | { readonly outcome: "refused"; readonly reason: "unsafe-context" };
const decodeAdoption = Schema.decodeUnknownSync(Adoption);

/** Only a verified person cancels; schedules and agents cannot be expressed. */
const CancelReceiptRequest = Schema.Struct({
  instanceId: Schema.String,
  cancelId: Text,
  receiptId: Text,
  authority: ResumeAuthority,
});
export type FactoryCancelReceiptRequest = typeof CancelReceiptRequest.Type;
const decodeCancel = Schema.decodeUnknownSync(CancelReceiptRequest);
/** `already-handed-over`: a claim reached the receipt first, and nothing was written. */
export type FactoryCancelReceiptResult =
  | {
      readonly outcome: "cancelled" | "replayed";
      readonly cancellation: FactoryReceiptCancellation;
    }
  | { readonly outcome: "already-handed-over"; readonly disposition: FactoryDeliveryDisposition }
  | { readonly outcome: "unknown" | "conflict" };

export interface FactoryResolution {
  readonly instanceId: string;
  readonly stopId: string;
  readonly generation: number;
  readonly ownerOrdinal: number;
  readonly evidence: FactoryStopEvidence;
  readonly sequence: number;
}

export type FactoryAdoptResult =
  | { readonly outcome: "adopted" | "replayed"; readonly owner: FactoryOwnerProof }
  | { readonly outcome: "stale"; readonly owner: FactoryOwnerProof | null }
  | { readonly outcome: "retired" };

export type FactoryResolveResult =
  | { readonly outcome: "resolved" | "replayed"; readonly resolution: FactoryResolution }
  | { readonly outcome: "stale"; readonly reason: "generation" | "not-held" | "owner" }
  | { readonly outcome: "conflict" }
  | FactoryInterruptedRefusal;

/** One open observation of interrupted runs: the owner's own ID for it and its history position. */
export interface FactoryObservation {
  readonly instanceId: string;
  readonly ownerOrdinal: number;
  readonly observationId: string;
  readonly sequence: number;
}

/**
 * `replayed` answers with the original observation: it verifies nothing anew and grants nothing.
 * No outcome grants execution, readiness, settlement or release.
 */
export type FactoryObserveResult =
  | { readonly outcome: "recorded" | "replayed"; readonly observation: FactoryObservation }
  | { readonly outcome: "held"; readonly holdGeneration: number }
  | { readonly outcome: "stale"; readonly reason: "owner" }
  | { readonly outcome: "conflict" }
  | FactoryInterruptedRefusal;

/**
 * Every interrupted run the instance's resolutions and open observations recorded, and each store
 * they covered. Evidence only: an absent run was not released, and a recorded one authorizes nothing.
 */
export type FactoryInterruptedRecord =
  | {
      readonly outcome: "recorded";
      readonly stores: ReadonlyArray<string>;
      readonly identities: FactoryRunIdentities | null;
    }
  | { readonly outcome: "limit" };

/** `release` is the original only for the identical request; another request reads `null`. */
export type FactoryResumeResult =
  | { readonly outcome: "released"; readonly release: FactoryRelease }
  | { readonly outcome: "replayed"; readonly release: FactoryRelease | null }
  | { readonly outcome: "stale"; readonly reason: "generation" | "not-held" }
  | { readonly outcome: "blocked"; readonly reason: "stop-pending" }
  | { readonly outcome: "conflict" };

const DeferredOrRefused = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    reason: Schema.Literals(REFUSALS),
    deliveryId: Schema.optionalKey(Text),
  }),
  Schema.Struct({
    outcome: Schema.Literal("deferred"),
    reason: Schema.Literals([
      "missing-grant",
      "stale-owner",
      "stopped",
      "workspace-missing",
      "revision-pending",
      "side-pending",
      "recovery-pending",
    ]),
  }),
]);

// The transport must bind the operation and receipt to the authenticated reply. Both methods
// can return the same conflict or refusal, but only a delivery can settle a claim.
const Reply = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("deliver"),
    receiptId: Text,
    result: Schema.Union([
      Schema.Struct({ outcome: Schema.Literals(["accepted", "replayed"]), delivery: Delivery }),
      Schema.Struct({ outcome: Schema.Literal("conflict"), deliveryId: Text }),
      DeferredOrRefused,
    ]),
  }),
  Schema.Struct({
    operation: Schema.Literal("lookupReceipt"),
    receiptId: Text,
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("found"),
        state: Schema.Literals(["reserved", "accepted"]),
        inputStatus: Schema.Literals(["queued", "placed", "done", "unanswered"]),
        delivery: Delivery,
      }),
      Schema.Struct({ outcome: Schema.Literal("absent"), deliveryId: Schema.NullOr(Text) }),
      Schema.Struct({ outcome: Schema.Literal("conflict"), deliveryId: Schema.optionalKey(Text) }),
      DeferredOrRefused,
    ]),
  }),
]);
export type FactoryDeliveryReply = typeof Reply.Type;
const decodeReply = Schema.decodeUnknownSync(Reply);

const decodeOwner = Schema.decodeUnknownSync(OwnerProof);

/**
 * `claimOwner` is the owner whose adoption froze the claim: private, and no authority to send.
 * `blocked`: not the earliest unresolved receipt of its target. `exhausted`: the instance's
 * receipts exceed the limits. `unready`: the current owner has no recorded comparison. `cancelled`:
 * a person cancelled it. None says more, and none wrote anything.
 */
export type FactoryClaimResult =
  | {
      readonly outcome: "claimed" | "replayed";
      readonly disposition: FactoryDeliveryDisposition;
      readonly claimOwner: FactoryOwnerProof;
    }
  | { readonly outcome: "held"; readonly holdGeneration: number }
  | { readonly outcome: "stale"; readonly reason: "owner" }
  | { readonly outcome: "blocked" | "exhausted" | "unready" | "cancelled" }
  | { readonly outcome: "busy" }
  | {
      readonly outcome: "waiting";
      readonly reason: DispatchWaitCategory;
      readonly detail: string;
      readonly recheckAt: number | null;
    }
  | {
      readonly outcome: "refused";
      readonly reason: "wrong-payer" | "ineligible";
      readonly detail?: string;
    };

/** Structurally Accounts' `FixedInstanceDecision`. */
export type FactoryClaimEligibilityVerdict =
  | {
      readonly kind: "eligible";
      readonly providerInstanceId: string;
      readonly routeId: string;
      readonly payer: { readonly kind: string; readonly ref: string };
      readonly grant: { readonly ref: string; readonly expiresAt: number };
      readonly generation: number;
      readonly epoch: string;
    }
  | { readonly kind: "wait"; readonly reason: string; readonly recheckAt?: number | null };

/** Checked before a claim writes; anything but an idle conversation and the expected payer leaves it unclaimed. */
export interface FactoryClaimGate {
  readonly conversationIdle: boolean | (() => boolean);
  readonly now: () => number;
  readonly eligibility: (
    receipt: FactoryIntakeReceipt,
    at: number,
  ) => FactoryClaimEligibilityVerdict;
  readonly expected: {
    readonly payer: { readonly kind: string; readonly ref: string };
    readonly routeId: string;
    readonly providerInstanceId: string;
  };
}

const ineligible = (detail: string) =>
  ({ outcome: "refused", reason: "ineligible", detail }) as const;

// Outside any transaction, so a Stop or Resume committed meanwhile is caught by the insert's recheck.
function evaluateClaimGate(
  gate: FactoryClaimGate,
  receipt: FactoryIntakeReceipt,
  generation: number,
  epoch: string,
): FactoryClaimResult | null {
  try {
    const { conversationIdle, eligibility, expected } = gate;
    const { payer, routeId, providerInstanceId } = expected;
    if (!(typeof conversationIdle === "function" ? conversationIdle() : conversationIdle))
      return { outcome: "busy" };
    const at = gate.now();
    const verdict = eligibility(receipt, at);
    if (verdict.kind === "wait") {
      const { reason, recheckAt } = verdict;
      const category = waitCategoryOf(reason);
      if (category === undefined) return ineligible(isText(reason) ? reason : "unknown");
      const next = isCount(recheckAt) && recheckAt > at ? recheckAt : null;
      return { outcome: "waiting", reason: category, detail: reason, recheckAt: next };
    }
    const { payer: got, grant } = verdict;
    if (
      got?.kind !== payer.kind ||
      got?.ref !== payer.ref ||
      verdict.routeId !== routeId ||
      verdict.providerInstanceId !== providerInstanceId
    )
      return { outcome: "refused", reason: "wrong-payer" };
    const fresh = verdict.generation === generation && verdict.epoch === epoch;
    if (!fresh || !isText(grant?.ref) || !isCount(grant?.expiresAt) || !(at < grant.expiresAt))
      return ineligible("stale-eligibility");
    return null;
  } catch {
    return ineligible("gate-error");
  }
}

/** `waiting` and `conflict` wrote nothing; `disposition` is the receipt's unchanged state. */
export type FactorySettleResult =
  | {
      readonly outcome: "settled" | "replayed" | "waiting" | "conflict";
      readonly disposition: FactoryDeliveryDisposition;
    }
  | { readonly outcome: "unclaimed" | "unready" }
  | { readonly outcome: "stale"; readonly reason: "owner" };

export type FactoryLookupResult =
  | { readonly outcome: "found"; readonly disposition: FactoryDeliveryDisposition }
  | { readonly outcome: "absent" | "conflict" };

/**
 * The first receipt of one target (instance, factory and exact target reservation) that later
 * receipts of the target stay behind. An observation only: a `candidate` permits no claim or send.
 */
export interface FactoryDeliveryHead {
  readonly receiptId: string;
  readonly sequence: number;
  readonly state:
    | "candidate"
    | "unsupported"
    | "claimed"
    | "inherited"
    | "refused"
    | "out-of-order";
  readonly refusal: FactoryDeliveryRefusal | null;
}

/** `clear`: nothing unresolved. `exhausted`: the receipts exceed the limits and nothing is read. */
export type FactoryDeliveryHeadsResult =
  | { readonly outcome: "observed"; readonly heads: ReadonlyArray<FactoryDeliveryHead> }
  | { readonly outcome: "clear" | "exhausted" }
  | { readonly outcome: "held"; readonly holdGeneration: number }
  | { readonly outcome: "stale"; readonly reason: "owner" };

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const ReceiptLimits = Schema.Struct({ maxReceipts: Count, maxBytes: Count });
export type FactoryReceiptLimits = typeof ReceiptLimits.Type;
const decodeLimits = Schema.decodeUnknownSync(ReceiptLimits);

// Every text column of a receipt and its outcome in UTF-8 bytes; `length` counts characters.
const RECEIPT_SIZES = `SELECT r.receipt_id, r.sequence,
    octet_length(r.receipt_id) + octet_length(r.environment_id) + octet_length(r.source_namespace)
    + octet_length(r.request_id) + octet_length(r.instance_id) + octet_length(r.fingerprint)
    + octet_length(r.envelope_json) + octet_length(r.body) + ifnull(octet_length(d.outcome_json), 0)
    + ifnull(octet_length(c.cancel_id) + octet_length(c.authority_json), 0) AS bytes
  FROM factory_intake_receipt r LEFT JOIN factory_intake_delivery d USING (receipt_id)
    LEFT JOIN factory_intake_cancellation c USING (receipt_id)
  WHERE r.instance_id = ? ORDER BY r.sequence LIMIT ?`;

// The pinned writer refuses these before any storage use, so no claim of them can be admitted.
const unsupported = (receipt: FactoryIntakeReceipt) =>
  receipt.delivery !== "followUp" || receipt.attachments.length > 0;

/**
 * Whether later receipts of the target may pass a settled one. A null-ID `invalid-target` on a
 * well-formed `main`, and every other refusal, may cover an admission or a transient condition.
 */
const passable = (receipt: FactoryIntakeReceipt, outcome: ReturnType<typeof outcomeOf>) => {
  if (outcome.kind === "acknowledged") return true;
  if (outcome.deliveryId !== null) return outcome.reason === "unsupported" && unsupported(receipt);
  return (
    outcome.reason === "invalid-receipt" ||
    outcome.reason === "wrong-instance" ||
    (outcome.reason === "invalid-target" && parseTarget(receipt.targetReservation)?.role !== "main")
  );
};

/**
 * One receipt against the catalog's delivery facts, from T3's side: `fresh`, `acknowledged` and
 * `cancelled` are only counted. Observations, never authority to claim, send, retry, release or repair.
 */
export type FactoryDeliveryCustody =
  | "fresh"
  | "unreserved"
  | "uncertain"
  | "recoverable"
  | "pending-acknowledgement"
  | "acknowledged"
  | "refused"
  | "refused-unsupported"
  | "refused-uncertain"
  | "refused-admitted"
  | "cancelled";

export interface FactoryCustodyItem {
  readonly receiptId: string;
  readonly sequence: number;
  readonly custody: FactoryDeliveryCustody;
  readonly refusal: FactoryDeliveryRefusal | null;
}

/** `receiptId` is null for a fact at a position where this instance has no receipt. */
export interface FactoryCustodyContradiction {
  readonly receiptId: string | null;
  readonly sequence: number;
  readonly reason:
    | "early-claim"
    | "early-settlement"
    | "foreign-delivery"
    | "missing-claim"
    | "missing-delivery"
    | "inconsistent-catalog"
    | "incomplete-acknowledgement"
    | "delivery-mismatch"
    | "refused-delivery"
    | "refused-accepted"
    | "unsupported-admitted";
}

export type FactoryDeliveryCustodyResult =
  | {
      readonly outcome: "consistent";
      readonly counts: Readonly<Record<FactoryDeliveryCustody, number>>;
      readonly items: ReadonlyArray<FactoryCustodyItem>;
    }
  | {
      readonly outcome: "contradicted";
      readonly contradictions: ReadonlyArray<FactoryCustodyContradiction>;
    }
  | { readonly outcome: "exhausted" }
  | { readonly outcome: "stale"; readonly reason: "owner" };

/**
 * `ready`: this call's comparison was consistent and is now the owner's record for `storageId`;
 * `counts` and `items` are that comparison. `replayed`: the owner's earlier record for this exact
 * store, read back without comparing anything now. `wrong-store`: the owner's record names another
 * store, which stays. None of them permits a native start, a refused item or a retry.
 */
export type FactoryReadinessResult =
  | {
      readonly outcome: "ready";
      readonly counts: Readonly<Record<FactoryDeliveryCustody, number>>;
      readonly items: ReadonlyArray<FactoryCustodyItem>;
    }
  | { readonly outcome: "replayed" | "wrong-store" }
  | Exclude<FactoryDeliveryCustodyResult, { readonly outcome: "consistent" }>;

/**
 * `facts` is the caller's unknown copy of every fact from one successful `compareForCustody` of the
 * catalog that routes `instanceId` to `storageId`. The caller vouches for that comparison, a fresh
 * lease and quiescent stores; none of it is provable here.
 */
export interface FactoryCustodyRequest {
  readonly instanceId: string;
  readonly storageId: string;
  readonly owner: FactoryOwnerProof;
  readonly limits: FactoryReceiptLimits;
  readonly facts: unknown;
}

const noCustody = (): Record<FactoryDeliveryCustody, number> => ({
  fresh: 0,
  unreserved: 0,
  uncertain: 0,
  recoverable: 0,
  "pending-acknowledgement": 0,
  acknowledged: 0,
  refused: 0,
  "refused-unsupported": 0,
  "refused-uncertain": 0,
  "refused-admitted": 0,
  cancelled: 0,
});
const decodeFact = Schema.decodeUnknownSync(DeliveryFact, { onExcessProperty: "error" });
const isPlain = (value: unknown) =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** Every fact exactly as a successful comparison detaches it, in strict sequence, or a throw. */
const factsOf = (input: ReadonlyArray<unknown>) => {
  const facts: Array<FactoryCatalogDeliveryFact> = [];
  const seen = new Set<string>();
  for (const value of input) {
    if (!isPlain(value) || !isPlain(Object.getOwnPropertyDescriptor(value, "delivery")?.value))
      throw new Error("Not a plain Factory delivery fact");
    const fact = decodeFact(value);
    const { delivery } = fact;
    requireSqlText(fact.environmentId, fact.sourceNamespace, fact.requestId);
    requireIdentity(
      fact.receiptId,
      fact.deliveryId,
      delivery.factoryId,
      delivery.revisionId,
      delivery.projectId,
      delivery.workspaceRef,
      delivery.reservationId,
      delivery.conversationId,
      delivery.storageId,
      delivery.nativeRequestId,
    );
    const native = [delivery.nativeConversationId, delivery.nativeSubmissionId];
    // A request ID is unique only within its environment and source namespace.
    const keys = [
      `receipt:${fact.receiptId}`,
      `delivery:${fact.deliveryId}`,
      `native:${delivery.nativeRequestId}`,
      `source:${JSON.stringify([fact.environmentId, fact.sourceNamespace, fact.requestId])}`,
    ];
    if (
      fact.sequence <= (facts.at(-1)?.sequence ?? 0) ||
      (fact.state === "reserved"
        ? native.some((id) => id !== null)
        : !fact.admitted || native.some((id) => id === null)) ||
      keys.some((key) => seen.has(key))
    )
      throw new Error("Inconsistent Factory delivery facts");
    for (const key of keys) seen.add(key);
    facts.push(fact);
  }
  return facts;
};

/** The fact names this receipt's delivery in the exact routed storage, with both digests. */
const identifies = (
  receipt: FactoryIntakeReceipt,
  fact: FactoryCatalogDeliveryFact,
  storageId: string,
) => {
  const target = parseTarget(receipt.targetReservation);
  const { delivery, deliveryId } = fact;
  return (
    target !== null &&
    fact.receiptId === receipt.receiptId &&
    fact.environmentId === receipt.environmentId &&
    fact.sourceNamespace === receipt.sourceNamespace &&
    fact.requestId === receipt.requestId &&
    delivery.factoryId === receipt.factoryId &&
    delivery.revisionId === receipt.revisionId &&
    delivery.role === target.role &&
    delivery.reservationId === target.reservationId &&
    delivery.storageId === storageId &&
    delivery.nativeRequestId === nativeRequestKeyOf(deliveryId) &&
    fact.reservationDigest === reservationDigestOf(receipt) &&
    fact.nativeDigest ===
      nativeDigestOf({ ...receipt, ...target, conversationId: delivery.conversationId, deliveryId })
  );
};

/** Individually matching receipts must describe one possible catalog in this storage. */
const catalogBindings = () => {
  const revisions = new Map<string, string>();
  const destinations = new Map<string, string>();
  const conversations = new Map<string, string>();
  const targets = new Map<string, string>();
  const nativeIds = new Map<string, number>();
  const byNativeId = new Map<number, string>();
  const submissions = new Set<string>();
  const bind = <K, V>(map: Map<K, V>, key: K, value: V) => {
    if (map.has(key)) return map.get(key) === value;
    map.set(key, value);
    return true;
  };

  return (receipt: FactoryIntakeReceipt, delivery: FactoryCatalogDeliveryFact["delivery"]) => {
    const { factoryId, revisionId, conversationId, nativeConversationId, nativeSubmissionId } =
      delivery;
    const target = JSON.stringify([factoryId, receipt.targetReservation]);
    const destination = JSON.stringify([delivery.projectId, delivery.workspaceRef]);
    // Only the scheduled opener can reserve an unbound side. No other delivery can join until it binds.
    if (
      delivery.role === "side" &&
      !nativeIds.has(conversationId) &&
      (receipt.actor.kind !== "schedule" || conversations.has(target))
    )
      return false;
    if (
      !bind(revisions, revisionId, factoryId) ||
      !bind(destinations, factoryId, destination) ||
      !bind(conversations, target, conversationId) ||
      !bind(targets, conversationId, target)
    )
      return false;
    if (nativeConversationId === null) return true;
    const submission = `${nativeConversationId}:${nativeSubmissionId}`;
    if (submissions.has(submission)) return false;
    submissions.add(submission);
    return (
      bind(nativeIds, conversationId, nativeConversationId) &&
      bind(byNativeId, nativeConversationId, conversationId)
    );
  };
};

/** All fourteen saved fields of T3's acknowledged delivery, native IDs included. */
const sameDelivery = (saved: typeof Delivery.Type, fact: FactoryCatalogDeliveryFact) => {
  const { deliveryId, receiptId, sequence, delivery } = fact;
  const expected: Record<string, unknown> = { deliveryId, receiptId, sequence, ...delivery };
  const entries = Object.entries(saved);
  return (
    entries.length === Object.keys(expected).length &&
    entries.every(([key, value]) => expected[key] === value)
  );
};

const terminalOf = (receipt: FactoryIntakeReceipt, reply: FactoryDeliveryReply) => {
  if (reply.receiptId !== receipt.receiptId) throw new Error("Unrelated Factory reply");
  if (reply.operation === "lookupReceipt") return null;
  const { result } = reply;
  switch (result.outcome) {
    case "deferred":
      return null;
    case "accepted":
    case "replayed":
      return { kind: "acknowledged", delivery: result.delivery };
    case "conflict":
      return { kind: "refused", reason: "conflict", deliveryId: result.deliveryId };
    case "refused":
      return { kind: "refused", reason: result.reason, deliveryId: result.deliveryId ?? null };
  }
};

export interface FactoryInstanceControl {
  readonly instanceId: string;
  readonly storeIncarnation: string;
  readonly generation: number;
  readonly releasedGeneration: number;
  readonly holdGeneration: number | null;
  readonly owner: FactoryOwnerProof | null;
  readonly stops: ReadonlyArray<FactoryStop>;
  readonly releases: ReadonlyArray<FactoryRelease>;
  readonly receipts: ReadonlyArray<FactoryIntakeReceipt>;
}

const resolutionOf = (row: Row, generation: number): FactoryResolution => ({
  instanceId: String(row.instance_id),
  stopId: String(row.stop_id),
  generation,
  ownerOrdinal: Number(row.owner_ordinal),
  evidence: decodeEvidence(JSON.parse(String(row.evidence_json))),
  sequence: Number(row.sequence),
});

/** Opens one connection to the private v2 intake/control file; the caller owns its directory. */
export const open = Effect.fn("FactoryIntakeStore.open")(function* (dbPath: string) {
  const path = NodePath.resolve(dbPath);
  // A closed file that is not v2 is refused from its own bytes, so the refusal leaves no sidecar.
  yield* Effect.try({
    try: () => {
      if (closedVersion(path) === 1)
        throw new FactoryIntakeFileRefusal({ reason: "upgrade-required" });
    },
    catch: (cause) =>
      isFileRefusal(cause) ? cause : new FactoryIntakeStoreError({ operation: "open", cause }),
  });
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new NodeSqlite.DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 }),
      catch: (cause) => new FactoryIntakeStoreError({ operation: "open", cause }),
    }),
    (handle) => Effect.sync(() => handle.close()),
  );
  const run = <A>(body: () => A, begin: string) => {
    db.exec(begin);
    try {
      const result = body();
      db.exec("COMMIT");
      return result;
    } catch (cause) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw cause;
    }
  };
  // Nothing below this check runs, not even WAL, unless the file is a fresh or exact v2 file.
  const file: OpenedFile = yield* Effect.try({
    try: () =>
      run(() => {
        const version = fileVersion(db);
        if (version !== "empty" && version !== CONTROL_VERSION)
          throw new FactoryIntakeFileRefusal({ reason: "upgrade-required" });
        const storeIncarnation =
          version === "empty"
            ? createV2(db)
            : String(
                db.prepare("SELECT store_incarnation FROM factory_intake_meta").get()
                  ?.store_incarnation,
              );
        return { identity: fileIdentity(path), storeIncarnation };
      }, "BEGIN IMMEDIATE"),
    catch: (cause) =>
      isFileRefusal(cause)
        ? cause
        : isNotDatabase(cause)
          ? new FactoryIntakeFileRefusal({ reason: "foreign" })
          : new FactoryIntakeStoreError({ operation: "open", cause }),
  });
  const { storeIncarnation } = file;

  // Every operation first proves, under its own lock, that this is still the file it opened.
  const guarded = <A>(body: () => A, begin = "BEGIN IMMEDIATE") =>
    run(() => {
      requireOpenedFile(db, path, file);
      return body();
    }, begin);
  const transaction = <A>(operation: string, body: () => A, begin = "BEGIN IMMEDIATE") =>
    Effect.try({
      try: () => guarded(body, begin),
      // A refusal here keeps the operation's error type; the typed reason is its cause.
      catch: (cause) => new FactoryIntakeStoreError({ operation, cause }),
    });
  yield* Effect.try({
    try: () => db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;"),
    catch: (cause) => new FactoryIntakeStoreError({ operation: "open", cause }),
  });

  const proof = claimProof(db, storeIncarnation);
  const { controlOf, provenRelease, deliveryRow, dispositionOf, claimOf } = proof;
  const { verifiedReceiptOf, cancelledOf } = proof;
  const claimed = (
    outcome: "claimed" | "replayed",
    receipt: FactoryIntakeReceipt,
    control: Control,
    row: Row,
  ): FactoryClaimResult => ({ outcome, ...claimOf(receipt, control, row) });

  const ownerOf = (instanceId: string, control: Control): FactoryOwnerProof | null =>
    control.ownerEpoch === null
      ? null
      : { storeIncarnation, instanceId, epoch: control.ownerEpoch, ordinal: control.ownerOrdinal };

  /** The complete proof: store, instance, epoch and ordinal of the adopted owner, never one alone. */
  const isOwner = (owner: FactoryOwnerProof, instanceId: string, control: Control) =>
    owner.storeIncarnation === storeIncarnation &&
    owner.instanceId === instanceId &&
    owner.epoch === control.ownerEpoch &&
    owner.ordinal === control.ownerOrdinal;

  const releaseForStop = (instanceId: string, stopId: string) =>
    db
      .prepare("SELECT * FROM factory_intake_release WHERE instance_id = ? AND stop_id = ?")
      .get(instanceId, stopId);

  const stopOf = (row: Row, control: Control): FactoryStop => {
    const instanceId = String(row.instance_id);
    const stopId = String(row.stop_id);
    const released = releaseForStop(instanceId, stopId);
    if (released !== undefined) provenRelease(control, released);
    const resolved = control.resolved && row.generation === control.generation;
    return {
      instanceId,
      stopId,
      generation: Number(row.generation),
      sequence: Number(row.sequence),
      actor: actorOf({ kind: row.actor_kind, id: row.actor_id }),
      status: released !== undefined ? "released" : resolved ? "resolved" : "pending",
    };
  };

  const stopRow = (instanceId: string, stopId: string) =>
    db
      .prepare("SELECT * FROM factory_intake_stop WHERE instance_id = ? AND stop_id = ?")
      .get(instanceId, stopId);

  const nextSequence = (instanceId: string) => {
    db.prepare(
      "INSERT INTO factory_intake_instance VALUES (?, 0, 0, 0, 0, NULL) ON CONFLICT DO NOTHING",
    ).run(instanceId);
    return Number(
      db
        .prepare(
          "UPDATE factory_intake_instance SET last_sequence = last_sequence + 1 WHERE instance_id = ? RETURNING last_sequence",
        )
        .get(instanceId)?.last_sequence,
    );
  };

  const prior = (input: FactoryIntakeEnvelope) => {
    const envelope = decodeEnvelope(input);
    requireSqlText(
      envelope.environmentId,
      envelope.sourceNamespace,
      envelope.requestId,
      envelope.instanceId,
      envelope.factoryId,
      envelope.revisionId,
      envelope.targetReservation,
      envelope.body,
      envelope.actor.id,
      ...envelope.attachments.flatMap((ref) => [ref.stagedId, ref.sha256]),
    );
    const fingerprint = fingerprintOf(envelope);
    const existing = db
      .prepare(
        "SELECT * FROM factory_intake_receipt WHERE environment_id = ? AND source_namespace = ? AND request_id = ?",
      )
      .get(envelope.environmentId, envelope.sourceNamespace, envelope.requestId) as Row | undefined;
    const result: FactoryAcceptResult | null =
      existing === undefined
        ? null
        : existing.fingerprint === fingerprint
          ? { outcome: "replayed", receipt: receiptOf(existing) }
          : { outcome: "conflict", receiptId: String(existing.receipt_id) };
    return { envelope, fingerprint, result, existing };
  };

  // A stored receipt is authority only while its own envelope still proves its key and fingerprint.
  const envelopeOf = (row: Row) => {
    const envelope = decodeEnvelope({
      ...(JSON.parse(String(row.envelope_json)) as object),
      body: row.body,
    });
    if (
      fingerprintOf(envelope) !== row.fingerprint ||
      envelope.environmentId !== row.environment_id ||
      envelope.sourceNamespace !== row.source_namespace ||
      envelope.requestId !== row.request_id ||
      envelope.instanceId !== row.instance_id
    )
      throw new Error("A Factory receipt no longer matches its fingerprint");
    return envelope;
  };

  /** The saved receipt `input` names, equal in key, bytes, fingerprint, sequence and hold stamp. */
  const savedReceipt = (input: FactoryIntakeReceipt) => {
    const { result, existing } = prior(input);
    if (
      result?.outcome !== "replayed" ||
      existing === undefined ||
      result.receipt.receiptId !== input.receiptId ||
      result.receipt.sequence !== input.sequence ||
      result.receipt.fingerprint !== input.fingerprint ||
      result.receipt.releaseEligible !== input.releaseEligible ||
      result.receipt.heldByGeneration !== input.heldByGeneration
    )
      throw new Error("Not a saved Factory receipt");
    envelopeOf(existing);
    return result.receipt;
  };

  const readinessOf = (instanceId: string, ordinal: number) =>
    storedReadinessOf(db, instanceId, ordinal);

  /** The exact saved receipt, its proven control and claim, and whether `proof` is its owner now. */
  const custody = (input: FactoryIntakeReceipt, proof: FactoryOwnerProof) => {
    const owner = decodeOwner(proof);
    requireIdentity(owner.storeIncarnation, owner.instanceId, owner.epoch);
    const receipt = savedReceipt(input);
    const control = controlOf(receipt.instanceId);
    return {
      receipt,
      owner,
      control,
      row: deliveryRow(receipt.receiptId),
      current: isOwner(owner, receipt.instanceId, control),
    };
  };

  const insertReceipt = (
    envelope: FactoryIntakeEnvelope,
    fingerprint: string,
    held: number | null,
  ) => {
    const sequence = nextSequence(envelope.instanceId);
    const { body, ...rest } = envelope;
    const row = db
      .prepare(
        `INSERT INTO factory_intake_receipt (receipt_id, environment_id, source_namespace, request_id, instance_id,
           sequence, fingerprint, envelope_json, body, release_eligible, held_by_generation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        NodeCrypto.randomUUID(),
        envelope.environmentId,
        envelope.sourceNamespace,
        envelope.requestId,
        envelope.instanceId,
        sequence,
        fingerprint,
        JSON.stringify(rest),
        body,
        envelope.actor.kind === "person" ? 1 : 0,
        held,
      ) as Row;
    db.prepare(
      "INSERT INTO factory_intake_envelope (receipt_id, delivery_state) VALUES (?, 'saved')",
    ).run(String(row.receipt_id));
    return receiptOf(row);
  };

  const accept = (input: FactoryIntakeEnvelope) =>
    transaction("accept", (): FactoryAcceptResult => {
      const { envelope, fingerprint, result } = prior(input);
      if (result !== null) return result;
      requireIdentity(envelope.instanceId);
      const held = holdOf(controlOf(envelope.instanceId));
      return { outcome: "saved", receipt: insertReceipt(envelope, fingerprint, held) };
    });

  /** Commits the hold at once; a repeated Stop ID returns its original generation and actor. */
  const stop = (instanceId: string, stopId: string, input: FactoryActor) =>
    transaction("stop", () => {
      const actor = actorOf(input);
      requireIdentity(instanceId, stopId);
      const control = controlOf(instanceId);
      const existing = stopRow(instanceId, stopId);
      if (existing !== undefined)
        return { outcome: "replayed" as const, stop: stopOf(existing, control) };
      const sequence = nextSequence(instanceId);
      const generation = control.generation + 1;
      db.prepare(
        "UPDATE factory_intake_instance SET last_generation = ? WHERE instance_id = ?",
      ).run(generation, instanceId);
      const row = db
        .prepare("INSERT INTO factory_intake_stop VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
        .get(instanceId, stopId, generation, sequence, actor.kind, actor.id) as Row;
      return {
        outcome: "recorded" as const,
        stop: stopOf(row, { ...control, generation, resolved: false }),
      };
    });

  /**
   * Admits a new native owner by compare-and-set on the ordinal the caller observed. Each epoch
   * is adopted once; a replaced epoch is retired for good.
   */
  const adoptOwner = (instanceId: string, input: typeof Adoption.Type) =>
    transaction("adoptOwner", (): FactoryAdoptResult => {
      const { epoch, expectedOrdinal } = decodeAdoption(input);
      requireIdentity(instanceId, epoch);
      const control = controlOf(instanceId);
      const current = ownerOf(instanceId, control);
      const known = db
        .prepare("SELECT ordinal FROM factory_intake_owner WHERE instance_id = ? AND epoch = ?")
        .get(instanceId, epoch);
      if (known !== undefined) {
        if (known.ordinal !== control.ownerOrdinal) return { outcome: "retired" };
        return current !== null && expectedOrdinal === control.ownerOrdinal - 1
          ? { outcome: "replayed", owner: current }
          : { outcome: "stale", owner: current };
      }
      if (expectedOrdinal !== control.ownerOrdinal) return { outcome: "stale", owner: current };
      const sequence = nextSequence(instanceId);
      const ordinal = control.ownerOrdinal + 1;
      db.prepare("INSERT INTO factory_intake_owner VALUES (?, ?, ?, ?)").run(
        instanceId,
        ordinal,
        epoch,
        sequence,
      );
      db.prepare(
        "UPDATE factory_intake_instance SET owner_ordinal = ?, owner_epoch = ? WHERE instance_id = ?",
      ).run(ordinal, epoch, instanceId);
      return { outcome: "adopted", owner: { storeIncarnation, instanceId, epoch, ordinal } };
    });

  /**
   * Records that the latest held Stop has settled, on evidence from the exact current owner. A
   * retired or forged owner learns nothing; an earlier resolution is never answered as current.
   * `report` is the owner's complete observation of every store's interrupted runs, checked and
   * committed with the resolution; the same Stop, owner, evidence and membership replays.
   */
  const resolveStop = (
    instanceId: string,
    input: FactoryStopEvidence,
    report: FactoryInterruptedReport,
  ) =>
    transaction("resolveStop", (): FactoryResolveResult => {
      const evidence = canonicalEvidence(input);
      const { owner } = evidence;
      requireIdentity(instanceId);
      const control = controlOf(instanceId);
      if (!isOwner(owner, instanceId, control)) return { outcome: "stale", reason: "owner" };
      const stopped = stopRow(instanceId, evidence.stopId);
      if (stopped === undefined || stopped.generation !== evidence.generation)
        return { outcome: "stale", reason: "generation" };
      if (holdOf(control) === null) return { outcome: "stale", reason: "not-held" };
      if (evidence.generation !== control.generation)
        return { outcome: "stale", reason: "generation" };
      const groups = interruptedReportOf(report);
      if (!Array.isArray(groups)) return groups as FactoryInterruptedRefusal;
      const evidenceJson = JSON.stringify(evidence);
      const recorded = db
        .prepare(
          "SELECT * FROM factory_intake_resolution WHERE instance_id = ? AND stop_id = ? AND owner_ordinal = ?",
        )
        .get(instanceId, evidence.stopId, owner.ordinal);
      if (recorded !== undefined && recorded.evidence_json !== evidenceJson)
        return { outcome: "conflict" };
      const checked = checkInterruptedReport({
        db,
        path,
        file,
        instanceId,
        owner,
        control,
        groups,
        replay: recorded !== undefined,
      });
      if (checked.outcome !== "checked") return checked;
      const { plan } = checked;
      if (recorded !== undefined)
        return recorded.runs_digest === plan.digest
          ? { outcome: "replayed", resolution: resolutionOf(recorded, evidence.generation) }
          : { outcome: "conflict" };
      const sequence = nextSequence(instanceId);
      const row = db
        .prepare("INSERT INTO factory_intake_resolution VALUES (?, ?, ?, ?, ?, ?) RETURNING *")
        .get(
          instanceId,
          evidence.stopId,
          owner.ordinal,
          evidenceJson,
          plan.digest,
          sequence,
        ) as Row;
      insertInterruptedRuns(db, instanceId, sequence, plan);
      return { outcome: "resolved", resolution: resolutionOf(row, evidence.generation) };
    });

  /**
   * Records the exact current owner's complete observation of interrupted runs while no Stop holds
   * the instance, under the owner's own ID for it. A stale owner, then a held instance, answers
   * before the report is read. The same ID replays only its verified membership; the report is
   * checked against the current history first, so a store known since then refuses the replay.
   */
  const recordInterrupted = (
    instanceId: string,
    input: FactoryOwnerProof,
    observationId: string,
    report: FactoryInterruptedReport,
  ) =>
    transaction("recordInterrupted", (): FactoryObserveResult => {
      const owner = decodeOwner(input);
      requireIdentity(instanceId, owner.storeIncarnation, owner.instanceId, owner.epoch);
      if (!isObservationId(observationId)) throw new Error("Invalid Factory observation ID");
      const control = controlOf(instanceId);
      if (!isOwner(owner, instanceId, control)) return { outcome: "stale", reason: "owner" };
      const hold = holdOf(control);
      if (hold !== null) return { outcome: "held", holdGeneration: hold };
      const groups = interruptedReportOf(report);
      if (!Array.isArray(groups)) return groups as FactoryInterruptedRefusal;
      const recorded = db
        .prepare(
          "SELECT * FROM factory_intake_observation WHERE instance_id = ? AND owner_ordinal = ? AND observation_id = ?",
        )
        .get(instanceId, owner.ordinal, observationId);
      const checked = checkInterruptedReport({
        db,
        path,
        file,
        instanceId,
        owner,
        control,
        groups,
        replay: recorded !== undefined,
      });
      if (checked.outcome !== "checked") return checked;
      const { plan } = checked;
      const observation = (sequence: number) => ({
        outcome: recorded === undefined ? ("recorded" as const) : ("replayed" as const),
        observation: { instanceId, ownerOrdinal: owner.ordinal, observationId, sequence },
      });
      if (recorded !== undefined)
        return recorded.runs_digest === plan.digest
          ? observation(Number(recorded.sequence))
          : { outcome: "conflict" };
      const sequence = nextSequence(instanceId);
      db.prepare("INSERT INTO factory_intake_observation VALUES (?, ?, ?, ?, ?)").run(
        instanceId,
        owner.ordinal,
        observationId,
        plan.digest,
        sequence,
      );
      insertInterruptedRuns(db, instanceId, sequence, plan);
      return observation(sequence);
    });

  /** The recorded interrupted runs, rebuilt and checked from T3's rows alone; no native read. */
  const interruptedRuns = (instanceId: string) =>
    transaction(
      "interruptedRuns",
      (): FactoryInterruptedRecord => {
        requireIdentity(instanceId);
        controlOf(instanceId);
        const history = interruptedHistory(db, storeIncarnation, instanceId);
        if (history === "limit") return { outcome: "limit" };
        return {
          outcome: "recorded",
          stores: [...history.stores.keys()].toSorted((left, right) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
          identities: history.identities,
        };
      },
      "BEGIN",
    );

  /**
   * A verified person's Resume of the exact latest Stop, once the current owner resolved it.
   * It releases queued work only; it authorizes no native operation by itself. Only the identical
   * request reads the original release back.
   */
  const resume = (input: FactoryResumeRequest) =>
    transaction("resume", (): FactoryResumeResult => {
      const request = decodeResume(input);
      const { instanceId, stopId, generation, releaseId } = request;
      requireIdentity(instanceId, stopId, releaseId);
      const authorityJson = JSON.stringify(authorityOf(request.authority));
      const control = controlOf(instanceId);
      const byId = db
        .prepare("SELECT * FROM factory_intake_release WHERE instance_id = ? AND release_id = ?")
        .get(instanceId, releaseId);
      if (byId !== undefined) {
        const release = provenRelease(control, byId);
        return release.stopId === stopId &&
          release.generation === generation &&
          byId.authority_json === authorityJson
          ? { outcome: "replayed", release }
          : { outcome: "conflict" };
      }
      const byStop = releaseForStop(instanceId, stopId);
      if (byStop !== undefined && provenRelease(control, byStop).generation === generation)
        return { outcome: "replayed", release: null };
      if (holdOf(control) === null) return { outcome: "stale", reason: "not-held" };
      const stopped = stopRow(instanceId, stopId);
      if (stopped?.generation !== generation || generation !== control.generation)
        return { outcome: "stale", reason: "generation" };
      if (!control.resolved) return { outcome: "blocked", reason: "stop-pending" };
      const sequence = nextSequence(instanceId);
      const row = db
        .prepare("INSERT INTO factory_intake_release VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
        .get(
          instanceId,
          releaseId,
          stopId,
          generation,
          control.ownerOrdinal,
          releaseKeyOf(storeIncarnation, instanceId, stopId, generation),
          authorityJson,
          sequence,
        ) as Row;
      db.prepare(
        "UPDATE factory_intake_instance SET released_generation = ? WHERE instance_id = ?",
      ).run(generation, instanceId);
      return { outcome: "released", release: releaseOf(row) };
    });

  const decisionOf = (row: Row): FactoryInterruptionDecision => {
    const { instance_id: instanceId, decision_id: decisionId, receipt_id: receiptId } = row;
    const choice = row.choice === "repeat" || row.choice === "leave" ? row.choice : null;
    const repeatReceiptId = row.repeat_receipt_id;
    const authority = authorityOf(JSON.parse(String(row.authority_json)));
    if (
      !isText(instanceId) ||
      !isText(decisionId) ||
      !isText(receiptId) ||
      choice === null ||
      JSON.stringify(authority) !== row.authority_json ||
      (choice === "repeat") !== isText(repeatReceiptId) ||
      (choice === "leave" && repeatReceiptId !== null)
    )
      throw new Error("Inconsistent Factory interruption decision");
    return {
      instanceId,
      decisionId,
      receiptId,
      choice,
      authority,
      repeatReceiptId: isText(repeatReceiptId) ? repeatReceiptId : null,
    };
  };

  /** The proven saved receipt a `repeat` decision created in its own instance. */
  const repeatedOf = (decision: FactoryInterruptionDecision) => {
    const verified = verifiedReceiptOf(String(decision.repeatReceiptId));
    if (verified?.receipt.instance_id !== decision.instanceId)
      throw new Error("Inconsistent Factory interruption decision");
    return receiptOf(verified.receipt);
  };

  /**
   * A verified person's Repeat or Leave of one recorded interrupted receipt, once per receipt.
   * Leave creates nothing. Repeat saves one new receipt of that person with the original content,
   * which then passes the ordinary hold, claim order, storage and grant checks like any other.
   */
  const decideInterrupted = (input: FactoryInterruptionDecisionRequest) =>
    transaction("decideInterrupted", (): FactoryInterruptionDecisionResult => {
      const request = decodeDecision(input);
      const { instanceId, decisionId, receiptId, choice } = request;
      requireIdentity(instanceId, decisionId, receiptId);
      const authority = authorityOf(request.authority);
      const authorityJson = JSON.stringify(authority);
      const control = controlOf(instanceId);
      const byId = db
        .prepare(
          "SELECT * FROM factory_intake_interruption_decision WHERE instance_id = ? AND decision_id = ?",
        )
        .get(instanceId, decisionId);
      if (byId !== undefined) {
        const decision = decisionOf(byId);
        if (
          decision.receiptId !== receiptId ||
          decision.choice !== choice ||
          byId.authority_json !== authorityJson
        )
          return { outcome: "conflict" };
        const receipt = decision.choice === "repeat" ? repeatedOf(decision) : null;
        return { outcome: "replayed", decision, receipt };
      }
      const owned = db
        .prepare(
          `SELECT r.instance_id, run.core_json FROM factory_intake_run_receipt r
             JOIN factory_intake_run run USING (instance_id, storage_id, conversation_id, task_id, first_entry)
           WHERE r.receipt_id = ?`,
        )
        .get(receiptId);
      if (owned?.instance_id !== instanceId) return { outcome: "unknown" };
      const core = typeof owned.core_json === "string" ? decodeCore(owned.core_json) : null;
      if (core === null) throw new Error("Inconsistent Factory interrupted run");
      const decided = db
        .prepare("SELECT 1 FROM factory_intake_interruption_decision WHERE receipt_id = ?")
        .get(receiptId);
      if (decided !== undefined) return { outcome: "conflict" };
      const decide = (receipt: FactoryIntakeReceipt | null) => {
        const row = db
          .prepare(
            "INSERT INTO factory_intake_interruption_decision VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
          )
          .get(
            receiptId,
            instanceId,
            decisionId,
            choice,
            authorityJson,
            receipt?.receiptId ?? null,
          ) as Row;
        return { outcome: "decided", decision: decisionOf(row), receipt } as const;
      };
      if (choice === "leave") return decide(null);
      // A summary of the run already carries its inputs into every later request.
      if (core.unsafeContext === true) return { outcome: "refused", reason: "unsafe-context" };
      const original = verifiedReceiptOf(receiptId);
      if (original?.receipt.instance_id !== instanceId)
        throw new Error("Inconsistent Factory interrupted receipt");
      const key = ["t3-factory-repeat-v1", storeIncarnation, instanceId, decisionId];
      const { envelope, fingerprint, existing } = prior({
        ...envelopeOf(original.receipt),
        sourceNamespace: "factory-repeat",
        requestId: `repeat:${NodeCrypto.createHash("sha256").update(JSON.stringify(key)).digest("hex")}`,
        actor: { kind: "person", id: authority.actorId },
      });
      if (existing !== undefined) return { outcome: "conflict" };
      return decide(insertReceipt(envelope, fingerprint, holdOf(control)));
    });

  /** Every recorded decision of the instance, in the order of the receipts they decided. */
  const interruptedDecisions = (instanceId: string) =>
    transaction(
      "interruptedDecisions",
      (): ReadonlyArray<FactoryInterruptionDecision> => {
        requireIdentity(instanceId);
        controlOf(instanceId);
        return db
          .prepare(
            `SELECT d.* FROM factory_intake_interruption_decision d
               JOIN factory_intake_receipt r ON r.receipt_id = d.receipt_id
             WHERE d.instance_id = ? ORDER BY r.sequence, d.receipt_id`,
          )
          .all(instanceId)
          .map((row) => {
            const decision = decisionOf(row);
            if (decision.choice === "repeat") repeatedOf(decision);
            return decision;
          });
      },
      "BEGIN",
    );

  // A stored cancellation, proven against its own receipt, which no claim reached.
  const cancelledIn = (row: Row) => {
    const verified = verifiedReceiptOf(String(row.receipt_id));
    const receipt = verified && receiptOf(verified.receipt);
    const cancellation = receipt && cancelledOf(receipt, deliveryRow(receipt.receiptId));
    if (cancellation === undefined) throw new Error("Inconsistent Factory cancellation");
    return cancellation;
  };

  /** A person cancels a saved receipt no claim reached, held or not; a claim that won is reported. */
  const cancelReceipt = (input: FactoryCancelReceiptRequest) =>
    transaction("cancelReceipt", (): FactoryCancelReceiptResult => {
      const { instanceId, cancelId, receiptId, authority } = decodeCancel(input);
      requireIdentity(instanceId, cancelId, receiptId);
      const authorityJson = JSON.stringify(authorityOf(authority));
      const byId = db
        .prepare(
          "SELECT * FROM factory_intake_cancellation WHERE instance_id = ? AND cancel_id = ?",
        )
        .get(instanceId, cancelId);
      if (byId !== undefined) {
        const cancellation = cancelledIn(byId);
        const same = cancellation.receiptId === receiptId && byId.authority_json === authorityJson;
        return same ? { outcome: "replayed", cancellation } : { outcome: "conflict" };
      }
      const verified = verifiedReceiptOf(receiptId);
      if (verified?.receipt.instance_id !== instanceId) return { outcome: "unknown" };
      const receipt = receiptOf(verified.receipt);
      const disposition = dispositionOf(receipt, verified.control, deliveryRow(receiptId));
      if (disposition.state === "cancelled") return { outcome: "conflict" };
      if (disposition.state !== "saved") return { outcome: "already-handed-over", disposition };
      const insert = db.prepare("INSERT INTO factory_intake_cancellation VALUES (?, ?, ?, ?)");
      insert.run(receiptId, instanceId, cancelId, authorityJson);
      return { outcome: "cancelled", cancellation: cancelledOf(receipt, undefined)! };
    });

  /** Every cancellation of the instance, in the order of the receipts they cancelled. */
  const cancellations = (instanceId: string) =>
    transaction(
      "cancellations",
      (): ReadonlyArray<FactoryReceiptCancellation> => {
        requireIdentity(instanceId);
        controlOf(instanceId);
        return db
          .prepare(
            `SELECT c.* FROM factory_intake_cancellation c JOIN factory_intake_receipt r USING (receipt_id)
             WHERE c.instance_id = ? ORDER BY r.sequence`,
          )
          .all(instanceId)
          .map(cancelledIn);
      },
      "BEGIN",
    );

  const inspect = (instanceId: string) =>
    transaction(
      "inspect",
      (): FactoryInstanceControl => {
        const control = controlOf(instanceId);
        return {
          instanceId,
          storeIncarnation,
          generation: control.generation,
          releasedGeneration: control.releasedGeneration,
          holdGeneration: holdOf(control),
          owner: ownerOf(instanceId, control),
          stops: db
            .prepare("SELECT * FROM factory_intake_stop WHERE instance_id = ? ORDER BY sequence")
            .all(instanceId)
            .map((row) => stopOf(row, control)),
          releases: db
            .prepare("SELECT * FROM factory_intake_release WHERE instance_id = ? ORDER BY sequence")
            .all(instanceId)
            .map((row) => provenRelease(control, row)),
          receipts: db
            .prepare("SELECT * FROM factory_intake_receipt WHERE instance_id = ? ORDER BY sequence")
            .all(instanceId)
            .map(receiptOf),
        };
      },
      "BEGIN",
    );

  /** Answers a retry from its committed receipt without ever admitting it. */
  const replay = (input: FactoryIntakeEnvelope) =>
    transaction("replay", () => prior(input).result, "BEGIN");

  /**
   * Every staged reference of every receipt. A receipt that is unreadable or no longer matches its
   * key and fingerprint fails the whole inventory, because a changed reference cannot be trusted.
   */
  const stagedReferences = () =>
    transaction(
      "stagedReferences",
      () => {
        const staged = new Set<string>();
        for (const row of db.prepare("SELECT * FROM factory_intake_receipt").all())
          for (const ref of envelopeOf(row).attachments) staged.add(ref.stagedId);
        return staged;
      },
      "BEGIN",
    );

  /**
   * The current owner freezes a released receipt once, only as the `candidate` or `unsupported`
   * head of its target in `deliveryHeads`; a repeat reads back a settled row or the head's claim.
   * No send, sequence or control row, never reopens a settlement; an unrecorded owner is `unready`
   * first. The scan blocks the thread, not the writer: only a fresh head takes it to recheck.
   */
  const claim = (
    input: FactoryIntakeReceipt,
    proof: FactoryOwnerProof,
    bounds: FactoryReceiptLimits,
    gate?: FactoryClaimGate,
  ) =>
    Effect.try({
      try: (): FactoryClaimResult => {
        const proven = guarded(() => {
          const limits = decodeLimits(bounds);
          const { receipt, owner, control, row, current } = custody(input, proof);
          if (!current) return { outcome: "stale", reason: "owner" } as const;
          const storageId = readinessOf(receipt.instanceId, control.ownerOrdinal);
          if (storageId === undefined) return { outcome: "unready" } as const;
          if (cancelledOf(receipt, row) !== undefined) return { outcome: "cancelled" } as const;
          if (row !== undefined && row.state !== "claimed")
            return claimed("replayed", receipt, control, row);
          const hold = holdOf(control);
          if (row === undefined && hold !== null)
            return { outcome: "held", holdGeneration: hold } as const;
          const receipts = receiptsWithin(receipt.instanceId, limits);
          if (receipts === null) return { outcome: "exhausted" } as const;
          const state = headsOf(receipts, control.ownerOrdinal).find(
            (head) => head.receiptId === receipt.receiptId,
          )?.state;
          if (row !== undefined)
            return state === "claimed" || state === "inherited"
              ? claimed("replayed", receipt, control, row)
              : ({ outcome: "blocked" } as const);
          if (state !== "candidate" && state !== "unsupported")
            return { outcome: "blocked" } as const;
          const { generation } = control;
          return { outcome: "fresh", receipt, owner, storageId, generation, state } as const;
        }, "BEGIN");
        if (proven.outcome !== "fresh") return proven;
        const { generation, owner } = proven;
        const gated =
          gate && proven.state === "candidate"
            ? evaluateClaimGate(gate, proven.receipt, generation, owner.epoch)
            : null;
        if (gated !== null) return gated;
        // Receipts only append and settlements are final, so the snapshot's head stays the head
        // while it has no row; only its owner, hold and row can have changed.
        return guarded(() => {
          const { receipt, control, row, current } = custody(proven.receipt, proven.owner);
          if (!current) return { outcome: "stale", reason: "owner" };
          if (readinessOf(receipt.instanceId, control.ownerOrdinal) !== proven.storageId)
            return { outcome: "unready" };
          if (row !== undefined) return claimed("replayed", receipt, control, row);
          if (cancelledOf(receipt, row) !== undefined) return { outcome: "cancelled" };
          const hold = holdOf(control);
          if (hold !== null) return { outcome: "held", holdGeneration: hold };
          if (gate !== undefined && control.generation !== proven.generation)
            return ineligible("generation-changed");
          const inserted = db
            .prepare(
              "INSERT INTO factory_intake_delivery VALUES (?, 'claimed', ?, NULL, NULL) RETURNING *",
            )
            .get(receipt.receiptId, control.ownerOrdinal) as Row;
          return claimed("claimed", receipt, control, inserted);
        });
      },
      catch: (cause) => new FactoryIntakeStoreError({ operation: "claim", cause }),
    });

  /**
   * Records the current owner's exact delivery or permanent refusal of a claimed receipt, once.
   * Waits and observations write nothing. A claim settles even under a later hold, because the
   * admission it reports already happened; that permits nothing else to start. An owner without a
   * recorded comparison settles and replays nothing.
   */
  const settle = (input: FactoryIntakeReceipt, proof: FactoryOwnerProof, reply: unknown) =>
    transaction("settle", (): FactorySettleResult => {
      const { receipt, control, row, current } = custody(input, proof);
      const terminal = terminalOf(receipt, decodeReply(reply));
      if (!current) return { outcome: "stale", reason: "owner" };
      if (readinessOf(receipt.instanceId, control.ownerOrdinal) === undefined)
        return { outcome: "unready" };
      if (row === undefined) return { outcome: "unclaimed" };
      const disposition = dispositionOf(receipt, control, row);
      if (terminal === null) return { outcome: "waiting", disposition };
      const outcome = outcomeOf(receipt, terminal);
      const outcomeJson = JSON.stringify(outcome);
      if (row.state !== "claimed")
        return { outcome: row.outcome_json === outcomeJson ? "replayed" : "conflict", disposition };
      const settled = db
        .prepare(
          "UPDATE factory_intake_delivery SET state = ?, outcome_owner_ordinal = ?, outcome_json = ? WHERE receipt_id = ? RETURNING *",
        )
        .get(outcome.kind, control.ownerOrdinal, outcomeJson, receipt.receiptId) as Row;
      return { outcome: "settled", disposition: dispositionOf(receipt, control, settled) };
    });

  /** A read-only answer for the exact original envelope; another body learns no receipt ID. */
  const lookup = (input: FactoryIntakeEnvelope) =>
    transaction(
      "lookup",
      (): FactoryLookupResult => {
        const control = controlOf(decodeEnvelope(input).instanceId);
        const { result, existing } = prior(input);
        if (result === null) return { outcome: "absent" };
        if (result.outcome === "conflict" || existing === undefined) return { outcome: "conflict" };
        envelopeOf(existing);
        const { receipt } = result;
        return {
          outcome: "found",
          disposition: dispositionOf(receipt, control, deliveryRow(receipt.receiptId)),
        };
      },
      "BEGIN",
    );

  /**
   * Each receipt of the instance in sequence with its proven claim and outcome, or `null` when they
   * exceed the limits. The sentinel row and every size are checked before any row is decoded.
   */
  const receiptsWithin = (instanceId: string, limits: FactoryReceiptLimits) => {
    const sized: Array<{ readonly receiptId: string; readonly sequence: number }> = [];
    let remaining = limits.maxBytes;
    const rows = db
      .prepare(RECEIPT_SIZES)
      .iterate(instanceId, BigInt(limits.maxReceipts) + BigInt(1));
    for (const { receipt_id: receiptId, sequence, bytes } of rows) {
      if (!isCount(sequence) || !isCount(bytes))
        throw new Error("Inconsistent Factory receipt size");
      if (sized.length === limits.maxReceipts || bytes > remaining) return null;
      remaining -= bytes;
      sized.push({ receiptId: String(receiptId), sequence });
    }
    return sized.map(({ receiptId, sequence }) => {
      const verified = verifiedReceiptOf(receiptId);
      if (verified?.receipt.instance_id !== instanceId || verified.receipt.sequence !== sequence)
        throw new Error("Inconsistent Factory receipt position");
      const receipt = receiptOf(verified.receipt);
      const row = deliveryRow(receiptId);
      const cancelled = cancelledOf(receipt, row) !== undefined;
      if (row === undefined) return { receipt, claim: undefined, cancelled };
      const { claimOwner } = claimOf(receipt, verified.control, row);
      if (row.outcome_json === null)
        return { receipt, claim: { claimOwner, outcome: null, settledBy: null } };
      const outcome = outcomeOf(receipt, JSON.parse(String(row.outcome_json)));
      // claimOf proved this ordinal adopted and no earlier than the claim's.
      return {
        receipt,
        claim: { claimOwner, outcome, settledBy: Number(row.outcome_owner_ordinal) },
      };
    });
  };

  /** The one classification of `deliveryHeads` and `claim`: each target's head, in sequence. */
  const headsOf = (
    receipts: NonNullable<ReturnType<typeof receiptsWithin>>,
    ownerOrdinal: number,
  ) => {
    const stateOf = ({
      receipt,
      claim,
    }: (typeof receipts)[number]): FactoryDeliveryHead["state"] => {
      if (claim === undefined) return unsupported(receipt) ? "unsupported" : "candidate";
      if (claim.outcome !== null) return "refused";
      return claim.claimOwner.ordinal === ownerOrdinal ? "claimed" : "inherited";
    };
    const heads: Array<FactoryDeliveryHead> = [];
    // Nested by factory, then target, so no two targets can share a key.
    const targets = new Map<string, Map<string, number>>();
    for (const entry of receipts) {
      const { receipt, claim, cancelled } = entry;
      const byTarget = targets.get(receipt.factoryId) ?? new Map<string, number>();
      targets.set(receipt.factoryId, byTarget);
      const { receiptId, sequence, targetReservation } = receipt;
      const earlier = byTarget.get(targetReservation);
      if (earlier !== undefined) {
        const first = heads[earlier];
        if (claim !== undefined && first !== undefined)
          heads[earlier] = { ...first, state: "out-of-order", refusal: null };
        continue;
      }
      if (cancelled) continue;
      const outcome = claim?.outcome ?? null;
      if (outcome !== null && passable(receipt, outcome)) continue;
      byTarget.set(targetReservation, heads.length);
      const refusal = outcome?.kind === "refused" ? outcome.reason : null;
      heads.push({ receiptId, sequence, state: stateOf(entry), refusal });
    }
    return heads;
  };

  /**
   * The first unresolved receipt of each target in sequence, from one bounded snapshot of the
   * exact owner's unheld instance. A later claim or outcome behind it marks it `out-of-order`.
   * Reads only; it claims, sends, retries and permits nothing.
   */
  const deliveryHeads = (
    instanceId: string,
    proof: FactoryOwnerProof,
    input: FactoryReceiptLimits,
  ) =>
    transaction(
      "deliveryHeads",
      (): FactoryDeliveryHeadsResult => {
        const owner = decodeOwner(proof);
        requireIdentity(instanceId, owner.storeIncarnation, owner.instanceId, owner.epoch);
        const limits = decodeLimits(input);
        const control = controlOf(instanceId);
        if (!isOwner(owner, instanceId, control)) return { outcome: "stale", reason: "owner" };
        const hold = holdOf(control);
        if (hold !== null) return { outcome: "held", holdGeneration: hold };
        const receipts = receiptsWithin(instanceId, limits);
        if (receipts === null) return { outcome: "exhausted" };
        const heads = headsOf(receipts, control.ownerOrdinal);
        return heads.length === 0 ? { outcome: "clear" } : { outcome: "observed", heads };
      },
      "BEGIN",
    );

  type Verdict =
    | { readonly custody: FactoryDeliveryCustody }
    | { readonly reason: FactoryCustodyContradiction["reason"] };
  const custodyOf = (
    { receipt, claim, cancelled }: NonNullable<ReturnType<typeof receiptsWithin>>[number],
    fact: FactoryCatalogDeliveryFact | undefined,
    ownerOrdinal: number,
    storageId: string,
  ): Verdict => {
    // The fresh owner may not have claimed or settled anything before this check.
    if (claim?.claimOwner.ordinal === ownerOrdinal) return { reason: "early-claim" };
    if (claim?.settledBy === ownerOrdinal) return { reason: "early-settlement" };
    if (fact !== undefined && !identifies(receipt, fact, storageId))
      return { reason: "foreign-delivery" };
    if (cancelled === true && fact === undefined) return { custody: "cancelled" };
    if (claim === undefined)
      return fact === undefined ? { custody: "fresh" } : { reason: "missing-claim" };
    // The pinned writer refuses these before storage, so nothing of them can have been admitted.
    if (fact?.admitted === true && unsupported(receipt)) return { reason: "unsupported-admitted" };
    const { outcome } = claim;
    if (outcome === null) {
      if (fact === undefined) return { custody: "unreserved" };
      if (fact.state === "accepted") return { custody: "pending-acknowledgement" };
      return { custody: fact.admitted ? "recoverable" : "uncertain" };
    }
    if (outcome.kind === "acknowledged") {
      if (fact === undefined) return { reason: "missing-delivery" };
      if (fact.state === "reserved") return { reason: "incomplete-acknowledgement" };
      return sameDelivery(outcome.delivery, fact)
        ? { custody: "acknowledged" }
        : { reason: "delivery-mismatch" };
    }
    // A refusal without its own delivery, or a conflict naming another, explains no row here.
    if (outcome.deliveryId === null || outcome.reason === "conflict")
      return fact === undefined ? { custody: "refused" } : { reason: "refused-delivery" };
    if (fact === undefined) return { reason: "missing-delivery" };
    if (fact.deliveryId !== outcome.deliveryId) return { reason: "delivery-mismatch" };
    if (fact.state === "accepted") return { reason: "refused-accepted" };
    if (fact.admitted) return { custody: "refused-admitted" };
    // Only a provably unsupported input was refused before storage; any other refusal may not be.
    return {
      custody:
        outcome.reason === "unsupported" && unsupported(receipt)
          ? "refused-unsupported"
          : "refused-uncertain",
    };
  };

  /** The caller's request, validated once; a recording's writer phase reads only this copy. */
  const custodyScope = (request: FactoryCustodyRequest) => {
    const owner = { ...decodeOwner(request.owner) };
    const { instanceId, storageId, facts } = request;
    if (!isText(instanceId) || !isStorageId(storageId))
      throw new Error("Invalid Factory custody scope");
    requireIdentity(owner.storeIncarnation, owner.instanceId, owner.epoch);
    const limits = decodeLimits(request.limits);
    if (!Array.isArray(facts)) throw new Error("Missing Factory delivery facts");
    return { instanceId, storageId, owner, limits, facts: facts as ReadonlyArray<unknown> };
  };

  /**
   * Every receipt of the instance against every catalog fact, inside the caller's snapshot. Reads
   * only and permits nothing. It cannot see every store rewound together, nor check a project,
   * workspace, conversation or native ID that T3 never acknowledged.
   */
  const compareCustody = (
    { instanceId, storageId, limits, facts: input }: ReturnType<typeof custodyScope>,
    control: Control,
  ): FactoryDeliveryCustodyResult => {
    if (input.length > limits.maxReceipts) return { outcome: "exhausted" };
    const facts = factsOf(input);
    const receipts = receiptsWithin(instanceId, limits);
    if (receipts === null) return { outcome: "exhausted" };
    const agree = catalogBindings();
    const counts = noCustody();
    const items: Array<FactoryCustodyItem> = [];
    const contradictions: Array<FactoryCustodyContradiction> = [];
    let next = 0;
    // Facts before `before` name positions where this instance has no receipt.
    const unmatched = (before: number) => {
      let fact = facts[next];
      while (fact !== undefined && fact.sequence < before) {
        contradictions.push({
          receiptId: null,
          sequence: fact.sequence,
          reason: "foreign-delivery",
        });
        fact = facts[++next];
      }
    };
    for (const entry of receipts) {
      const { receiptId, sequence } = entry.receipt;
      unmatched(sequence);
      const fact = facts[next]?.sequence === sequence ? facts[next++] : undefined;
      const verdict = custodyOf(entry, fact, control.ownerOrdinal, storageId);
      if ("reason" in verdict) {
        contradictions.push({ receiptId, sequence, reason: verdict.reason });
        continue;
      }
      if (fact !== undefined && !agree(entry.receipt, fact.delivery)) {
        contradictions.push({ receiptId, sequence, reason: "inconsistent-catalog" });
        continue;
      }
      const { custody } = verdict;
      counts[custody] += 1;
      if (custody === "fresh" || custody === "acknowledged" || custody === "cancelled") continue;
      const outcome = entry.claim?.outcome;
      const refusal = outcome?.kind === "refused" ? outcome.reason : null;
      items.push({ receiptId, sequence, custody, refusal });
    }
    unmatched(Number.POSITIVE_INFINITY);
    return contradictions.length > 0
      ? { outcome: "contradicted", contradictions }
      : { outcome: "consistent", counts, items };
  };

  /**
   * Every receipt of the exact owner's instance against every catalog fact, in one bounded snapshot,
   * held or not. A passive read: it records no readiness and permits nothing.
   */
  const deliveryCustody = (request: FactoryCustodyRequest) =>
    transaction(
      "deliveryCustody",
      (): FactoryDeliveryCustodyResult => {
        const scope = custodyScope(request);
        const control = controlOf(scope.instanceId);
        if (!isOwner(scope.owner, scope.instanceId, control))
          return { outcome: "stale", reason: "owner" };
        return compareCustody(scope, control);
      },
      "BEGIN",
    );

  /** The current owner's record, if any, against the store this request names. */
  const recordedFor = (scope: ReturnType<typeof custodyScope>, control: Control) => {
    const recorded = readinessOf(scope.instanceId, control.ownerOrdinal);
    if (recorded === undefined) return null;
    return { outcome: recorded === scope.storageId ? "replayed" : "wrong-store" } as const;
  };

  /**
   * Records once that the current owner found `storageId` consistent; only then may it claim or
   * settle. Order: validation, stale, a prior record, then facts; only `consistent` takes the writer
   * to recheck and insert. The caller vouches for routing, lease, continuity on reconnect and a
   * fresh, complete native comparison of quiescent stores that no retry hides.
   */
  const recordDeliveryReadiness = (request: FactoryCustodyRequest) =>
    Effect.try({
      try: (): FactoryReadinessResult => {
        const proven = guarded(() => {
          const scope = custodyScope(request);
          const control = controlOf(scope.instanceId);
          if (!isOwner(scope.owner, scope.instanceId, control))
            return { outcome: "stale", reason: "owner" } as const;
          const recorded = recordedFor(scope, control);
          if (recorded !== null) return recorded;
          const compared = compareCustody(scope, control);
          if (compared.outcome !== "consistent") return compared;
          return { ...compared, outcome: "compared", scope } as const;
        }, "BEGIN");
        if (proven.outcome !== "compared") return proven;
        const { scope, counts, items } = proven;
        // Receipts only append and an unready owner writes no claim or outcome, so the verdict
        // stays consistent while the same owner is current; a newer record is read back instead.
        return guarded(() => {
          const control = controlOf(scope.instanceId);
          if (!isOwner(scope.owner, scope.instanceId, control))
            return { outcome: "stale", reason: "owner" };
          const recorded = recordedFor(scope, control);
          if (recorded !== null) return recorded;
          db.prepare("INSERT INTO factory_intake_readiness VALUES (?, ?, ?)").run(
            scope.instanceId,
            control.ownerOrdinal,
            scope.storageId,
          );
          return { outcome: "ready", counts, items };
        });
      },
      catch: (cause) =>
        new FactoryIntakeStoreError({ operation: "recordDeliveryReadiness", cause }),
    });

  return {
    accept,
    stop,
    adoptOwner,
    resolveStop,
    recordInterrupted,
    resume,
    decideInterrupted,
    interruptedDecisions,
    cancelReceipt,
    cancellations,
    inspect,
    interruptedRuns,
    replay,
    stagedReferences,
    claim,
    settle,
    lookup,
    deliveryHeads,
    deliveryCustody,
    recordDeliveryReadiness,
  };
});
