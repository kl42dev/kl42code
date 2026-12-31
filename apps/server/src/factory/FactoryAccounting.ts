// @effect-diagnostics nodeBuiltinImport:off - Accounting shares the caller's synchronous connection to the private intake file.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Opaque printable references only: labels, emails, endpoints and credentials never belong here.
const Ref = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,200}$/u));
const Positive = Schema.Int.check(Schema.isGreaterThan(0));
const Instant = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));
const Kind = Schema.Literal;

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
  mode: Schema.Literals(["interactive", "unattended"]),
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

const IdentifyInput = Schema.Struct({
  receiptId: Ref,
  nativeKey: Schema.Struct({
    storeId: Ref,
    storageId: Ref,
    conversationId: Ref,
    taskId: Ref,
    harnessAttempt: Positive,
  }),
  binding: Binding,
});
export type FactoryIdentifyInput = typeof IdentifyInput.Type;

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
  cost: Schema.Union([
    Schema.Struct({
      kind: Schema.Literals(["billed", "estimate"]),
      currency: Currency,
      minor: Instant,
    }),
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

const decode = {
  identify: Schema.decodeUnknownSync(IdentifyInput),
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
  | "not-sent";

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
 * schema transition waits for the coordinated F2/F4/F6/F8 contract.
 */
export const FACTORY_ACCOUNTING_FIXTURE_SQL = `
CREATE TABLE factory_accounting_attempt (
  attempt_id TEXT PRIMARY KEY,
  receipt_id TEXT NOT NULL UNIQUE REFERENCES factory_intake_receipt(receipt_id),
  receipt_fingerprint TEXT NOT NULL,
  native_key TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL,
  binding_json TEXT NOT NULL,
  identified_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('identified', 'reserved', 'closed', 'uncertain', 'settled', 'not-sent')),
  payer_key TEXT,
  grant_ref TEXT,
  reservation_json TEXT,
  close_id TEXT,
  close_reason TEXT,
  closed_at INTEGER,
  settlement_json TEXT
);
CREATE INDEX factory_accounting_attempt_payer ON factory_accounting_attempt (payer_key);
CREATE TABLE factory_accounting_conflict (
  attempt_id TEXT NOT NULL REFERENCES factory_accounting_attempt(attempt_id),
  evidence_json TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, evidence_json)
);
CREATE TABLE factory_accounting_policy (payer_key TEXT PRIMARY KEY, policy_json TEXT NOT NULL);
CREATE TABLE factory_accounting_revocation (grant_ref TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL)`;

const INTAKE_APPLICATION_ID = 0x54334649;
const INTAKE_TABLES = ["instance", "receipt", "envelope", "stop"].map((t) => `factory_intake_${t}`);
const ACCOUNTING_SCHEMA = new Map(
  FACTORY_ACCOUNTING_FIXTURE_SQL.split(";").map((sql) => {
    const statement = sql.trim();
    return [/^CREATE (?:TABLE|INDEX) (\w+)/u.exec(statement)![1]!, statement] as const;
  }),
);

type Row = Record<string, NodeSqlite.SQLOutputValue>;
const parsed = <A>(decoder: (value: unknown) => A, value: NodeSqlite.SQLOutputValue | undefined) =>
  value === null || value === undefined ? null : decoder(JSON.parse(String(value)));
const payerKey = (payer: FactoryPayer) => JSON.stringify([payer.kind, payer.ref]);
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
 * an estimate never lowers it, and conflicting evidence counts once at its maximum.
 */
const chargeOf = (row: Row, conflicts: ReadonlyArray<Row>, currency: string | null) => {
  const reservation = parsed(decode.reserve, row.reservation_json);
  const evidence = [row.settlement_json, ...conflicts.map((c) => c.evidence_json)].flatMap(
    (value) => parsed(decode.conflict, value) ?? [],
  );
  const open = row.state === "reserved" || row.state === "closed" || row.state === "uncertain";
  if (reservation === null || (row.state === "not-sent" && evidence.length === 0)) {
    return { attempts: 0, concurrent: 0, tokens: 0, cash: 0 };
  }
  const { tokens: tokenBound, cash } = reservation.bound;
  const cashBound = cash?.currency === currency ? cash.maxMinor : null;
  const charges = [...(open ? [null] : []), ...evidence].map((item) => {
    const settled = item !== null && "usage" in item ? item : null;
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
  const locked = <A>(body: () => A, begin = "BEGIN IMMEDIATE") => {
    db.exec(begin);
    try {
      const applicationId = db.prepare("PRAGMA application_id").get()?.application_id;
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (applicationId !== INTAKE_APPLICATION_ID || version !== 1) {
        throw new Error("Not a Factory intake file");
      }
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
      const rows = db
        .prepare("SELECT name, sql FROM sqlite_schema WHERE name GLOB 'factory_*' AND sql NOTNULL")
        .all();
      const names = new Set(rows.map((row) => String(row.name)));
      if (
        !INTAKE_TABLES.every((name) => names.has(name)) ||
        names.size !== INTAKE_TABLES.length + ACCOUNTING_SCHEMA.size ||
        rows.some((row) => {
          const expected = ACCOUNTING_SCHEMA.get(String(row.name));
          return expected !== undefined && expected !== row.sql;
        })
      ) {
        throw new Error("Factory accounting tables are not installed on this intake file");
      }
    }, "BEGIN"),
  );

  const attemptRow = (attemptId: string) =>
    db.prepare("SELECT * FROM factory_accounting_attempt WHERE attempt_id = ?").get(attemptId);
  const conflictsOf = (attemptId: string) =>
    db.prepare("SELECT * FROM factory_accounting_conflict WHERE attempt_id = ?").all(attemptId);
  const policyOf = (key: string) =>
    parsed(
      decode.policy,
      db.prepare("SELECT policy_json FROM factory_accounting_policy WHERE payer_key = ?").get(key)
        ?.policy_json,
    );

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

  const closeReserved = (attemptId: string, reason: string, at: number) => {
    const closeId = NodeCrypto.randomUUID();
    db.prepare(
      `UPDATE factory_accounting_attempt SET state = 'closed', close_id = ?, close_reason = ?, closed_at = ?
       WHERE attempt_id = ? AND state = 'reserved'`,
    ).run(closeId, reason, at, attemptId);
    return closeId;
  };

  /** Binds one stable attempt ID to a saved receipt and exact native key before eligibility. */
  const identify = (input: FactoryIdentifyInput) =>
    attempt("identify", () => {
      const { receiptId, nativeKey: key, binding: selected } = decode.identify(input);
      const at = decode.instant(clock());
      const capabilities = [...new Set(selected.capabilities)].toSorted();
      const bindingJson = JSON.stringify({ ...selected, capabilities });
      const nativeKey = JSON.stringify([
        key.storeId,
        key.storageId,
        key.conversationId,
        key.taskId,
        key.harnessAttempt,
      ]);
      return locked(() => {
        const receipt = db
          .prepare(
            "SELECT fingerprint, envelope_json FROM factory_intake_receipt WHERE receipt_id = ?",
          )
          .get(receiptId);
        if (receipt === undefined)
          return { outcome: "refused", reason: "receipt-missing" } as const;
        const existing =
          db
            .prepare("SELECT * FROM factory_accounting_attempt WHERE native_key = ?")
            .get(nativeKey) ??
          db
            .prepare("SELECT * FROM factory_accounting_attempt WHERE receipt_id = ?")
            .get(receiptId);
        if (existing !== undefined) {
          const same =
            existing.receipt_id === receiptId &&
            existing.native_key === nativeKey &&
            existing.binding_json === bindingJson;
          const attemptId = String(existing.attempt_id);
          return { outcome: same ? "replayed" : "conflict", attemptId } as const;
        }
        const { actor } = decode.actor(JSON.parse(String(receipt.envelope_json)));
        if (selected.mode === "interactive" && actor.kind !== "person") {
          return { outcome: "refused", reason: "interactive-not-permitted" } as const;
        }
        const attemptId = NodeCrypto.randomUUID();
        db.prepare(
          `INSERT INTO factory_accounting_attempt (attempt_id, receipt_id, receipt_fingerprint, native_key,
             store_id, binding_json, identified_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'identified')`,
        ).run(
          attemptId,
          receiptId,
          String(receipt.fingerprint),
          nativeKey,
          key.storeId,
          bindingJson,
          at,
        );
        return { outcome: "identified", attemptId } as const;
      });
    });

  const setPolicy = (input: FactoryBudgetPolicy) =>
    attempt("setPolicy", () => {
      const policy = decode.policy(input);
      locked(() =>
        db
          .prepare(
            "INSERT INTO factory_accounting_policy VALUES (?, ?) ON CONFLICT DO UPDATE SET policy_json = excluded.policy_json",
          )
          .run(payerKey(policy.payer), JSON.stringify(policy)),
      );
    });

  /** Reserves only on matching current evidence, a released instance and the payer's budget. */
  const reserve = (input: FactoryReserveInput) =>
    attempt("reserve", () => {
      const request = decode.reserve(input);
      const at = decode.instant(clock());
      const evidence = request.eligibility;
      const wait = (reason: string) => ({ outcome: "wait", reason }) as const;
      return locked(() => {
        const row = attemptRow(request.attemptId);
        if (row === undefined) return wait("unknown-attempt");
        const attemptId = String(row.attempt_id);

        const receipt = db
          .prepare(
            "SELECT instance_id, environment_id, fingerprint FROM factory_intake_receipt WHERE receipt_id = ?",
          )
          .get(String(row.receipt_id));
        if (receipt === undefined || receipt.fingerprint !== row.receipt_fingerprint) {
          throw new Error("Factory receipt changed under its attempt");
        }
        const instance = db
          .prepare("SELECT last_generation FROM factory_intake_instance WHERE instance_id = ?")
          .get(String(receipt.instance_id));
        const stops = db
          .prepare("SELECT status FROM factory_intake_stop WHERE instance_id = ?")
          .all(String(receipt.instance_id));
        if (instance === undefined || stops.some((stop) => stop.status !== "pending")) {
          throw new Error("Unknown Factory instance control state");
        }
        if (stops.length > 0) return wait("held");
        if (row.state === "reserved") {
          const stored = parsed(decode.reserve, row.reservation_json)!;
          return row.reservation_json === JSON.stringify(request)
            ? ({ outcome: "replayed", attemptId, expiresAt: expiresAtOf(stored) } as const)
            : ({ outcome: "conflict", attemptId } as const);
        }
        if (row.state !== "identified") return wait(`attempt-${String(row.state)}`);

        const binding = parsed(decode.binding, row.binding_json)!;
        const { target } = binding;
        if (
          evidence.attemptId !== attemptId ||
          evidence.destination !== receipt.environment_id ||
          evidence.driver !== binding.driver ||
          evidence.model !== binding.model ||
          !binding.capabilities.every((capability) => evidence.capabilities.includes(capability)) ||
          (target.kind !== "pool" && evidence.providerInstanceId !== target.providerInstanceId)
        ) {
          return wait("evidence-mismatch");
        }
        if (!payerMatches(target, evidence.payer)) return wait("payer-substitution");
        if (evidence.generation !== Number(instance.last_generation)) {
          return wait("stale-generation");
        }
        if (evidence.epoch !== request.session.epoch) return wait("stale-epoch");
        if (evidence.storeId !== row.store_id || request.session.storeId !== row.store_id) {
          return wait("store-mismatch");
        }
        const revoked = db.prepare(
          "SELECT 1 FROM factory_accounting_revocation WHERE grant_ref = ?",
        );
        if (revoked.get(evidence.grant.ref) !== undefined) return wait("grant-revoked");
        if (evidence.checkedAt < Number(row.identified_at) || evidence.checkedAt > at) {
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

        db.prepare(
          `UPDATE factory_accounting_attempt SET state = 'reserved', payer_key = ?, grant_ref = ?,
             reservation_json = ? WHERE attempt_id = ? AND state = 'identified'`,
        ).run(key, evidence.grant.ref, JSON.stringify(request), attemptId);
        return { outcome: "reserved", attemptId, expiresAt: expiresAtOf(request) } as const;
      });
    });

  /** Closes a reservation so a later lookup can prove absence. Closing never releases its bound. */
  const close = (
    attemptId: string,
    reason: "expired" | "revoked" | "binding-changed" | "stop" | "released",
  ) =>
    attempt("close", () => {
      const at = decode.instant(clock());
      return locked(() => {
        const row = attemptRow(attemptId);
        if (row === undefined) return { outcome: "refused", reason: "unknown-attempt" } as const;
        if (row.close_id !== null) {
          const closeId = String(row.close_id);
          return { outcome: "replayed", closeId, closedAt: Number(row.closed_at) } as const;
        }
        if (row.state !== "reserved")
          return { outcome: "refused", reason: "not-reserved" } as const;
        const reservation = parsed(decode.reserve, row.reservation_json)!;
        if (reason === "expired" && at < expiresAtOf(reservation)) {
          return { outcome: "refused", reason: "not-expired" } as const;
        }
        const closeId = closeReserved(attemptId, reason, at);
        return { outcome: "closed", closeId, closedAt: at } as const;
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

  /** Applies a lookup of a closed attempt. Only post-close absence from its store releases budget. */
  const recordLookup = (input: FactoryAttemptLookup) =>
    attempt("recordLookup", () => {
      const lookup = decode.lookup(input);
      const at = decode.instant(clock());
      const refused = (reason: string) => ({ outcome: "refused", reason }) as const;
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
        if (row.state === "closed") {
          const next = lookup.result === "absent" ? "not-sent" : "uncertain";
          db.prepare("UPDATE factory_accounting_attempt SET state = ? WHERE attempt_id = ?").run(
            next,
            lookup.attemptId,
          );
          return { outcome: next } as const;
        }
        return (row.state === "not-sent") === (lookup.result === "absent")
          ? ({ outcome: "replayed" } as const)
          : recordConflict(lookup.attemptId, { result: lookup.result }, at);
      });
    });

  /** Records the terminal result once. A differing result is kept beside the first, never added. */
  const settle = (input: FactorySettlement) =>
    attempt("settle", () => {
      const settlement = decode.settlement(input);
      const at = decode.instant(clock());
      const refused = (reason: string) => ({ outcome: "refused", reason }) as const;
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
        if (row.state === "settled" || row.state === "not-sent") {
          return row.settlement_json === json
            ? ({ outcome: "replayed" } as const)
            : recordConflict(settlement.attemptId, settlement, at);
        }
        db.prepare(
          "UPDATE factory_accounting_attempt SET state = 'settled', settlement_json = ? WHERE attempt_id = ?",
        ).run(json, settlement.attemptId);
        return { outcome: "settled" } as const;
      });
    });

  const inspect = (attemptId: string) =>
    attempt("inspect", () =>
      locked(() => {
        const row = attemptRow(attemptId);
        if (row === undefined) return null;
        const reservation = parsed(decode.reserve, row.reservation_json);
        return {
          attemptId,
          receiptId: String(row.receipt_id),
          state: row.state as FactoryAttemptState,
          payer: reservation?.eligibility.payer ?? null,
          quota: reservation?.eligibility.quota ?? null,
          closeId: row.close_id === null ? null : String(row.close_id),
          settlement: parsed(decode.settlement, row.settlement_json),
          conflicts: conflictsOf(attemptId).length,
        };
      }, "BEGIN"),
    );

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

  return { identify, setPolicy, reserve, close, revokeGrant, recordLookup, settle, inspect, usage };
});
