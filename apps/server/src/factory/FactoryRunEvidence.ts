// @effect-diagnostics nodeBuiltinImport:off - Reads the private v2 intake file on the caller's synchronous connection, inside its transaction.
import type * as NodeSqlite from "node:sqlite";

import {
  bodyDigestOf,
  claimProof,
  type Control,
  type FactoryDeliveryRefusal,
  type FactoryInterruptedReceipt,
  type FactoryRunTarget,
  type FactoryRunToolCall,
  type FactoryUnattributedInput,
  fileIdentity,
  holdOf,
  nativeDigestOf,
  nativeRequestKeyOf,
  type OpenedFile,
  OwnerProof,
  parseTarget,
  receiptOf,
  requireOpenedFile,
} from "@t3tools/provider-pi-durable/factory-control";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** Private caps on one report; a report beyond them is `limit`, never truncated. */
const LIMITS = {
  interrupted: 64,
  queued: 256,
  toolCalls: 1024,
  toolId: 256,
  toolName: 128,
  identity: 512,
} as const;

// NativeRelease's interrupted reasons, and the complete failures a person decides. A tool-free ordinary failure in a
// safe context awaits its automatic advance instead, and is never recorded.
const INTERRUPTED = new Set(["aborted", "interrupted", "restart_limit"]);
const FAILURE = new Set([
  "turn_limit",
  "faulted",
  "no_model",
  "orphaned",
  "nothing_to_answer",
  "reset",
]);
const recordableReason = (reason: string, toolCallCount: number, unsafeContext: boolean) =>
  INTERRUPTED.has(reason) ||
  FAILURE.has(reason) ||
  (reason === "model_error" && (toolCallCount > 0 || unsafeContext));

const isText = (value: string) => value.trim() !== "" && value.isWellFormed();
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Status = Schema.Literals(["queued", "placed", "done", "unanswered"]);

// J1's `FactoryRunAttribution` after JSON: a queued input's undefined `entryId` is an absent key.
const Target = Schema.Struct({
  storageId: Schema.String,
  instanceId: Schema.String,
  factoryId: Schema.String,
  role: Schema.Literals(["main", "side"]),
  reservationId: Schema.String,
  conversationId: Schema.String,
});
const ReceiptInput = Schema.Struct({
  kind: Schema.Literal("receipt"),
  nativeSubmissionId: Positive,
  inputStatus: Status,
  entryId: Schema.optionalKey(Position),
  bodyChecked: Schema.Boolean,
  bodySha256: Digest,
  claim: Schema.Struct({
    target: Target,
    revisionId: Schema.String,
    deliveryId: Schema.String,
    receiptId: Schema.String,
    requestKey: Schema.String,
    digest: Digest,
  }),
});
const KeylessInput = Schema.Struct({
  kind: Schema.Literal("unattributed"),
  nativeSubmissionId: Positive,
  type: Schema.Literals(["input", "write", "continue"]),
  status: Status,
});
const Input = Schema.Union([ReceiptInput, KeylessInput]);
const Report = Schema.Struct({
  storageId: Schema.String,
  run: Schema.Struct({
    storeIncarnation: Schema.String,
    instanceId: Schema.String,
    storageId: Schema.String,
    conversationId: Positive,
    reason: Schema.String,
    taskId: Position,
    first: Position,
    last: Position,
    queueDigest: Schema.String.check(Schema.isPattern(/^queue-v1:[0-9a-f]{64}$/)),
    toolCalls: Schema.Array(
      Schema.Struct({ entry: Position, id: Schema.String, name: Schema.String }),
    ),
  }),
  interrupted: Schema.Array(Input),
  queued: Schema.Array(Input),
  effects: Schema.Literals(["possible", "none-recorded"]),
  unsafeContext: Schema.optionalKey(Schema.Literal(true)),
});
const strict = { onExcessProperty: "error" } as const;
const decodeReport = Schema.decodeUnknownOption(Report, strict);
const decodeOwner = Schema.decodeUnknownOption(OwnerProof, strict);

