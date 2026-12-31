// @effect-diagnostics nodeBuiltinImport:off - Accounting shares the caller's synchronous connection to the private intake file.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";

import { FactoryNativeSlot, factoryTargetOf } from "@t3tools/contracts/factoryProtocol";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decodeEnvelope, fingerprintOf } from "./FactoryIntakeSchema.ts";

// Opaque printable references only: labels, emails, endpoints and credentials never belong here.
const Ref = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,200}$/u));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Instant = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));
const Kind = Schema.Literal;
const Mode = Schema.Literals(["interactive", "unattended"]);

const Payer = Schema.Union([
  Schema.Struct({ kind: Kind("account"), ref: Ref }),
  Schema.Struct({ kind: Kind("pool"), ref: Ref, underlying: Kind("undisclosed") }),
  Schema.Struct({ kind: Kind("directApi"), ref: Ref }),
]);
export type FactoryPayer = typeof Payer.Type;

const Binding = Schema.Struct({
  driver: Ref,
  model: Ref,
  capabilities: Schema.Array(Ref),
  mode: Mode,
  target: Schema.Union([
    Schema.Struct({
      kind: Kind("instance"),
      providerInstanceId: Ref,
      expectedAccount: Schema.NullOr(Ref),
    }),
    Schema.Struct({ kind: Kind("pool"), poolRef: Ref }),
    Schema.Struct({ kind: Kind("directApi"), providerInstanceId: Ref }),
  ]),
});
export type FactoryAttemptBinding = typeof Binding.Type;

/**
 * The only ways a receipt gains another attempt: the next native round after a completed one, or a
 * replacement after correlated proof of absence. No message is a Repeat decision, so none links.
 */
const Link = Schema.Union([
  Schema.Struct({ kind: Kind("next-round"), attemptId: Ref, predecessor: FactoryNativeSlot }),
  Schema.Struct({ kind: Kind("replacement"), attemptId: Ref, closeId: Ref }),
]);
export type FactoryAttemptLink = typeof Link.Type;

const IdentifyInput = Schema.Struct({
  receiptId: Ref,
  nativeKey: FactoryNativeSlot,
  binding: Binding,
  after: Schema.optionalKey(Link),
});
export type FactoryIdentifyInput = typeof IdentifyInput.Type;

/**
 * The destination's own resolution of one identified attempt from its trusted service context,
 * persisted before any eligibility request. No candidate, policy or payer supplies or changes it,
 * and its identity facts come from the destination's own intake and selection, never the ledger.
 */
const Assignment = Schema.Struct({
  attemptId: Ref,
  receiptId: Ref,
  fingerprint: Ref,
  destination: Ref,
  sourceNamespace: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
  instanceId: Ref,
  nativeKey: FactoryNativeSlot,
  binding: Binding,
  mode: Mode,
  owner: Ref,
  providerInstanceId: Ref,
  routeId: Ref,
  payer: Payer,
  grantRef: Ref,
});
export type FactoryAssignment = typeof Assignment.Type;

const Policy = Schema.Struct({
  policyId: Ref,
  payer: Payer,
  maxAttempts: Positive,
  maxConcurrent: Positive,
  tokens: Schema.Union([
    Schema.Struct({ kind: Kind("cap"), max: Positive }),
    Schema.Struct({ kind: Kind("unlimited") }),
  ]),
  cash: Schema.Union([
    Schema.Struct({ kind: Kind("cap"), currency: Currency, maxMinor: Positive }),
    Schema.Struct({ kind: Kind("unlimited") }),
  ]),
});
export type FactoryBudgetPolicy = typeof Policy.Type;

/** Accounts evidence about one identified attempt. Authenticating its channel is a later gate. */
const Eligibility = Schema.Struct({
  kind: Kind("eligible"),
  attemptId: Ref,
  destination: Ref,
  providerInstanceId: Ref,
  driver: Ref,
  model: Ref,
  routeId: Ref,
  capabilities: Schema.Array(Ref),
  grant: Schema.Struct({ ref: Ref, expiresAt: Instant }),
  checkedAt: Instant,
  /** Mode the destination verified for this attempt; behind a pool it must cover every upstream. */
  mode: Schema.Struct({
    value: Mode,
    coverage: Schema.Literals(["fixed-route", "every-upstream"]),
  }),
  quota: Schema.Struct({
    status: Schema.Literals(["available", "unknown"]),
    resetAt: Schema.NullOr(Instant),
  }),
  payer: Payer,
  generation: Instant,
  epoch: Ref,
  storeId: Ref,
});
export type FactoryEligibility = typeof Eligibility.Type;

const ReserveInput = Schema.Struct({
  attemptId: Ref,
  policyId: Ref,
  session: Schema.Struct({ epoch: Ref, storeId: Ref }),
  eligibility: Eligibility,
  validUntil: Instant,
  bound: Schema.Struct({
    tokens: Schema.NullOr(Positive),
    cash: Schema.NullOr(Schema.Struct({ currency: Currency, maxMinor: Positive })),
  }),
});
export type FactoryReserveInput = typeof ReserveInput.Type;

const Settlement = Schema.Struct({
  attemptId: Ref,
  storeId: Ref,
  outcome: Schema.Literals(["completed", "failed", "aborted"]),
  usage: Schema.Union([
    Schema.Struct({ kind: Kind("reported"), totalTokens: Positive }),
    Schema.Struct({ kind: Kind("unreported") }),
  ]),
  // A zero bill is not evidence of free use; an estimate never lowers the bound anyway.
  cost: Schema.Union([
    Schema.Struct({ kind: Kind("billed"), currency: Currency, minor: Positive }),
    Schema.Struct({ kind: Kind("estimate"), currency: Currency, minor: Instant }),
    Schema.Struct({ kind: Kind("none") }),
  ]),
});
export type FactorySettlement = typeof Settlement.Type;

const Lookup = Schema.Struct({
  attemptId: Ref,
  storeId: Ref,
  closeId: Ref,
  observedAt: Instant,
  result: Schema.Literals(["absent", "consumed"]),
});
export type FactoryAttemptLookup = typeof Lookup.Type;

const CloseReason = Schema.Literals(["expired", "revoked", "binding-changed", "stop", "released"]);

