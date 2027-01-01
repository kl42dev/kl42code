// @effect-diagnostics nodeBuiltinImport:off - Accounting shares the caller's synchronous connection to the private intake file.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";

import { FactoryNativeSlot, factoryTargetOf } from "@t3tools/contracts/factoryProtocol";
import {
  accountingDecode,
  assignedSince,
  Binding,
  CONTROL_VERSION,
  conversationOf,
  corrupt,
  expiresAtOf,
  type FactoryAssignment,
  type FactoryAttemptBinding,
  type FactoryBudgetPolicy,
  FactoryIntakeFileRefusal,
  type FactoryPayer,
  type FactoryReserveInput,
  type FactorySettlement,
  fileIdentity,
  fileVersion,
  IDENTIFIED,
  identityOf,
  Instant,
  Link,
  type OpenedFile,
  parsed,
  Payer,
  payerKey,
  Ref,
  requireOpenedFile,
  reservationReader,
  type Row,
  sealOf,
  Settlement,
} from "@t3tools/provider-pi-durable/factory-control";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export type {
  FactoryAssignment,
  FactoryAttemptBinding,
  FactoryAttemptLink,
  FactoryBudgetPolicy,
  FactoryEligibility,
  FactoryPayer,
  FactoryReserveInput,
  FactorySettlement,
} from "@t3tools/provider-pi-durable/factory-control";

const IdentifyInput = Schema.Struct({
  receiptId: Ref,
  nativeKey: FactoryNativeSlot,
  binding: Binding,
  after: Schema.optionalKey(Link),
});
export type FactoryIdentifyInput = typeof IdentifyInput.Type;

const Lookup = Schema.Struct({
  attemptId: Ref,
  storeId: Ref,
  closeId: Ref,
  observedAt: Instant,
  result: Schema.Literals(["absent", "consumed"]),
});
export type FactoryAttemptLookup = typeof Lookup.Type;

const CloseReason = Schema.Literals(["expired", "revoked", "binding-changed", "stop", "released"]);

const strict = { onExcessProperty: "error" } as const;
const decode = {
  ...accountingDecode,
  identify: Schema.decodeUnknownSync(IdentifyInput, strict),
  close: Schema.decodeUnknownSync(Schema.Struct({ attemptId: Ref, reason: CloseReason })),
  lookup: Schema.decodeUnknownSync(Lookup),
  conflict: Schema.decodeUnknownSync(
    Schema.Union([Settlement, Schema.Struct({ result: Lookup.fields.result })]),
  ),
  payer: Schema.decodeUnknownSync(Payer),
  ref: Schema.decodeUnknownSync(Ref),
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

const sorted = (values: ReadonlyArray<string>) => [...new Set(values)].toSorted();
const canonical = (binding: FactoryAttemptBinding) => ({
  ...binding,
  capabilities: sorted(binding.capabilities),
});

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
 * Binds the T3 accounting ledger to a caller-owned connection on the exact private v2 intake file,
 * at its actual path and proven store incarnation. Every mutation is one short `BEGIN IMMEDIATE`
 * transaction with no I/O, callback or await inside; the injected clock is read before the lock.
 */
export const bind = Effect.fn("FactoryAccounting.bind")(function* (
  db: NodeSqlite.DatabaseSync,
  clock: () => number,
) {
  const attempt = <A>(operation: string, run: () => A) =>
    Effect.try({ try: run, catch: (cause) => new FactoryAccountingError({ operation, cause }) });
  const transaction = <A>(begin: string, body: () => A) => {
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
  const path = db.location() ?? "";
  const file = yield* attempt("bind", () =>
    transaction("BEGIN", (): OpenedFile => {
      const version = fileVersion(db);
      if (version !== CONTROL_VERSION)
        throw new FactoryIntakeFileRefusal({
          reason: version === 1 ? "upgrade-required" : "incomplete",
        });
      const meta = db.prepare("SELECT store_incarnation FROM factory_intake_meta").get();
      const opened = {
        identity: fileIdentity(path),
        storeIncarnation: String(meta?.store_incarnation),
      };
      requireOpenedFile(db, path, opened);
      return opened;
    }),
  );
  // Every transaction and proof first re-proves the exact file, version and schema it bound.
  const locked = <A>(body: () => A, begin = "BEGIN IMMEDIATE") =>
    transaction(begin, () => {
      requireOpenedFile(db, path, file);
      return body();
    });
  const {
    reservationProof,
    attemptRow,
    conflictsOf,
    receiptOf,
    assignmentOf,
    revoked,
    policyOf,
    linkReady,
    assignedTo,
    controlGap,
    claimGap,
    evidenceGap,
  } = reservationReader(db, path, file);

  const refused = (reason: string) => ({ outcome: "refused", reason }) as const;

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
   * Reserves only on current evidence matching the attempt's assignment, the instance's current
   * owner and open generation, a claimed receipt and the payer's budget. Any wait writes nothing.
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

        const verified = receiptOf(String(row.receipt_id));
        if (verified === undefined) throw corrupt();
        const { receipt, control } = verified;
        const current = controlGap(control, request) ?? claimGap(receipt, row, control);
        if (current !== null) return wait(current);
        if (row.state === "reserved") {
          const stored = parsed(decode.reserve, row.reservation_json)!;
          return row.reservation_json === JSON.stringify(request)
            ? ({ outcome: "replayed", attemptId, expiresAt: expiresAtOf(stored) } as const)
            : ({ outcome: "conflict", attemptId } as const);
        }
        if (row.state !== "identified") return wait(`attempt-${String(row.state)}`);
        const gap = evidenceGap(row, receipt, request);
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
