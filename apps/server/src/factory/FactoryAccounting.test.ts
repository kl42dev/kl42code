// @effect-diagnostics nodeBuiltinImport:off - The fixture installs prospective tables and inspects the shared intake file directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as FactoryAccounting from "./FactoryAccounting.ts";
import * as FactoryIntakeStore from "./FactoryIntakeStore.ts";

const account = { kind: "account", ref: "account-1" } as const;
const binding: FactoryAccounting.FactoryAttemptBinding = {
  driver: "piDurable",
  model: "model-1",
  capabilities: ["text"],
  mode: "unattended",
  target: { kind: "instance", providerInstanceId: "provider-1", expectedAccount: "account-1" },
};
const policy: FactoryAccounting.FactoryBudgetPolicy = {
  policyId: "policy-1",
  payer: account,
  maxAttempts: 10,
  maxConcurrent: 3,
  tokens: { kind: "cap", max: 100_000 },
  cash: { kind: "unlimited" },
};
const nativeKey = (taskId: string, storeId = "store-1") => ({
  storeId,
  storageId: "storage-1",
  conversationId: "conversation-1",
  taskId,
  harnessAttempt: 1,
});
const eligibility = (
  attemptId: string,
  overrides: Partial<FactoryAccounting.FactoryEligibility> = {},
): FactoryAccounting.FactoryEligibility => ({
  kind: "eligible",
  attemptId,
  destination: "env-1",
  providerInstanceId: "provider-1",
  driver: "piDurable",
  model: "model-1",
  routeId: "route-1",
  capabilities: ["text", "tools"],
  grant: { ref: "grant-1", expiresAt: 10_000 },
  checkedAt: 1_000,
  quota: { status: "unknown", resetAt: null },
  payer: account,
  generation: 0,
  epoch: "epoch-1",
  storeId: "store-1",
  ...overrides,
});
const reservation = (
  attemptId: string,
  overrides: Partial<FactoryAccounting.FactoryReserveInput> = {},
): FactoryAccounting.FactoryReserveInput => ({
  attemptId,
  policyId: "policy-1",
  session: { epoch: "epoch-1", storeId: "store-1" },
  eligibility: eligibility(attemptId),
  validUntil: 5_000,
  bound: { tokens: 60_000, cash: null },
  ...overrides,
});
const settlement = (
  attemptId: string,
  overrides: Partial<FactoryAccounting.FactorySettlement> = {},
): FactoryAccounting.FactorySettlement => ({
  attemptId,
  storeId: "store-1",
  outcome: "completed",
  usage: { kind: "unreported" },
  cost: { kind: "none" },
  ...overrides,
});

const forAccount = (ref: string) => {
  const payer = { kind: "account", ref } as const;
  const policyId = `policy-${ref}`;
  return {
    payer,
    binding: { ...binding, target: { ...binding.target, expectedAccount: ref } },
    policy: (overrides: Partial<FactoryAccounting.FactoryBudgetPolicy>) => ({
      ...policy,
      policyId,
      payer,
      ...overrides,
    }),
    reserve: (attemptId: string, overrides: Partial<FactoryAccounting.FactoryReserveInput> = {}) =>
      reservation(attemptId, {
        policyId,
        eligibility: eligibility(attemptId, { payer }),
        ...overrides,
      }),
  };
};

const readRows = (dbPath: string, sql: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};
const intakeRows = (dbPath: string) =>
  ["instance", "receipt", "envelope", "stop"].map((table) =>
    readRows(dbPath, `SELECT * FROM factory_intake_${table} ORDER BY rowid`),
  );

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-accounting-" });
  const dbPath = NodePath.join(root, "intake.sqlite");
  const intake = yield* FactoryIntakeStore.open(dbPath);
  // Explicit fixture-only installation; no ordinary path creates these tables.
  const installer = new NodeSqlite.DatabaseSync(dbPath);
  installer.exec(FactoryAccounting.FACTORY_ACCOUNTING_FIXTURE_SQL);
  installer.close();
  let time = 1_000;
  const connect = (timeout = 1_000) =>
    Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { timeout })),
      (handle) => Effect.sync(() => handle.close()),
    );
  const ledger = (timeout?: number) =>
    Effect.flatMap(connect(timeout), (db) => FactoryAccounting.bind(db, () => time));
  const save = (
    requestId: string,
    overrides: Partial<FactoryIntakeStore.FactoryIntakeEnvelope> = {},
  ) =>
    Effect.map(
      intake.accept({
        environmentId: "env-1",
        sourceNamespace: "client:web-1",
        requestId,
        instanceId: "instance-1",
        factoryId: "factory-1",
        revisionId: "revision-1",
        targetReservation: "conversation:main",
        delivery: "followUp",
        body: `Synthetic work ${requestId}`,
        attachments: [],
        actor: { kind: "schedule", id: "schedule-1" },
        ...overrides,
      }),
      (result) =>
        result.outcome === "conflict" ? assert.fail("conflict") : result.receipt.receiptId,
    );
  return {
    dbPath,
    intake,
    connect,
    ledger,
    save,
    setTime: (next: number) => {
      time = next;
    },
  };
});

