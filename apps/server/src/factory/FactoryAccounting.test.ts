// @effect-diagnostics nodeBuiltinImport:off - The fixture inspects and damages the shared private v2 intake file directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  accountingReader,
  APPLICATION_ID,
  claimProof,
  fileIdentity,
  reservationReader,
  V2_SCHEMA,
} from "@t3tools/provider-pi-durable/factory-control";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as FactoryAccounting from "./FactoryAccounting.ts";
import { createV2, fingerprintOf, isFileRefusal } from "./FactoryIntakeSchema.ts";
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
type Slot = FactoryAccounting.FactoryIdentifyInput["nativeKey"];
// Readable task labels; each names one stable positive integer native task.
const taskNumber = (label: string) =>
  Number.parseInt(NodeCrypto.createHash("sha256").update(label).digest("hex").slice(0, 12), 16) + 1;
const nativeKey = (
  taskId: string,
  storeId = "store-1",
  entry: Slot["entry"] = "streamSimple",
): Slot => ({
  storeId,
  storageId: "storage-1",
  entry,
  conversationId: 1,
  taskId: taskNumber(taskId),
  attempt: 1,
});
// F2b2j's unchanged dispatch target encoding, copied here as an independent check.
const f2b2jTargetOf = (slot: Slot) =>
  JSON.stringify([
    slot.storeId,
    slot.storageId,
    slot.entry,
    slot.conversationId,
    slot.taskId,
    slot.attempt,
  ]);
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
  mode: { value: "unattended", coverage: "fixed-route" },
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

const readRows = (dbPath: string, sql: string, ...params: Array<NodeSqlite.SQLInputValue>) => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
};
const intakeRows = (dbPath: string) =>
  [
    "meta",
    "instance",
    "receipt",
    "envelope",
    "stop",
    "owner",
    "resolution",
    "release",
    "delivery",
  ].map((table) => readRows(dbPath, `SELECT * FROM factory_intake_${table} ORDER BY rowid`));
const person = { kind: "person", id: "user-1" } as const;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-accounting-" });
  const dbPath = NodePath.join(root, "intake.sqlite");
  // The genuine private v2 file: its exact schema carries the ledger tables.
  const intake = yield* FactoryIntakeStore.open(dbPath);
  const receipts = new Map<string, FactoryIntakeStore.FactoryIntakeReceipt>();
  const ownerOf = (instanceId: string) =>
    Effect.map(intake.inspect(instanceId), (control) => control.owner);
  // Each owner records its real comparison at once; no fixture catalog holds a delivery yet.
  const adopt = (instanceId: string, epoch: string) =>
    Effect.gen(function* () {
      const owner = yield* ownerOf(instanceId);
      const result = yield* intake.adoptOwner(instanceId, {
        epoch,
        expectedOrdinal: owner?.ordinal ?? 0,
      });
      if (result.outcome !== "adopted") return assert.fail(result.outcome);
      const recorded = yield* intake.recordDeliveryReadiness({
        instanceId,
        storageId: "storage-1",
        owner: result.owner,
        limits: { maxReceipts: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER },
        facts: [],
      });
      assert.strictEqual(recorded.outcome, "ready");
      return result.owner;
    });
  let stops = 0;
  const stop = (instanceId: string) => intake.stop(instanceId, `stop-${++stops}`, person);
  /** The current owner's settled evidence for the latest Stop, without releasing it. */
  const resolve = (instanceId: string) =>
    Effect.gen(function* () {
      const control = yield* intake.inspect(instanceId);
      const { stopId, generation } = control.stops.at(-1)!;
      const owner = control.owner ?? assert.fail("no owner");
      const result = yield* intake.resolveStop(
        instanceId,
        {
          kind: "absent",
          owner,
          stopId,
          generation,
        },
        [],
      );
      return result.outcome === "resolved" ? { stopId, generation } : assert.fail(result.outcome);
    });
  const release = (instanceId: string) =>
    Effect.gen(function* () {
      const { stopId, generation } = yield* resolve(instanceId);
      const result = yield* intake.resume({
        instanceId,
        stopId,
        generation,
        releaseId: `release-${stopId}`,
        authority: { kind: "person", actorId: "user-1", sessionId: "session-1" },
      });
      return result.outcome === "released" ? generation : assert.fail(result.outcome);
    });
  /** The current owner claims a saved receipt; under a hold it stays saved and unclaimed. */
  const claim = (receiptId: string) =>
    Effect.gen(function* () {
      const receipt = receipts.get(receiptId) ?? assert.fail("unknown receipt");
      const owner = (yield* ownerOf(receipt.instanceId)) ?? assert.fail("no owner");
      const limits = { maxReceipts: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER };
      const { outcome } = yield* intake.claim(receipt, owner, limits);
      // Fixture receipts never share a conversation, so a claim is never out of order.
      assert.notStrictEqual(outcome, "blocked", receiptId);
      return outcome;
    });
  /** The current owner's delivery reply for a claimed receipt, which settles its one outcome. */
  const deliver = (
    receiptId: string,
    slot: { readonly storageId?: string; readonly conversation?: number } | "refused" = {},
  ) =>
    Effect.gen(function* () {
      const receipt = receipts.get(receiptId) ?? assert.fail("unknown receipt");
      const owner = (yield* ownerOf(receipt.instanceId)) ?? assert.fail("no owner");
      const deliveryId = `delivery-${receipt.sequence}-${receipt.instanceId}`;
      return yield* intake.settle(receipt, owner, {
        operation: "deliver",
        receiptId,
        result:
          slot === "refused"
            ? { outcome: "refused", reason: "wrong-target" }
            : {
                outcome: "accepted",
                delivery: {
                  deliveryId,
                  receiptId,
                  sequence: receipt.sequence,
                  factoryId: receipt.factoryId,
                  revisionId: receipt.revisionId,
                  projectId: "project-1",
                  workspaceRef: "workspace-1",
                  role: "main",
                  reservationId: "main",
                  conversationId: "conversation-1",
                  storageId: slot.storageId ?? "storage-1",
                  nativeRequestId: `t3f:${deliveryId}`,
                  nativeConversationId: slot.conversation ?? 1,
                  nativeSubmissionId: 1,
                },
              },
      });
    });
  let time = 1_000;
  const connect = (timeout = 1_000) =>
    Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { timeout })),
      (handle) => Effect.sync(() => handle.close()),
    );
  const ledger = (timeout?: number) =>
    Effect.flatMap(connect(timeout), (db) => FactoryAccounting.bind(db, () => time));
  const accept = (
    requestId: string,
    overrides: Partial<FactoryIntakeStore.FactoryIntakeEnvelope> = {},
  ) =>
    Effect.map(
      intake.accept({
        environmentId: "env-1",
        sourceNamespace: "client:web-1",
        requestId,
        instanceId: "instance-1",
        // Claims are ordered per conversation and the ledger never reads one, so each request has
        // its own and the fixture can claim every receipt at once.
        factoryId: `factory-${requestId}`,
        revisionId: "revision-1",
        targetReservation: "main",
        delivery: "followUp",
        body: `Synthetic work ${requestId}`,
        attachments: [],
        actor: { kind: "schedule", id: "schedule-1" },
        ...overrides,
      }),
      (result) => {
        if (result.outcome === "conflict") return assert.fail("conflict");
        receipts.set(result.receipt.receiptId, result.receipt);
        return result.receipt.receiptId;
      },
    );
  // An instance's first receipt follows the adoption of owner `epoch-1`; the current owner claims it.
  const save = (
    requestId: string,
    overrides: Partial<FactoryIntakeStore.FactoryIntakeEnvelope> = {},
  ) =>
    Effect.gen(function* () {
      const instanceId = overrides.instanceId ?? "instance-1";
      if ((yield* ownerOf(instanceId)) === null) yield* adopt(instanceId, "epoch-1");
      const receiptId = yield* accept(requestId, overrides);
      yield* claim(receiptId);
      return receiptId;
    });
  // The destination's own resolution of a saved attempt; by default it matches `eligibility`. It is
  // read from the rows as identified, so a test that changes rows captures it first.
  const assignment = (
    attemptId: string,
    overrides: Partial<FactoryAccounting.FactoryAssignment> = {},
  ): FactoryAccounting.FactoryAssignment => {
    const [row] = readRows(
      dbPath,
      `SELECT receipt_id, receipt_fingerprint, native_key, binding_json, environment_id, instance_id, source_namespace, request_id
       FROM factory_accounting_attempt JOIN factory_intake_receipt USING (receipt_id) WHERE attempt_id = ?`,
      attemptId,
    );
    if (row === undefined) return assert.fail("unknown attempt");
    const selected = JSON.parse(String(row.binding_json)) as typeof binding;
    const { mode, target } = selected;
    const [storeId, storageId, entry, conversationId, taskId, attempt] = JSON.parse(
      String(row.native_key),
    );
    return {
      attemptId,
      receiptId: String(row.receipt_id),
      fingerprint: String(row.receipt_fingerprint),
      destination: String(row.environment_id),
      sourceNamespace: String(row.source_namespace),
      requestId: String(row.request_id),
      instanceId: String(row.instance_id),
      nativeKey: { storeId, storageId, entry, conversationId, taskId, attempt },
      binding: selected,
      mode,
      owner: "owner-1",
      providerInstanceId: target.kind === "pool" ? "provider-1" : target.providerInstanceId,
      routeId: "route-1",
      payer:
        target.kind === "pool"
          ? { kind: "pool", ref: target.poolRef, underlying: "undisclosed" }
          : target.kind === "directApi"
            ? { kind: "directApi", ref: "api-payer-1" }
            : { kind: "account", ref: target.expectedAccount ?? "account-1" },
      grantRef: "grant-1",
      ...overrides,
    };
  };
  const assign = (
    store: Ledger,
    attemptId: string,
    overrides?: Partial<FactoryAccounting.FactoryAssignment>,
  ) =>
    Effect.map(store.assign(assignment(attemptId, overrides)), (result) =>
      result.outcome === "assigned" ? attemptId : assert.fail(result.outcome),
    );
  const identified = (
    store: Ledger,
    receiptId: string,
    task: string | Slot,
    attemptBinding = binding,
    overrides?: Partial<FactoryAccounting.FactoryAssignment>,
  ) =>
    Effect.flatMap(
      store.identify({
        receiptId,
        nativeKey: typeof task === "string" ? nativeKey(task) : task,
        binding: attemptBinding,
      }),
      (result) =>
        result.outcome === "identified"
          ? assign(store, result.attemptId, overrides)
          : assert.fail(result.outcome),
    );
  return {
    dbPath,
    intake,
    connect,
    ledger,
    accept,
    save,
    adopt,
    stop,
    resolve,
    release,
    claim,
    deliver,
    assignment,
    assign,
    identified,
    setTime: (next: number) => {
      time = next;
    },
  };
});

type Ledger = Effect.Success<ReturnType<typeof FactoryAccounting.bind>>;