const isInstant = Schema.is(Instant);
const isRef = Schema.is(Ref);
const strict = { onExcessProperty: "error" } as const;
const decode = {
  identify: Schema.decodeUnknownSync(IdentifyInput, strict),
  close: Schema.decodeUnknownSync(Schema.Struct({ attemptId: Ref, reason: CloseReason })),
  link: Schema.decodeUnknownSync(Link, strict),
  assignment: Schema.decodeUnknownSync(Assignment, strict),
  policy: Schema.decodeUnknownSync(Policy),
  reserve: Schema.decodeUnknownSync(ReserveInput),
  settlement: Schema.decodeUnknownSync(Settlement),
  lookup: Schema.decodeUnknownSync(Lookup),
  conflict: Schema.decodeUnknownSync(
    Schema.Union([Settlement, Schema.Struct({ result: Lookup.fields.result })]),
  ),
  binding: Schema.decodeUnknownSync(Binding),
  payer: Schema.decodeUnknownSync(Payer),
  ref: Schema.decodeUnknownSync(Ref),
  instant: Schema.decodeUnknownSync(Instant),
  actor: Schema.decodeUnknownSync(
    Schema.Struct({
      actor: Schema.Struct({ kind: Schema.Literals(["person", "schedule", "agent"]) }),
    }),
  ),
};

export type FactoryAttemptState =
  | "identified"
  | "reserved"
  | "closed"
  | "uncertain"
  | "settled"
  | "not-sent"
  | "withdrawn";

export interface FactoryPayerUsage {
  readonly attempts: number;
  readonly concurrent: number;
  /** `null` is unknown: an open or unreported attempt without a token bound. */
  readonly tokens: number | null;
  /** Minor units in the policy's cash cap currency; `null` without a cap or when unknown. */
  readonly cash: number | null;
}

export class FactoryAccountingError extends Schema.TaggedError<FactoryAccountingError>()(
  "FactoryAccountingError",
  { operation: Schema.String, cause: Schema.Defect() },
) {}

/**
 * Prospective private tables in the intake file. Only test fixtures install them; the versioned
 * schema transition waits for the coordinated F2/F4/F6/F8 contract. `native_key` is the exact
 * dispatch target; the slot index keeps one physical native slot whichever entry names it.
 */
export const FACTORY_ACCOUNTING_FIXTURE_SQL = `
CREATE TABLE factory_accounting_attempt (
  attempt_id TEXT PRIMARY KEY,
  receipt_id TEXT NOT NULL REFERENCES factory_intake_receipt(receipt_id),
  receipt_fingerprint TEXT NOT NULL,
  native_key TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL,
  binding_json TEXT NOT NULL,
  prior_attempt_id TEXT UNIQUE REFERENCES factory_accounting_attempt(attempt_id),
  link_json TEXT,
  identified_at INTEGER NOT NULL,
  identification_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('identified', 'reserved', 'closed', 'uncertain', 'settled', 'not-sent', 'withdrawn')),
  payer_key TEXT,
  grant_ref TEXT,
  reservation_json TEXT,
  close_id TEXT,
  close_reason TEXT,
  closed_at INTEGER,
  settlement_json TEXT,
  assignment_json TEXT,
  assigned_at INTEGER,
  assignment_digest TEXT,
  CHECK ((assignment_json IS NULL) = (assigned_at IS NULL) AND (assigned_at IS NULL) = (assignment_digest IS NULL)),
  CHECK (reservation_json IS NULL OR assignment_json IS NOT NULL),
  CHECK ((prior_attempt_id IS NULL) = (link_json IS NULL)),
  CHECK ((state IN ('identified', 'withdrawn')) = (reservation_json IS NULL)),
  CHECK ((reservation_json IS NULL) = (payer_key IS NULL)),
  CHECK ((state = 'settled') = (settlement_json IS NOT NULL)),
  CHECK ((close_id IS NULL) = (closed_at IS NULL)),
  CHECK (state NOT IN ('closed', 'uncertain', 'not-sent') OR close_id IS NOT NULL)
);
CREATE INDEX factory_accounting_attempt_payer ON factory_accounting_attempt (payer_key);
CREATE INDEX factory_accounting_attempt_receipt ON factory_accounting_attempt (receipt_id);
CREATE UNIQUE INDEX factory_accounting_attempt_slot ON factory_accounting_attempt (json_remove(native_key, '$[2]'));
CREATE TABLE factory_accounting_conflict (
  attempt_id TEXT NOT NULL REFERENCES factory_accounting_attempt(attempt_id),
  evidence_json TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, evidence_json)
);
CREATE TABLE factory_accounting_policy (
  policy_id TEXT PRIMARY KEY,
  payer_key TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  revision INTEGER NOT NULL UNIQUE
);
CREATE TABLE factory_accounting_revocation (grant_ref TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL)`;

const INTAKE_APPLICATION_ID = 0x54334649;
const INTAKE_TABLES = ["instance", "receipt", "envelope", "stop"].map((t) => `factory_intake_${t}`);
// Every object on or named like a Factory table, with its type and exact SQL (`null`: F1 owns it).
const EXPECTED_SCHEMA = new Map<string, { type: string; sql: string | null }>([
  ...INTAKE_TABLES.map((name) => [name, { type: "table", sql: null }] as const),
  ...FACTORY_ACCOUNTING_FIXTURE_SQL.split(";").map((text) => {
    const sql = text.trim();
    const [, type, name] = /^CREATE (?:UNIQUE )?(TABLE|INDEX) (\w+)/u.exec(sql)!;
    return [name!, { type: type!.toLowerCase(), sql }] as const;
  }),
]);