type ReportInput = typeof Input.Type;
type ClaimedInput = typeof ReceiptInput.Type;
export type { FactoryRunTarget };

/**
 * T3's verdict on one receipt input. `claimant` is the owner whose adoption froze the claim and
 * `settler` the one that recorded its outcome; neither names the writer that admitted the input.
 */
export type FactoryReceiptVerdict =
  | { readonly state: "acknowledged"; readonly claimant: number; readonly settler: number }
  | { readonly state: "claimed"; readonly claimant: number }
  | { readonly state: "unclaimed" }
  | {
      readonly state: "refused-admitted";
      readonly claimant: number;
      readonly settler: number;
      readonly refusal: FactoryDeliveryRefusal;
      /** The delivery the refusal named, against the report's; `contradicts` is never reconciled. */
      readonly refusedDelivery: "unnamed" | "matches" | "contradicts";
    };

export type FactoryRunEvidenceItem =
  | (FactoryInterruptedReceipt & { readonly verdict: FactoryReceiptVerdict })
  | FactoryUnattributedInput;

/** Evidence only: it authorizes no start, repeat, release or reconciliation. */
export interface FactoryCheckedRun {
  readonly outcome: "checked";
  readonly reporter: typeof OwnerProof.Type;
  readonly control: {
    readonly generation: number;
    readonly releasedGeneration: number;
    readonly hold: number | null;
    readonly resolved: boolean;
  };
  /** The native run with its ordered input and queue IDs, as the owner reported it. */
  readonly run: {
    readonly storeIncarnation: string;
    readonly instanceId: string;
    readonly storageId: string;
    readonly conversationId: number;
    readonly reason: string;
    readonly taskId: number;
    readonly first: number;
    readonly last: number;
    readonly inputs: ReadonlyArray<number>;
    readonly queued: ReadonlyArray<number>;
    readonly queueDigest: string;
    readonly toolCalls: ReadonlyArray<FactoryRunToolCall>;
  };
  /** The one logical target every receipt input shares; `null` when every input is keyless. */
  readonly target: FactoryRunTarget | null;
  readonly interrupted: ReadonlyArray<FactoryRunEvidenceItem>;
  readonly queued: ReadonlyArray<FactoryRunEvidenceItem>;
  /** Recomputed: any recorded tool call may have had its effect, whatever its name or result. */
  readonly effects: "possible" | "none-recorded";
  /** A summary or other context change covers the run. */
  readonly unsafeContext?: true;
}

export type FactoryRunEvidenceFailure =
  | "malformed"
  | "limit"
  | "scope"
  | "shape"
  | "receipt"
  | "mismatch"
  | "contradiction"
  | "unreadable";

export type FactoryRunEvidence =
  | FactoryCheckedRun
  | { readonly outcome: "stale" }
  | { readonly outcome: "refused"; readonly reason: "file" }
  | { readonly outcome: "unproven"; readonly reason: FactoryRunEvidenceFailure };

export interface FactoryRunEvidenceRequest {
  readonly db: NodeSqlite.DatabaseSync;
  readonly path: string;
  /** The identity and incarnation the caller proved when it opened `path`. */
  readonly file: OpenedFile;
  readonly instanceId: string;
  readonly storageId: string;
  readonly reporter: unknown;
  readonly report: unknown;
}

class Unproven {
  readonly reason: FactoryRunEvidenceFailure;
  constructor(reason: FactoryRunEvidenceFailure) {
    this.reason = reason;
  }
}
const fail = (reason: FactoryRunEvidenceFailure): never => {
  throw new Unproven(reason);
};

const checkText = (value: string, limit: number) => {
  if (value.length > limit) fail("limit");
  if (!isText(value)) fail("malformed");
};

const tooMany = (value: unknown, limit: number) => Array.isArray(value) && value.length > limit;

const freeze = <A>(value: A): A => {
  if (typeof value === "object" && value !== null) {
    for (const part of Object.values(value)) freeze(part);
    Object.freeze(value);
  }
  return value;
};