it.effect(
  "binds one durable attempt to a saved receipt before eligibility and keeps it across restart",
  () =>
    Effect.gen(function* () {
      const { dbPath, ledger, save, identified } = yield* fixture;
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
          // Changed model, route or target, another receipt, or a second native attempt never reuse or add
          // identity, nor does the opposite entry of the same physical slot, here or under another receipt.
          const opposite = nativeKey("task-1", "store-1", "completeSimple");
          for (const changed of [
            { ...input, binding: { ...binding, model: "model-2" } },
            { ...input, binding: { ...binding, target: { kind: "pool", poolRef: "pool-1" } } },
            { ...input, receiptId: second },
            { ...input, nativeKey: nativeKey("task-2") },
            { ...input, nativeKey: opposite },
            { ...input, receiptId: second, nativeKey: opposite },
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
          const personal = yield* identified(one, person, "task-4", {
            ...binding,
            mode: "interactive",
          });
          // An identity that never reserved can end visibly; a lost reply recovers it, never a new one.
          assert.deepStrictEqual(yield* one.withdraw(personal), { outcome: "withdrawn" });
          assert.deepStrictEqual(yield* two.withdraw(personal), { outcome: "replayed" });
          assert.deepStrictEqual(yield* one.withdraw("missing"), {
            outcome: "refused",
            reason: "unknown-attempt",
          });
          assert.deepStrictEqual(
            yield* two.identify({
              receiptId: person,
              nativeKey: nativeKey("task-4"),
              binding: { ...binding, mode: "interactive" },
            }),
            { outcome: "replayed", attemptId: personal },
          );
          assert.deepStrictEqual(yield* two.reserve(reservation(personal)), {
            outcome: "wait",
            reason: "attempt-withdrawn",
          });
          assert.isTrue(
            yield* Effect.isFailure(one.identify({ ...input, receiptId: "id-\ud800" })),
          );
          // A slot is exactly the six native fields with positive safe integer numbers: no number
          // read from a string, no alias, no legacy five-field key and no other entry.
          const slot = input.nativeKey;
          const { entry: _entry, ...entryless } = slot;
          const { attempt: _attempt, ...attemptless } = slot;
          for (const malformed of [
            { ...slot, conversationId: "1" },
            { ...slot, taskId: String(slot.taskId) },
            { ...slot, attempt: "1" },
            { ...slot, conversationId: 0 },
            { ...slot, taskId: -1 },
            { ...slot, attempt: 1.5 },
            { ...slot, taskId: 2 ** 53 },
            { ...slot, entry: "stream" },
            entryless,
            { ...attemptless, harnessAttempt: 1 },
            { ...slot, harnessAttempt: slot.attempt + 1 },
            {
              storeId: "store-1",
              storageId: "storage-1",
              conversationId: "conversation-1",
              taskId: "task-1",
              harnessAttempt: 1,
            },
          ]) {
            assert.isTrue(
              yield* Effect.isFailure(one.identify({ ...input, nativeKey: malformed as never })),
            );
          }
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
          [false, person, "withdrawn"],
        ],
      );
      assert.deepStrictEqual(intakeRows(dbPath), intakeBefore);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reserves only on current evidence for the exact attempt, binding, generation, epoch and store",
  () =>
    Effect.gen(function* () {
      const { dbPath, intake, ledger, save, setTime, identified } = yield* fixture;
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
          {
            eligibility: eligibility(attemptId, {
              mode: { value: "interactive", coverage: "fixed-route" },
            }),
          },
          "evidence-mismatch",
        ],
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
      const { mode: _mode, ...modeless } = eligibility(attemptId);
      assert.isTrue(
        yield* Effect.isFailure(
          store.reserve({ ...reservation(attemptId), eligibility: modeless as never }),
        ),
      );
      assert.strictEqual((yield* store.inspect(attemptId))?.state, "identified");

      const reserved = yield* store.reserve(reservation(attemptId));
      assert.deepStrictEqual(reserved, { outcome: "reserved", attemptId, expiresAt: 5_000 });
      assert.deepStrictEqual(yield* store.reserve(reservation(attemptId)), {
        outcome: "replayed",
        attemptId,
        expiresAt: 5_000,
      });
      // The capability set is compared as a set.
      assert.deepStrictEqual(
        yield* store.reserve(
          reservation(attemptId, {
            eligibility: eligibility(attemptId, { capabilities: ["tools", "text", "tools"] }),
          }),
        ),
        { outcome: "replayed", attemptId, expiresAt: 5_000 },
      );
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
  "proves an open reservation only from the caller's transaction on its current snapshot",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { dbPath, intake, connect, ledger, save, setTime, assign, identified } = f;
      const store = yield* ledger();
      const writer = yield* connect();
      // The future control-lock reader: an independent connection whose transaction the caller owns.
      const reader = yield* connect(0);
      const proofs = yield* FactoryAccounting.bind(reader, () => assert.fail("no clock read"));
      const rows = () => [
        ...intakeRows(dbPath),
        ...["attempt", "conflict", "policy", "revocation"].map((table) =>
          readRows(dbPath, `SELECT * FROM factory_accounting_${table} ORDER BY rowid`),
        ),
      ];
      const changes = () => reader.prepare("SELECT total_changes() AS n").get()?.n;
      const prove = (attemptId: string, at = 1_000) => {
        reader.exec("BEGIN IMMEDIATE");
        try {
          const before = [rows(), changes()];
          const result = proofs.reservationProof(attemptId, at);
          assert.deepStrictEqual([rows(), changes(), reader.isTransaction], [...before, true]);
          return result;
        } finally {
          reader.exec("ROLLBACK");
        }
      };
      const reasonOf = (result: { readonly outcome: string; readonly reason?: string }) =>
        result.reason ?? result.outcome;
      type Mode = FactoryAccounting.FactoryAttemptBinding["mode"];
      // Each case has its own instance, payer, policy and grant, so a Stop, revision or revocation
      // in one case leaves every other case valid.
      let index = 0;
      const reserved = (
        mode: Mode = "unattended",
        expiresAt = 10_000,
        checkedAt = 1_000,
        task?: Slot,
      ) =>
        Effect.gen(function* () {
          const id = ++index;
          const own = forAccount(`account-${id}`);
          const grantRef = `grant-${id}`;
          const instanceId = `instance-${id}`;
          yield* store.setPolicy(own.policy({}));
          const receiptId = yield* save(`proof-${id}`, {
            instanceId,
            actor: mode === "interactive" ? person : { kind: "schedule", id: "schedule-1" },
          });
          const attemptBinding = { ...own.binding, mode };
          const attemptId = yield* identified(
            store,
            receiptId,
            task ?? `task-${id}`,
            attemptBinding,
            { grantRef },
          );
          const request = own.reserve(attemptId, {
            eligibility: eligibility(attemptId, {
              payer: own.payer,
              mode: { value: mode, coverage: "fixed-route" },
              grant: { ref: grantRef, expiresAt },
              checkedAt,
            }),
          });
          setTime(checkedAt);
          assert.strictEqual((yield* store.reserve(request)).outcome, "reserved");
          setTime(1_000);
          return { id, attemptId, receiptId, instanceId, own, grantRef, attemptBinding, request };
        });
      type Case = Effect.Success<ReturnType<typeof reserved>>;
      const digestOf = (attemptId: string) =>
        String(
          readRows(
            dbPath,
            "SELECT assignment_digest FROM factory_accounting_attempt WHERE attempt_id = ?",
            attemptId,
          )[0]?.assignment_digest,
        );

      for (const [target, payer] of [
        [
          { kind: "pool", poolRef: "pool-1" },
          { kind: "pool", ref: "pool-1", underlying: "undisclosed" },
        ],
        [
          { kind: "directApi", providerInstanceId: "provider-1" },
          { kind: "directApi", ref: "api-payer-1" },
        ],
        [
          { kind: "instance", providerInstanceId: "provider-1", expectedAccount: null },
          { kind: "account", ref: "open-account" },
        ],
      ] as const) {
        const key = "proof-" + target.kind;
        yield* store.setPolicy({ ...policy, payer, policyId: key });
        const attemptId = yield* identified(
          store,
          yield* save(key),
          key,
          { ...binding, target },
          { payer },
        );
        const request = reservation(attemptId, {
          policyId: key,
          eligibility: eligibility(attemptId, {
            payer,
            mode: {
              value: "unattended",
              coverage: target.kind === "pool" ? "every-upstream" : "fixed-route",
            },
          }),
        });
        assert.strictEqual((yield* store.reserve(request)).outcome, "reserved");
        assert.strictEqual(prove(attemptId).outcome, "proven");
      }

      // Both modes prove the exact assigned slot, route, payer, grant and sealed row, also reopened.
      const personal = yield* reserved("interactive", 3_000);
      const scheduled = yield* reserved("unattended", 10_000, 1_100);
      for (const [c, notBefore, expiresAt] of [
        [personal, 1_000, 3_000],
        [scheduled, 1_100, 5_000],
      ] as const) {
        const proof = {
          outcome: "proven" as const,
          attemptId: c.attemptId,
          receiptId: c.receiptId,
          destination: "env-1",
          instanceId: c.instanceId,
          nativeKey: nativeKey(`task-${c.id}`),
          target: f2b2jTargetOf(nativeKey(`task-${c.id}`)),
          binding: c.attemptBinding,
          mode: c.attemptBinding.mode,
          owner: "owner-1",
          providerInstanceId: "provider-1",
          routeId: "route-1",
          payer: c.own.payer,
          grantRef: c.grantRef,
          policyId: `policy-account-${c.id}`,
          storeId: "store-1",
          generation: 0,
          epoch: "epoch-1",
          notBefore,
          expiresAt,
          seal: digestOf(c.attemptId),
        };
        assert.deepStrictEqual(prove(c.attemptId, notBefore), proof);
        // The earliest recorded instant is inclusive, the earliest expiry exclusive.
        assert.deepStrictEqual(
          [notBefore - 1, notBefore, expiresAt - 1, expiresAt].map((at) =>
            reasonOf(prove(c.attemptId, at)),
          ),
          ["clock-behind", "proven", "proven", "expired"],
        );
        const reopened = yield* Effect.scoped(
          Effect.gen(function* () {
            const db = yield* connect(0);
            const again = yield* FactoryAccounting.bind(db, () => assert.fail("no clock read"));
            db.exec("BEGIN");
            const result = again.reservationProof(c.attemptId, notBefore);
            db.exec("ROLLBACK");
            return result;
          }),
        );
        assert.deepStrictEqual(reopened, proof);
      }

      // Each real entry proves byte for byte the F2b2j target of its live slot. The opposite entry of
      // that physical slot never gains an attempt or a reservation, under any receipt; the same
      // numbers in another store are another slot.
      const recorded = () =>
        readRows(dbPath, "SELECT attempt_id, native_key, state FROM factory_accounting_attempt");
      for (const [slot, target] of [
        [
          {
            storeId: "store-1",
            storageId: "storage-1",
            entry: "streamSimple",
            conversationId: 7,
            taskId: 42,
            attempt: 1,
          },
          '["store-1","storage-1","streamSimple",7,42,1]',
        ],
        [
          {
            storeId: "store-1",
            storageId: "storage-1",
            entry: "completeSimple",
            conversationId: 7,
            taskId: 43,
            attempt: 2,
          },
          '["store-1","storage-1","completeSimple",7,43,2]',
        ],
      ] as const) {
        const c = yield* reserved("unattended", 10_000, 1_000, slot);
        const proof = prove(c.attemptId);
        assert.deepStrictEqual(
          [proof.outcome, "target" in proof && proof.target, f2b2jTargetOf(slot)],
          ["proven", target, target],
        );
        const before = [recorded(), yield* store.usage(c.own.payer)];
        const opposite = {
          ...slot,
          entry: slot.entry === "streamSimple" ? "completeSimple" : "streamSimple",
        } as const;
        for (const receiptId of [c.receiptId, yield* save(`opposite-${c.id}`)]) {
          assert.deepStrictEqual(
            yield* store.identify({ receiptId, nativeKey: opposite, binding: c.attemptBinding }),
            { outcome: "conflict", attemptId: c.attemptId },
          );
        }
        assert.isTrue(
          yield* Effect.isFailure(
            Effect.try({
              try: () =>
                writer
                  .prepare(
                    `INSERT INTO factory_accounting_attempt (attempt_id, receipt_id, receipt_fingerprint,
                       native_key, store_id, binding_json, identified_at, identification_digest, state)
                     SELECT 'twin', receipt_id, receipt_fingerprint, json_set(native_key, '$[2]', ?),
                       store_id, binding_json, identified_at, identification_digest, 'identified'
                     FROM factory_accounting_attempt WHERE attempt_id = ?`,
                  )
                  .run(opposite.entry, c.attemptId),
              catch: () => "unique",
            }),
          ),
        );
        assert.deepStrictEqual(
          [recorded(), yield* store.usage(c.own.payer), prove(c.attemptId)],
          [...before, proof],
        );
        const elsewhere = { ...slot, storeId: "store-2" };
        const moved = yield* identified(
          store,
          yield* save(`elsewhere-${c.id}`, { instanceId: `elsewhere-${c.id}` }),
          elsewhere,
          c.attemptBinding,
          { grantRef: c.grantRef },
        );
        const evidence = { ...c.request.eligibility, attemptId: moved };
        const bound = { tokens: 1_000, cash: null };
        const request = { ...c.request, attemptId: moved, eligibility: evidence, bound };
        assert.deepStrictEqual((yield* store.reserve(request)) as unknown, {
          outcome: "wait",
          reason: "store-mismatch",
        });
        assert.deepStrictEqual(
          (yield* store.reserve({
            ...request,
            session: { epoch: "epoch-1", storeId: "store-2" },
            eligibility: { ...evidence, storeId: "store-2" },
          })) as unknown,
          { outcome: "reserved", attemptId: moved, expiresAt: 5_000 },
        );
        const crossed = prove(moved);
        assert.deepStrictEqual(
          ["target" in crossed && crossed.target, prove(c.attemptId)],
          [f2b2jTargetOf(elsewhere), proof],
        );
      }

      // A saved reservation, its replay or `inspect` is no authority: after a Stop, its release, a
      // takeover, a policy revision or expiry they still report it, the proof refuses, and the
      // bound stays counted.
      const stopped = yield* reserved();
      const resumed = yield* reserved();
      const taken = yield* reserved();
      const revised = yield* reserved();
      const lapsed = yield* reserved();
      yield* intake.stop(stopped.instanceId, "stop-1", person);
      yield* f.stop(resumed.instanceId);
      yield* f.release(resumed.instanceId);
      yield* f.adopt(taken.instanceId, "epoch-2");
      yield* store.setPolicy(revised.own.policy({ policyId: "policy-revised" }));
      setTime(5_000);
      for (const [c, replay, reason] of [
        [stopped, "held", "held"],
        [resumed, "stale-generation", "stale-generation"],
        [taken, "stale-epoch", "stale-epoch"],
        [revised, "replayed", "policy-changed"],
        [lapsed, "replayed", "expired"],
      ] as const) {
        assert.deepStrictEqual(
          [
            (yield* store.inspect(c.attemptId))?.state,
            reasonOf(yield* store.reserve(c.request)),
            reasonOf(prove(c.attemptId, 5_000)),
            (yield* store.usage(c.own.payer)).concurrent,
          ],
          ["reserved", replay, reason, 1],
        );
      }
      setTime(1_000);

      // Inside the caller's lock no Stop or revocation commits, and the read stays one snapshot;
      // after the lock is released they commit and the next transaction refuses.
      const locked = yield* reserved();
      const revocable = yield* reserved();
      const contender = yield* connect(0);
      const impatient = yield* ledger(0);
      const { storeIncarnation } = yield* intake.inspect(locked.instanceId);
      reader.exec("BEGIN IMMEDIATE");
      const claims = claimProof(reader, storeIncarnation);
      const dispatch = reservationReader(reader, dbPath, {
        identity: fileIdentity(dbPath),
        storeIncarnation,
      });
      assert.deepStrictEqual(
        ["get" in claims, "at" in claims, Object.keys(dispatch)],
        [false, false, ["reservationProof"]],
      );
      const first = dispatch.reservationProof(locked.attemptId, 1_000);
      const blocked = [
        yield* Effect.isFailure(
          Effect.try({ try: () => contender.exec("BEGIN IMMEDIATE"), catch: () => "busy" }),
        ),
        yield* Effect.isFailure(impatient.revokeGrant(revocable.grantRef)),
      ];
      const second = proofs.reservationProof(locked.attemptId, 1_000);
      reader.exec("ROLLBACK");
      assert.deepStrictEqual([first.outcome, blocked, second], ["proven", [true, true], first]);
      assert.strictEqual(reasonOf(prove(revocable.attemptId)), "proven");
      yield* intake.stop(locked.instanceId, "stop-1", person);
      yield* store.revokeGrant(revocable.grantRef);
      assert.deepStrictEqual(
        [reasonOf(prove(locked.attemptId)), reasonOf(prove(revocable.attemptId))],
        ["held", "attempt-closed"],
      );

      // The saved receipt proof a claim reader needs: the ledger's own receipt checks in the
      // caller's transaction, agreeing with the ledger on every row, without reading attempts.
      const instanceId = "instance-receipts";
      const open = yield* save("receipt-open", { instanceId, actor: person });
      yield* identified(store, open, "task-receipt-open");
      yield* f.stop(instanceId);
      const held = yield* f.accept("receipt-held", { instanceId });
      yield* f.release(instanceId);
      assert.strictEqual(yield* f.claim(held), "claimed");
      const unclaimed = yield* f.accept("receipt-after", { instanceId, actor: person });
      yield* f.stop(instanceId);
      yield* f.release(instanceId);
      yield* f.adopt(instanceId, "epoch-2");
      const incarnation = (yield* intake.inspect(instanceId)).storeIncarnation;
      const receipts = claimProof(reader, incarnation);
      const accounts = accountingReader(reader, dbPath, {
        identity: fileIdentity(dbPath),
        storeIncarnation: incarnation,
      });
      const caught = <A>(read: () => A) => {
        try {
          return read();
        } catch (error) {
          return String(error);
        }
      };
      const corruptRow = "Error: Corrupt Factory accounting row";
      for (const [receiptId, change, expected] of [
        [open, "", "claimed"],
        [held, "", "claimed"],
        [unclaimed, "", "saved"],
        ["receipt-missing", "", "missing"],
        [open, "body = body || '!'", corruptRow],
        [open, "environment_id = 'env-2'", corruptRow],
        [open, "source_namespace = 'client:other'", corruptRow],
        [open, "request_id = 'other'", corruptRow],
        [open, "envelope_json = json_set(envelope_json, '$.actor.id', 'user-2')", corruptRow],
        [open, `fingerprint = '${"0".repeat(64)}'`, corruptRow],
        [open, "envelope_json = json_set(envelope_json, '$.extra', 1)", corruptRow],
        [held, "release_eligible = 1", corruptRow],
        [held, "held_by_generation = NULL", corruptRow],
        [unclaimed, "held_by_generation = 1", corruptRow],
        [
          unclaimed,
          "held_by_generation = 1, sequence = (SELECT sequence FROM factory_intake_release WHERE instance_id = factory_intake_receipt.instance_id AND generation = 1)",
          corruptRow,
        ],
        [unclaimed, "earlier-release", "Error: Unproven Factory release"],
        [open, "attempt", "claimed"],
      ] as const) {
        reader.exec("BEGIN");
        try {
          if (change === "earlier-release")
            reader
              .prepare(
                "UPDATE factory_intake_release SET release_key = 'other' WHERE instance_id = ? AND generation = 1",
              )
              .run(instanceId);
          else if (change === "attempt")
            reader
              .prepare(
                "UPDATE factory_accounting_attempt SET identification_digest = ? WHERE receipt_id = ?",
              )
              .run("0".repeat(64), receiptId);
          else if (change !== "")
            reader
              .prepare(`UPDATE factory_intake_receipt SET ${change} WHERE receipt_id = ?`)
              .run(receiptId);
          const before = changes();
          reader.exec("PRAGMA query_only = ON");
          const narrow = caught(() => receipts.verifiedReceiptOf(receiptId));
          const full = caught(() => accounts.receiptOf(receiptId));
          const outcome =
            typeof narrow === "string"
              ? narrow
              : narrow === undefined
                ? "missing"
                : receipts.claimOfSaved(narrow.receipt, narrow.control) === undefined
                  ? "saved"
                  : "claimed";
          assert.deepStrictEqual(
            [outcome, changes(), reader.isTransaction],
            [expected, before, true],
            change,
          );
          if (change === "attempt") assert.strictEqual(full, corruptRow);
          else if (typeof narrow !== "object") assert.strictEqual(full, narrow, change);
          else {
            const stored = reader
              .prepare("SELECT * FROM factory_intake_receipt WHERE receipt_id = ?")
              .get(receiptId);
            assert.deepStrictEqual(narrow, {
              receipt: stored,
              control: receipts.controlOf(instanceId),
            });
            assert.deepStrictEqual(
              typeof full === "object" && { receipt: full.receipt, control: full.control },
              narrow,
            );
          }
        } finally {
          reader.exec("PRAGMA query_only = OFF");
          reader.exec("ROLLBACK");
        }
      }
      assert.throws(() => receipts.verifiedReceiptOf(open), "needs the caller's transaction");

      // Every non-dispatchable, contradicted, drifted, swapped or malformed row refuses. Resealed
      // rows recompute both digests as the module does, so only the explicit cross-checks remain.
      const sql = (text: string) => (c: Case) =>
        Effect.sync(() => writer.prepare(text).run(c.attemptId));
      const reseal = (text: string) => (c: Case) =>
        Effect.sync(() => {
          writer.prepare(text).run(c.attemptId);
          const digest = (value: unknown) =>
            NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
          const columns = (row: Record<string, unknown>, names: string) =>
            names.split(" ").map((name) => row[name]);
          const row = writer
            .prepare("SELECT * FROM factory_accounting_attempt WHERE attempt_id = ?")
            .get(c.attemptId)!;
          const receipt = writer
            .prepare("SELECT * FROM factory_intake_receipt WHERE receipt_id = ?")
            .get(c.receiptId)!;
          const saved = columns(
            receipt,
            "receipt_id environment_id source_namespace request_id instance_id sequence fingerprint envelope_json release_eligible held_by_generation",
          );
          const identity = digest([
            digest(saved),
            ...columns(
              row,
              "attempt_id receipt_id receipt_fingerprint native_key store_id binding_json prior_attempt_id link_json identified_at",
            ),
          ]);
          const seal = digest([
            identity,
            ...columns(row, "assignment_json assigned_at payer_key grant_ref reservation_json"),
          ]);
          writer
            .prepare(
              "UPDATE factory_accounting_attempt SET identification_digest = ?, assignment_digest = ? WHERE attempt_id = ?",
            )
            .run(identity, seal, c.attemptId);
        });
      const receiptSql = (statement: string) =>
        `${statement} WHERE receipt_id = (SELECT receipt_id FROM factory_accounting_attempt WHERE attempt_id = ?)`;
      const json = (column: string, path: string, value: string) =>
        reseal(
          `UPDATE factory_accounting_attempt SET ${column} = json_set(${column}, '${path}', ${value}) WHERE attempt_id = ?`,
        );
      const closeAt = (reason: "expired" | "stop", at: number) => (c: Case) =>
        Effect.gen(function* () {
          setTime(at);
          const closed = yield* store.close(c.attemptId, reason);
          setTime(1_000);
          return closed.outcome === "closed" ? closed.closeId : assert.fail(closed.outcome);
        });
      const lookup = (result: "absent" | "consumed") => (c: Case) =>
        Effect.gen(function* () {
          const closeId = yield* closeAt("stop", 1_000)(c);
          setTime(1_001);
          const recorded = yield* store.recordLookup({
            attemptId: c.attemptId,
            storeId: "store-1",
            closeId,
            observedAt: 1_001,
            result,
          });
          setTime(1_000);
          return recorded;
        });
      // A next round after the completed first one; the rows to prove are the successor's.
      const successor = (c: Case, round = 2, replace = false) =>
        Effect.gen(function* () {
          const used = { kind: "reported", totalTokens: 1 } as const;
          if (replace) yield* lookup("absent")(c);
          else yield* store.settle(settlement(c.attemptId, { usage: used }));
          const next = yield* store.identify({
            receiptId: c.receiptId,
            nativeKey: nativeKey(`task-${c.id}-${round}`),
            binding: c.attemptBinding,
            after: replace
              ? {
                  kind: "replacement",
                  attemptId: c.attemptId,
                  closeId: String(
                    writer
                      .prepare(
                        "SELECT close_id FROM factory_accounting_attempt WHERE attempt_id = ?",
                      )
                      .get(c.attemptId)?.close_id,
                  ),
                }
              : {
                  kind: "next-round",
                  attemptId: c.attemptId,
                  predecessor: nativeKey(round === 2 ? `task-${c.id}` : `task-${c.id}-2`),
                },
          });
          if (next.outcome !== "identified") return assert.fail(next.outcome);
          yield* assign(store, next.attemptId, { grantRef: c.grantRef });
          const evidence = { ...c.request.eligibility, attemptId: next.attemptId };
          const request = { ...c.request, attemptId: next.attemptId, eligibility: evidence };
          assert.strictEqual((yield* store.reserve(request)).outcome, "reserved");
          return next.attemptId;
        });
      const table: ReadonlyArray<
        readonly [
          string,
          (
            c: Case,
          ) => Effect.Effect<
            unknown,
            FactoryAccounting.FactoryAccountingError | FactoryIntakeStore.FactoryIntakeStoreError
          >,
          string,
        ]
      > = [
        ["unchanged", () => Effect.void, "proven"],
        ["resealed", reseal("SELECT ?"), "proven"],
        [
          "late-assignment",
          reseal("UPDATE factory_accounting_attempt SET assigned_at = 1001 WHERE attempt_id = ?"),
          "evidence-stale",
        ],
        [
          "late-identification",
          reseal("UPDATE factory_accounting_attempt SET identified_at = 1001 WHERE attempt_id = ?"),
          "evidence-stale",
        ],
        [
          "stray-close",
          sql(
            "UPDATE factory_accounting_attempt SET close_reason = 'expired' WHERE attempt_id = ?",
          ),
          "invalid-evidence",
        ],
        [
          "unexpected-generation",
          sql(
            "UPDATE factory_intake_instance SET last_generation = 1 WHERE instance_id = (SELECT instance_id FROM factory_intake_receipt JOIN factory_accounting_attempt USING(receipt_id) WHERE attempt_id = ?)",
          ),
          "invalid-evidence",
        ],
        [
          "interactive-schedule",
          reseal(`UPDATE factory_accounting_attempt SET
          binding_json = json_set(binding_json, '$.mode', 'interactive'),
          assignment_json = json_set(assignment_json, '$.mode', 'interactive', '$.binding.mode', 'interactive'),
          reservation_json = json_set(reservation_json, '$.eligibility.mode.value', 'interactive')
          WHERE attempt_id = ?`),
          "ledger-mismatch",
        ],
        ["stop", (c) => intake.stop(c.instanceId, "stop-1", person), "held"],
        // A resolution alone still holds.
        ["resolved", (c) => Effect.andThen(f.stop(c.instanceId), f.resolve(c.instanceId)), "held"],
        // The delivery claim: acknowledged on this exact native storage and conversation, never
        // refused, missing, by an owner never adopted, or at an owner's sequence.
        ["acknowledged", (c) => f.deliver(c.receiptId), "proven"],
        ["refused-delivery", (c) => f.deliver(c.receiptId, "refused"), "delivery-refused"],
        [
          "acknowledged-elsewhere",
          (c) => f.deliver(c.receiptId, { storageId: "storage-2" }),
          "delivery-mismatch",
        ],
        [
          "acknowledged-other-conversation",
          (c) => f.deliver(c.receiptId, { conversation: 2 }),
          "delivery-mismatch",
        ],
        ["unclaimed", sql(receiptSql("DELETE FROM factory_intake_delivery")), "unclaimed"],
        [
          "unadopted-claimant",
          sql(receiptSql("UPDATE factory_intake_delivery SET claim_owner_ordinal = 7")),
          "invalid-evidence",
        ],
        [
          "receipt-at-owner",
          sql(`UPDATE factory_intake_owner SET sequence = (SELECT sequence FROM factory_intake_receipt
            JOIN factory_accounting_attempt USING (receipt_id) WHERE attempt_id = ?1)
            WHERE instance_id = (SELECT instance_id FROM factory_intake_receipt
            JOIN factory_accounting_attempt USING (receipt_id) WHERE attempt_id = ?1)`),
          "invalid-evidence",
        ],
        ["close-expired", (c) => Effect.asVoid(closeAt("expired", 10_000)(c)), "attempt-closed"],
        ...(["revoked", "binding-changed", "stop", "released"] as const).map(
          (reason) =>
            [
              `close-${reason}`,
              (c: Case) => store.close(c.attemptId, reason),
              "attempt-closed",
            ] as const,
        ),
        ["revoked", (c) => store.revokeGrant(c.grantRef), "attempt-closed"],
        [
          "revocation-row",
          sql(
            "INSERT INTO factory_accounting_revocation SELECT grant_ref, 1000 FROM factory_accounting_attempt WHERE attempt_id = ?",
          ),
          "grant-revoked",
        ],
        [
          "close-row",
          sql(
            "UPDATE factory_accounting_attempt SET close_id = 'close-x', closed_at = 1000 WHERE attempt_id = ?",
          ),
          "attempt-closed",
        ],
        ["uncertain", lookup("consumed"), "attempt-uncertain"],
        ["not-sent", lookup("absent"), "attempt-not-sent"],
        ["settled", (c) => store.settle(settlement(c.attemptId)), "attempt-settled"],
        [
          "conflict",
          sql('INSERT INTO factory_accounting_conflict VALUES (?, \'{"result":"absent"}\', 1000)'),
          "contradicted",
        ],
        [
          "policy-revision",
          (c) => store.setPolicy(c.own.policy({ policyId: `new-${c.id}` })),
          "policy-changed",
        ],
        [
          "policy-missing",
          sql(
            "DELETE FROM factory_accounting_policy WHERE payer_key = (SELECT payer_key FROM factory_accounting_attempt WHERE attempt_id = ?)",
          ),
          "budget-policy-missing",
        ],
        [
          "receipt-body",
          sql(
            "UPDATE factory_intake_receipt SET body = 'Changed' WHERE receipt_id = (SELECT receipt_id FROM factory_accounting_attempt WHERE attempt_id = ?)",
          ),
          "invalid-evidence",
        ],
        [
          "receipt-missing",
          (c) =>
            Effect.sync(() => {
              writer.exec("PRAGMA foreign_keys = OFF");
              writer
                .prepare("DELETE FROM factory_intake_receipt WHERE receipt_id = ?")
                .run(c.receiptId);
              writer.exec("PRAGMA foreign_keys = ON");
            }),
          "invalid-evidence",
        ],
        [
          "malformed-reservation",
          reseal(
            "UPDATE factory_accounting_attempt SET reservation_json = '{' WHERE attempt_id = ?",
          ),
          "invalid-evidence",
        ],
        [
          "unsealed-payer",
          sql(
            'UPDATE factory_accounting_attempt SET payer_key = \'["account","account-x"]\' WHERE attempt_id = ?',
          ),
          "invalid-evidence",
        ],
        [
          "swapped-payer",
          reseal(
            'UPDATE factory_accounting_attempt SET payer_key = \'["account","account-x"]\' WHERE attempt_id = ?',
          ),
          "ledger-mismatch",
        ],
        [
          "swapped-grant",
          reseal(
            "UPDATE factory_accounting_attempt SET grant_ref = 'grant-x' WHERE attempt_id = ?",
          ),
          "ledger-mismatch",
        ],
        ...(["assignment_json", "reservation_json"] as const).map(
          (column) =>
            [
              `swapped-${column}`,
              reseal(
                `UPDATE factory_accounting_attempt SET ${column} = (SELECT ${column} FROM factory_accounting_attempt WHERE attempt_id = '${scheduled.attemptId}') WHERE attempt_id = ?`,
              ),
              "ledger-mismatch",
            ] as const,
        ),
        ["swapped-binding", json("binding_json", "$.model", "'model-x'"), "ledger-mismatch"],
        ["swapped-native-key", json("native_key", "$[4]", "'task-x'"), "ledger-mismatch"],
        [
          "session-and-row-store",
          reseal(`UPDATE factory_accounting_attempt SET store_id = 'store-2',
            reservation_json = json_set(reservation_json, '$.session.storeId', 'store-2', '$.eligibility.storeId', 'store-2')
            WHERE attempt_id = ?`),
          "ledger-mismatch",
        ],
        // The sealed target never silently switches operation, conversation, task or attempt.
        ...(
          [
            ["entry", "$[2]", "'completeSimple'"],
            ["conversation", "$[3]", "2"],
            ["task", "$[4]", "1"],
            ["attempt", "$[5]", "2"],
            ["string-task", "$[4]", "CAST(json_extract(native_key, '$[4]') AS TEXT)"],
          ] as const
        ).map(
          ([name, path, value]) =>
            [`swapped-${name}`, json("native_key", path, value), "ledger-mismatch"] as const,
        ),
        [
          "assigned-mixed-attempt",
          json("assignment_json", "$.nativeKey.harnessAttempt", "99"),
          "invalid-evidence",
        ],
        [
          "assigned-entry",
          json("assignment_json", "$.nativeKey.entry", "'completeSimple'"),
          "ledger-mismatch",
        ],
        [
          "assigned-string-task",
          reseal(`UPDATE factory_accounting_attempt SET
          native_key = json_set(native_key, '$[4]', CAST(json_extract(native_key, '$[4]') AS TEXT)),
          assignment_json = json_set(assignment_json, '$.nativeKey.taskId', CAST(json_extract(assignment_json, '$.nativeKey.taskId') AS TEXT))
          WHERE attempt_id = ?`),
          "invalid-evidence",
        ],
        [
          "legacy-native-key",
          reseal(`UPDATE factory_accounting_attempt SET
          native_key = json_array(json_extract(native_key, '$[0]'), json_extract(native_key, '$[1]'), 'conversation-1', 'task-x', 1),
          assignment_json = json_set(json_remove(assignment_json, '$.nativeKey'), '$.nativeKey',
            json_object('storeId', 'store-1', 'storageId', 'storage-1', 'conversationId', 'conversation-1', 'taskId', 'task-x', 'harnessAttempt', 1))
          WHERE attempt_id = ?`),
          "invalid-evidence",
        ],
        [
          "swapped-owner-payer",
          json("assignment_json", "$.payer.ref", "'account-x'"),
          "ledger-mismatch",
        ],
        ["reserved-attempt", json("reservation_json", "$.attemptId", "'x'"), "ledger-mismatch"],
        [
          "evidence-attempt",
          json("reservation_json", "$.eligibility.attemptId", "'x'"),
          "evidence-mismatch",
        ],
        [
          "evidence-route",
          json("reservation_json", "$.eligibility.routeId", "'route-x'"),
          "assignment-mismatch",
        ],
        [
          "evidence-generation",
          json("reservation_json", "$.eligibility.generation", "1"),
          "stale-generation",
        ],
        ["session-epoch", json("reservation_json", "$.session.epoch", "'epoch-x'"), "stale-epoch"],
        [
          "session-store",
          json("reservation_json", "$.session.storeId", "'store-x'"),
          "store-mismatch",
        ],
        ["reserved-policy", json("reservation_json", "$.policyId", "'policy-x'"), "policy-changed"],
        ["successor", successor, "proven"],
        ["replacement", (c) => successor(c, 2, true), "proven"],
        [
          "predecessor-mixed-attempt",
          (c) =>
            Effect.tap(successor(c), (attemptId) =>
              json("link_json", "$.predecessor.harnessAttempt", "99")({ ...c, attemptId }),
            ),
          "invalid-evidence",
        ],
        [
          "replacement-predecessor-entry",
          (c) =>
            Effect.tap(successor(c, 2, true), () =>
              json("native_key", "$[2]", "'completeSimple'")(c),
            ),
          "predecessor-changed",
        ],
        [
          "predecessor-store",
          (c) =>
            Effect.tap(successor(c), () =>
              reseal(
                "UPDATE factory_accounting_attempt SET store_id = 'other' WHERE attempt_id = ?",
              )(c),
            ),
          "predecessor-changed",
        ],
        [
          "other-conversation",
          (c) =>
            Effect.tap(successor(c), (attemptId) =>
              reseal(`UPDATE factory_accounting_attempt SET
              native_key = json_set(native_key, '$[3]', 2),
              assignment_json = json_set(assignment_json, '$.nativeKey.conversationId', 2)
              WHERE attempt_id = ?`)({ ...c, attemptId }),
            ),
          "predecessor-changed",
        ],
        [
          "replacement-other-storage",
          (c) =>
            Effect.tap(successor(c, 2, true), (attemptId) =>
              reseal(`UPDATE factory_accounting_attempt SET
              native_key = json_set(native_key, '$[1]', 'other'),
              assignment_json = json_set(assignment_json, '$.nativeKey.storageId', 'other')
              WHERE attempt_id = ?`)({ ...c, attemptId }),
            ),
          "predecessor-changed",
        ],
        [
          "wrong-close",
          (c) =>
            Effect.tap(successor(c, 2, true), () =>
              sql(
                "UPDATE factory_accounting_attempt SET close_id = 'unrelated' WHERE attempt_id = ?",
              )(c),
            ),
          "predecessor-changed",
        ],
        [
          "predecessor-entry",
          (c) =>
            Effect.tap(successor(c), () =>
              reseal(`UPDATE factory_accounting_attempt SET
              native_key = json_set(native_key, '$[2]', 'completeSimple'),
              assignment_json = json_set(assignment_json, '$.nativeKey.entry', 'completeSimple')
              WHERE attempt_id = ?`)(c),
            ),
          "predecessor-changed",
        ],
        [
          "another-owner",
          (c) =>
            Effect.tap(successor(c), (attemptId) =>
              json("assignment_json", "$.owner", "'owner-2'")({ ...c, attemptId }),
            ),
          "predecessor-changed",
        ],
        ...([false, true] as const).map(
          (replace) =>
            [
              replace ? "earlier-uncertain" : "earlier-failed",
              (c: Case) =>
                Effect.gen(function* () {
                  const second = yield* successor(c, 2, replace);
                  const third = yield* successor({ ...c, attemptId: second }, 3);
                  assert.strictEqual(prove(third).outcome, "proven");
                  yield* sql(
                    replace
                      ? "UPDATE factory_accounting_attempt SET state = 'uncertain' WHERE attempt_id = ?"
                      : "UPDATE factory_accounting_attempt SET settlement_json = json_set(settlement_json, '$.outcome', 'failed') WHERE attempt_id = ?",
                  )(c);
                  return third;
                }),
              "predecessor-changed",
            ] as const,
        ),
        [
          "earlier-contradiction",
          (c) =>
            Effect.tap(successor(c), () =>
              store.settle(settlement(c.attemptId, { outcome: "failed" })),
            ),
          "contradicted",
        ],
        [
          "stale-link",
          (c) =>
            Effect.tap(successor(c), () =>
              Effect.sync(() =>
                writer
                  .prepare(
                    "UPDATE factory_accounting_attempt SET settlement_json = json_set(settlement_json, '$.outcome', 'failed') WHERE attempt_id = ?",
                  )
                  .run(c.attemptId),
              ),
            ),
          "predecessor-changed",
        ],
      ];
      const results: Array<readonly [string, string, string]> = [];
      for (const [name, change, reason] of table) {
        const c = yield* reserved();
        const changed = yield* change(c);
        const target = typeof changed === "string" ? changed : c.attemptId;
        results.push([name, reasonOf(prove(target)), reason]);
      }
      assert.deepStrictEqual(
        results.map(([name, actual]) => [name, actual]),
        results.map(([name, , expected]) => [name, expected]),
      );

      // The STRICT ledger tables refuse a non-integer instant before any ledger code reads it.
      const strict = yield* reserved();
      for (const change of ["identified_at = 'oops'", "assigned_at = 1000.5"]) {
        assert.throws(
          () =>
            writer
              .prepare(`UPDATE factory_accounting_attempt SET ${change} WHERE attempt_id = ?`)
              .run(strict.attemptId),
          /cannot store/,
        );
      }

      // Actual v2 histories before the reservation, each on its own instance: only the current
      // adopted owner's epoch and open generation reserve, for a receipt saved, released and
      // claimed by any adopted owner; a refusal, another native slot or damaged history never do.
      const v2 = forAccount("account-v2");
      yield* store.setPolicy(
        v2.policy({ maxAttempts: 100, maxConcurrent: 100, tokens: { kind: "unlimited" } }),
      );
      let h = 0;
      const attempt = (receiptId: string) => identified(store, receiptId, `v2-${++h}`, v2.binding);
      const reserveAt = (attemptId: string, generation = 0, epoch = "epoch-1") =>
        Effect.match(
          store.reserve(
            v2.reserve(attemptId, {
              session: { epoch, storeId: "store-1" },
              eligibility: eligibility(attemptId, { payer: v2.payer, generation, epoch }),
            }),
          ),
          { onFailure: () => "failed", onSuccess: reasonOf },
        );
      const saveIn = (i: string) => save(`history-${i}`, { instanceId: i });
      const histories: ReadonlyArray<
        readonly [
          string,
          (
            i: string,
          ) => Effect.Effect<
            ReadonlyArray<string>,
            FactoryAccounting.FactoryAccountingError | FactoryIntakeStore.FactoryIntakeStoreError
          >,
          ReadonlyArray<string>,
        ]
      > = [
        [
          "no-owner",
          (i) =>
            Effect.gen(function* () {
              const a = yield* attempt(yield* f.accept(`history-${i}`, { instanceId: i }));
              return [yield* reserveAt(a), reasonOf(prove(a))];
            }),
          ["not-established", "not-established"],
        ],
        [
          "foreign-epoch",
          (i) =>
            Effect.gen(function* () {
              const a = yield* attempt(yield* saveIn(i));
              return [yield* reserveAt(a, 0, "epoch-2"), yield* reserveAt(a), reasonOf(prove(a))];
            }),
          ["stale-epoch", "reserved", "proven"],
        ],
        [
          // Ref epochs only: an adopted epoch outside that alphabet can never reserve.
          "epoch-outside-ref",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch 1");
              const a = yield* attempt(yield* saveIn(i));
              return [yield* reserveAt(a, 0, "epoch 1"), yield* reserveAt(a)];
            }),
          ["failed", "stale-epoch"],
        ],
        [
          "released-before-receipt",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch-1");
              yield* f.stop(i);
              yield* f.release(i);
              const a = yield* attempt(yield* saveIn(i));
              return [yield* reserveAt(a), yield* reserveAt(a, 1), reasonOf(prove(a))];
            }),
          ["stale-generation", "reserved", "proven"],
        ],
        [
          "saved-while-held",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch-1");
              yield* f.stop(i);
              const receiptId = yield* saveIn(i);
              const a = yield* attempt(receiptId);
              const held = yield* reserveAt(a, 1);
              yield* f.release(i);
              const unclaimed = yield* reserveAt(a, 1);
              yield* f.claim(receiptId);
              return [held, unclaimed, yield* reserveAt(a, 1), reasonOf(prove(a))];
            }),
          ["held", "unclaimed", "reserved", "proven"],
        ],
        [
          "held-across-a-superseding-stop",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch-1");
              yield* f.stop(i);
              const receiptId = yield* saveIn(i);
              yield* f.stop(i);
              yield* f.release(i);
              yield* f.claim(receiptId);
              const a = yield* attempt(receiptId);
              return [yield* reserveAt(a, 1), yield* reserveAt(a, 2), reasonOf(prove(a))];
            }),
          ["stale-generation", "reserved", "proven"],
        ],
        [
          "inherited-claim",
          (i) =>
            Effect.gen(function* () {
              const receiptId = yield* saveIn(i);
              yield* f.adopt(i, "epoch-2");
              const a = yield* attempt(receiptId);
              return [yield* reserveAt(a), yield* reserveAt(a, 0, "epoch-2"), reasonOf(prove(a))];
            }),
          ["stale-epoch", "reserved", "proven"],
        ],
        [
          "two-owners-two-instances",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch-other");
              const a = yield* attempt(yield* saveIn(i));
              const n = yield* attempt(yield* saveIn(`${i}-neighbour`));
              const results = [
                yield* reserveAt(a),
                yield* reserveAt(a, 0, "epoch-other"),
                yield* reserveAt(n, 0, "epoch-other"),
                yield* reserveAt(n),
              ];
              yield* f.stop(`${i}-neighbour`);
              return [...results, reasonOf(prove(a)), reasonOf(prove(n))];
            }),
          ["stale-epoch", "reserved", "stale-epoch", "reserved", "proven", "held"],
        ],
        [
          "same-key-retry",
          (i) =>
            Effect.gen(function* () {
              const receiptId = yield* saveIn(i);
              assert.strictEqual(yield* saveIn(i), receiptId);
              const a = yield* attempt(receiptId);
              return [yield* reserveAt(a), yield* reserveAt(a), reasonOf(prove(a))];
            }),
          ["reserved", "replayed", "proven"],
        ],
        [
          "claimed-then-acknowledged",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch-1");
              const receiptId = yield* f.accept(`history-${i}`, { instanceId: i });
              const a = yield* attempt(receiptId);
              const unclaimed = [yield* reserveAt(a), reasonOf(prove(a))];
              yield* f.claim(receiptId);
              const claimed = [yield* reserveAt(a), reasonOf(prove(a))];
              yield* f.deliver(receiptId);
              return [...unclaimed, ...claimed, yield* reserveAt(a), reasonOf(prove(a))];
            }),
          ["unclaimed", "attempt-identified", "reserved", "proven", "replayed", "proven"],
        ],
        [
          "refused-before-reserve",
          (i) =>
            Effect.gen(function* () {
              const receiptId = yield* saveIn(i);
              yield* f.deliver(receiptId, "refused");
              const a = yield* attempt(receiptId);
              return [yield* reserveAt(a), reasonOf(prove(a))];
            }),
          ["delivery-refused", "attempt-identified"],
        ],
        [
          "acknowledged-elsewhere-before-reserve",
          (i) =>
            Effect.gen(function* () {
              const receiptId = yield* saveIn(i);
              yield* f.deliver(receiptId, { storageId: "storage-2" });
              return [yield* reserveAt(yield* attempt(receiptId))];
            }),
          ["delivery-mismatch"],
        ],
        [
          "past-release-before-receipt",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch-1");
              yield* f.stop(i);
              yield* f.release(i);
              const a = yield* attempt(yield* saveIn(i));
              yield* f.stop(i);
              yield* f.release(i);
              const before = [yield* reserveAt(a, 2), reasonOf(prove(a))];
              writer
                .prepare(
                  "UPDATE factory_intake_release SET release_key = 'wrong' WHERE instance_id = ? AND generation = 1",
                )
                .run(i);
              return [...before, reasonOf(prove(a)), yield* reserveAt(a, 2)];
            }),
          ["reserved", "proven", "invalid-evidence", "failed"],
        ],
        [
          "receipt-at-release",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch-1");
              yield* f.stop(i);
              const receiptId = yield* saveIn(i);
              yield* f.release(i);
              yield* f.claim(receiptId);
              writer
                .prepare(
                  `UPDATE factory_intake_receipt SET sequence =
                     (SELECT sequence FROM factory_intake_release WHERE instance_id = ?) WHERE receipt_id = ?`,
                )
                .run(i, receiptId);
              const result = yield* Effect.match(
                store.identify({
                  receiptId,
                  nativeKey: nativeKey("at-release"),
                  binding: v2.binding,
                }),
                { onFailure: () => "failed", onSuccess: reasonOf },
              );
              const row = writer
                .prepare("SELECT 1 FROM factory_accounting_attempt WHERE receipt_id = ?")
                .get(receiptId);
              return [result, row === undefined ? "absent" : "inserted"];
            }),
          ["failed", "absent"],
        ],
        [
          "resolution-at-the-receipt",
          (i) =>
            Effect.gen(function* () {
              yield* f.adopt(i, "epoch-1");
              yield* f.stop(i);
              const receiptId = yield* saveIn(i);
              yield* f.release(i);
              yield* f.claim(receiptId);
              const a = yield* attempt(receiptId);
              const before = [yield* reserveAt(a, 1), reasonOf(prove(a))];
              writer
                .prepare(
                  `UPDATE factory_intake_resolution SET sequence =
                     (SELECT sequence FROM factory_intake_receipt WHERE receipt_id = ?) WHERE instance_id = ?`,
                )
                .run(receiptId, i);
              return [...before, reasonOf(prove(a)), yield* reserveAt(a, 1)];
            }),
          ["reserved", "proven", "invalid-evidence", "failed"],
        ],
      ];
      const observed: Array<readonly [string, ReadonlyArray<string>]> = [];
      for (const [name, run] of histories) observed.push([name, yield* run(`history-${name}`)]);
      assert.deepStrictEqual(
        observed,
        histories.map(([name, , expected]) => [name, expected]),
      );

      // Not-dispatchable rows that never reserved refuse too.
      const unreserved = yield* identified(
        store,
        yield* save("never", { instanceId: "i-x" }),
        "never",
      );
      const withdrawn = yield* identified(
        store,
        yield* save("gone", { instanceId: "i-y" }),
        "gone",
      );
      yield* store.withdraw(withdrawn);
      assert.deepStrictEqual(
        [reasonOf(prove(unreserved)), reasonOf(prove(withdrawn))],
        ["attempt-identified", "attempt-withdrawn"],
      );

      // Unrelated Stops, revisions, revocations and contradictions never suppress a valid read.
      assert.deepStrictEqual(
        [prove(personal.attemptId).outcome, prove(scheduled.attemptId, 1_100).outcome],
        ["proven", "proven"],
      );

      // Without the caller's transaction, a known attempt, a safe instant or the exact v2 intake
      // file the proof is unavailable.
      const unavailable = (reason: string) => ({ outcome: "unavailable", reason }) as const;
      assert.deepStrictEqual(
        proofs.reservationProof(personal.attemptId, 1_000),
        unavailable("no-transaction"),
      );
      assert.isFalse(reader.isTransaction);
      assert.deepStrictEqual(prove("missing"), unavailable("unknown-attempt"));
      for (const at of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
        assert.deepStrictEqual(prove(personal.attemptId, at), unavailable("invalid-instant"));
      }
      for (const [change, restore] of [
        ["PRAGMA user_version = 1", "PRAGMA user_version = 2"],
        ["PRAGMA user_version = 3", "PRAGMA user_version = 2"],
        [
          "CREATE TRIGGER audit AFTER UPDATE ON factory_accounting_attempt BEGIN SELECT 1; END",
          "DROP TRIGGER audit",
        ],
        // The earlier fixture, whose native key had no physical slot index, and the policy index.
        ...["factory_accounting_attempt_slot", "factory_accounting_policy_payer"].map((index) => [
          `DROP INDEX ${index}`,
          V2_SCHEMA.split(";").find((sql) => sql.includes(index)),
        ]),
      ]) {
        writer.exec(change!);
        const result = prove(personal.attemptId);
        writer.exec(restore!);
        assert.deepStrictEqual(result, unavailable("unknown-intake"));
      }
      assert.strictEqual(prove(personal.attemptId).outcome, "proven");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reserves a first attempt only on evidence for the destination's own earlier assignment",
  () =>
    Effect.gen(function* () {
      const { dbPath, intake, connect, ledger, save, assignment, assign, setTime } = yield* fixture;
      const api = { kind: "directApi", ref: "api-payer-1" } as const;
      const alternate = { kind: "directApi", ref: "api-payer-2" } as const;
      const open = yield* ledger();
      const reopened = <A, E>(use: (store: Ledger) => Effect.Effect<A, E>) =>
        Effect.scoped(Effect.flatMap(ledger(), use));
      for (const [policyId, payer] of [
        ["policy-api", api],
        ["policy-alternate", alternate],
      ] as const) {
        yield* open.setPolicy({ ...policy, policyId, payer, maxAttempts: 20, maxConcurrent: 20 });
      }
      const usage = reopened((store) => Effect.all([store.usage(api), store.usage(alternate)]));
      const counted = (
        attempts: number,
      ): [FactoryAccounting.FactoryPayerUsage, FactoryAccounting.FactoryPayerUsage] => [
        { attempts, concurrent: attempts, tokens: attempts * 1_000, cash: null },
        { attempts: 0, concurrent: 0, tokens: 0, cash: null },
      ];
      type Mode = FactoryAccounting.FactoryAttemptBinding["mode"];
      const direct = (mode: Mode) =>
        ({ ...binding, mode, target: { kind: "directApi", providerInstanceId: "api-1" } }) as const;
      const candidate = (
        attemptId: string,
        mode: Mode,
        overrides: Partial<FactoryAccounting.FactoryEligibility> = {},
      ) =>
        reservation(attemptId, {
          policyId: overrides.payer === alternate ? "policy-alternate" : "policy-api",
          bound: { tokens: 1_000, cash: null },
          eligibility: eligibility(attemptId, {
            providerInstanceId: "api-1",
            payer: api,
            mode: { value: mode, coverage: "fixed-route" },
            ...overrides,
          }),
        });
      let request = 0;
      const saveFor = (mode: Mode) =>
        save(`request-${++request}`, {
          actor:
            mode === "interactive"
              ? { kind: "person", id: "user-1" }
              : { kind: "schedule", id: "schedule-1" },
          attachments: [{ stagedId: "staged-1", sha256: "c".repeat(64), byteSize: 2 }],
        });
      const identity = (receiptId: string, mode: Mode, taskId: string) => ({
        receiptId,
        nativeKey: nativeKey(taskId),
        binding: direct(mode),
      });
      const identify = (receiptId: string, mode: Mode, taskId: string) =>
        Effect.map(open.identify(identity(receiptId, mode, taskId)), (result) =>
          result.outcome === "identified" ? result.attemptId : assert.fail(result.outcome),
        );
      const refused = (reason: string) => ({ outcome: "refused", reason }) as const;
      const wait = (reason: string) => ({ outcome: "wait", reason }) as const;

      // Without the destination's own assignment no evidence reserves, the expected one included.
      const unassignedReceipt = yield* saveFor("unattended");
      const unassigned = yield* identify(unassignedReceipt, "unattended", "task-0");
      assert.deepStrictEqual(
        yield* open.reserve(candidate(unassigned, "unattended", { payer: alternate })),
        wait("assignment-missing"),
      );
      assert.deepStrictEqual(
        yield* reopened((store) => store.reserve(candidate(unassigned, "unattended"))),
        wait("assignment-missing"),
      );
      assert.deepStrictEqual(yield* usage, counted(0));

      // Both modes: a candidate cannot carry its own payer, route or grant into the first slot.
      for (const mode of ["interactive", "unattended"] as const) {
        const opposite = mode === "interactive" ? "unattended" : "interactive";
        for (const [name, changed, reason] of [
          ["match", {}, null],
          ["mode", { mode: { value: opposite, coverage: "fixed-route" } }, "evidence-mismatch"],
          ["provider", { providerInstanceId: "api-2" }, "evidence-mismatch"],
          ["payer", { payer: alternate }, "assignment-mismatch"],
          ["route", { routeId: "route-2" }, "assignment-mismatch"],
          ["grant", { grant: { ref: "grant-2", expiresAt: 10_000 } }, "assignment-mismatch"],
        ] as const) {
          const receiptId = yield* saveFor(mode);
          const attemptId = yield* identify(receiptId, mode, `task-${mode}-${name}`);
          // The trusted mode comes from the destination, never from the caller's binding alone.
          assert.deepStrictEqual(
            yield* open.assign(assignment(attemptId, { mode: opposite })),
            refused("assignment-mismatch"),
          );
          yield* assign(open, attemptId);
          const intakeBefore = intakeRows(dbPath);
          const offered = candidate(attemptId, mode, changed);
          const results = [
            yield* open.reserve(offered),
            yield* reopened((store) => store.reserve(offered)),
          ];
          assert.deepStrictEqual(
            yield* reopened((store) =>
              store.identify(identity(receiptId, mode, `task-${mode}-${name}`)),
            ),
            { outcome: "replayed", attemptId },
          );
          results.push(yield* reopened((store) => store.reserve(candidate(attemptId, mode))));
          assert.deepStrictEqual(
            results.map((result) => (result.outcome === "wait" ? result.reason : result.outcome)),
            reason === null ? ["reserved", "replayed", "replayed"] : [reason, reason, "reserved"],
          );
          assert.deepStrictEqual(intakeRows(dbPath), intakeBefore);
        }
      }
      assert.deepStrictEqual(yield* usage, counted(12));

      // Only a proof for this exact attempt, saved request and trusted target is accepted.
      const proof = assignment(unassigned);
      const other = yield* saveFor("unattended");
      yield* open.revokeGrant("grant-revoked");
      for (const [changed, reason] of [
        [{ attemptId: "unknown" }, "unknown-attempt"],
        [{ receiptId: other }, "assignment-mismatch"],
        [{ fingerprint: "0".repeat(64) }, "assignment-mismatch"],
        [{ destination: "env-2" }, "assignment-mismatch"],
        [{ sourceNamespace: "client:other" }, "assignment-mismatch"],
        [{ requestId: "other-request" }, "assignment-mismatch"],
        [{ instanceId: "instance-2" }, "assignment-mismatch"],
        [{ nativeKey: nativeKey("task-other") }, "assignment-mismatch"],
        [{ binding: { ...proof.binding, driver: "other" } }, "assignment-mismatch"],
        [{ binding: { ...proof.binding, model: "model-2" } }, "assignment-mismatch"],
        [{ binding: { ...proof.binding, capabilities: ["text", "tools"] } }, "assignment-mismatch"],
        [{ binding: direct("interactive") }, "assignment-mismatch"],
        [
          {
            binding: {
              ...proof.binding,
              target: { kind: "directApi", providerInstanceId: "api-2" },
            },
          },
          "assignment-mismatch",
        ],
        [{ mode: "interactive" }, "assignment-mismatch"],
        [{ providerInstanceId: "api-2" }, "assignment-mismatch"],
        [{ payer: account }, "assignment-mismatch"],
        [{ grantRef: "grant-revoked" }, "grant-revoked"],
      ] as const) {
        assert.deepStrictEqual(yield* open.assign({ ...proof, ...changed }), refused(reason));
      }
      const withdrawn = yield* identify(other, "unattended", "task-withdrawn");
      yield* open.withdraw(withdrawn);
      assert.deepStrictEqual(yield* open.assign(assignment(withdrawn)), refused("not-identified"));
      setTime(1_500);
      // Capabilities are one set in one canonical form.
      assert.deepStrictEqual(
        yield* open.assign({
          ...proof,
          binding: { ...proof.binding, capabilities: ["text", "text"] },
        }),
        { outcome: "assigned" },
      );
      // The first proof never changes; a different owner, payer, route or grant conflicts.
      for (const changed of [
        {},
        { owner: "owner-2" },
        { payer: alternate },
        { routeId: "route-2" },
        { grantRef: "grant-2" },
      ]) {
        assert.deepStrictEqual(yield* reopened((store) => store.assign({ ...proof, ...changed })), {
          outcome: Object.keys(changed).length === 0 ? "replayed" : "conflict",
        });
      }
      // Evidence checked before the assignment existed cannot be what the destination asked for.
      assert.deepStrictEqual(
        yield* open.reserve(candidate(unassigned, "unattended")),
        wait("evidence-stale"),
      );

      // A changed saved message, attachment or stored owner invalidates the proof for reservation,
      // inspection and identity replay, before and after the reservation; restoring the exact rows
      // restores it.
      const late = candidate(unassigned, "unattended", { checkedAt: 1_500 });
      const reads: ReadonlyArray<Effect.Effect<unknown, FactoryAccounting.FactoryAccountingError>> =
        [
          open.reserve(late),
          open.inspect(unassigned),
          open.identify(identity(unassignedReceipt, "unattended", "task-0")),
        ];
      const writer = yield* connect();
      const tamper = Effect.fn(function* () {
        for (const [table, column, key, id] of [
          ["factory_intake_receipt", "body", "receipt_id", unassignedReceipt],
          ["factory_intake_receipt", "envelope_json", "receipt_id", unassignedReceipt],
          ["factory_accounting_attempt", "assignment_json", "attempt_id", unassigned],
        ] as const) {
          const [row] = readRows(
            dbPath,
            `SELECT ${column} AS value FROM ${table} WHERE ${key} = ?`,
            id,
          );
          const original = String(row?.value);
          const changed = original
            .replace("Synthetic", "Changed")
            .replace("c".repeat(64), "d".repeat(64))
            .replace("owner-1", "owner-2");
          assert.notStrictEqual(changed, original);
          const update = writer.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`);
          update.run(changed, id);
          const failed = yield* Effect.forEach(reads, (read) => Effect.isFailure(read));
          update.run(original, id);
          assert.deepStrictEqual(failed, [true, true, true]);
        }
      });
      yield* tamper();
      assert.deepStrictEqual(yield* usage, counted(12));
      assert.strictEqual((yield* open.reserve(late)).outcome, "reserved");
      yield* tamper();
      const differentRoute = candidate(unassigned, "unattended", {
        checkedAt: 1_500,
        routeId: "route-2",
      });
      for (const [field, from, to, replay] of [
        ["reservation_json", "route-1", "route-2", differentRoute],
        ["payer_key", "api-payer-1", "api-payer-2", late],
        ["grant_ref", "grant-1", "grant-2", late],
      ] as const) {
        const replace = writer.prepare(
          `UPDATE factory_accounting_attempt SET ${field} = replace(${field}, ?, ?) WHERE attempt_id = ?`,
        );
        replace.run(from, to, unassigned);
        const failed = yield* Effect.isFailure(reopened((store) => store.reserve(replay)));
        replace.run(to, from, unassigned);
        assert.isTrue(failed, field);
      }
      assert.strictEqual((yield* reopened((store) => store.reserve(late))).outcome, "replayed");
      assert.deepStrictEqual((yield* open.inspect(unassigned))?.assignment, proof);
      assert.deepStrictEqual(yield* usage, counted(13));

      // Evidence must postdate both identification and assignment, also after the clock stepped back.
      setTime(2_000);
      const reversed = yield* identify(yield* saveFor("unattended"), "unattended", "task-reversed");
      setTime(1_500);
      yield* assign(open, reversed);
      setTime(2_000);
      assert.deepStrictEqual(
        yield* open.reserve(candidate(reversed, "unattended", { checkedAt: 1_600 })),
        wait("evidence-stale"),
      );
      const now = { checkedAt: 2_000 };
      assert.strictEqual(
        (yield* open.reserve(candidate(reversed, "unattended", now))).outcome,
        "reserved",
      );

      // The original request and attempt are sealed at identification. A stored change before the
      // assignment, even one whose rows agree with each other, never becomes the assigned baseline.
      type Change = (
        receiptId: string,
        instanceId: string,
      ) => Effect.Effect<unknown, FactoryIntakeStore.FactoryIntakeStoreError>;
      const update = (receiptId: string, assignments: string, table = "factory_intake_receipt") =>
        writer.prepare(`UPDATE ${table} SET ${assignments} WHERE receipt_id = ?`).run(receiptId);
      const set =
        (assignments: string, table?: string): Change =>
        (receiptId) =>
          Effect.sync(() => update(receiptId, assignments, table));
      const stop: Change = (_, instanceId) => intake.stop(instanceId, "stop-1", person);
      const changes: ReadonlyArray<readonly [string, Change]> = [
        ["unchanged", () => Effect.void],
        ["stopped", stop],
        ["body", set("body = 'Changed body'")],
        [
          "attachment",
          set("envelope_json = json_set(envelope_json, '$.attachments[0].stagedId', 'x')"),
        ],
        ["actor", set("envelope_json = json_set(envelope_json, '$.actor.id', 'user-2')")],
        ["environment", set("environment_id = 'env-2'")],
        ["source", set("source_namespace = 'client:other'")],
        ["request", set("request_id = request_id || '-other'")],
        ["eligibility", set("release_eligible = 1 - release_eligible")],
        ["fingerprint", set(`fingerprint = '${"0".repeat(64)}'`)],
        ["sequence", set("sequence = sequence + 100")],
        // No other control event of the instance shares the receipt's position. (The STRICT
        // receipt table itself refuses a fractional sequence.)
        [
          "sequence-of-stop",
          (receiptId, instanceId) =>
            Effect.tap(stop(receiptId, instanceId), () =>
              Effect.sync(() =>
                update(
                  receiptId,
                  "sequence = (SELECT sequence FROM factory_intake_stop WHERE instance_id = factory_intake_receipt.instance_id)",
                ),
              ),
            ),
        ],
        [
          "sequence-of-owner",
          set(
            "sequence = (SELECT sequence FROM factory_intake_owner WHERE instance_id = factory_intake_receipt.instance_id)",
          ),
        ],
        ["hold", set("held_by_generation = 1")],
        // F1 never stores the body in the envelope, so a redundant copy is a change too.
        [
          "redundant-body",
          set("envelope_json = json_set(envelope_json, '$.body', 'Changed body')"),
        ],
        // The receipt names another instance while its envelope still names the stopped one.
        [
          "instance",
          (receiptId, instanceId) =>
            Effect.tap(stop(receiptId, instanceId), () =>
              Effect.sync(() => {
                const free = `${instanceId}-free`;
                writer
                  .prepare("INSERT INTO factory_intake_instance VALUES (?, 1, 0, 0, 0, NULL)")
                  .run(free);
                update(receiptId, `instance_id = '${free}'`);
              }),
            ),
        ],
        [
          "agreeing-source",
          set(
            "source_namespace = 'client:other', envelope_json = json_set(envelope_json, '$.sourceNamespace', 'client:other')",
          ),
        ],
        [
          "agreeing-request",
          set(
            "request_id = request_id || '-other', envelope_json = json_set(envelope_json, '$.requestId', request_id || '-other')",
          ),
        ],
        [
          "agreeing-environment",
          set(
            "environment_id = 'env-2', envelope_json = json_set(envelope_json, '$.environmentId', 'env-2')",
          ),
        ],
        [
          "agreeing-body",
          (receiptId) =>
            Effect.sync(() => {
              const [row] = readRows(
                dbPath,
                "SELECT envelope_json FROM factory_intake_receipt WHERE receipt_id = ?",
                receiptId,
              );
              const fingerprint = fingerprintOf({
                ...JSON.parse(String(row?.envelope_json)),
                body: "Changed body",
              });
              update(receiptId, `body = 'Changed body', fingerprint = '${fingerprint}'`);
              update(
                receiptId,
                `receipt_fingerprint = '${fingerprint}'`,
                "factory_accounting_attempt",
              );
            }),
        ],
        [
          "native-key",
          set(
            "native_key = json_set(native_key, '$[4]', 'x-' || attempt_id)",
            "factory_accounting_attempt",
          ),
        ],
        [
          "binding",
          set(
            "binding_json = json_set(binding_json, '$.model', 'x')",
            "factory_accounting_attempt",
          ),
        ],
      ];
      const outcomeOf = (result: { readonly outcome: string; readonly reason?: string }) =>
        result.reason ?? result.outcome;
      const settled = <A extends { readonly outcome: string; readonly reason?: string }, E>(
        effect: Effect.Effect<A, E>,
      ) => Effect.match(effect, { onFailure: () => "failed", onSuccess: outcomeOf });
      let early = 0;
      for (const mode of ["interactive", "unattended"] as const) {
        for (const phase of ["identify", "assign"] as const) {
          for (const [name, change] of changes) {
            if (phase === "identify" && ["native-key", "binding"].includes(name)) continue;
            const instanceId = `instance-early-${++early}`;
            const receiptId = yield* save(`early-${early}`, {
              instanceId,
              actor: mode === "interactive" ? person : { kind: "schedule", id: "schedule-1" },
              attachments: [{ stagedId: "staged-1", sha256: "c".repeat(64), byteSize: 2 }],
            });
            const [saved] = readRows(
              dbPath,
              "SELECT fingerprint, environment_id FROM factory_intake_receipt WHERE receipt_id = ?",
              receiptId,
            );
            // The destination knows its request from intake, never from the rows read back.
            const original = {
              fingerprint: String(saved?.fingerprint),
              destination: String(saved?.environment_id),
              sourceNamespace: "client:web-1",
              requestId: `early-${early}`,
              instanceId,
            };
            if (phase === "identify") yield* change(receiptId, instanceId);
            const attemptId = yield* reopened((store) =>
              store.identify(identity(receiptId, mode, `task-early-${early}`)),
            ).pipe(
              Effect.match({
                onFailure: () => null,
                onSuccess: (result) =>
                  result.outcome === "identified" ? result.attemptId : assert.fail(result.outcome),
              }),
            );
            const results = [attemptId === null ? "failed" : "identified"];
            if (attemptId !== null) {
              const trusted = assignment(attemptId, original);
              if (phase === "assign") yield* change(receiptId, instanceId);
              const offered = candidate(attemptId, mode, now);
              for (const step of [
                settled(reopened((store) => store.assign(trusted))),
                settled(reopened((store) => store.reserve(offered))),
                settled(reopened((store) => store.reserve(offered))),
              ]) {
                results.push(yield* step);
              }
            }
            const expected =
              name === "unchanged"
                ? ["identified", "assigned", "reserved", "replayed"]
                : name === "stopped"
                  ? ["identified", "assigned", "held", "held"]
                  : phase === "assign"
                    ? ["identified", "failed", "failed", "failed"]
                    : name.startsWith("agreeing")
                      ? [
                          "identified",
                          "assignment-mismatch",
                          ...Array(2).fill("assignment-missing"),
                        ]
                      : ["failed"];
            assert.deepStrictEqual(
              [mode, phase, name, ...results],
              [mode, phase, name, ...expected],
            );
          }
        }
      }
      // Only the four unchanged controls reserved, and every Stop stays in force.
      assert.deepStrictEqual(yield* usage, counted(18));
      assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_release"), []);
      assert.strictEqual(readRows(dbPath, "SELECT * FROM factory_intake_stop").length, 12);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "shares one payer's budget, attempts and concurrency across factories and connections",
  () =>
    Effect.gen(function* () {
      const { dbPath, connect, ledger, save, identified } = yield* fixture;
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
    const { ledger, save, identified } = yield* fixture;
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
    const unlimited = { ...policy, policyId: "policy-0", tokens: { kind: "unlimited" } } as const;
    assert.deepStrictEqual(yield* store.setPolicy(unlimited), { outcome: "set" });
    assert.strictEqual(
      (yield* store.reserve(reservation(first, { policyId: "policy-0", bound: unbounded })))
        .outcome,
      "reserved",
    );
    const view = yield* store.inspect(first);
    assert.deepStrictEqual(
      [view?.payer, view?.quota],
      [account, { status: "unknown", resetAt: null }],
    );

    // A policy ID names one immutable revision: new terms need a new ID, and an old one stays retired.
    assert.deepStrictEqual(yield* store.setPolicy(policy), { outcome: "set" });
    assert.deepStrictEqual(yield* store.setPolicy(policy), { outcome: "replayed" });
    for (const changed of [{ ...policy, maxAttempts: 999 }, unlimited]) {
      assert.deepStrictEqual(yield* store.setPolicy(changed), { outcome: "conflict" });
    }

    // A hard cap needs a bound: an earlier unknown charge or an unbounded request cannot be enforced.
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
    // Behind a pool, the execution mode must be assured for every upstream, not one route.
    assert.deepStrictEqual(
      yield* store.reserve(
        reservation(pooled, {
          policyId: "policy-pool",
          bound: usd,
          eligibility: eligibility(pooled, { payer: pool }),
        }),
      ),
      { outcome: "wait", reason: "evidence-mismatch" },
    );
    const poolReservation = reservation(pooled, {
      policyId: "policy-pool",
      bound: usd,
      eligibility: eligibility(pooled, {
        payer: pool,
        mode: { value: "unattended", coverage: "every-upstream" },
      }),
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
    // Zero reported usage or a zero bill is malformed, never proof of free use.
    for (const malformedSettlement of [
      settlement(paid, { usage: { kind: "reported", totalTokens: 0 } }),
      settlement(paid, { cost: { kind: "billed", currency: "USD", minor: 0 } }),
    ]) {
      assert.isTrue(yield* Effect.isFailure(store.settle(malformedSettlement)));
    }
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
      const { ledger, save, assign, identified } = yield* fixture;
      const store = yield* ledger();
      yield* store.setPolicy({
        ...policy,
        cash: { kind: "cap", currency: "USD", maxMinor: 10_000 },
      });
      const receiptId = yield* save("request-1");
      const attemptId = yield* identified(store, receiptId, "task-1");
      const unreserved = yield* identified(store, yield* save("request-2"), "task-2");
      const bound = { tokens: 1_000, cash: { currency: "USD", maxMinor: 500 } };
      yield* store.reserve(reservation(attemptId, { bound }));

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
      const round = (predecessor: string, taskId: string, predecessorTask: string) =>
        store.identify({
          receiptId,
          nativeKey: nativeKey(taskId),
          binding,
          after: {
            kind: "next-round",
            attemptId: predecessor,
            predecessor: nativeKey(predecessorTask),
          },
        });
      const second = yield* round(attemptId, "task-3", "task-1");
      if (second.outcome !== "identified") return assert.fail(second.outcome);
      yield* assign(store, second.attemptId);
      yield* store.reserve(reservation(second.attemptId, { bound }));
      yield* store.settle(
        settlement(second.attemptId, {
          usage: { kind: "reported", totalTokens: 100 },
          cost: { kind: "billed", currency: "USD", minor: 50 },
        }),
      );

      const overrun = settlement(attemptId, {
        outcome: "failed",
        usage: { kind: "reported", totalTokens: 1_500 },
        cost: { kind: "billed", currency: "USD", minor: 700 },
      });
      assert.deepStrictEqual(yield* store.settle(overrun), { outcome: "conflict" });
      assert.deepStrictEqual(yield* store.settle(overrun), { outcome: "conflict" });
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 2,
        concurrent: 0,
        tokens: 1_600,
        cash: 750,
      });
      const view = yield* store.inspect(attemptId);
      assert.deepStrictEqual(
        [view?.state, view?.settlement, view?.conflicts],
        ["settled", first, 1],
      );
      // A contradiction anywhere upstream ends the receipt's rounds, not only below that round.
      assert.deepStrictEqual(yield* round(second.attemptId, "task-4", "task-3"), {
        outcome: "refused",
        reason: "predecessor-not-ready",
      });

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
      const { ledger, save, adopt, setTime, identified } = yield* fixture;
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
      // A newly adopted daemon epoch recovers the same identity and cannot reserve it again.
      yield* adopt("instance-1", "epoch-2");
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
      // Consumption contradicting proven absence restores the whole open bound once and stays visible.
      const consumed = { ...lookup, result: "consumed" } as const;
      assert.deepStrictEqual(yield* store.recordLookup(consumed), { outcome: "uncertain" });
      assert.deepStrictEqual(yield* store.recordLookup(consumed), { outcome: "replayed" });
      assert.deepStrictEqual(yield* store.recordLookup(lookup), { outcome: "conflict" });
      assert.deepStrictEqual(
        [(yield* store.inspect(a))?.state, (yield* store.inspect(a))?.conflicts],
        ["uncertain", 2],
      );
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 2,
        concurrent: 2,
        tokens: 120_000,
        cash: null,
      });
      const late = settlement(a, { usage: { kind: "reported", totalTokens: 70_000 } });
      assert.deepStrictEqual(yield* store.settle(late), { outcome: "settled" });
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 2,
        concurrent: 1,
        tokens: 130_000,
        cash: null,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "links each later native round and explicit replacement to one predecessor, never a Repeat",
  () =>
    Effect.gen(function* () {
      const { connect, ledger, save, adopt, setTime, assignment, assign, identified } =
        yield* fixture;
      const store = yield* ledger();
      yield* store.setPolicy({
        ...policy,
        maxConcurrent: 5,
        tokens: { kind: "cap", max: 900_000 },
      });
      type Link = NonNullable<FactoryAccounting.FactoryIdentifyInput["after"]>;
      const identify = (
        receiptId: string,
        key: ReturnType<typeof nativeKey>,
        after?: Link,
        attemptBinding = binding,
      ) =>
        store.identify({
          receiptId,
          nativeKey: key,
          binding: attemptBinding,
          ...(after === undefined ? {} : { after }),
        });
      const created = (result: { outcome: string; attemptId?: string }) =>
        result.outcome === "identified" ? result.attemptId! : assert.fail(result.outcome);
      const refused = (reason: string) => ({ outcome: "refused", reason }) as const;

      // Rounds of one receipt: only a completed round, named by its exact native key, admits the next.
      const receipt = yield* save("request-1", { instanceId: "instance-rounds" });
      const first = yield* identified(store, receipt, "task-1");
      const roundKey = { ...nativeKey("task-1"), attempt: 2 };
      const nextRound = { kind: "next-round", attemptId: first, predecessor: nativeKey("task-1") };
      assert.deepStrictEqual(yield* identify(receipt, roundKey), {
        outcome: "conflict",
        attemptId: first,
      });
      assert.deepStrictEqual(
        yield* identify(receipt, roundKey, nextRound as Link),
        refused("predecessor-not-ready"),
      );
      yield* store.reserve(reservation(first));
      assert.deepStrictEqual(
        yield* identify(receipt, roundKey, nextRound as Link),
        refused("predecessor-not-ready"),
      );
      yield* store.settle(settlement(first, { usage: { kind: "reported", totalTokens: 400 } }));
      for (const [after, key, attemptBinding, reason] of [
        [{ ...nextRound, predecessor: nativeKey("task-0") }, roundKey, binding, "mismatch"],
        [nextRound, { ...roundKey, conversationId: 2 }, binding, "mismatch"],
        [nextRound, roundKey, { ...binding, model: "model-2" }, "mismatch"],
        [
          { kind: "replacement", attemptId: first, closeId: "close-1" },
          roundKey,
          binding,
          "not-ready",
        ],
        [{ ...nextRound, attemptId: "missing" }, roundKey, binding, "unknown"],
      ] as const) {
        assert.deepStrictEqual(
          yield* identify(receipt, key, after as Link, attemptBinding),
          refused(`predecessor-${reason}`),
        );
      }
      // A reused native task and attempt, as after overflow or a restarted summary, is no new round.
      assert.deepStrictEqual(yield* identify(receipt, nativeKey("task-1"), nextRound as Link), {
        outcome: "conflict",
        attemptId: first,
      });
      const second = created(yield* identify(receipt, roundKey, nextRound as Link));
      // A lost reply on another connection recovers the round; a completed round never forks.
      const restarted = yield* ledger();
      assert.deepStrictEqual(
        yield* restarted.identify({
          receiptId: receipt,
          nativeKey: roundKey,
          binding,
          after: nextRound as Link,
        }),
        { outcome: "replayed", attemptId: second },
      );
      assert.deepStrictEqual(
        yield* identify(receipt, { ...roundKey, attempt: 3 }, nextRound as Link),
        { outcome: "conflict", attemptId: second },
      );
      // Each attempt needs its own assignment; the predecessor's never stands in for it.
      assert.deepStrictEqual(yield* store.reserve(reservation(second)), {
        outcome: "wait",
        reason: "assignment-missing",
      });
      // The next round keeps its predecessor's owner, payer, route, upstream and grant.
      for (const changed of [
        { owner: "owner-2" },
        { routeId: "route-2" },
        { grantRef: "grant-2" },
      ] as const) {
        assert.deepStrictEqual(yield* store.assign(assignment(second, changed)), {
          outcome: "refused",
          reason: "route-changed",
        });
      }
      yield* assign(store, second);
      // The next round keeps its predecessor's grant and route, also under a new daemon epoch.
      assert.deepStrictEqual(
        yield* store.reserve(
          reservation(second, {
            eligibility: eligibility(second, { grant: { ref: "grant-2", expiresAt: 10_000 } }),
          }),
        ),
        { outcome: "wait", reason: "route-changed" },
      );
      yield* adopt("instance-rounds", "epoch-2");
      const secondReservation = reservation(second, {
        session: { epoch: "epoch-2", storeId: "store-1" },
        eligibility: eligibility(second, { epoch: "epoch-2" }),
      });
      assert.strictEqual((yield* store.reserve(secondReservation)).outcome, "reserved");
      // A changed assignment of any earlier round of the receipt fails every later read closed.
      const writer = yield* connect();
      const forgeFirst = writer.prepare(
        "UPDATE factory_accounting_attempt SET assignment_json = replace(assignment_json, ?, ?) WHERE attempt_id = ?",
      );
      const forged = <A, E>(read: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          forgeFirst.run('"owner-1"', '"owner-2"', first);
          const failed = yield* Effect.isFailure(read);
          forgeFirst.run('"owner-2"', '"owner-1"', first);
          return failed;
        });
      const secondIdentity = {
        receiptId: receipt,
        nativeKey: roundKey,
        binding,
        after: nextRound as Link,
      };
      assert.deepStrictEqual(
        yield* Effect.all([
          forged(restarted.reserve(secondReservation)),
          forged(restarted.inspect(second)),
          forged(restarted.identify(secondIdentity)),
        ]),
        [true, true, true],
      );
      assert.strictEqual((yield* restarted.reserve(secondReservation)).outcome, "replayed");
      yield* store.settle(settlement(second, { usage: { kind: "reported", totalTokens: 500 } }));
      const third = created(
        yield* identify(
          receipt,
          { ...roundKey, attempt: 3 },
          {
            kind: "next-round",
            attemptId: second,
            predecessor: roundKey,
          },
        ),
      );
      assert.isTrue(yield* forged(store.assign(assignment(third))));
      // A contradicted round no longer admits an assignment of its successor, even one linked before.
      const overrun = settlement(second, {
        outcome: "failed",
        usage: { kind: "reported", totalTokens: 900 },
      });
      assert.deepStrictEqual(yield* store.settle(overrun), { outcome: "conflict" });
      assert.deepStrictEqual(
        yield* store.assign(assignment(third)),
        refused("predecessor-changed"),
      );
      assert.deepStrictEqual(yield* store.reserve({ ...secondReservation, attemptId: third }), {
        outcome: "wait",
        reason: "assignment-missing",
      });

      // A replacement needs correlated proof that its predecessor was never sent, then fresh evidence.
      const lostReceipt = yield* save("request-2");
      const lost = yield* identified(store, lostReceipt, "task-2");
      yield* store.reserve(reservation(lost));
      setTime(5_000);
      const closed = yield* store.close(lost, "expired");
      if (closed.outcome !== "closed") return assert.fail(closed.outcome);
      const replacementKey = { ...nativeKey("task-2"), attempt: 2 };
      const replace = { kind: "replacement", attemptId: lost, closeId: closed.closeId } as const;
      assert.deepStrictEqual(
        yield* identify(lostReceipt, replacementKey, replace),
        refused("predecessor-not-ready"),
      );
      setTime(5_001);
      const absent = {
        attemptId: lost,
        storeId: "store-1",
        closeId: closed.closeId,
        observedAt: 5_001,
        result: "absent",
      } as const;
      assert.deepStrictEqual(yield* store.recordLookup(absent), { outcome: "not-sent" });
      assert.deepStrictEqual(yield* identify(lostReceipt, replacementKey), {
        outcome: "conflict",
        attemptId: lost,
      });
      assert.deepStrictEqual(
        yield* identify(lostReceipt, replacementKey, { ...replace, closeId: "another-close" }),
        refused("predecessor-mismatch"),
      );
      const replacement = created(yield* identify(lostReceipt, replacementKey, replace));
      // A replacement is a fresh attempt with fresh authority, for the same owner and route.
      assert.deepStrictEqual(
        yield* store.assign(assignment(replacement, { owner: "owner-2", grantRef: "grant-3" })),
        refused("route-changed"),
      );
      yield* assign(store, replacement, { grantRef: "grant-3" });
      const fresh = (attemptId: string, checkedAt = 5_001, grant = "grant-1") =>
        reservation(attemptId, {
          eligibility: eligibility(attemptId, {
            checkedAt,
            grant: { ref: grant, expiresAt: 10_000 },
          }),
          validUntil: 9_000,
        });
      assert.deepStrictEqual(yield* store.reserve(fresh(replacement, 1_000, "grant-3")), {
        outcome: "wait",
        reason: "evidence-stale",
      });
      assert.deepStrictEqual(yield* store.reserve(fresh(replacement)), {
        outcome: "wait",
        reason: "assignment-mismatch",
      });
      assert.strictEqual(
        (yield* store.reserve(fresh(replacement, 5_001, "grant-3"))).outcome,
        "reserved",
      );
      assert.deepStrictEqual((yield* store.inspect(replacement))?.after, {
        kind: "replacement",
        attemptId: lost,
      });

      // Late consumption of the lost attempt restores its whole bound and occupancy exactly once.
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 3,
        concurrent: 1,
        tokens: 61_300,
        cash: null,
      });
      const consumed = { ...absent, result: "consumed" } as const;
      assert.deepStrictEqual(yield* store.recordLookup(consumed), { outcome: "uncertain" });
      assert.deepStrictEqual(yield* store.recordLookup(consumed), { outcome: "replayed" });
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 4,
        concurrent: 2,
        tokens: 121_300,
        cash: null,
      });
      // A failed round is not a completed one: its next round waits for a human decision.
      yield* store.settle(
        settlement(replacement, {
          outcome: "failed",
          usage: { kind: "reported", totalTokens: 2_000 },
        }),
      );
      assert.deepStrictEqual(
        yield* identify(
          lostReceipt,
          { ...replacementKey, attempt: 3 },
          {
            kind: "next-round",
            attemptId: replacement,
            predecessor: replacementKey,
          },
        ),
        refused("predecessor-not-ready"),
      );

      // No later message, from a schedule or a person, here or at another destination, is a Repeat
      // decision for a closed or settled attempt. A Repeat link is not accepted at all.
      const person = { actor: { kind: "person", id: "user-1" } } as const;
      const repeatKey = nativeKey("task-4");
      const repeatOf = (receiptId: string, attemptId: string) =>
        Effect.isFailure(
          store.identify({
            receiptId,
            nativeKey: repeatKey,
            binding,
            after: { kind: "repeat", attemptId } as never,
          }),
        );
      const scheduled = yield* save("request-3");
      const interrupted = yield* identified(store, scheduled, "task-3");
      yield* store.reserve(fresh(interrupted));
      const stopped = yield* store.close(interrupted, "stop");
      if (stopped.outcome !== "closed") return assert.fail(stopped.outcome);
      const human = yield* save("request-5", person);
      assert.isTrue(yield* repeatOf(human, interrupted));
      // A late result after proven absence settles visibly.
      setTime(5_002);
      assert.deepStrictEqual(
        yield* store.recordLookup({
          ...absent,
          attemptId: interrupted,
          closeId: stopped.closeId,
          observedAt: 5_002,
        }),
        { outcome: "not-sent" },
      );
      const aborted = settlement(interrupted, {
        outcome: "aborted",
        usage: { kind: "reported", totalTokens: 1_000 },
      });
      assert.deepStrictEqual(yield* store.settle(aborted), { outcome: "conflict" });
      const view = yield* store.inspect(interrupted);
      assert.deepStrictEqual([view?.state, view?.conflicts], ["settled", 1]);
      assert.deepStrictEqual(yield* identify(scheduled, repeatKey), {
        outcome: "conflict",
        attemptId: interrupted,
      });
      const elsewhere = yield* save("request-6", { ...person, environmentId: "env-2" });
      const later = yield* save("request-4");
      for (const receiptId of [scheduled, human, elsewhere, later]) {
        assert.isTrue(yield* repeatOf(receiptId, interrupted));
      }
      // A genuinely new message is its own independent job, with no link to the interrupted one.
      const independent = created(yield* identify(human, repeatKey));
      assert.deepStrictEqual((yield* store.inspect(independent))?.after, null);
      assert.deepStrictEqual(yield* identify(human, repeatKey), {
        outcome: "replayed",
        attemptId: independent,
      });
      // A Repeat link stored by an earlier build fails closed at reservation.
      writer
        .prepare(
          `INSERT INTO factory_accounting_attempt (attempt_id, receipt_id, receipt_fingerprint,
             native_key, store_id, binding_json, prior_attempt_id, link_json, identified_at,
             identification_digest, state)
           SELECT 'legacy-repeat', r.receipt_id, r.fingerprint, '["legacy-key"]', a.store_id,
             a.binding_json, a.attempt_id, json_object('kind', 'repeat', 'attemptId', a.attempt_id),
             5001, 'legacy', 'identified'
           FROM factory_intake_receipt r, factory_accounting_attempt a
           WHERE r.receipt_id = ? AND a.attempt_id = ?`,
        )
        .run(later, interrupted);
      assert.isTrue(yield* Effect.isFailure(store.reserve(fresh("legacy-repeat"))));
      assert.deepStrictEqual(yield* store.usage(account), {
        attempts: 5,
        concurrent: 1,
        tokens: 64_300,
        cash: null,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps each continuation on its exact upstream and ends a blocked one without a charge",
  () =>
    Effect.gen(function* () {
      const { connect, ledger, save, setTime, assign, identified } = yield* fixture;
      const store = yield* ledger();
      const pool = { kind: "pool", ref: "pool-1", underlying: "undisclosed" } as const;
      yield* store.setPolicy({ ...policy, policyId: "policy-pool", payer: pool });
      const pooled = { ...binding, target: { kind: "pool", poolRef: "pool-1" } } as const;
      const upstream = (
        attemptId: string,
        overrides: Partial<FactoryAccounting.FactoryEligibility> = {},
      ) =>
        reservation(attemptId, {
          policyId: "policy-pool",
          eligibility: eligibility(attemptId, {
            payer: pool,
            providerInstanceId: "upstream-1",
            mode: { value: "unattended", coverage: "every-upstream" },
            ...overrides,
          }),
        });
      const receiptId = yield* save("request-1");
      const link = (
        after: FactoryAccounting.FactoryAttemptLink,
        key: ReturnType<typeof nativeKey>,
      ) => store.identify({ receiptId, nativeKey: key, binding: pooled, after });
      const exact = { providerInstanceId: "upstream-1" };
      const first = yield* identified(store, receiptId, "task-1", pooled, exact);
      yield* store.reserve(upstream(first));
      yield* store.settle(settlement(first, { usage: { kind: "reported", totalTokens: 500 } }));

      // A next round and a replacement keep the predecessor's exact upstream behind the pool.
      const roundKey = nativeKey("task-2");
      const next = {
        kind: "next-round",
        attemptId: first,
        predecessor: nativeKey("task-1"),
      } as const;
      const second = yield* link(next, roundKey);
      if (second.outcome !== "identified") return assert.fail(second.outcome);
      yield* assign(store, second.attemptId, exact);
      assert.deepStrictEqual(
        yield* store.reserve(upstream(second.attemptId, { providerInstanceId: "upstream-2" })),
        { outcome: "wait", reason: "route-changed" },
      );
      yield* store.reserve(upstream(second.attemptId));
      const writer = yield* connect();
      const setLink = writer.prepare(
        "UPDATE factory_accounting_attempt SET link_json = ? WHERE attempt_id = ?",
      );
      const originalLink = writer
        .prepare("SELECT link_json FROM factory_accounting_attempt WHERE attempt_id = ?")
        .get(second.attemptId)?.link_json;
      if (typeof originalLink !== "string") return assert.fail("Expected stored next-round link");
      const legacy = JSON.stringify({ kind: "repeat", attemptId: first });
      setLink.run(legacy, second.attemptId);
      const replayedLegacy = yield* Effect.isFailure(store.reserve(upstream(second.attemptId)));
      setLink.run(originalLink, second.attemptId);
      const other = yield* store.identify({
        receiptId: yield* save("other"),
        nativeKey: nativeKey("task-other"),
        binding: pooled,
        after: next,
      });
      const closed = yield* store.close(second.attemptId, "stop");
      if (closed.outcome !== "closed") return assert.fail(closed.outcome);
      setTime(1_001);
      assert.deepStrictEqual(
        yield* store.recordLookup({
          attemptId: second.attemptId,
          storeId: "store-1",
          closeId: closed.closeId,
          observedAt: 1_001,
          result: "absent",
        }),
        { outcome: "not-sent" },
      );

      // A drifted receipt never becomes the baseline of a replacement, and a reused native task
      // and attempt (overflow, restarted summary) is no new attempt.
      const replace = {
        kind: "replacement",
        attemptId: second.attemptId,
        closeId: closed.closeId,
      } as const;
      const replacementKey = { ...roundKey, attempt: 2 };
      setLink.run(legacy, second.attemptId);
      const linkedLegacy = yield* Effect.isFailure(link(replace, replacementKey));
      setLink.run(originalLink, second.attemptId);
      assert.deepStrictEqual(
        { replayedLegacy, linkedLegacy, other },
        {
          replayedLegacy: true,
          linkedLegacy: true,
          other: { outcome: "refused", reason: "predecessor-mismatch" },
        },
      );
      const setFingerprint = writer.prepare(
        "UPDATE factory_intake_receipt SET fingerprint = ? WHERE receipt_id = ?",
      );
      const fingerprint = String(
        writer
          .prepare("SELECT fingerprint FROM factory_intake_receipt WHERE receipt_id = ?")
          .get(receiptId)?.fingerprint,
      );
      setFingerprint.run("drift", receiptId);
      assert.isTrue(yield* Effect.isFailure(link(replace, replacementKey)));
      setFingerprint.run(fingerprint, receiptId);
      assert.deepStrictEqual(yield* link(replace, roundKey), {
        outcome: "conflict",
        attemptId: second.attemptId,
      });
      const third = yield* link(replace, replacementKey);
      if (third.outcome !== "identified") return assert.fail(third.outcome);
      yield* assign(store, third.attemptId, exact);
      const fresh = { checkedAt: 1_001 };
      // Nor does a predecessor whose stored baseline differs from the receipt's at reservation.
      const setPriorFingerprint = writer.prepare(
        "UPDATE factory_accounting_attempt SET receipt_fingerprint = ? WHERE attempt_id = ?",
      );
      setPriorFingerprint.run("drift", second.attemptId);
      assert.isTrue(yield* Effect.isFailure(store.reserve(upstream(third.attemptId, fresh))));
      setPriorFingerprint.run(fingerprint, second.attemptId);
      setPriorFingerprint.run("drift", first);
      assert.deepStrictEqual(
        [
          yield* Effect.isFailure(link(replace, replacementKey)),
          yield* Effect.isFailure(store.reserve(upstream(third.attemptId, fresh))),
        ],
        [true, true],
      );
      setPriorFingerprint.run(fingerprint, first);
      const blocked: ReadonlyArray<
        readonly [Partial<FactoryAccounting.FactoryEligibility>, string]
      > = [
        [{ providerInstanceId: "upstream-2" }, "route-changed"],
        [{ mode: { value: "unattended", coverage: "fixed-route" } }, "evidence-mismatch"],
        [{ storeId: "store-2" }, "store-mismatch"],
        [{ grant: { ref: "grant-1", expiresAt: 1_001 } }, "grant-expired"],
      ];
      for (const [overrides, reason] of blocked) {
        assert.deepStrictEqual(
          yield* store.reserve(upstream(third.attemptId, { ...fresh, ...overrides })),
          { outcome: "wait", reason },
        );
      }

      // A contradiction two links up blocks the identified attempt and counts at its maximum.
      assert.deepStrictEqual(yield* store.usage(pool), {
        attempts: 1,
        concurrent: 0,
        tokens: 500,
        cash: null,
      });
      const overrun = settlement(first, {
        outcome: "failed",
        usage: { kind: "reported", totalTokens: 900 },
      });
      assert.deepStrictEqual(yield* store.settle(overrun), { outcome: "conflict" });
      const charged = { attempts: 1, concurrent: 0, tokens: 900, cash: null };
      assert.deepStrictEqual(yield* store.usage(pool), charged);
      assert.deepStrictEqual(yield* store.reserve(upstream(third.attemptId, fresh)), {
        outcome: "wait",
        reason: "predecessor-changed",
      });

      // Withdrawal ends the blocked round for good: no reservation, fork, consumption or release.
      assert.deepStrictEqual(yield* store.withdraw(first), {
        outcome: "refused",
        reason: "not-identified",
      });
      assert.deepStrictEqual(yield* store.withdraw(third.attemptId), { outcome: "withdrawn" });
      assert.deepStrictEqual(yield* store.reserve(upstream(third.attemptId, fresh)), {
        outcome: "wait",
        reason: "attempt-withdrawn",
      });
      assert.deepStrictEqual(yield* link(replace, nativeKey("task-4")), {
        outcome: "conflict",
        attemptId: third.attemptId,
      });
      assert.deepStrictEqual(yield* store.settle(settlement(third.attemptId)), {
        outcome: "refused",
        reason: "not-reserved",
      });
      assert.deepStrictEqual(yield* store.usage(pool), charged);
      const view = yield* store.inspect(third.attemptId);
      assert.deepStrictEqual(
        [view?.state, view?.after],
        ["withdrawn", { kind: "replacement", attemptId: second.attemptId }],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "rolls back failed writes, never changes F1 rows and binds only the exact v2 intake file",
  () =>
    Effect.gen(function* () {
      const { dbPath, intake, connect, save, identified } = yield* fixture;
      const db = yield* connect();
      const store = yield* FactoryAccounting.bind(db, () => 1_000);
      yield* store.setPolicy(policy);
      const attemptId = yield* identified(store, yield* save("request-1"), "task-1");
      const intakeBefore = intakeRows(dbPath);
      // The exact v2 schema admits no permanent trigger, so the fault is local to the ledger's own
      // connection and fires at the reservation's write.
      db.exec(
        "CREATE TEMP TRIGGER reject_reserve BEFORE UPDATE ON factory_accounting_attempt BEGIN SELECT RAISE(ABORT, 'injected'); END;",
      );
      assert.isTrue(yield* Effect.isFailure(store.reserve(reservation(attemptId))));
      assert.deepStrictEqual(
        [db.isTransaction, (yield* store.inspect(attemptId))?.state],
        [false, "identified"],
      );
      db.exec("DROP TRIGGER reject_reserve");
      assert.strictEqual((yield* store.reserve(reservation(attemptId))).outcome, "reserved");
      yield* store.settle(settlement(attemptId));
      assert.deepStrictEqual(intakeRows(dbPath), intakeBefore);

      // Control state the module cannot read authorizes nothing.
      const injector = yield* connect();
      const corrupt = yield* identified(store, yield* save("request-2"), "task-2");
      yield* intake.stop("instance-1", "stop-1", person);
      const held = yield* identified(store, yield* save("request-3"), "task-3");
      // A raised generation without its Stop, or a held receipt whose Stop is gone.
      injector.exec("DELETE FROM factory_intake_stop");
      assert.isTrue(yield* Effect.isFailure(store.reserve(reservation(corrupt))));
      injector.exec("UPDATE factory_intake_instance SET last_generation = 0");
      assert.isTrue(yield* Effect.isFailure(store.reserve(reservation(held))));
      assert.strictEqual((yield* store.inspect(corrupt))?.state, "identified");

      // A drifted receipt (also as a later round's baseline), an invalid close reason or ID and an
      // impossible row fail closed.
      const replay = {
        receiptId: (yield* store.inspect(attemptId))!.receiptId,
        nativeKey: nativeKey("task-1"),
        binding,
      };
      injector.exec("UPDATE factory_intake_receipt SET fingerprint = 'drift'");
      assert.isTrue(yield* Effect.isFailure(store.inspect(attemptId)));
      const after = { kind: "next-round", attemptId, predecessor: nativeKey("task-1") } as const;
      for (const input of [replay, { ...replay, nativeKey: nativeKey("task-4"), after }]) {
        assert.isTrue(yield* Effect.isFailure(store.identify(input)));
      }
      assert.isTrue(yield* Effect.isFailure(store.close(attemptId, "bogus" as never)));
      assert.isTrue(yield* Effect.isFailure(store.inspect("id-\ud800")));
      for (const column of ["settlement_json", "assignment_json"]) {
        assert.throws(() =>
          injector.exec(`UPDATE factory_accounting_attempt SET ${column} = NULL`),
        );
      }

      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-accounting-files-" });
      const fresh = (name: string) =>
        Effect.as(
          Effect.scoped(FactoryIntakeStore.open(NodePath.join(root, name))),
          NodePath.join(root, name),
        );
      const bound = (file: string) =>
        Effect.scoped(
          Effect.flatMap(
            Effect.acquireRelease(
              Effect.sync(() => new NodeSqlite.DatabaseSync(file)),
              (handle) => Effect.sync(() => handle.close()),
            ),
            (handle) => FactoryAccounting.bind(handle, () => 1_000),
          ),
        );
      // A new v2 file carries the empty ledger; older, partial, extended, foreign or v1 files do not.
      const ordinary = yield* fresh("ordinary.sqlite");
      yield* bound(ordinary);
      assert.deepStrictEqual(
        ["attempt", "conflict", "policy", "revocation"].map(
          (table) => readRows(ordinary, `SELECT * FROM factory_accounting_${table}`).length,
        ),
        [0, 0, 0, 0],
      );
      const damaged = [
        // The previous private v2 shape, without any ledger table.
        `DROP TABLE factory_accounting_conflict; DROP TABLE factory_accounting_revocation;
         DROP TABLE factory_accounting_policy; DROP TABLE factory_accounting_attempt`,
        "DROP TABLE factory_accounting_revocation",
        "DROP INDEX factory_accounting_policy_payer",
        "CREATE VIEW factory_fake AS SELECT 1",
        "CREATE TRIGGER audit AFTER UPDATE ON factory_accounting_attempt BEGIN SELECT 1; END",
        "PRAGMA user_version = 1",
        "PRAGMA application_id = 0",
      ];
      const files = [];
      for (const [index, sql] of damaged.entries()) {
        const file = yield* fresh(`damaged-${index}.sqlite`);
        const writer = new NodeSqlite.DatabaseSync(file);
        writer.exec(sql);
        writer.close();
        files.push(file);
      }
      // The same tables in a file that is not the Factory intake file.
      const foreign = NodePath.join(root, "foreign.sqlite");
      const other = new NodeSqlite.DatabaseSync(foreign);
      other.exec(V2_SCHEMA.slice(V2_SCHEMA.indexOf("CREATE TABLE factory_accounting_attempt")));
      other.close();
      for (const file of [...files, foreign]) {
        const before = NodeFS.readFileSync(file);
        assert.isTrue(yield* Effect.isFailure(bound(file)), file);
        assert.deepStrictEqual(NodeFS.readFileSync(file), before);
      }

      const refusals = [];
      for (const kind of ["memory", "unlinked", "v1", "empty"]) {
        const path = kind === "memory" ? ":memory:" : NodePath.join(root, kind);
        using handle = new NodeSqlite.DatabaseSync(path);
        if (kind === "v1")
          handle.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = 1`);
        if (kind === "unlinked" || kind === "memory") createV2(handle);
        if (kind === "unlinked") NodeFS.unlinkSync(path);
        const reason = yield* Effect.match(
          FactoryAccounting.bind(handle, () => 1_000),
          {
            onFailure: (error) => (isFileRefusal(error.cause) ? error.cause.reason : "untyped"),
            onSuccess: () => "bound",
          },
        );
        assert.isFalse(handle.isTransaction);
        refusals.push([kind, reason]);
      }
      assert.deepStrictEqual(refusals, [
        ["memory", "inconsistent"],
        ["unlinked", "inconsistent"],
        ["v1", "upgrade-required"],
        ["empty", "incomplete"],
      ]);

      // A bound handle refuses its file once another one replaces it at the same path, even a copy.
      const replaced = yield* fresh("replaced.sqlite");
      const swapped = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(replaced)),
            (h) => Effect.sync(() => h.close()),
          );
          const ledger = yield* FactoryAccounting.bind(handle, () => 1_000);
          yield* ledger.setPolicy(policy);
          // A repacked copy cannot share uncheckpointed WAL pages from the original file.
          handle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          handle.exec(`VACUUM INTO '${replaced}.copy'`);
          NodeFS.renameSync(`${replaced}.copy`, replaced);
          handle.exec("BEGIN");
          const proof = ledger.reservationProof("missing", 1_000);
          handle.exec("ROLLBACK");
          return [yield* Effect.isFailure(ledger.usage(account)), proof];
        }),
      );
      assert.deepStrictEqual(swapped, [true, { outcome: "unavailable", reason: "unknown-intake" }]);
      yield* bound(replaced);
      assert.deepStrictEqual(
        readRows(replaced, "PRAGMA quick_check").map((row) => row.quick_check),
        ["ok"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