type Row = Record<string, NodeSqlite.SQLOutputValue>;
const corrupt = () => new Error("Corrupt Factory accounting row");
const parsed = <A>(
  decoder: (value: unknown) => A,
  value: NodeSqlite.SQLOutputValue | undefined,
) => {
  if (value === null || value === undefined) return null;
  try {
    return decoder(JSON.parse(String(value)));
  } catch {
    // Never echo stored rows into errors.
    throw corrupt();
  }
};
const payerKey = (payer: FactoryPayer) => JSON.stringify([payer.kind, payer.ref]);
const sorted = (values: ReadonlyArray<string>) => [...new Set(values)].toSorted();
const canonical = (binding: FactoryAttemptBinding) => ({
  ...binding,
  capabilities: sorted(binding.capabilities),
});
// The entry sits between storage and conversation in a target, so it is skipped here.
const conversationOf = (target: unknown) => {
  const [storeId, storageId, , conversationId] = JSON.parse(String(target)) as Array<unknown>;
  return JSON.stringify([storeId, storageId, conversationId]);
};
const sha256 = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Identification seals the verified saved request (its body through the F1 fingerprint) with the
// attempt's identity and link; an assignment chains onto that seal, so no body is hashed twice.
const SAVED = (
  "receipt_id environment_id source_namespace request_id instance_id sequence " +
  "fingerprint envelope_json release_eligible held_by_generation"
).split(" ");
const IDENTIFIED = (
  "attempt_id receipt_id receipt_fingerprint native_key store_id binding_json " +
  "prior_attempt_id link_json identified_at"
).split(" ");
const identityOf = (row: Row, saved: string) => sha256([saved, ...IDENTIFIED.map((c) => row[c])]);
const sealOf = (row: Row) =>
  sha256([
    row.identification_digest,
    row.assignment_json,
    row.assigned_at,
    row.payer_key,
    row.grant_ref,
    row.reservation_json,
  ]);
const assignedSince = (row: Row) =>
  Math.max(decode.instant(row.identified_at), decode.instant(row.assigned_at));
const expiresAtOf = (reservation: FactoryReserveInput) =>
  Math.min(reservation.validUntil, reservation.eligibility.grant.expiresAt);

const payerMatches = (target: FactoryAttemptBinding["target"], payer: FactoryPayer) => {
  switch (target.kind) {
    case "instance":
      return payer.kind === "account" && (target.expectedAccount ?? payer.ref) === payer.ref;
    case "pool":
      return payer.kind === "pool" && payer.ref === target.poolRef;
    case "directApi":
      return payer.kind === "directApi";
  }
};

/**
 * What one attempt counts against its payer. Open or unreported attempts count their whole bound,
 * an estimate never lowers it, and conflicting results count once at their maximum.
 */
const chargeOf = (row: Row, conflicts: ReadonlyArray<Row>, currency: string | null) => {
  if (row.state === "identified" || row.state === "not-sent") {
    return { attempts: 0, concurrent: 0, tokens: 0, cash: 0 };
  }
  const reservation = parsed(decode.reserve, row.reservation_json);
  if (reservation === null) throw corrupt();
  const open = row.state !== "settled";
  const results = [row.settlement_json, ...conflicts.map((c) => c.evidence_json)].flatMap(
    (value) => {
      const item = parsed(decode.conflict, value);
      return item !== null && "usage" in item ? [item] : [];
    },
  );
  const { tokens: tokenBound, cash } = reservation.bound;
  const cashBound = cash?.currency === currency ? cash.maxMinor : null;
  const charges = [...(open ? [null] : []), ...results].map((settled) => {
    const cost = settled === null || settled.cost.kind === "none" ? null : settled.cost;
    const minor = cost?.currency === currency ? cost.minor : null;
    return {
      tokens: settled?.usage.kind === "reported" ? settled.usage.totalTokens : tokenBound,
      cash:
        cost?.kind === "billed" && minor !== null
          ? minor
          : cashBound === null
            ? null
            : Math.max(cashBound, minor ?? 0),
    };
  });
  if (charges.length === 0) throw corrupt();
  const maximum = (values: ReadonlyArray<number | null>) =>
    values.some((value) => value === null) ? null : Math.max(...(values as ReadonlyArray<number>));
  return {
    attempts: 1,
    concurrent: open ? 1 : 0,
    tokens: maximum(charges.map((charge) => charge.tokens)),
    cash: maximum(charges.map((charge) => charge.cash)),
  };
};

/**
 * Binds the T3 accounting ledger to a caller-owned connection on an intake file whose prospective
 * tables were installed explicitly. Every mutation is one short `BEGIN IMMEDIATE` transaction with
 * no I/O, callback or await inside; the injected clock is read before the lock.
 */