const sameTarget = (left: FactoryRunTarget, right: FactoryRunTarget) =>
  left.storageId === right.storageId &&
  left.instanceId === right.instanceId &&
  left.factoryId === right.factoryId &&
  left.role === right.role &&
  left.reservationId === right.reservationId &&
  left.conversationId === right.conversationId;

const sameControl = (left: Control, right: Control) =>
  left.lastSequence === right.lastSequence &&
  left.generation === right.generation &&
  left.releasedGeneration === right.releasedGeneration &&
  left.ownerOrdinal === right.ownerOrdinal &&
  left.ownerEpoch === right.ownerEpoch &&
  left.resolved === right.resolved;

/**
 * Checks one serialized J1 interrupted-run report against T3's saved receipts and claims, inside
 * the caller's transaction on its proven v2 handle. Reads only the control rows and, per receipt
 * input, its keyed receipt and claim; never begins, ends or writes. Scope comes from the caller and
 * the file, never from the report or its reporter, and any failure leaves no partial verdict.
 */
export function checkRunEvidence(request: FactoryRunEvidenceRequest): FactoryRunEvidence {
  const { db, path, instanceId, storageId } = request;
  if (!db.isTransaction) throw new Error("Factory run evidence needs the caller's transaction");
  if (![path, instanceId, storageId].every((value) => typeof value === "string" && isText(value)))
    throw new Error("Invalid Factory run evidence request");
  // A private copy, so the caller's facts neither steer nor receive the schema cache.
  const file: OpenedFile = {
    identity: String(request.file.identity),
    storeIncarnation: String(request.file.storeIncarnation),
  };
  try {
    const location = db.location();
    if (!location || (location !== path && fileIdentity(location) !== file.identity))
      return { outcome: "refused", reason: "file" };
    requireOpenedFile(db, path, file);
  } catch {
    return { outcome: "refused", reason: "file" };
  }
  try {
    return freeze(checkWithin(db, file.storeIncarnation, instanceId, storageId, request));
  } catch (cause) {
    return { outcome: "unproven", reason: cause instanceof Unproven ? cause.reason : "unreadable" };
  }
}