type Ledger = Effect.Success<ReturnType<typeof FactoryAccounting.bind>>;
const identified = (store: Ledger, receiptId: string, taskId: string, attemptBinding = binding) =>
  Effect.map(
    store.identify({ receiptId, nativeKey: nativeKey(taskId), binding: attemptBinding }),
    (result) => (result.outcome === "identified" ? result.attemptId : assert.fail(result.outcome)),
  );

it.effect(
  "binds one durable attempt to a saved receipt before eligibility and keeps it across restart",
  () =>
    Effect.gen(function* () {
      const { dbPath, ledger, save } = yield* fixture;
      const first = yield* save("request-1");
      const second = yield* save("request-2");
      const person = yield* save("request-3", { actor: { kind: "person", id: "user-1" } });
      const intakeBefore = intakeRows(dbPath);

      const attemptId = yield* Effect.scoped(
        Effect.gen(function* () {
          const one = yield* ledger();
          const two = yield* ledger();
          const created = yield* identified(one, first, "task-1");
          const input = { receiptId: first, nativeKey: nativeKey("task-1"), binding };
          assert.deepStrictEqual(yield* two.identify(input), {
            outcome: "replayed",
            attemptId: created,
          });
          // Changed model, route or target, another receipt, or a second native attempt never reuse or add identity.
          for (const changed of [
            { ...input, binding: { ...binding, model: "model-2" } },
            { ...input, binding: { ...binding, target: { kind: "pool", poolRef: "pool-1" } } },
            { ...input, receiptId: second },
            { ...input, nativeKey: nativeKey("task-2") },
          ] as const) {
            assert.deepStrictEqual(yield* two.identify(changed), {
              outcome: "conflict",
              attemptId: created,
            });
          }
          assert.deepStrictEqual(yield* one.identify({ ...input, receiptId: "missing" }), {
            outcome: "refused",
            reason: "receipt-missing",
          });
          assert.deepStrictEqual(
            yield* one.identify({
              receiptId: second,
              nativeKey: nativeKey("task-3"),
              binding: { ...binding, mode: "interactive" },
            }),
            { outcome: "refused", reason: "interactive-not-permitted" },
          );
          yield* identified(one, person, "task-4", { ...binding, mode: "interactive" });
          assert.isTrue(
            yield* Effect.isFailure(one.identify({ ...input, receiptId: "id-\ud800" })),
          );
          yield* one.setPolicy(policy);
          assert.deepStrictEqual(yield* one.usage(account), {
            attempts: 0,
            concurrent: 0,
            tokens: 0,
            cash: null,
          });
          return created;
        }),
      );

      // A restarted connection, and a later daemon epoch, recover the same identity.
      const recovered = yield* Effect.scoped(
        Effect.flatMap(ledger(), (store) =>
          store.identify({ receiptId: first, nativeKey: nativeKey("task-1"), binding }),
        ),
      );
      assert.deepStrictEqual(recovered, { outcome: "replayed", attemptId });
      assert.deepStrictEqual(
        readRows(
          dbPath,
          "SELECT attempt_id, receipt_id, state FROM factory_accounting_attempt ORDER BY rowid",
        ).map((row) => [row.attempt_id === attemptId, row.receipt_id, row.state]),
        [
          [true, first, "identified"],
          [false, person, "identified"],
        ],
      );
      assert.deepStrictEqual(intakeRows(dbPath), intakeBefore);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reserves only on current evidence for the exact attempt, binding, generation, epoch and store",
  () =>
    Effect.gen(function* () {
      const { dbPath, intake, ledger, save, setTime } = yield* fixture;
      const store = yield* ledger();
      yield* store.setPolicy(policy);
      const attemptId = yield* identified(store, yield* save("request-1"), "task-1");
      const other = yield* identified(store, yield* save("request-2"), "task-2");
      const waits: ReadonlyArray<
        readonly [Partial<FactoryAccounting.FactoryReserveInput>, string]
      > = [
        [{ eligibility: eligibility(other) }, "evidence-mismatch"],
        [{ eligibility: eligibility(attemptId, { model: "model-2" }) }, "evidence-mismatch"],
        [{ eligibility: eligibility(attemptId, { destination: "env-2" }) }, "evidence-mismatch"],
        [{ eligibility: eligibility(attemptId, { capabilities: ["tools"] }) }, "evidence-mismatch"],
        [
          { eligibility: eligibility(attemptId, { providerInstanceId: "provider-2" }) },
          "evidence-mismatch",
        ],
        [
          { eligibility: eligibility(attemptId, { payer: { kind: "account", ref: "account-2" } }) },
          "payer-substitution",
        ],
        [
          {
            eligibility: eligibility(attemptId, {
              payer: { kind: "pool", ref: "pool-1", underlying: "undisclosed" },
            }),
          },
          "payer-substitution",
        ],
        [{ eligibility: eligibility(attemptId, { generation: 1 }) }, "stale-generation"],
        [{ eligibility: eligibility(attemptId, { epoch: "epoch-0" }) }, "stale-epoch"],
        [{ session: { epoch: "epoch-1", storeId: "store-2" } }, "store-mismatch"],
        [{ eligibility: eligibility(attemptId, { storeId: "store-2" }) }, "store-mismatch"],
        [{ eligibility: eligibility(attemptId, { checkedAt: 999 }) }, "evidence-stale"],
        [{ eligibility: eligibility(attemptId, { checkedAt: 1_001 }) }, "evidence-stale"],
        [
          { eligibility: eligibility(attemptId, { grant: { ref: "grant-1", expiresAt: 1_000 } }) },
          "grant-expired",
        ],
        [{ validUntil: 1_000 }, "validity-expired"],
        [{ policyId: "policy-0" }, "policy-changed"],
        [{ attemptId: "unknown", eligibility: eligibility("unknown") }, "unknown-attempt"],
      ];
      for (const [overrides, reason] of waits) {
        assert.deepStrictEqual(yield* store.reserve(reservation(attemptId, overrides)), {
          outcome: "wait",
          reason,
        });
      }
      assert.strictEqual((yield* store.inspect(attemptId))?.state, "identified");

      const reserved = yield* store.reserve(reservation(attemptId));
      assert.deepStrictEqual(reserved, { outcome: "reserved", attemptId, expiresAt: 5_000 });
      assert.deepStrictEqual(yield* store.reserve(reservation(attemptId)), {
        outcome: "replayed",
        attemptId,
        expiresAt: 5_000,
      });
      assert.deepStrictEqual(
        yield* store.reserve(
          reservation(attemptId, { eligibility: eligibility(attemptId, { routeId: "route-2" }) }),
        ),
        { outcome: "conflict", attemptId },
      );

      // A committed Stop holds the instance: nothing reserves, whatever the evidence says.
      const elsewhere = yield* identified(
        store,
        yield* save("request-3", { instanceId: "instance-2" }),
        "task-3",
      );
      yield* intake.stop("instance-1", "stop-1", { kind: "person", id: "user-1" });
      const intakeBefore = intakeRows(dbPath);
      for (const held of [other, attemptId]) {
        assert.deepStrictEqual(yield* store.reserve(reservation(held)), {
          outcome: "wait",
          reason: "held",
        });
      }
      assert.deepStrictEqual(
        yield* store.reserve(
          reservation(other, { eligibility: eligibility(other, { generation: 1 }) }),
        ),
        { outcome: "wait", reason: "held" },
      );

      // Revocation closes the open reservation and refuses later evidence for that grant.
      assert.deepStrictEqual(yield* store.revokeGrant("grant-1"), { closed: [attemptId] });
      assert.deepStrictEqual(yield* store.revokeGrant("grant-1"), { closed: [] });
      setTime(1_500);
      assert.deepStrictEqual(
        yield* store.reserve(
          reservation(elsewhere, { eligibility: eligibility(elsewhere, { checkedAt: 1_400 }) }),
        ),
        { outcome: "wait", reason: "grant-revoked" },
      );
      assert.strictEqual((yield* store.inspect(attemptId))?.state, "closed");
      assert.deepStrictEqual(intakeRows(dbPath), intakeBefore);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "shares one payer's budget, attempts and concurrency across factories and connections",
  () =>
    Effect.gen(function* () {
      const { dbPath, connect, ledger, save } = yield* fixture;
      const one = yield* ledger();
      const two = yield* ledger();
      const other = forAccount("account-2");
      yield* one.setPolicy(policy);
      yield* two.setPolicy(
        other.policy({ maxAttempts: 2, maxConcurrent: 1, tokens: { kind: "unlimited" } }),
      );
      const receipt = (id: string) =>
        save(id, { instanceId: `instance-${id}`, factoryId: `factory-${id}` });
      const a = yield* identified(one, yield* receipt("a"), "a");
      const b = yield* identified(two, yield* receipt("b"), "b");

      assert.strictEqual((yield* one.reserve(reservation(a))).outcome, "reserved");
      assert.deepStrictEqual(yield* two.reserve(reservation(b)), {
        outcome: "wait",
        reason: "budget-exhausted",
      });
      const reported = settlement(a, { usage: { kind: "reported", totalTokens: 10_000 } });
      assert.deepStrictEqual(yield* two.settle(reported), { outcome: "settled" });
      assert.strictEqual((yield* two.reserve(reservation(b))).outcome, "reserved");
      yield* one.settle(settlement(b, { outcome: "aborted" }));
      // Missing usage is not free: the unreported attempt keeps its whole bound.
      assert.deepStrictEqual(yield* two.usage(account), {
        attempts: 2,
        concurrent: 0,
        tokens: 70_000,
        cash: null,
      });

      const c = yield* identified(one, yield* receipt("c"), "c", other.binding);
      const d = yield* identified(one, yield* receipt("d"), "d", other.binding);
      const e = yield* identified(one, yield* receipt("e"), "e", other.binding);
      assert.strictEqual((yield* one.reserve(other.reserve(c))).outcome, "reserved");
      assert.deepStrictEqual(yield* two.reserve(other.reserve(d)), {
        outcome: "wait",
        reason: "concurrency",
      });

      // A writer holding the intake lock makes reservation fail without a partial write.
      const holder = yield* connect();
      const impatient = yield* ledger(0);
      holder.exec("BEGIN IMMEDIATE");
      assert.isTrue(yield* Effect.isFailure(impatient.reserve(other.reserve(d))));
      holder.exec("ROLLBACK");
      assert.strictEqual((yield* two.inspect(d))?.state, "identified");

      yield* two.settle(settlement(c));
      assert.strictEqual((yield* impatient.reserve(other.reserve(d))).outcome, "reserved");
      yield* one.settle(settlement(d));
      assert.deepStrictEqual(yield* one.reserve(other.reserve(e)), {
        outcome: "wait",
        reason: "attempts-exhausted",
      });
      assert.deepStrictEqual(
        readRows(
          dbPath,
          "SELECT state, COUNT(*) AS count FROM factory_accounting_attempt GROUP BY state ORDER BY state",
        ),
        [
          { state: "identified", count: 1 },
          { state: "settled", count: 4 },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("requires explicit policy and enforceable bounds in safe integer units", () =>
  Effect.gen(function* () {
    const { ledger, save } = yield* fixture;
    const store = yield* ledger();
    let index = 0;
    const next = (attemptBinding = binding) =>
      Effect.flatMap(save(`request-${++index}`), (receiptId) =>
        identified(store, receiptId, `task-${index}`, attemptBinding),
      );
    const unbounded = { tokens: null, cash: null };

    const first = yield* next();
    assert.deepStrictEqual(yield* store.reserve(reservation(first)), {
      outcome: "wait",
      reason: "budget-policy-missing",
    });
    yield* store.setPolicy({ ...policy, tokens: { kind: "unlimited" } });
    assert.strictEqual(
      (yield* store.reserve(reservation(first, { bound: unbounded }))).outcome,
      "reserved",
    );
    const view = yield* store.inspect(first);
    assert.deepStrictEqual(
      [view?.payer, view?.quota],
      [account, { status: "unknown", resetAt: null }],
    );

    // A hard cap needs a bound: an earlier unknown charge or an unbounded request cannot be enforced.
    yield* store.setPolicy(policy);
    const blocked = yield* next();
    assert.deepStrictEqual(yield* store.reserve(reservation(blocked)), {
      outcome: "wait",
      reason: "budget-unenforceable",
    });
    yield* store.settle(settlement(first, { usage: { kind: "reported", totalTokens: 1 } }));
    assert.deepStrictEqual(yield* store.reserve(reservation(yield* next(), { bound: unbounded })), {
      outcome: "wait",
      reason: "budget-unenforceable",
    });
    assert.strictEqual((yield* store.reserve(reservation(blocked))).outcome, "reserved");
    assert.deepStrictEqual(yield* store.usage(account), {
      attempts: 2,
      concurrent: 1,
      tokens: 60_001,
      cash: null,
    });

    // A cash ceiling needs a proven bound in its own currency.
    const priced = forAccount("account-2");
    yield* store.setPolicy(
      priced.policy({ cash: { kind: "cap", currency: "USD", maxMinor: 1_000 } }),
    );
    const usd = { tokens: 60_000, cash: { currency: "USD", maxMinor: 400 } };
    for (const bound of [
      { tokens: 60_000, cash: null },
      { ...usd, cash: { currency: "EUR", maxMinor: 400 } },
    ]) {
      assert.deepStrictEqual(
        yield* store.reserve(priced.reserve(yield* next(priced.binding), { bound })),
        {
          outcome: "wait",
          reason: "budget-unenforceable",
        },
      );
    }
    const paid = yield* next(priced.binding);
    assert.strictEqual(
      (yield* store.reserve(priced.reserve(paid, { bound: usd }))).outcome,
      "reserved",
    );
    assert.deepStrictEqual(yield* store.usage(priced.payer), {
      attempts: 1,
      concurrent: 1,
      tokens: 60_000,
      cash: 400,
    });

    // An explicitly selected opaque pool may pay, but cannot carry a cash ceiling.
    const pool = { kind: "pool", ref: "pool-1", underlying: "undisclosed" } as const;
    yield* store.setPolicy({
      ...policy,
      policyId: "policy-pool",
      payer: pool,
      cash: { kind: "cap", currency: "USD", maxMinor: 1_000 },
    });
    const pooled = yield* next({ ...binding, target: { kind: "pool", poolRef: "pool-1" } });
    const poolReservation = reservation(pooled, {
      policyId: "policy-pool",
      bound: usd,
      eligibility: eligibility(pooled, { payer: pool }),
    });
    assert.deepStrictEqual(yield* store.reserve(poolReservation), {
      outcome: "wait",
      reason: "budget-unenforceable",
    });

    const huge = forAccount("account-3");
    yield* store.setPolicy(huge.policy({ tokens: { kind: "cap", max: Number.MAX_SAFE_INTEGER } }));
    const nearMax = { bound: { tokens: Number.MAX_SAFE_INTEGER - 1, cash: null } };
    const firstHuge = yield* next(huge.binding);
    assert.strictEqual(
      (yield* store.reserve(huge.reserve(firstHuge, nearMax))).outcome,
      "reserved",
    );
    assert.deepStrictEqual(yield* store.reserve(huge.reserve(yield* next(huge.binding), nearMax)), {
      outcome: "wait",
      reason: "unsafe-arithmetic",
    });

    const malformed = yield* next();
    for (const bound of [
      { tokens: 0, cash: null },
      { tokens: -1, cash: null },
      { tokens: 1.5, cash: null },
      { tokens: Number.MAX_SAFE_INTEGER + 1, cash: null },
      { tokens: 1, cash: { currency: "usd", maxMinor: 1 } },
      { tokens: 1, cash: { currency: "USD", maxMinor: 0 } },
    ]) {
      assert.isTrue(yield* Effect.isFailure(store.reserve(reservation(malformed, { bound }))));
    }
    const zeroTokens = settlement(paid, { usage: { kind: "reported", totalTokens: 0 } });
    assert.isTrue(yield* Effect.isFailure(store.settle(zeroTokens)));
    assert.deepStrictEqual(
      [(yield* store.inspect(malformed))?.state, (yield* store.inspect(paid))?.state],
      ["identified", "reserved"],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "settles each attempt once and keeps conflicting evidence visible without a second charge",
  () =>
    Effect.gen(function* () {
      const { ledger, save } = yield* fixture;
      const store = yield* ledger();
      yield* store.setPolicy({
        ...policy,
        cash: { kind: "cap", currency: "USD", maxMinor: 10_000 },
      });
      const attemptId = yield* identified(store, yield* save("request-1"), "task-1");
      const unreserved = yield* identified(store, yield* save("request-2"), "task-2");
      yield* store.reserve(
        reservation(attemptId, {
          bound: { tokens: 1_000, cash: { currency: "USD", maxMinor: 500 } },
        }),
      );

      const first = settlement(attemptId, {
        usage: { kind: "reported", totalTokens: 400 },
        cost: { kind: "estimate", currency: "USD", minor: 100 },
      });
      assert.deepStrictEqual(yield* store.settle(first), { outcome: "settled" });
      // An estimate never releases the proven cash bound.
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 1,
        concurrent: 0,
        tokens: 400,
        cash: 500,
      });
      assert.deepStrictEqual(yield* store.settle(first), { outcome: "replayed" });

      const overrun = settlement(attemptId, {
        outcome: "failed",
        usage: { kind: "reported", totalTokens: 1_500 },
        cost: { kind: "billed", currency: "USD", minor: 700 },
      });
      assert.deepStrictEqual(yield* store.settle(overrun), { outcome: "conflict" });
      assert.deepStrictEqual(yield* store.settle(overrun), { outcome: "conflict" });
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 1,
        concurrent: 0,
        tokens: 1_500,
        cash: 700,
      });
      const view = yield* store.inspect(attemptId);
      assert.deepStrictEqual(
        [view?.state, view?.settlement, view?.conflicts],
        ["settled", first, 1],
      );

      for (const [input, reason] of [
        [settlement("unknown"), "unknown-attempt"],
        [settlement(attemptId, { storeId: "store-2" }), "store-mismatch"],
        [
          settlement(attemptId, { cost: { kind: "billed", currency: "EUR", minor: 1 } }),
          "wrong-unit",
        ],
        [settlement(unreserved), "not-reserved"],
      ] as const) {
        assert.deepStrictEqual(yield* store.settle(input), { outcome: "refused", reason });
      }
      assert.strictEqual((yield* store.inspect(attemptId))?.conflicts, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps a closed attempt counted until correlated post-close absence from the same store",
  () =>
    Effect.gen(function* () {
      const { ledger, save, setTime } = yield* fixture;
      const store = yield* ledger();
      yield* store.setPolicy({ ...policy, tokens: { kind: "cap", max: 200_000 } });
      const a = yield* identified(store, yield* save("request-1"), "task-1");
      const b = yield* identified(store, yield* save("request-2"), "task-2");
      yield* store.reserve(reservation(a));
      yield* store.reserve(reservation(b));

      assert.deepStrictEqual(yield* store.close(a, "expired"), {
        outcome: "refused",
        reason: "not-expired",
      });
      setTime(5_000);
      const closed = yield* store.close(a, "expired");
      if (closed.outcome !== "closed") return assert.fail(closed.outcome);
      assert.deepStrictEqual(yield* store.close(a, "released"), { ...closed, outcome: "replayed" });
      const lookup = {
        attemptId: a,
        storeId: "store-1",
        closeId: closed.closeId,
        observedAt: 5_001,
        result: "absent",
      } as const;
      for (const [evidence, reason] of [
        [{ ...lookup, observedAt: 5_000 }, "stale-lookup"],
        [{ ...lookup, closeId: "another-close" }, "unmatched-close"],
        [{ ...lookup, storeId: "store-2" }, "store-mismatch"],
        [{ ...lookup, observedAt: 5_002 }, "stale-lookup"],
      ] as const) {
        setTime(5_001);
        assert.deepStrictEqual(yield* store.recordLookup(evidence), { outcome: "refused", reason });
      }
      // Closing without matched absence keeps the attempt and its whole bound counted.
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 2,
        concurrent: 2,
        tokens: 120_000,
        cash: null,
      });

      const closedB = yield* store.close(b, "stop");
      if (closedB.outcome !== "closed") return assert.fail(closedB.outcome);
      setTime(5_002);
      const lookupB = { ...lookup, attemptId: b, closeId: closedB.closeId, observedAt: 5_002 };
      assert.deepStrictEqual(yield* store.recordLookup({ ...lookupB, result: "consumed" }), {
        outcome: "uncertain",
      });
      assert.deepStrictEqual(yield* store.recordLookup(lookupB), { outcome: "conflict" });
      assert.strictEqual((yield* store.inspect(b))?.state, "uncertain");
      // A new daemon epoch recovers the same identity and cannot reserve it again.
      assert.deepStrictEqual(
        yield* store.identify({
          receiptId: (yield* store.inspect(b))!.receiptId,
          nativeKey: nativeKey("task-2"),
          binding,
        }),
        { outcome: "replayed", attemptId: b },
      );
      assert.deepStrictEqual(
        yield* store.reserve(
          reservation(b, {
            session: { epoch: "epoch-2", storeId: "store-1" },
            eligibility: eligibility(b, { epoch: "epoch-2", checkedAt: 5_002 }),
            validUntil: 9_000,
          }),
        ),
        { outcome: "wait", reason: "attempt-uncertain" },
      );

      assert.deepStrictEqual(yield* store.recordLookup(lookup), { outcome: "not-sent" });
      assert.deepStrictEqual(yield* store.recordLookup(lookup), { outcome: "replayed" });
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 1,
        concurrent: 1,
        tokens: 60_000,
        cash: null,
      });
      // A later result contradicting proven absence is kept visible and counted once.
      const late = settlement(a, { usage: { kind: "reported", totalTokens: 70_000 } });
      assert.deepStrictEqual(yield* store.settle(late), { outcome: "conflict" });
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 2,
        concurrent: 1,
        tokens: 130_000,
        cash: null,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "rolls back failed writes, never changes F1 rows and binds only an installed intake file",
  () =>
    Effect.gen(function* () {
      const { dbPath, intake, connect, ledger, save } = yield* fixture;
      const store = yield* ledger();
      yield* store.setPolicy(policy);
      const attemptId = yield* identified(store, yield* save("request-1"), "task-1");
      const intakeBefore = intakeRows(dbPath);
      const injector = yield* connect();
      injector.exec(
        "CREATE TRIGGER reject_reserve BEFORE UPDATE ON factory_accounting_attempt BEGIN SELECT RAISE(ABORT, 'injected'); END;",
      );
      assert.isTrue(yield* Effect.isFailure(store.reserve(reservation(attemptId))));
      assert.strictEqual((yield* store.inspect(attemptId))?.state, "identified");
      injector.exec("DROP TRIGGER reject_reserve");
      assert.strictEqual((yield* store.reserve(reservation(attemptId))).outcome, "reserved");
      yield* store.settle(settlement(attemptId));
      assert.deepStrictEqual(intakeRows(dbPath), intakeBefore);

      // Control state the module cannot read authorizes nothing.
      const corrupt = yield* identified(store, yield* save("request-2"), "task-2");
      yield* intake.stop("instance-1", "stop-1", { kind: "person", id: "user-1" });
      injector.exec("UPDATE factory_intake_stop SET status = 'released'");
      assert.isTrue(yield* Effect.isFailure(store.reserve(reservation(corrupt))));
      assert.strictEqual((yield* store.inspect(corrupt))?.state, "identified");

      // The ordinary F1 store still opens the file with the fixture tables installed.
      yield* Effect.scoped(FactoryIntakeStore.open(dbPath));

      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-accounting-files-" });
      const ordinary = NodePath.join(root, "ordinary.sqlite");
      yield* Effect.scoped(FactoryIntakeStore.open(ordinary));
      const lookalike = NodePath.join(root, "lookalike.sqlite");
      yield* Effect.scoped(FactoryIntakeStore.open(lookalike));
      const writer = new NodeSqlite.DatabaseSync(lookalike);
      writer.exec(
        FactoryAccounting.FACTORY_ACCOUNTING_FIXTURE_SQL.replace(
          "state TEXT NOT NULL",
          "state TEXT",
        ),
      );
      writer.close();
      const foreign = NodePath.join(root, "foreign.sqlite");
      const other = new NodeSqlite.DatabaseSync(foreign);
      other.exec(
        FactoryAccounting.FACTORY_ACCOUNTING_FIXTURE_SQL.replaceAll(
          /REFERENCES factory_intake_receipt\(receipt_id\)/g,
          "",
        ),
      );
      other.close();
      for (const file of [ordinary, lookalike, foreign]) {
        const before = NodeFS.readFileSync(file);
        const db = new NodeSqlite.DatabaseSync(file);
        assert.isTrue(yield* Effect.isFailure(FactoryAccounting.bind(db, () => 1_000)));
        db.close();
        assert.deepStrictEqual(NodeFS.readFileSync(file), before);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