export const bind = Effect.fn("FactoryAccounting.bind")(function* (
  db: NodeSqlite.DatabaseSync,
  clock: () => number,
) {
  const attempt = <A>(operation: string, run: () => A) =>
    Effect.try({ try: run, catch: (cause) => new FactoryAccountingError({ operation, cause }) });
  const isIntakeV1 = () =>
    db.prepare("PRAGMA application_id").get()?.application_id === INTAKE_APPLICATION_ID &&
    db.prepare("PRAGMA user_version").get()?.user_version === 1;
  const isExactSchema = () => {
    const rows = db
      .prepare(
        "SELECT type, name, sql FROM sqlite_schema WHERE (name GLOB 'factory_*' OR tbl_name GLOB 'factory_*') AND sql NOTNULL",
      )
      .all();
    return (
      rows.length === EXPECTED_SCHEMA.size &&
      rows.every((row) => {
        const expected = EXPECTED_SCHEMA.get(String(row.name));
        return (
          expected !== undefined &&
          expected.type === row.type &&
          (expected.sql === null || expected.sql === row.sql)
        );
      })
    );
  };
  const locked = <A>(body: () => A, begin = "BEGIN IMMEDIATE") => {
    db.exec(begin);
    try {
      if (!isIntakeV1()) throw new Error("Not a Factory intake file");
      const result = body();
      db.exec("COMMIT");
      return result;
    } catch (cause) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw cause;
    }
  };

  yield* attempt("bind", () =>
    locked(() => {
      if (!isExactSchema()) {
        throw new Error("Factory accounting tables are not installed on this intake file");
      }
    }, "BEGIN"),
  );

  const refused = (reason: string) => ({ outcome: "refused", reason }) as const;
  const attemptRow = (attemptId: string) =>
    db.prepare("SELECT * FROM factory_accounting_attempt WHERE attempt_id = ?").get(attemptId);
  const conflictsOf = (attemptId: string) =>
    db.prepare("SELECT * FROM factory_accounting_conflict WHERE attempt_id = ?").all(attemptId);
  /**
   * A saved receipt only while it is still exactly what F1 accepted, with every attempt of it still
   * sealed as identified and assigned. Every operation that relies on an attempt reads it here first.
   */
  const receiptOf = (receiptId: string, proveLineage = false) => {
    const receipt = db
      .prepare("SELECT * FROM factory_intake_receipt WHERE receipt_id = ?")
      .get(receiptId);
    if (!receipt) return undefined;
    // F1's fingerprint omits environment, source and request, so the key columns are compared too.
    const envelope = (() => {
      try {
        return decodeEnvelope({ ...JSON.parse(String(receipt.envelope_json)), body: receipt.body });
      } catch {
        throw corrupt();
      }
    })();
    const { body: _body, ...stored } = envelope;
    const instance = db
      .prepare(
        `SELECT last_sequence, (SELECT max(generation) FROM factory_intake_stop
           WHERE instance_id = ?1 AND sequence < ?2) AS hold
         FROM factory_intake_instance WHERE instance_id = ?1
           AND NOT EXISTS (SELECT 1 FROM factory_intake_stop WHERE instance_id = ?1 AND sequence = ?2)`,
      )
      .get(envelope.instanceId, Number(receipt.sequence));
    if (
      JSON.stringify(stored) !== receipt.envelope_json ||
      fingerprintOf(envelope) !== receipt.fingerprint ||
      envelope.environmentId !== receipt.environment_id ||
      envelope.sourceNamespace !== receipt.source_namespace ||
      envelope.requestId !== receipt.request_id ||
      envelope.instanceId !== receipt.instance_id ||
      receipt.release_eligible !== (envelope.actor.kind === "person" ? 1 : 0) ||
      !Number.isSafeInteger(receipt.sequence) ||
      !Number.isSafeInteger(instance?.last_sequence) ||
      !(
        Number(receipt.sequence) >= 1 && Number(receipt.sequence) <= Number(instance?.last_sequence)
      ) ||
      instance?.hold !== receipt.held_by_generation
    ) {
      throw corrupt();
    }
    const saved = sha256(SAVED.map((column) => receipt[column]));
    // A replay or a later round cannot legitimize an older Repeat link, a changed receipt, or a
    // changed identity or assignment of any attempt of the receipt, its ancestors included.
    let lineageReady = true;
    const priorFacts = proveLineage
      ? `, p.state AS prior_state, p.close_id AS prior_close, p.settlement_json AS prior_settlement,
         p.native_key AS prior_key, p.store_id AS prior_store, p.assignment_json AS prior_assignment`
      : "";
    const history = db.prepare(
      `SELECT a.*, p.receipt_id AS prior_receipt${priorFacts} FROM factory_accounting_attempt a
       LEFT JOIN factory_accounting_attempt p ON p.attempt_id = a.prior_attempt_id
       WHERE a.receipt_id = ?`,
    );
    for (const row of history.iterate(receiptId)) {
      if (
        row.receipt_fingerprint !== receipt.fingerprint ||
        row.identification_digest !== identityOf(row, saved) ||
        (row.assignment_json !== null && row.assignment_digest !== sealOf(row))
      ) {
        throw corrupt();
      }
      const link = parsed(decode.link, row.link_json);
      if (
        link !== null &&
        (link.attemptId !== row.prior_attempt_id || row.prior_receipt !== receiptId)
      ) {
        throw corrupt();
      }
      if (proveLineage && link !== null) {
        const prior = parsed(decode.assignment, row.prior_assignment);
        if (
          prior === null ||
          assignmentOf(row)?.owner !== prior.owner ||
          prior.nativeKey.storeId !== row.prior_store ||
          factoryTargetOf(prior.nativeKey) !== row.prior_key ||
          conversationOf(row.prior_key) !== conversationOf(row.native_key) ||
          !predecessorReady(link.kind, row.prior_state, row.prior_settlement) ||
          (link.kind === "next-round"
            ? factoryTargetOf(link.predecessor) !== row.prior_key
            : link.closeId !== row.prior_close)
        )
          lineageReady = false;
      }
    }
    return { receipt, saved, lineageReady };
  };
  const assignmentOf = (row: Row) => parsed(decode.assignment, row.assignment_json);
  const revoked = (grantRef: string) =>
    db.prepare("SELECT 1 FROM factory_accounting_revocation WHERE grant_ref = ?").get(grantRef) !==
    undefined;
  const policyOf = (key: string) => {
    const row = db
      .prepare(
        "SELECT policy_id, policy_json FROM factory_accounting_policy WHERE payer_key = ? ORDER BY revision DESC LIMIT 1",
      )
      .get(key);
    const policy = parsed(decode.policy, row?.policy_json);
    if (policy !== null && (policy.policyId !== row?.policy_id || payerKey(policy.payer) !== key)) {
      throw corrupt();
    }
    return policy;
  };
  const contradicted = (receiptId: unknown) =>
    db
      .prepare(
        `SELECT 1 FROM factory_accounting_attempt JOIN factory_accounting_conflict USING (attempt_id)
         WHERE receipt_id = ? LIMIT 1`,
      )
      .get(String(receiptId)) !== undefined;
  /**
   * A link stays usable only while its predecessor is completed or proven unsent and no attempt of
   * the receipt's single line is contradicted. Every contradiction is a recorded conflict.
   */
  const predecessorReady = (
    kind: FactoryAttemptLink["kind"],
    state: unknown,
    settlement: Row[string] | undefined,
  ) =>
    kind === "next-round"
      ? state === "settled" && parsed(decode.settlement, settlement)?.outcome === "completed"
      : state === "not-sent";
  const linkReady = (kind: FactoryAttemptLink["kind"], prior: Row) =>
    predecessorReady(kind, prior.state, prior.settlement_json) && !contradicted(prior.receipt_id);
  /** Whether an assignment names exactly this attempt, its saved request and its selected target. */
  const assignedTo = (row: Row, receipt: Row, assignment: FactoryAssignment) => {
    const { target, mode } = assignment.binding;
    return (
      assignment.attemptId === row.attempt_id &&
      assignment.receiptId === row.receipt_id &&
      assignment.fingerprint === row.receipt_fingerprint &&
      assignment.destination === receipt.environment_id &&
      assignment.sourceNamespace === receipt.source_namespace &&
      assignment.requestId === receipt.request_id &&
      assignment.instanceId === receipt.instance_id &&
      assignment.nativeKey.storeId === row.store_id &&
      factoryTargetOf(assignment.nativeKey) === row.native_key &&
      JSON.stringify(assignment.binding) === row.binding_json &&
      assignment.mode === mode &&
      (mode !== "interactive" || receipt.release_eligible === 1) &&
      (target.kind === "pool" || assignment.providerInstanceId === target.providerInstanceId) &&
      payerMatches(target, assignment.payer)
    );
  };
  // F1 v1 has no release: Stops are pending, numbered 1..last_generation, and a held receipt
  // names one of them. Anything else is unknown control state.
  const generationOf = (receipt: Row) => {
    const instance = db
      .prepare("SELECT last_generation FROM factory_intake_instance WHERE instance_id = ?")
      .get(String(receipt.instance_id));
    const stops = db
      .prepare(
        "SELECT generation, status FROM factory_intake_stop WHERE instance_id = ? ORDER BY generation",
      )
      .all(String(receipt.instance_id));
    const generation = Number(instance?.last_generation);
    const held = receipt.held_by_generation;
    if (
      instance === undefined ||
      stops.length !== generation ||
      stops.some((stop, index) => stop.status !== "pending" || stop.generation !== index + 1) ||
      (held !== null && !(Number(held) >= 1 && Number(held) <= generation))
    ) {
      throw new Error("Unknown Factory instance control state");
    }
    return generation;
  };
  /** Where evidence departs from the attempt's binding, link, assignment and session. */
  const evidenceGap = (
    row: Row,
    receipt: Row,
    request: FactoryReserveInput,
    generation: number,
  ) => {
    const { eligibility: evidence, session } = request;
    const binding = parsed(decode.binding, row.binding_json)!;
    const link = parsed(decode.link, row.link_json);
    const assignment = assignmentOf(row);
    if (assignment === null) return "assignment-missing";
    const { target } = binding;
    if (
      evidence.attemptId !== row.attempt_id ||
      evidence.destination !== receipt.environment_id ||
      evidence.driver !== binding.driver ||
      evidence.model !== binding.model ||
      evidence.mode.value !== binding.mode ||
      (target.kind === "pool" && evidence.mode.coverage !== "every-upstream") ||
      !binding.capabilities.every((capability) => evidence.capabilities.includes(capability)) ||
      (target.kind !== "pool" && evidence.providerInstanceId !== target.providerInstanceId)
    ) {
      return "evidence-mismatch";
    }
    if (!payerMatches(target, evidence.payer)) return "payer-substitution";
    if (link !== null) {
      const prior = attemptRow(link.attemptId);
      if (prior === undefined || assignmentOf(prior) === null) throw corrupt();
      if (!linkReady(link.kind, prior)) return "predecessor-changed";
      const previous = parsed(decode.reserve, prior.reservation_json)!.eligibility;
      if (
        previous.routeId !== evidence.routeId ||
        previous.providerInstanceId !== evidence.providerInstanceId ||
        payerKey(previous.payer) !== payerKey(evidence.payer) ||
        (link.kind === "next-round" && previous.grant.ref !== evidence.grant.ref)
      ) {
        return "route-changed";
      }
    }
    if (
      payerKey(evidence.payer) !== payerKey(assignment.payer) ||
      evidence.routeId !== assignment.routeId ||
      evidence.providerInstanceId !== assignment.providerInstanceId ||
      evidence.grant.ref !== assignment.grantRef
    ) {
      return "assignment-mismatch";
    }
    if (evidence.generation !== generation) return "stale-generation";
    if (evidence.epoch !== session.epoch) return "stale-epoch";
    if (evidence.storeId !== row.store_id || session.storeId !== row.store_id) {
      return "store-mismatch";
    }
    return null;
  };

  const usageOf = (key: string): FactoryPayerUsage => {
    const policy = policyOf(key);
    const currency = policy?.cash.kind === "cap" ? policy.cash.currency : null;
    const total = {
      attempts: 0,
      concurrent: 0,
      tokens: 0 as number | null,
      cash: 0 as number | null,
    };
    const rows = db
      .prepare("SELECT * FROM factory_accounting_attempt WHERE payer_key = ?")
      .all(key);
    for (const row of rows) {
      const charge = chargeOf(row, conflictsOf(String(row.attempt_id)), currency);
      total.attempts += charge.attempts;
      total.concurrent += charge.concurrent;
      total.tokens =
        total.tokens === null || charge.tokens === null ? null : total.tokens + charge.tokens;
      total.cash = total.cash === null || charge.cash === null ? null : total.cash + charge.cash;
    }
    return { ...total, cash: currency === null ? null : total.cash };
  };

  const recordConflict = (attemptId: string, evidence: unknown, at: number) => {
    db.prepare(
      "INSERT INTO factory_accounting_conflict VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    ).run(attemptId, JSON.stringify(evidence), at);
    return { outcome: "conflict" } as const;
  };
  const setState = (attemptId: string, state: FactoryAttemptState, settlementJson?: string) =>
    db
      .prepare(
        "UPDATE factory_accounting_attempt SET state = ?, settlement_json = coalesce(?, settlement_json) WHERE attempt_id = ?",
      )
      .run(state, settlementJson ?? null, attemptId);

  const closeReserved = (attemptId: string, reason: string, at: number) => {
    const closeId = NodeCrypto.randomUUID();
    db.prepare(
      `UPDATE factory_accounting_attempt SET state = 'closed', close_id = ?, close_reason = ?, closed_at = ?
       WHERE attempt_id = ? AND state = 'reserved'`,
    ).run(closeId, reason, at, attemptId);
    return closeId;
  };

  /**
   * Binds one stable attempt ID to a saved receipt and exact native key before eligibility. A
   * receipt gains another attempt only through an explicit link to its single latest predecessor.
   */
  const identify = (input: FactoryIdentifyInput) =>
    attempt("identify", () => {
      const { receiptId, nativeKey: key, binding: selected, after } = decode.identify(input);
      const at = decode.instant(clock());
      const bindingJson = JSON.stringify(canonical(selected));
      const nativeKey = factoryTargetOf(key);
      const linkJson = after === undefined ? null : JSON.stringify(after);
      return locked(() => {
        const verified = receiptOf(receiptId);
        if (verified === undefined) return refused("receipt-missing");
        const { receipt } = verified;
        const conflict = (row: Row) =>
          ({ outcome: "conflict", attemptId: String(row.attempt_id) }) as const;
        // Pi gives a task one entry, so the other entry of an identified slot is a conflict.
        const existing = db
          .prepare(
            "SELECT * FROM factory_accounting_attempt WHERE json_remove(native_key, '$[2]') = json_remove(?, '$[2]')",
          )
          .get(nativeKey);
        if (existing !== undefined) {
          if (
            existing.native_key !== nativeKey ||
            existing.receipt_id !== receiptId ||
            existing.binding_json !== bindingJson
          ) {
            return conflict(existing);
          }
          if (existing.link_json !== linkJson) return conflict(existing);
          return { outcome: "replayed", attemptId: String(existing.attempt_id) } as const;
        }
        const { actor } = parsed(decode.actor, receipt.envelope_json)!;
        if (selected.mode === "interactive" && actor.kind !== "person") {
          return refused("interactive-not-permitted");
        }
        const latest = db
          .prepare(
            "SELECT attempt_id FROM factory_accounting_attempt WHERE receipt_id = ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(receiptId);
        if (latest !== undefined && after === undefined) return conflict(latest);
        if (after !== undefined) {
          const prior = attemptRow(after.attemptId);
          if (prior === undefined) return refused("predecessor-unknown");
          if (prior.receipt_id !== receiptId) return refused("predecessor-mismatch");
          const successor = db
            .prepare("SELECT attempt_id FROM factory_accounting_attempt WHERE prior_attempt_id = ?")
            .get(after.attemptId);
          if (successor !== undefined) return conflict(successor);
          if (!linkReady(after.kind, prior)) return refused("predecessor-not-ready");
          if (
            prior.binding_json !== bindingJson ||
            conversationOf(prior.native_key) !== conversationOf(nativeKey) ||
            (after.kind === "next-round"
              ? prior.native_key !== factoryTargetOf(after.predecessor)
              : prior.close_id !== after.closeId)
          ) {
            return refused("predecessor-mismatch");
          }
        }
        const attemptId = NodeCrypto.randomUUID();
        const identity: Row = {
          attempt_id: attemptId,
          receipt_id: receiptId,
          receipt_fingerprint: String(receipt.fingerprint),
          native_key: nativeKey,
          store_id: key.storeId,
          binding_json: bindingJson,
          prior_attempt_id: after?.attemptId ?? null,
          link_json: linkJson,
          identified_at: at,
        };
        db.prepare(
          `INSERT INTO factory_accounting_attempt (${IDENTIFIED.join(", ")}, identification_digest, state)
           VALUES (${IDENTIFIED.map(() => "?").join(", ")}, ?, 'identified')`,
        ).run(...IDENTIFIED.map((c) => identity[c]!), identityOf(identity, verified.saved));
        return { outcome: "identified", attemptId } as const;
      });
    });

  /**
   * Records the destination's assignment of an identified attempt once, on a current grant. A
   * continuation needs a still-ready predecessor and keeps its owner, payer, route and upstream, and
   * a next round also its grant.
   */
  const assign = (input: FactoryAssignment) =>
    attempt("assign", () => {
      const decoded = decode.assignment(input);
      const assignment = { ...decoded, binding: canonical(decoded.binding) };
      const json = JSON.stringify(assignment);
      const at = decode.instant(clock());
      return locked(() => {
        const row = attemptRow(assignment.attemptId);
        if (row === undefined) return refused("unknown-attempt");
        const receipt = receiptOf(String(row.receipt_id))?.receipt;
        if (receipt === undefined) throw corrupt();
        if (row.assignment_json !== null) {
          return { outcome: row.assignment_json === json ? "replayed" : "conflict" } as const;
        }
        if (row.state !== "identified") return refused("not-identified");
        if (!assignedTo(row, receipt, assignment)) return refused("assignment-mismatch");
        if (revoked(assignment.grantRef)) return refused("grant-revoked");
        const link = parsed(decode.link, row.link_json);
        if (link !== null) {
          const prior = attemptRow(link.attemptId);
          const previous = prior === undefined ? null : assignmentOf(prior);
          if (prior === undefined || previous === null) throw corrupt();
          if (!linkReady(link.kind, prior)) return refused("predecessor-changed");
          if (
            previous.owner !== assignment.owner ||
            payerKey(previous.payer) !== payerKey(assignment.payer) ||
            previous.routeId !== assignment.routeId ||
            previous.providerInstanceId !== assignment.providerInstanceId ||
            (link.kind === "next-round" && previous.grantRef !== assignment.grantRef)
          ) {
            return refused("route-changed");
          }
        }
        const digest = sealOf({ ...row, assignment_json: json, assigned_at: at });
        db.prepare(
          `UPDATE factory_accounting_attempt SET assignment_json = ?, assigned_at = ?, assignment_digest = ?
           WHERE attempt_id = ? AND state = 'identified'`,
        ).run(json, at, digest, assignment.attemptId);
        return { outcome: "assigned" } as const;
      });
    });

  /** Records an immutable policy revision and makes it current; an ID never changes its terms. */
  const setPolicy = (input: FactoryBudgetPolicy) =>
    attempt("setPolicy", () => {
      const policy = decode.policy(input);
      const key = payerKey(policy.payer);
      const json = JSON.stringify(policy);
      return locked(() => {
        const stored = db
          .prepare("SELECT policy_json FROM factory_accounting_policy WHERE policy_id = ?")
          .get(policy.policyId);
        if (stored !== undefined) {
          const current =
            stored.policy_json === json && policyOf(key)?.policyId === policy.policyId;
          return { outcome: current ? "replayed" : "conflict" } as const;
        }
        db.prepare(
          `INSERT INTO factory_accounting_policy VALUES
             (?, ?, ?, (SELECT coalesce(max(revision), 0) + 1 FROM factory_accounting_policy))`,
        ).run(policy.policyId, key, json);
        return { outcome: "set" } as const;
      });
    });

  /**
   * Reserves only on current evidence matching the attempt's assignment, a released instance and the
   * payer's budget.
   */
  const reserve = (input: FactoryReserveInput) =>
    attempt("reserve", () => {
      const decoded = decode.reserve(input);
      const evidence = {
        ...decoded.eligibility,
        capabilities: sorted(decoded.eligibility.capabilities),
      };
      const request = { ...decoded, eligibility: evidence };
      const at = decode.instant(clock());
      const wait = (reason: string) => ({ outcome: "wait", reason }) as const;
      return locked(() => {
        const row = attemptRow(request.attemptId);
        if (row === undefined) return wait("unknown-attempt");
        const attemptId = String(row.attempt_id);

        const receipt = receiptOf(String(row.receipt_id))?.receipt;
        if (receipt === undefined) throw corrupt();
        const generation = generationOf(receipt);
        if (generation > 0) return wait("held");
        if (row.state === "reserved") {
          const stored = parsed(decode.reserve, row.reservation_json)!;
          return row.reservation_json === JSON.stringify(request)
            ? ({ outcome: "replayed", attemptId, expiresAt: expiresAtOf(stored) } as const)
            : ({ outcome: "conflict", attemptId } as const);
        }
        if (row.state !== "identified") return wait(`attempt-${String(row.state)}`);
        const gap = evidenceGap(row, receipt, request, generation);
        if (gap !== null) return wait(gap);
        if (revoked(evidence.grant.ref)) return wait("grant-revoked");
        // Evidence follows both identification and assignment, also if the clock stepped back.
        const since = assignedSince(row);
        if (evidence.checkedAt < since || evidence.checkedAt > at) {
          return wait("evidence-stale");
        }
        if (evidence.grant.expiresAt <= at) return wait("grant-expired");
        if (request.validUntil <= at) return wait("validity-expired");

        const key = payerKey(evidence.payer);
        const policy = policyOf(key);
        if (policy === null) return wait("budget-policy-missing");
        if (policy.policyId !== request.policyId) return wait("policy-changed");
        const { tokens, cash } = request.bound;
        const tokenCap = policy.tokens.kind === "cap" ? policy.tokens.max : null;
        const cashCap = policy.cash.kind === "cap" ? policy.cash : null;
        if (
          (tokenCap !== null && tokens === null) ||
          (cashCap !== null &&
            (evidence.payer.kind === "pool" || cash === null || cash.currency !== cashCap.currency))
        ) {
          return wait("budget-unenforceable");
        }
        const usage = usageOf(key);
        if (usage.attempts >= policy.maxAttempts) return wait("attempts-exhausted");
        if (usage.concurrent >= policy.maxConcurrent) return wait("concurrency");
        for (const [used, bound, cap] of [
          [usage.tokens, tokens, tokenCap],
          [usage.cash, cash?.maxMinor ?? null, cashCap?.maxMinor ?? null],
        ] as const) {
          if (cap === null) continue;
          if (used === null || bound === null) return wait("budget-unenforceable");
          if (!Number.isSafeInteger(used + bound)) return wait("unsafe-arithmetic");
          if (used + bound > cap) return wait("budget-exhausted");
        }

        const json = JSON.stringify(request);
        const digest = sealOf({
          ...row,
          payer_key: key,
          grant_ref: evidence.grant.ref,
          reservation_json: json,
        });
        db.prepare(
          `UPDATE factory_accounting_attempt SET state = 'reserved', payer_key = ?, grant_ref = ?,
             reservation_json = ?, assignment_digest = ? WHERE attempt_id = ? AND state = 'identified'`,
        ).run(key, evidence.grant.ref, json, digest, attemptId);
        return { outcome: "reserved", attemptId, expiresAt: expiresAtOf(request) } as const;
      });
    });

  /** Closes a reservation so a later lookup can prove absence. Closing never releases its bound. */
  const close = (attemptId: string, reason: typeof CloseReason.Type) =>
    attempt("close", () => {
      const request = decode.close({ attemptId, reason });
      const at = decode.instant(clock());
      return locked(() => {
        const row = attemptRow(request.attemptId);
        if (row === undefined) return refused("unknown-attempt");
        if (row.close_id !== null) {
          const closeId = String(row.close_id);
          return { outcome: "replayed", closeId, closedAt: Number(row.closed_at) } as const;
        }
        if (row.state !== "reserved") return refused("not-reserved");
        const reservation = parsed(decode.reserve, row.reservation_json)!;
        if (request.reason === "expired" && at < expiresAtOf(reservation)) {
          return refused("not-expired");
        }
        const closeId = closeReserved(request.attemptId, request.reason, at);
        return { outcome: "closed", closeId, closedAt: at } as const;
      });
    });

  /**
   * Ends an attempt that never reserved, such as a continuation blocked for good. It sent and counts
   * nothing, starts nothing later, and keeps its link, so its predecessor gains no other successor.
   */
  const withdraw = (attemptId: string) =>
    attempt("withdraw", () => {
      const id = decode.ref(attemptId);
      return locked(() => {
        const row = attemptRow(id);
        if (row === undefined) return refused("unknown-attempt");
        if (row.state === "withdrawn") return { outcome: "replayed" } as const;
        if (row.state !== "identified") return refused("not-identified");
        setState(id, "withdrawn");
        return { outcome: "withdrawn" } as const;
      });
    });

  const revokeGrant = (grantRef: string) =>
    attempt("revokeGrant", () => {
      const ref = decode.ref(grantRef);
      const at = decode.instant(clock());
      return locked(() => {
        db.prepare(
          "INSERT INTO factory_accounting_revocation VALUES (?, ?) ON CONFLICT DO NOTHING",
        ).run(ref, at);
        const open = db
          .prepare(
            "SELECT attempt_id FROM factory_accounting_attempt WHERE grant_ref = ? AND state = 'reserved'",
          )
          .all(ref)
          .map((row) => String(row.attempt_id));
        for (const attemptId of open) closeReserved(attemptId, "revoked", at);
        return { closed: open };
      });
    });

  /**
   * Applies a lookup of a closed attempt. Only post-close absence from its store releases budget;
   * consumption seen after proven absence reopens the whole bound once and stays visible.
   */
  const recordLookup = (input: FactoryAttemptLookup) =>
    attempt("recordLookup", () => {
      const lookup = decode.lookup(input);
      const at = decode.instant(clock());
      return locked(() => {
        const row = attemptRow(lookup.attemptId);
        if (row === undefined) return refused("unknown-attempt");
        if (lookup.storeId !== row.store_id) return refused("store-mismatch");
        if (row.close_id === null || lookup.closeId !== row.close_id) {
          return refused("unmatched-close");
        }
        if (lookup.observedAt <= Number(row.closed_at) || lookup.observedAt > at) {
          return refused("stale-lookup");
        }
        const absent = lookup.result === "absent";
        if (row.state === "closed") {
          const next = absent ? "not-sent" : "uncertain";
          setState(lookup.attemptId, next);
          return { outcome: next } as const;
        }
        if (absent) {
          return row.state === "not-sent"
            ? ({ outcome: "replayed" } as const)
            : recordConflict(lookup.attemptId, { result: lookup.result }, at);
        }
        if (row.state !== "not-sent") return { outcome: "replayed" } as const;
        setState(lookup.attemptId, "uncertain");
        recordConflict(lookup.attemptId, { result: lookup.result }, at);
        return { outcome: "uncertain" } as const;
      });
    });

  /** Records the terminal result once. A differing result is kept beside the first, never added. */
  const settle = (input: FactorySettlement) =>
    attempt("settle", () => {
      const settlement = decode.settlement(input);
      const at = decode.instant(clock());
      return locked(() => {
        const row = attemptRow(settlement.attemptId);
        if (row === undefined) return refused("unknown-attempt");
        if (settlement.storeId !== row.store_id) return refused("store-mismatch");
        const reservation = parsed(decode.reserve, row.reservation_json);
        if (reservation === null) return refused("not-reserved");
        const { cost } = settlement;
        const currency = reservation.bound.cash?.currency;
        if (cost.kind !== "none" && currency !== undefined && cost.currency !== currency) {
          return refused("wrong-unit");
        }
        const json = JSON.stringify(settlement);
        if (row.state === "settled") {
          return row.settlement_json === json
            ? ({ outcome: "replayed" } as const)
            : recordConflict(settlement.attemptId, settlement, at);
        }
        setState(settlement.attemptId, "settled", json);
        // A result after proven absence settles the attempt and keeps the contradicted proof visible.
        return row.state === "not-sent"
          ? recordConflict(settlement.attemptId, { result: "absent" }, at)
          : ({ outcome: "settled" } as const);
      });
    });

  const inspect = (attemptId: string) =>
    attempt("inspect", () => {
      const id = decode.ref(attemptId);
      return locked(() => {
        const row = attemptRow(id);
        if (row === undefined) return null;
        if (receiptOf(String(row.receipt_id)) === undefined) throw corrupt();
        const reservation = parsed(decode.reserve, row.reservation_json);
        const link = parsed(decode.link, row.link_json);
        return {
          attemptId: id,
          receiptId: String(row.receipt_id),
          state: row.state as FactoryAttemptState,
          after: link === null ? null : { kind: link.kind, attemptId: link.attemptId },
          assignment: assignmentOf(row),
          payer: reservation?.eligibility.payer ?? null,
          quota: reservation?.eligibility.quota ?? null,
          closeId: row.close_id === null ? null : String(row.close_id),
          settlement: parsed(decode.settlement, row.settlement_json),
          conflicts: conflictsOf(id).length,
        };
      }, "BEGIN");
    });

  const usage = (payer: FactoryPayer) =>
    attempt("usage", () => {
      const key = payerKey(decode.payer(payer));
      return locked(() => {
        const total = usageOf(key);
        if ([total.tokens, total.cash].some((n) => n !== null && !Number.isSafeInteger(n))) {
          throw new Error("Unsafe Factory usage total");
        }
        return total;
      }, "BEGIN");
    });

  /**
   * Proves one open reservation inside the caller's transaction, which must hold `BEGIN IMMEDIATE`
   * across its own Stop verdict, this read and the handoff. It never begins, ends or writes, reads
   * no clock, grants nothing alone, and leaves every reservation counted.
   */
  const reservationProof = (attemptId: string, at: number) => {
    const unavailable = (reason: string) => ({ outcome: "unavailable", reason }) as const;
    if (!db.isTransaction) return unavailable("no-transaction");
    if (!isInstant(at)) return unavailable("invalid-instant");
    if (!isIntakeV1() || !isExactSchema()) return unavailable("unknown-intake");
    const row = isRef(attemptId) ? attemptRow(attemptId) : undefined;
    if (row === undefined) return unavailable("unknown-attempt");
    try {
      const verified = receiptOf(String(row.receipt_id), true);
      if (verified === undefined) throw corrupt();
      const { receipt, lineageReady } = verified;
      const generation = generationOf(receipt);
      if (generation > 0) return refused("held");
      if (row.state !== "reserved") return refused(`attempt-${String(row.state)}`);
      if (row.close_id !== null) return refused("attempt-closed");
      if (row.close_reason !== null || row.closed_at !== null) return refused("invalid-evidence");
      const reservation = parsed(decode.reserve, row.reservation_json)!;
      const assignment = assignmentOf(row)!;
      const evidence = reservation.eligibility;
      if (
        reservation.attemptId !== attemptId ||
        row.payer_key !== payerKey(evidence.payer) ||
        row.grant_ref !== evidence.grant.ref ||
        !assignedTo(row, receipt, assignment)
      ) {
        return refused("ledger-mismatch");
      }
      if (revoked(evidence.grant.ref)) return refused("grant-revoked");
      if (contradicted(row.receipt_id)) return refused("contradicted");
      if (!lineageReady) return refused("predecessor-changed");
      const gap = evidenceGap(row, receipt, reservation, generation);
      if (gap !== null) return refused(gap);
      const policy = policyOf(String(row.payer_key));
      if (policy === null) return refused("budget-policy-missing");
      if (policy.policyId !== reservation.policyId) return refused("policy-changed");
      if (evidence.checkedAt < assignedSince(row)) return refused("evidence-stale");
      const notBefore = evidence.checkedAt;
      const expiresAt = expiresAtOf(reservation);
      if (at < notBefore) return refused("clock-behind");
      if (at >= expiresAt) return refused("expired");
      // The prompt, its fingerprint and the client's request key stay behind the seal.
      const { fingerprint: _f, sourceNamespace: _s, requestId: _r, ...assigned } = assignment;
      return {
        outcome: "proven",
        ...assigned,
        policyId: reservation.policyId,
        storeId: String(row.store_id),
        target: String(row.native_key),
        generation,
        epoch: reservation.session.epoch,
        notBefore,
        expiresAt,
        seal: String(row.assignment_digest),
      } as const;
    } catch {
      return refused("invalid-evidence");
    }
  };

  return {
    reservationProof,
    identify,
    assign,
    setPolicy,
    reserve,
    close,
    withdraw,
    revokeGrant,
    recordLookup,
    settle,
    inspect,
    usage,
  };
});