function checkWithin(
  db: NodeSqlite.DatabaseSync,
  storeIncarnation: string,
  instanceId: string,
  storageId: string,
  request: FactoryRunEvidenceRequest,
): FactoryCheckedRun | { readonly outcome: "stale" } {
  const reporter = Option.getOrUndefined(decodeOwner(request.reporter)) ?? fail("malformed");
  for (const value of [reporter.storeIncarnation, reporter.instanceId, reporter.epoch])
    checkText(value, LIMITS.identity);
  const proof = claimProof(db, storeIncarnation);
  const control = proof.controlOf(instanceId);
  if (
    reporter.storeIncarnation !== storeIncarnation ||
    reporter.instanceId !== instanceId ||
    reporter.epoch !== control.ownerEpoch ||
    reporter.ordinal !== control.ownerOrdinal
  )
    return { outcome: "stale" };

  // Schema.Array decodes every element before applying a length check.
  const raw = request.report;
  if (
    Predicate.isObject(raw) &&
    (tooMany(raw.interrupted, LIMITS.interrupted) ||
      tooMany(raw.queued, LIMITS.queued) ||
      (Predicate.isObject(raw.run) && tooMany(raw.run.toolCalls, LIMITS.toolCalls)))
  )
    fail("limit");
  const report = Option.getOrUndefined(decodeReport(raw)) ?? fail("malformed");
  const { run, interrupted, queued } = report;
  const inputs = [...interrupted, ...queued];
  const receipts = inputs.filter((input): input is ClaimedInput => input.kind === "receipt");
  for (const value of [
    report.storageId,
    run.storeIncarnation,
    run.instanceId,
    run.storageId,
    run.reason,
  ])
    checkText(value, LIMITS.identity);
  for (const { claim } of receipts) {
    for (const value of [
      ...Object.values(claim.target),
      claim.revisionId,
      claim.deliveryId,
      claim.receiptId,
      claim.requestKey,
    ])
      checkText(value, LIMITS.identity);
  }
  for (const call of run.toolCalls) {
    checkText(call.id, LIMITS.toolId);
    checkText(call.name, LIMITS.toolName);
  }

  if (
    report.storageId !== storageId ||
    run.storageId !== storageId ||
    run.instanceId !== instanceId ||
    run.storeIncarnation !== storeIncarnation ||
    receipts.some(
      ({ claim }) => claim.target.storageId !== storageId || claim.target.instanceId !== instanceId,
    )
  )
    fail("scope");

  const inRange = (entry: number | undefined) =>
    entry !== undefined && entry >= run.first && entry <= run.last;
  const interruptedInput = (input: ReportInput) =>
    input.kind === "receipt"
      ? input.inputStatus === "unanswered" && inRange(input.entryId)
      : input.status === "unanswered";
  const queuedInput = (input: ReportInput) =>
    input.kind === "receipt"
      ? input.inputStatus === "queued" && input.entryId === undefined
      : input.status === "queued" && input.type !== "continue";
  const unique = (values: ReadonlyArray<unknown>) => new Set(values).size === values.length;
  if (
    !recordableReason(run.reason, run.toolCalls.length, report.unsafeContext === true) ||
    run.first > run.last ||
    interrupted.length === 0 ||
    !interrupted.every(interruptedInput) ||
    !queued.every(queuedInput) ||
    !receipts.every((input) => input.bodyChecked === (input.entryId !== undefined)) ||
    !unique(inputs.map((input) => input.nativeSubmissionId)) ||
    !unique(receipts.map(({ claim }) => claim.receiptId)) ||
    !unique(receipts.map(({ claim }) => claim.deliveryId)) ||
    !run.toolCalls.every(
      (call, n) => inRange(call.entry) && (n === 0 || run.toolCalls[n - 1]!.entry <= call.entry),
    ) ||
    report.effects !== (run.toolCalls.length > 0 ? "possible" : "none-recorded")
  )
    fail("shape");
  // Each placed input appends its own user entry. Several tool calls may share one assistant entry.
  const positions = receipts.flatMap(({ entryId }) => (entryId === undefined ? [] : [entryId]));
  const userEntries = new Set(positions);
  if (
    positions.some((entry, n) => n > 0 && entry <= positions[n - 1]!) ||
    run.toolCalls.some((call) => userEntries.has(call.entry))
  )
    fail("shape");
  const target = receipts[0]?.claim.target ?? null;
  if (target !== null && !receipts.every(({ claim }) => sameTarget(claim.target, target)))
    fail("mismatch");

  const verdictOf = (input: ClaimedInput): FactoryRunEvidenceItem => {
    const { claim } = input;
    const verified = proof.verifiedReceiptOf(claim.receiptId) ?? fail("receipt");
    const receipt = receiptOf(verified.receipt);
    if (receipt.instanceId !== instanceId) fail("receipt");
    if (!sameControl(verified.control, control)) fail("unreadable");
    const reservation = parseTarget(receipt.targetReservation);
    if (
      reservation === null ||
      claim.target.factoryId !== receipt.factoryId ||
      claim.target.role !== reservation.role ||
      claim.target.reservationId !== reservation.reservationId ||
      claim.revisionId !== receipt.revisionId ||
      claim.requestKey !== nativeRequestKeyOf(claim.deliveryId) ||
      input.bodySha256 !== bodyDigestOf(receipt.body) ||
      claim.digest !==
        nativeDigestOf({
          instanceId: receipt.instanceId,
          factoryId: receipt.factoryId,
          revisionId: receipt.revisionId,
          role: reservation.role,
          reservationId: reservation.reservationId,
          conversationId: claim.target.conversationId,
          deliveryId: claim.deliveryId,
          receiptId: receipt.receiptId,
          sequence: receipt.sequence,
          fingerprint: receipt.fingerprint,
          delivery: receipt.delivery,
        })
    )
      fail("mismatch");
    const outcome = proof.claimOfSaved(verified.receipt, control);
    let verdict: FactoryReceiptVerdict = { state: "unclaimed" };
    if (outcome !== undefined) {
      const row = proof.deliveryRow(receipt.receiptId) ?? fail("unreadable");
      const claimant = proof.claimOf(receipt, control, row).claimOwner.ordinal;
      const settler = Number(row.outcome_owner_ordinal);
      if (outcome === null) verdict = { state: "claimed", claimant };
      else if (outcome.kind === "refused")
        verdict = {
          state: "refused-admitted",
          claimant,
          settler,
          refusal: outcome.reason,
          refusedDelivery:
            outcome.deliveryId === null
              ? "unnamed"
              : outcome.deliveryId === claim.deliveryId
                ? "matches"
                : "contradicts",
        };
      else {
        const { delivery } = outcome;
        if (
          delivery.storageId !== storageId ||
          delivery.nativeConversationId !== run.conversationId ||
          delivery.nativeSubmissionId !== input.nativeSubmissionId ||
          delivery.deliveryId !== claim.deliveryId ||
          delivery.nativeRequestId !== claim.requestKey ||
          delivery.receiptId !== claim.receiptId ||
          delivery.revisionId !== claim.revisionId ||
          delivery.factoryId !== claim.target.factoryId ||
          delivery.role !== claim.target.role ||
          delivery.reservationId !== claim.target.reservationId ||
          delivery.conversationId !== claim.target.conversationId
        )
          fail("contradiction");
        verdict = { state: "acknowledged", claimant, settler };
      }
    }
    return {
      kind: "receipt",
      nativeSubmissionId: input.nativeSubmissionId,
      inputStatus: input.inputStatus === "unanswered" ? "unanswered" : "queued",
      entryId: input.entryId ?? null,
      bodyChecked: input.bodyChecked,
      receiptId: receipt.receiptId,
      sequence: receipt.sequence,
      deliveryId: claim.deliveryId,
      revisionId: receipt.revisionId,
      actor: { kind: receipt.actor.kind, id: receipt.actor.id },
      releaseEligible: receipt.releaseEligible,
      heldByGeneration: receipt.heldByGeneration,
      verdict,
    };
  };
  const itemOf = (input: ReportInput): FactoryRunEvidenceItem =>
    input.kind === "receipt"
      ? verdictOf(input)
      : {
          kind: "unattributed",
          nativeSubmissionId: input.nativeSubmissionId,
          type: input.type,
          status: input.status === "unanswered" ? "unanswered" : "queued",
        };
  const interruptedItems = interrupted.map(itemOf);
  const queuedItems = queued.map(itemOf);

  return {
    outcome: "checked",
    reporter: {
      storeIncarnation: reporter.storeIncarnation,
      instanceId: reporter.instanceId,
      epoch: reporter.epoch,
      ordinal: reporter.ordinal,
    },
    control: {
      generation: control.generation,
      releasedGeneration: control.releasedGeneration,
      hold: holdOf(control),
      resolved: control.resolved,
    },
    run: {
      storeIncarnation: run.storeIncarnation,
      instanceId: run.instanceId,
      storageId: run.storageId,
      conversationId: run.conversationId,
      reason: run.reason,
      taskId: run.taskId,
      first: run.first,
      last: run.last,
      inputs: interrupted.map((input) => input.nativeSubmissionId),
      queued: queued.map((input) => input.nativeSubmissionId),
      queueDigest: run.queueDigest,
      toolCalls: run.toolCalls.map(({ entry, id, name }) => ({ entry, id, name })),
    },
    target: target === null ? null : { ...target },
    interrupted: interruptedItems,
    queued: queuedItems,
    effects: report.effects,
    ...(report.unsafeContext === true && { unsafeContext: true as const }),
  };
}
