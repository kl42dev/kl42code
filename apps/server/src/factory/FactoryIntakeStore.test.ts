// @effect-diagnostics nodeBuiltinImport:off - The test reads the intake file through a raw SQLite handle and stages fixture bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as FactoryControl from "@t3tools/provider-pi-durable/factory-control";

import * as FactoryIntakeStore from "./FactoryIntakeStore.ts";

const stagedBytes = Buffer.from("synthetic staged attachment\n", "utf8");

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-intake-" });
  const uploads = NodePath.join(root, "uploads");
  NodeFS.mkdirSync(uploads);
  const stagedPath = NodePath.join(uploads, "staged-1");
  NodeFS.writeFileSync(stagedPath, stagedBytes);
  const factoryDir = NodePath.join(root, "factory");
  NodeFS.mkdirSync(factoryDir);
  return {
    dbPath: NodePath.join(factoryDir, "intake.sqlite"),
    factoryDir,
    stagedPath,
    attachment: {
      stagedId: "staged-1",
      sha256: NodeCrypto.createHash("sha256").update(stagedBytes).digest("hex"),
      byteSize: stagedBytes.byteLength,
    } satisfies FactoryIntakeStore.FactoryStagedAttachmentRef,
  };
});

const envelope = (
  overrides: Partial<FactoryIntakeStore.FactoryIntakeEnvelope> = {},
): FactoryIntakeStore.FactoryIntakeEnvelope => ({
  environmentId: "env-1",
  sourceNamespace: "client:web-1",
  requestId: "request-1",
  instanceId: "instance-1",
  factoryId: "factory-1",
  revisionId: "revision-1",
  targetReservation: "conversation:main",
  delivery: "followUp",
  body: "Summarize the open issues.\r\n  Keep whitespace \u0000 🙂 \ufffd ",
  attachments: [],
  actor: { kind: "person", id: "user-1" },
  ...overrides,
});

const delivered = (receipt: FactoryIntakeStore.FactoryIntakeReceipt, result: unknown) =>
  ({ operation: "deliver", receiptId: receipt.receiptId, result }) as const;

// `closed` reads a closed copy without leaving the journal, WAL or shared memory a read creates.
const readRows = (dbPath: string, sql: string, closed = false) => {
  const db = new NodeSqlite.DatabaseSync(
    closed ? `${NodeURL.pathToFileURL(dbPath).href}?immutable=1` : dbPath,
    { readOnly: true },
  );
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};

const person = { kind: "person", id: "user-1" } as const;
const schedule = { kind: "schedule", id: "schedule-1" } as const;
const human = { kind: "person", actorId: "user-1", sessionId: "session-1" } as const;

const isFileRefusal = Schema.is(FactoryIntakeStore.FactoryIntakeFileRefusal);
const refusalOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => (isFileRefusal(error) ? error.reason : error._tag));

type Operation = Effect.Effect<unknown, FactoryIntakeStore.FactoryIntakeStoreError>;

/** The typed reason an established handle refused with, carried as its operation error's cause. */
const reasonOf = <A, R>(effect: Effect.Effect<A, FactoryIntakeStore.FactoryIntakeStoreError, R>) =>
  Effect.match(effect, {
    onFailure: (error) => (isFileRefusal(error.cause) ? error.cause.reason : "unclassified"),
    onSuccess: () => "succeeded",
  });

const settled = (owner: FactoryIntakeStore.FactoryOwnerProof, stopId: string, generation: number) =>
  ({ kind: "settled", owner, stopId, generation, settledTaskIds: ["task-1"] }) as const;
const absent = (owner: FactoryIntakeStore.FactoryOwnerProof, stopId: string, generation: number) =>
  ({ kind: "absent", owner, stopId, generation }) as const;

type Store = Effect.Success<ReturnType<typeof FactoryIntakeStore.open>>;
type Receipt = FactoryIntakeStore.FactoryIntakeReceipt;

/** A caller's explicit budget that no fixture here reaches; a claim has no default. */
const everyReceipt = { maxReceipts: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER };

const at = (requestId: string, extra: Partial<FactoryIntakeStore.FactoryIntakeEnvelope> = {}) =>
  envelope({
    requestId,
    sourceNamespace: `client:${requestId}`,
    targetReservation: "main",
    ...extra,
  });
const save = (store: Store, requestId: string, extra = {}) =>
  Effect.map(store.accept(at(requestId, extra)), (result) =>
    result.outcome === "conflict" ? assert.fail("unexpected conflict") : result.receipt,
  );
const acceptedOf = (receipt: Receipt, deliveryId: string) => {
  const target = FactoryControl.parseTarget(receipt.targetReservation) ?? assert.fail("no target");
  return {
    outcome: "accepted",
    delivery: {
      deliveryId,
      receiptId: receipt.receiptId,
      sequence: receipt.sequence,
      factoryId: receipt.factoryId,
      revisionId: receipt.revisionId,
      projectId: "project-1",
      workspaceRef: "workspace-1",
      role: target.role,
      reservationId: target.reservationId,
      conversationId: "conversation-1",
      storageId: "storage-1",
      nativeRequestId: FactoryControl.nativeRequestKeyOf(deliveryId),
      nativeConversationId: 7,
      nativeSubmissionId: 11,
    },
  } as const;
};
// Every row of every table, so a call that wrote anything, anywhere, is seen.
const everything = (dbPath: string) =>
  readRows(dbPath, "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").map(
    ({ name }) => readRows(dbPath, `SELECT * FROM "${String(name)}" ORDER BY rowid`),
  );
// The charged text: every text column of the instance's receipts and their outcome JSON.
const charged = (dbPath: string, instanceId: string) => {
  const rows = readRows(
    dbPath,
    `SELECT r.*, d.outcome_json FROM factory_intake_receipt r
       LEFT JOIN factory_intake_delivery d USING (receipt_id) WHERE r.instance_id = '${instanceId}'`,
  );
  const bytes = rows
    .flatMap((row) => Object.values(row))
    .reduce<number>(
      (sum, value) => sum + (typeof value === "string" ? Buffer.byteLength(value) : 0),
      0,
    );
  return { maxReceipts: rows.length, maxBytes: bytes };
};
// The exact unsettled row the pre-order claim wrote without reading any other receipt. Only such a
// legacy file can hold a claim behind its target's head; the store offers no way to write one.
const legacyClaim = (dbPath: string, receipt: Receipt, ordinal: number) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.prepare("INSERT INTO factory_intake_delivery VALUES (?, 'claimed', ?, NULL, NULL)").run(
      receipt.receiptId,
      ordinal,
    );
  } finally {
    db.close();
  }
};
// The exact outcome the settle before readiness wrote. Only such a legacy file can hold an outcome
// by an owner that never recorded its comparison; the store offers no way to write one.
const legacySettle = (dbPath: string, receipt: Receipt, ordinal: number, terminal: unknown) => {
  const outcome = FactoryControl.outcomeOf(receipt, terminal);
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.prepare(
      "UPDATE factory_intake_delivery SET state = ?, outcome_owner_ordinal = ?, outcome_json = ? WHERE receipt_id = ?",
    ).run(outcome.kind, ordinal, JSON.stringify(outcome), receipt.receiptId);
  } finally {
    db.close();
  }
};
// Readiness for a fixture history no catalog could report, such as one native submission shared
// by several deliveries. Each call follows an asserted refusal of the real comparison.
const legacyReady = (dbPath: string, owner: FactoryIntakeStore.FactoryOwnerProof) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.prepare("INSERT INTO factory_intake_readiness VALUES (?, ?, 'storage-1')").run(
      owner.instanceId,
      owner.ordinal,
    );
  } finally {
    db.close();
  }
};
// Only damage can remove or replace the store an owner recorded during a claim's read phase.
const damageReadiness = (dbPath: string, action: "delete" | "replace") => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(
      action === "delete"
        ? "DELETE FROM factory_intake_readiness"
        : "UPDATE factory_intake_readiness SET storage_id = 'storage-2'",
    );
  } finally {
    db.close();
  }
};
/** The owner's real first comparison of `storage-1`; every caller here expects it to record. */
const ready = (
  store: Store,
  owner: FactoryIntakeStore.FactoryOwnerProof,
  facts: ReadonlyArray<unknown> = [],
) =>
  Effect.map(
    store.recordDeliveryReadiness({
      instanceId: owner.instanceId,
      storageId: "storage-1",
      owner,
      limits: everyReceipt,
      facts,
    }),
    (result) => (result.outcome === "ready" ? result : assert.fail(JSON.stringify(result))),
  );

type Fact = FactoryControl.FactoryCatalogDeliveryFact;
// The catalog's detached fact for a T3 receipt in `storage-1`. Both digests follow any changed
// field, so a change is caught by the one comparison it targets.
const factOf = (
  receipt: Receipt,
  deliveryId: string,
  state: Fact["state"],
  admitted: boolean,
  change: {
    readonly fact?: Partial<Omit<Fact, "delivery">>;
    readonly delivery?: Partial<Fact["delivery"]>;
  } = {},
): Fact => {
  const target = FactoryControl.parseTarget(receipt.targetReservation) ?? assert.fail("no target");
  const base = {
    sequence: receipt.sequence,
    receiptId: receipt.receiptId,
    deliveryId,
    ...change.fact,
  };
  const delivery = {
    factoryId: receipt.factoryId,
    revisionId: receipt.revisionId,
    projectId: " project 1 ",
    workspaceRef: "workspace-1",
    role: target.role,
    reservationId: target.reservationId,
    conversationId: `conversation:${receipt.targetReservation}`,
    storageId: "storage-1",
    nativeRequestId: FactoryControl.nativeRequestKeyOf(base.deliveryId),
    nativeConversationId: state === "accepted" ? (target.role === "side" ? 8 : 7) : null,
    nativeSubmissionId: state === "accepted" ? 100 + receipt.sequence : null,
    ...change.delivery,
  };
  return {
    sequence: base.sequence,
    receiptId: base.receiptId,
    deliveryId: base.deliveryId,
    environmentId: receipt.environmentId,
    sourceNamespace: receipt.sourceNamespace,
    requestId: receipt.requestId,
    reservationDigest: FactoryControl.reservationDigestOf({ ...receipt, ...base }),
    nativeDigest: FactoryControl.nativeDigestOf({ ...receipt, ...delivery, ...base }),
    state,
    admitted,
    delivery,
    ...change.fact,
  };
};
/** T3's acknowledgement of exactly the delivery an accepted fact names. */
const acceptedFrom = (fact: Fact) =>
  ({
    outcome: "accepted",
    delivery: {
      deliveryId: fact.deliveryId,
      receiptId: fact.receiptId,
      sequence: fact.sequence,
      ...fact.delivery,
    },
  }) as const;

type Statement = (db: NodeSqlite.DatabaseSync, sql: string) => void;
// Calls `onStatement` before any connection executes or prepares SQL, only while `effect` runs.
const intercepting = <A, E, R>(onStatement: Statement, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const proto = NodeSqlite.DatabaseSync.prototype;
      const { exec, prepare } = proto;
      proto.exec = function (this: NodeSqlite.DatabaseSync, sql: string) {
        onStatement(this, sql);
        exec.call(this, sql);
      };
      proto.prepare = function (this: NodeSqlite.DatabaseSync, sql: string) {
        onStatement(this, sql);
        return prepare.call(this, sql);
      };
      return { exec, prepare };
    }),
    () => effect,
    ({ exec, prepare }) =>
      Effect.sync(() => {
        NodeSqlite.DatabaseSync.prototype.exec = exec;
        NodeSqlite.DatabaseSync.prototype.prepare = prepare;
      }),
  );

/** A store's own connection, set to fail at once on a lock instead of waiting for it. */
const connectionOf = (store: Store) =>
  Effect.gen(function* () {
    let found: NodeSqlite.DatabaseSync | undefined;
    yield* intercepting((db, sql) => {
      if (sql.startsWith("BEGIN")) found ??= db;
    }, store.inspect("instance-probe"));
    if (found === undefined) return assert.fail("no store connection");
    found.exec("PRAGMA busy_timeout = 0");
    return found;
  });

const writerOf = (dbPath: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 })),
    (db) => Effect.sync(() => db.close()),
  );
const isBusy = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "errcode" in cause && cause.errcode === 5;
/** Whether another connection can take the writer slot now; it gives the slot straight back. */
const reserves = (writer: NodeSqlite.DatabaseSync) => {
  try {
    writer.exec("BEGIN IMMEDIATE");
  } catch (cause) {
    if (isBusy(cause)) return false;
    throw cause;
  }
  writer.exec("ROLLBACK");
  return true;
};
/** Runs `effect` while another connection holds the writer slot. */
const whileWriting = <A, E, R>(writer: NodeSqlite.DatabaseSync, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => writer.exec("BEGIN IMMEDIATE")),
    () => effect,
    () => Effect.sync(() => writer.exec("ROLLBACK")),
  );
const busyClaim = (error: FactoryIntakeStore.FactoryIntakeStoreError) =>
  error.operation === "claim" && isBusy(error.cause);

// Verbatim F1 (1b4b258a0e) schema and fingerprint, so the upgrade is proven against real v1 files.
const V1_SCHEMA = `
CREATE TABLE factory_intake_instance (
  instance_id TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL,
  last_generation INTEGER NOT NULL
);
CREATE TABLE factory_intake_receipt (
  receipt_id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  source_namespace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  sequence INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  body TEXT NOT NULL,
  release_eligible INTEGER NOT NULL,
  held_by_generation INTEGER,
  UNIQUE (environment_id, source_namespace, request_id),
  UNIQUE (instance_id, sequence)
);
CREATE TABLE factory_intake_envelope (
  receipt_id TEXT PRIMARY KEY REFERENCES factory_intake_receipt(receipt_id),
  delivery_state TEXT NOT NULL
);
CREATE TABLE factory_intake_stop (
  instance_id TEXT NOT NULL REFERENCES factory_intake_instance(instance_id),
  stop_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (instance_id, stop_id),
  UNIQUE (instance_id, generation),
  UNIQUE (instance_id, sequence)
);
`;

const v1Fingerprint = (input: FactoryIntakeStore.FactoryIntakeEnvelope) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        input.instanceId,
        input.factoryId,
        input.revisionId,
        input.targetReservation,
        input.delivery,
        input.actor.kind,
        input.actor.id,
        input.body,
        input.attachments.map((ref) => [ref.stagedId, ref.sha256, ref.byteSize]),
      ]),
    )
    .digest("hex");

/** Writes rows exactly as F1 did: a receipt, a schedule Stop, a held receipt and another instance's Stop. */
const writeV1 = (
  dbPath: string,
  attachment: FactoryIntakeStore.FactoryStagedAttachmentRef,
  damage = "",
) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`${V1_SCHEMA} PRAGMA application_id = ${0x54334649}; PRAGMA user_version = 1;`);
  db.exec("PRAGMA journal_mode = WAL");
  const receipt = db.prepare(
    "INSERT INTO factory_intake_receipt VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const save = (
    receiptId: string,
    input: FactoryIntakeStore.FactoryIntakeEnvelope,
    sequence: number,
    held: number | null,
  ) => {
    const { body, ...rest } = input;
    receipt.run(
      receiptId,
      input.environmentId,
      input.sourceNamespace,
      input.requestId,
      input.instanceId,
      sequence,
      v1Fingerprint(input),
      JSON.stringify(rest),
      body,
      input.actor.kind === "person" ? 1 : 0,
      held,
    );
    db.prepare("INSERT INTO factory_intake_envelope VALUES (?, 'saved')").run(receiptId);
  };
  db.exec(`
    INSERT INTO factory_intake_instance VALUES ('instance-1', 3, 1), ('instance-2', 1, 1);
    INSERT INTO factory_intake_stop VALUES
      ('instance-1', 'stop-1', 1, 2, 'schedule', 'schedule-1', 'pending'),
      ('instance-2', 'stop-9', 1, 1, 'person', 'user-1', 'pending');
  `);
  save("receipt-1", envelope({ requestId: "r1" }), 1, null);
  save(
    "receipt-2",
    envelope({ requestId: "r2", attachments: [attachment], actor: schedule }),
    3,
    1,
  );
  db.exec(damage);
  db.close();
};

it.effect(
  "replays a source key byte-stably and conflicts on changed payload, attachment or destination",
  () =>
    Effect.gen(function* () {
      const { dbPath, factoryDir, stagedPath, attachment } = yield* fixture;
      const original = envelope({ attachments: [attachment] });

      const saved = yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* FactoryIntakeStore.open(dbPath);
          const second = yield* FactoryIntakeStore.open(dbPath);

          for (const change of [
            { body: "split \ud800" },
            { requestId: "id-\udc00" },
            { factoryId: "factory-\ud800" },
            { revisionId: "revision-\udc00" },
            { targetReservation: "conversation:\ud800" },
            { actor: { kind: "person", id: "user-\udc00" } },
            { attachments: [{ ...attachment, stagedId: "staged-\ud800" }] },
          ] as const) {
            assert.isTrue(yield* Effect.isFailure(first.accept({ ...original, ...change })));
          }
          const extended = {
            ...original,
            extra: "transient",
            actor: { ...original.actor, extra: "transient" },
            attachments: [{ ...attachment, extra: "transient" }],
          };
          const accepted = yield* first.accept(extended);
          assert.strictEqual(accepted.outcome, "saved");
          if (accepted.outcome === "conflict") return assert.fail("unexpected conflict");
          assert.strictEqual(accepted.receipt.sequence, 1);
          assert.strictEqual(accepted.receipt.body, original.body);
          assert.notProperty(accepted.receipt, "extra");
          assert.deepStrictEqual(accepted.receipt.actor, original.actor);
          assert.deepStrictEqual(accepted.receipt.attachments, [attachment]);
          assert.strictEqual(accepted.receipt.heldByGeneration, null);
          assert.isTrue(accepted.receipt.releaseEligible);

          const replayed = yield* second.accept(original);
          assert.deepStrictEqual(replayed, { outcome: "replayed", receipt: accepted.receipt });

          const changes: ReadonlyArray<Partial<FactoryIntakeStore.FactoryIntakeEnvelope>> = [
            { body: `${original.body}!` },
            { factoryId: "factory-2" },
            { attachments: [{ ...attachment, stagedId: "another" }] },
            { attachments: [{ ...attachment, byteSize: attachment.byteSize + 1 }] },
            { attachments: [{ ...attachment, sha256: "0".repeat(64) }] },
            { attachments: [] },
            { targetReservation: "conversation:side" },
            { revisionId: "revision-2" },
            { instanceId: "instance-2" },
            { delivery: "steer" },
            { actor: { kind: "agent", id: "user-1" } },
            { actor: { kind: "person", id: "user-2" } },
          ];
          for (const change of changes) {
            const conflict = yield* second.accept({ ...original, ...change });
            assert.deepStrictEqual(conflict, {
              outcome: "conflict",
              receiptId: accepted.receipt.receiptId,
            });
          }

          const otherSource = yield* first.accept({ ...original, sourceNamespace: "client:web-2" });
          assert.strictEqual(otherSource.outcome, "saved");
          const otherEnvironment = yield* second.accept({ ...original, environmentId: "env-2" });
          assert.strictEqual(otherEnvironment.outcome, "saved");
          return accepted.receipt;
        }),
      );

      const reopened = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          return yield* store.inspect("instance-1");
        }),
      );
      assert.deepStrictEqual(reopened.receipts[0], saved);
      assert.strictEqual(reopened.receipts.length, 3);
      assert.deepStrictEqual(
        readRows(dbPath, "SELECT body FROM factory_intake_receipt WHERE request_id = 'request-1'"),
        [{ body: original.body }, { body: original.body }, { body: original.body }],
      );
      assert.strictEqual(readRows(dbPath, "SELECT 1 FROM factory_intake_envelope").length, 3);
      assert.deepStrictEqual(NodeFS.readFileSync(stagedPath), stagedBytes);
      assert.deepStrictEqual(
        NodeFS.readdirSync(factoryDir).filter((name) => !name.startsWith("intake.sqlite")),
        [],
      );

      // The staged inventory is trusted only while every stored envelope still matches its fingerprint.
      const inventory = () =>
        Effect.scoped(
          Effect.flatMap(FactoryIntakeStore.open(dbPath), (store) =>
            Effect.exit(store.stagedReferences()),
          ),
        );
      assert.deepStrictEqual(yield* inventory(), Exit.succeed(new Set([attachment.stagedId])));
      const tampered = [
        "json_set(envelope_json, '$.attachments', json('[]'))",
        "json_set(envelope_json, '$.attachments[0].byteSize', 1)",
        "json_set(envelope_json, '$.requestId', 'other')",
      ];
      const writer = new NodeSqlite.DatabaseSync(dbPath);
      try {
        const update = writer.prepare(
          "UPDATE factory_intake_receipt SET envelope_json = ? WHERE receipt_id = ?",
        );
        const [{ envelope_json: original }] = writer
          .prepare("SELECT envelope_json FROM factory_intake_receipt WHERE receipt_id = ?")
          .all(saved.receiptId) as [{ envelope_json: string }];
        for (const change of tampered) {
          writer.exec(
            `UPDATE factory_intake_receipt SET envelope_json = ${change} WHERE receipt_id = '${saved.receiptId}'`,
          );
          assert.isTrue(Exit.isFailure(yield* inventory()), change);
          update.run(original, saved.receiptId);
        }
      } finally {
        writer.close();
      }
      assert.deepStrictEqual(yield* inventory(), Exit.succeed(new Set([attachment.stagedId])));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "sequences submit and Stop in both orders across two connections and keeps the hold",
  () =>
    Effect.gen(function* () {
      const { dbPath, attachment } = yield* fixture;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const submitter = yield* FactoryIntakeStore.open(dbPath);
          const stopper = yield* FactoryIntakeStore.open(dbPath);

          assert.isTrue(yield* Effect.isFailure(stopper.stop("instance-\ud800", "stop", person)));
          assert.isTrue(
            yield* Effect.isFailure(
              stopper.stop("instance-a", "stop", { kind: "robot", id: "robot-1" } as never),
            ),
          );
          assert.strictEqual((yield* submitter.inspect("instance-\ufffd")).holdGeneration, null);
          // Blank identities name nothing that could later be held, resolved or released.
          for (const [instanceId, stopId, actor] of [
            ["", "stop", person],
            [" ", "stop", person],
            ["instance-a", "\t", person],
            ["instance-a", "stop", { kind: "person", id: " " }],
          ] as const) {
            assert.isTrue(yield* Effect.isFailure(stopper.stop(instanceId, stopId, actor)));
          }
          assert.isTrue(
            yield* Effect.isFailure(
              submitter.accept(envelope({ instanceId: " ", requestId: "x" })),
            ),
          );
          assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_instance"), []);

          // Submit first, then Stop: the receipt is ordered before the hold.
          const submitFirst = yield* submitter.accept(
            envelope({ instanceId: "instance-a", requestId: "a", attachments: [attachment] }),
          );
          const stopA = yield* stopper.stop("instance-a", "stop-a", person);
          assert.strictEqual(submitFirst.outcome, "saved");
          if (submitFirst.outcome === "conflict") return assert.fail("unexpected conflict");
          assert.strictEqual(submitFirst.receipt.sequence, 1);
          assert.strictEqual(submitFirst.receipt.heldByGeneration, null);
          assert.deepStrictEqual(stopA, {
            outcome: "recorded",
            stop: {
              instanceId: "instance-a",
              stopId: "stop-a",
              generation: 1,
              sequence: 2,
              actor: person,
              status: "pending",
            },
          });

          // Stop first, then submit: the receipt is accepted under the current hold.
          const stopB = yield* stopper.stop("instance-b", "stop-b", schedule);
          const stopFirst = yield* submitter.accept(
            envelope({ instanceId: "instance-b", requestId: "b", actor: person }),
          );
          assert.strictEqual(stopB.stop.generation, 1);
          assert.strictEqual(stopB.stop.sequence, 1);
          if (stopFirst.outcome === "conflict") return assert.fail("unexpected conflict");
          assert.strictEqual(stopFirst.outcome, "saved");
          assert.strictEqual(stopFirst.receipt.sequence, 2);
          assert.strictEqual(stopFirst.receipt.heldByGeneration, 1);
          assert.isTrue(stopFirst.receipt.releaseEligible);

          // A repeated Stop on the other connection returns the original generation and actor.
          const duplicate = yield* submitter.stop("instance-b", "stop-b", person);
          assert.deepStrictEqual(duplicate, { outcome: "replayed", stop: stopB.stop });
          const scheduled = yield* submitter.accept(
            envelope({ instanceId: "instance-b", requestId: "c", actor: schedule }),
          );
          if (scheduled.outcome === "conflict") return assert.fail("unexpected conflict");
          assert.strictEqual(scheduled.receipt.sequence, 3);
          assert.isFalse(scheduled.receipt.releaseEligible);

          const nextStop = yield* stopper.stop("instance-a", "stop-a2", person);
          assert.strictEqual(nextStop.stop.generation, 2);
          assert.strictEqual(nextStop.stop.sequence, 3);
          assert.deepStrictEqual(
            (yield* submitter.stop("instance-a", "stop-a", schedule)).stop,
            stopA.stop,
          );
          const independent = yield* submitter.stop("instance-c", "stop-a", schedule);
          assert.strictEqual(independent.outcome, "recorded");
          assert.strictEqual(independent.stop.generation, 1);
        }),
      );

      const [a, b] = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          return [yield* store.inspect("instance-a"), yield* store.inspect("instance-b")] as const;
        }),
      );
      assert.strictEqual(a.holdGeneration, 2);
      assert.deepStrictEqual(
        a.stops.map((stop) => [stop.stopId, stop.generation, stop.status, stop.actor]),
        [
          ["stop-a", 1, "pending", person],
          ["stop-a2", 2, "pending", person],
        ],
      );
      assert.deepStrictEqual(
        a.receipts.map((receipt) => [receipt.requestId, receipt.heldByGeneration]),
        [["a", null]],
      );
      assert.strictEqual(b.holdGeneration, 1);
      assert.deepStrictEqual(
        b.stops.map((stop) => [stop.stopId, stop.generation, stop.status, stop.actor]),
        [["stop-b", 1, "pending", schedule]],
      );
      assert.deepStrictEqual(
        b.receipts.map((receipt) => [receipt.requestId, receipt.heldByGeneration, receipt.actor]),
        [
          ["b", 1, person],
          ["c", 1, schedule],
        ],
      );
      assert.deepStrictEqual(
        readRows(dbPath, "SELECT DISTINCT delivery_state FROM factory_intake_envelope"),
        [{ delivery_state: "saved" }],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses other SQLite files without changing their schema or journal mode", () =>
  Effect.gen(function* () {
    const { dbPath, factoryDir, attachment } = yield* fixture;
    const refusedUnchanged = (path: string) =>
      Effect.gen(function* () {
        const before = NodeFS.readFileSync(path);
        const listing = NodeFS.readdirSync(factoryDir);
        const reason = yield* refusalOf(Effect.scoped(FactoryIntakeStore.open(path)));
        assert.deepStrictEqual(NodeFS.readFileSync(path), before);
        assert.deepStrictEqual(NodeFS.readdirSync(factoryDir), listing);
        return reason;
      });
    const db = new NodeSqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA application_id = 123");
    db.close();
    assert.strictEqual(yield* refusedUnchanged(dbPath), "foreign");
    const unrelated = new NodeSqlite.DatabaseSync(dbPath);
    unrelated.exec("PRAGMA application_id = 0; CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    unrelated.close();
    for (const version of [0, 1, 2]) {
      const writer = new NodeSqlite.DatabaseSync(dbPath);
      writer.exec(`PRAGMA user_version = ${version}`);
      writer.close();
      assert.strictEqual(yield* refusedUnchanged(dbPath), "foreign");
    }
    const garbage = NodePath.join(factoryDir, "garbage.sqlite");
    NodeFS.writeFileSync(garbage, "not a database ".repeat(40));
    assert.strictEqual(yield* refusedUnchanged(garbage), "foreign");
    NodeFS.writeFileSync(garbage, "x");
    assert.strictEqual(yield* refusedUnchanged(garbage), "foreign");
    const blank = NodePath.join(factoryDir, "blank.sqlite");
    NodeFS.writeFileSync(blank, "");
    yield* Effect.scoped(FactoryIntakeStore.open(blank));
    assert.deepStrictEqual(readRows(blank, "PRAGMA user_version"), [{ user_version: 2 }]);
    assert.deepStrictEqual(
      NodeFS.readdirSync(factoryDir).filter((name) => name.startsWith("garbage")),
      ["garbage.sqlite"],
    );

    // A v1 file is only ever upgraded as an explicit copy, never under a running handle.
    const v1Path = NodePath.join(factoryDir, "v1.sqlite");
    writeV1(v1Path, attachment);
    NodeFS.chmodSync(v1Path, 0o444);
    assert.strictEqual(yield* refusedUnchanged(v1Path), "upgrade-required");
    assert.deepStrictEqual(readRows(v1Path, "PRAGMA journal_mode"), [{ journal_mode: "wal" }]);

    // Damaged v2 files: newer, partial or missing their incarnation.
    const v2Path = NodePath.join(factoryDir, "v2.sqlite");
    yield* Effect.scoped(FactoryIntakeStore.open(v2Path));
    const damaged: ReadonlyArray<readonly [string, string]> = [
      ["PRAGMA user_version = 3", "unknown-version"],
      ["DROP TABLE factory_intake_release", "incomplete"],
      ["DROP TABLE factory_intake_delivery", "incomplete"],
      // The earlier private v2 shape, before owners recorded their comparison.
      ["DROP TABLE factory_intake_readiness", "incomplete"],
      // The previous private v2 shape without the ledger, or a part of the ledger.
      [
        `DROP TABLE factory_accounting_conflict; DROP TABLE factory_accounting_revocation;
         DROP TABLE factory_accounting_policy; DROP TABLE factory_accounting_attempt`,
        "incomplete",
      ],
      ["DROP INDEX factory_accounting_policy_payer", "incomplete"],
      // The previous private v2 shape, whose resolutions bound no interrupted runs.
      [
        `DROP TABLE factory_intake_run_sighting; DROP TABLE factory_intake_run_receipt;
         DROP TABLE factory_intake_run; DROP TABLE factory_intake_run_store;
         ALTER TABLE factory_intake_resolution DROP COLUMN runs_digest`,
        "incomplete",
      ],
      // The previous private v2 shape, which kept interrupted runs only under a Stop resolution.
      ["DROP TABLE factory_intake_observation", "incomplete"],
      // The previous private v2 shape, before a person could Repeat or Leave an interrupted receipt.
      ["DROP TABLE factory_intake_interruption_decision", "incomplete"],
      // The previous private v2 shape, before a person could cancel a saved waiting receipt.
      ["DROP TABLE factory_intake_cancellation", "incomplete"],
      ["CREATE TABLE factory_intake_extra (id INTEGER PRIMARY KEY)", "incomplete"],
      [
        "CREATE TRIGGER factory_intake_extra AFTER INSERT ON factory_intake_stop BEGIN SELECT 1; END",
        "incomplete",
      ],
      ["DELETE FROM factory_intake_meta", "inconsistent"],
      ["UPDATE factory_intake_meta SET store_incarnation = ' '", "inconsistent"],
    ];
    for (const [index, [damage, reason]] of damaged.entries()) {
      const copy = NodePath.join(factoryDir, `damaged-${index}.sqlite`);
      NodeFS.copyFileSync(v2Path, copy);
      const writer = new NodeSqlite.DatabaseSync(copy);
      writer.exec(damage);
      writer.exec("PRAGMA journal_mode = DELETE");
      writer.close();
      assert.strictEqual(yield* refusedUnchanged(copy), reason, damage);
      assert.deepStrictEqual(readRows(copy, "PRAGMA journal_mode"), [{ journal_mode: "delete" }]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses every operation on an established handle once the file under it changes", () =>
  Effect.gen(function* () {
    const { factoryDir } = yield* fixture;
    const i = "instance-1";
    const counts = (path: string) =>
      readRows(
        path,
        `SELECT (SELECT count(*) FROM factory_intake_receipt) AS receipts,
           (SELECT count(*) FROM factory_intake_stop) AS stops,
           (SELECT count(*) FROM factory_intake_owner) AS owners,
           (SELECT count(*) FROM factory_intake_resolution) AS resolutions,
           (SELECT count(*) FROM factory_intake_release) AS releases,
           (SELECT group_concat(last_sequence) FROM factory_intake_instance) AS sequences`,
      );
    // A same-path file is swapped in only after the WAL is empty, so no frame can cross files.
    const swap = (from: string) => (raw: NodeSqlite.DatabaseSync, path: string) => {
      raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      NodeFS.renameSync(from, path);
    };
    const sql = (statement: string) => (raw: NodeSqlite.DatabaseSync) => raw.exec(statement);
    const cases: ReadonlyArray<
      readonly [string, (raw: NodeSqlite.DatabaseSync, path: string) => void, string | null]
    > = [
      ["legitimate writer", sql("VACUUM; PRAGMA journal_mode = WAL"), null],
      ["newer version", sql("PRAGMA user_version = 3"), "unknown-version"],
      ["older version", sql("PRAGMA user_version = 1"), "upgrade-required"],
      ["application", sql("PRAGMA application_id = 99"), "foreign"],
      [
        "incarnation",
        sql("UPDATE factory_intake_meta SET store_incarnation = 'other-history'"),
        "inconsistent",
      ],
      ["table", sql("CREATE TABLE factory_intake_extra (id INTEGER PRIMARY KEY)"), "incomplete"],
      ["readiness", sql("DROP TABLE factory_intake_readiness"), "incomplete"],
      ["observations", sql("DROP TABLE factory_intake_observation"), "incomplete"],
      [
        "trigger",
        sql(
          "CREATE TRIGGER factory_intake_extra AFTER INSERT ON factory_intake_receipt BEGIN SELECT 1; END",
        ),
        "incomplete",
      ],
      ["replaced", (raw, path) => swap(`${path}.fresh`)(raw, path), "inconsistent"],
      ["restored", (raw, path) => swap(`${path}.snapshot`)(raw, path), "inconsistent"],
    ];
    for (const [index, [label, change, reason]] of cases.entries()) {
      const path = NodePath.join(factoryDir, `drift-${index}.sqlite`);
      yield* Effect.scoped(FactoryIntakeStore.open(`${path}.fresh`));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(path);
          const other = yield* FactoryIntakeStore.open(path);
          const adopted = yield* other.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (adopted.outcome !== "adopted") return assert.fail(`unexpected ${adopted.outcome}`);
          yield* store.stop(i, "stop-1", person);
          yield* other.resolveStop(i, absent(adopted.owner, "stop-1", 1), []);
          const saved = yield* store.accept(envelope());
          if (saved.outcome === "conflict") return assert.fail("unexpected conflict");
          const raw = new NodeSqlite.DatabaseSync(path);
          try {
            // The snapshot keeps this store's incarnation and every row, as a restore would.
            raw.exec(`VACUUM INTO '${path}.snapshot'`);
            change(raw, path);
          } finally {
            raw.close();
          }
          const before = counts(path);
          const bytes = NodeFS.readFileSync(path);
          const operations: ReadonlyArray<Operation> = [
            store.accept(envelope({ requestId: "after" })),
            store.stop(i, "stop-2", person),
            store.resolveStop(i, absent(adopted.owner, "stop-1", 1), []),
            store.resume({
              instanceId: i,
              stopId: "stop-1",
              generation: 1,
              releaseId: "release-1",
              authority: human,
            }),
            store.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 }),
            store.recordInterrupted(i, adopted.owner, "boot-1", []),
            store.interruptedRuns(i),
            store.inspect(i),
            store.replay(envelope()),
            store.stagedReferences(),
            store.lookup(envelope()),
            store.claim(saved.receipt, adopted.owner, everyReceipt),
            store.settle(
              saved.receipt,
              adopted.owner,
              delivered(saved.receipt, { outcome: "deferred", reason: "stopped" }),
            ),
            store.recordDeliveryReadiness({
              instanceId: i,
              storageId: "storage-1",
              owner: adopted.owner,
              limits: everyReceipt,
              facts: [],
            }),
          ];
          for (const operation of operations) {
            if (reason === null)
              assert.isTrue(Exit.isSuccess(yield* Effect.exit(operation)), label);
            else assert.strictEqual(yield* reasonOf(operation), reason, label);
          }
          if (reason === null) return;
          assert.deepStrictEqual(counts(path), before, label);
          assert.deepStrictEqual(NodeFS.readFileSync(path), bytes, label);
        }),
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses corrupt control rows instead of reporting contradictory holds", () =>
  Effect.gen(function* () {
    const { dbPath, factoryDir } = yield* fixture;
    const i = "instance-1";
    const resumeOf = (stopId: string, generation: number, releaseId: string) => ({
      instanceId: i,
      stopId,
      generation,
      releaseId,
      authority: human,
    });
    // Sequences: receipt 1, owner A 2, stop-1 3, A's resolution 4, release-1 5, stop-2 6,
    // A's resolution 7, owner B 8, B's resolution 9, release-2 10, owner C 11, stop-3 12,
    // C's resolution 13, receipt 14. Two owners confirmed stop-2; C took over after its release.
    const [current, release2] = yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(dbPath);
        const other = yield* FactoryIntakeStore.open(dbPath);
        yield* store.accept(envelope({ requestId: "r1" }));
        const a = yield* store.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
        if (a.outcome !== "adopted") return assert.fail(`unexpected ${a.outcome}`);
        yield* store.stop(i, "stop-1", person);
        yield* store.resolveStop(i, absent(a.owner, "stop-1", 1), []);
        yield* other.resume(resumeOf("stop-1", 1, "release-1"));
        yield* other.stop(i, "stop-2", schedule);
        yield* store.resolveStop(i, absent(a.owner, "stop-2", 2), []);
        const b = yield* other.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 });
        if (b.outcome !== "adopted") return assert.fail(`unexpected ${b.outcome}`);
        yield* other.resolveStop(
          i,
          { ...settled(b.owner, "stop-2", 2), settledTaskIds: ["task-1", "task-2"] },
          [],
        );
        const released = yield* store.resume(resumeOf("stop-2", 2, "release-2"));
        if (released.outcome !== "released") return assert.fail(`unexpected ${released.outcome}`);
        const c = yield* store.adoptOwner(i, { epoch: "epoch-3", expectedOrdinal: 2 });
        if (c.outcome !== "adopted") return assert.fail(`unexpected ${c.outcome}`);
        yield* other.stop(i, "stop-3", person);
        yield* store.resolveStop(i, absent(c.owner, "stop-3", 3), []);
        yield* other.accept(envelope({ requestId: "r2" }));
        // Releases kept from earlier owners stay valid under the later one.
        const control = yield* other.inspect(i);
        assert.deepStrictEqual(
          [control.generation, control.releasedGeneration, control.holdGeneration],
          [3, 2, 3],
        );
        assert.deepStrictEqual(
          control.stops.map((stop) => stop.status),
          ["released", "released", "resolved"],
        );
        return [c.owner, released.release] as const;
      }),
    );
    const replayed = { outcome: "replayed", release: release2 } as const;
    assert.deepStrictEqual(
      yield* Effect.scoped(
        Effect.flatMap(FactoryIntakeStore.open(dbPath), (store) =>
          store.resume(resumeOf("stop-2", 2, "release-2")),
        ),
      ),
      replayed,
    );
    const without = (...tables: ReadonlyArray<string>) =>
      ["instance", "receipt", "envelope", "stop", "owner", "resolution", "release"]
        .filter((table) => !tables.includes(table))
        .map((table) => `DELETE FROM factory_intake_${table};`)
        .join(" ");
    const evidence = (owner: number, value: string) =>
      `UPDATE factory_intake_resolution SET evidence_json = ${value} WHERE owner_ordinal = ${owner}`;
    const evidenceOf = (where: string) =>
      `(SELECT evidence_json FROM factory_intake_resolution WHERE ${where})`;
    const otherStore = "json_set(evidence_json, '$.owner.storeIncarnation', 'another')";
    const keyOf = (stopId: string, generation: number) =>
      `factory-release:${NodeCrypto.createHash("sha256")
        .update(JSON.stringify([current.storeIncarnation, i, stopId, generation]))
        .digest("hex")}`;
    const damage: ReadonlyArray<string> = [
      "UPDATE factory_intake_stop SET actor_kind = 'unknown'",
      "UPDATE factory_intake_stop SET actor_id = ' ' WHERE generation = 3",
      "UPDATE factory_intake_instance SET released_generation = 3",
      "UPDATE factory_intake_instance SET owner_ordinal = 4, owner_epoch = 'forged'",
      "INSERT INTO factory_intake_owner VALUES ('instance-1', 4, 'epoch-4', 15)",
      "INSERT INTO factory_intake_readiness VALUES ('instance-1', 4, 'storage-1')",
      "UPDATE factory_intake_owner SET epoch = 'forged' WHERE ordinal = 3",
      // The summary must agree with the latest actual Stop and release.
      "UPDATE factory_intake_instance SET released_generation = 1",
      "UPDATE factory_intake_instance SET released_generation = 0",
      "UPDATE factory_intake_instance SET last_generation = 2, released_generation = 2",
      "DELETE FROM factory_intake_stop WHERE generation = 3",
      "DELETE FROM factory_intake_stop",
      "UPDATE factory_intake_instance SET last_sequence = 12",
      // A summary never disappears while its history remains.
      "DELETE FROM factory_intake_instance",
      without("receipt", "envelope"),
      without("stop"),
      without("owner"),
      without("resolution"),
      without("release"),
      `${without()} INSERT INTO factory_intake_readiness VALUES ('instance-1', 1, 'storage-1')`,
      // A release needs its Stop, its owner's resolution and a person, in that order.
      "UPDATE factory_intake_release SET stop_id = 'stop-3' WHERE generation = 2; UPDATE factory_intake_resolution SET stop_id = 'stop-3' WHERE owner_ordinal = 2",
      "DELETE FROM factory_intake_resolution WHERE owner_ordinal = 2",
      "DELETE FROM factory_intake_owner WHERE ordinal = 2",
      `UPDATE factory_intake_release SET authority_json = '{"kind":"schedule","actorId":"s","sessionId":"s"}' WHERE generation = 2`,
      `UPDATE factory_intake_release SET authority_json = '{"kind":"person","actorId":" ","sessionId":"session-1"}' WHERE generation = 2`,
      "UPDATE factory_intake_release SET sequence = 3 WHERE generation = 2",
      "UPDATE factory_intake_resolution SET sequence = 1 WHERE owner_ordinal = 2",
      "UPDATE factory_intake_stop SET sequence = 9 WHERE stop_id = 'stop-2'",
      "UPDATE factory_intake_owner SET sequence = 10 WHERE ordinal = 2",
      "UPDATE factory_intake_stop SET sequence = 7 WHERE stop_id = 'stop-3'",
      // Its evidence names this store, the releasing owner, the released Stop, in canonical form.
      "UPDATE factory_intake_release SET release_key = 'unrelated-key' WHERE generation = 2",
      ...[
        ["$.owner.storeIncarnation", "'another'"],
        ["$.owner.instanceId", "'instance-2'"],
        ["$.owner.epoch", "'epoch-1'"],
        ["$.owner.ordinal", "1"],
        ["$.stopId", "'stop-1'"],
        ["$.generation", "1"],
      ].map(([field, value]) => evidence(2, `json_set(evidence_json, '${field}', ${value})`)),
      evidence(2, evidenceOf("stop_id = 'stop-2' AND owner_ordinal = 1")),
      evidence(2, "'{}'"),
      evidence(2, `json_set(evidence_json, '$.settledTaskIds', json('["task-2","task-1"]'))`),
      // Its interrupted-run commitment is a lowercase SHA-256, on released and held proofs alike.
      "UPDATE factory_intake_resolution SET runs_digest = upper(runs_digest) WHERE owner_ordinal = 2",
      // A well-formed release of an earlier Stop cannot stand for the later generation.
      `DELETE FROM factory_intake_release WHERE generation = 1; UPDATE factory_intake_release SET stop_id = 'stop-1', owner_ordinal = 1, release_key = '${keyOf("stop-1", 2)}', sequence = 5 WHERE generation = 2`,
      // The resolution follows the owner's adoption, and the release precedes the next owner.
      "UPDATE factory_intake_owner SET sequence = 9 WHERE ordinal = 2; UPDATE factory_intake_resolution SET sequence = 8 WHERE owner_ordinal = 2",
      "UPDATE factory_intake_owner SET sequence = 10 WHERE ordinal = 3; UPDATE factory_intake_release SET sequence = 11 WHERE generation = 2",
      "DELETE FROM factory_intake_resolution WHERE owner_ordinal = 3; UPDATE factory_intake_owner SET sequence = 7 WHERE ordinal = 3; UPDATE factory_intake_resolution SET sequence = 11 WHERE stop_id = 'stop-2' AND owner_ordinal = 1",
      // A missing intermediate row cannot extend a Stop or an owner's tenure.
      "DELETE FROM factory_intake_resolution WHERE owner_ordinal = 3; UPDATE factory_intake_instance SET owner_ordinal = 4; UPDATE factory_intake_owner SET ordinal = 4, sequence = 10 WHERE ordinal = 3; UPDATE factory_intake_release SET sequence = 11 WHERE generation = 2",
      "DELETE FROM factory_intake_resolution WHERE owner_ordinal = 3; UPDATE factory_intake_instance SET last_generation = 4; UPDATE factory_intake_stop SET generation = 4, sequence = 10 WHERE generation = 3; UPDATE factory_intake_release SET sequence = 12 WHERE generation = 2",
      "INSERT INTO factory_intake_owner VALUES ('instance-1',4,'epoch-4',10); UPDATE factory_intake_instance SET owner_ordinal = 4, owner_epoch = 'epoch-4', last_sequence = 15; UPDATE factory_intake_release SET sequence = 11 WHERE generation = 2; UPDATE factory_intake_owner SET sequence = 15 WHERE ordinal = 3",
      // The held Stop's resolution is proven the same way before any Resume can use it.
      evidence(3, otherStore),
      evidence(3, evidenceOf("owner_ordinal = 2")),
      evidence(3, "'{}'"),
      "UPDATE factory_intake_resolution SET runs_digest = upper(runs_digest) WHERE owner_ordinal = 3",
      "UPDATE factory_intake_stop SET sequence = 13 WHERE generation = 3; UPDATE factory_intake_resolution SET sequence = 12 WHERE owner_ordinal = 3",
      "UPDATE factory_intake_owner SET sequence = 14 WHERE ordinal = 3; UPDATE factory_intake_receipt SET sequence = 11 WHERE request_id = 'r2'",
    ];
    const rows = (path: string) =>
      ["receipt", "stop", "owner", "resolution", "release", "readiness", "instance"].map((table) =>
        readRows(path, `SELECT * FROM factory_intake_${table}`),
      );
    const damaged = (index: number, sql: string) => {
      const path = NodePath.join(factoryDir, `corrupt-${index}.sqlite`);
      NodeFS.copyFileSync(dbPath, path);
      const writer = new NodeSqlite.DatabaseSync(path);
      writer.exec(`PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; ${sql}`);
      writer.close();
      return path;
    };
    for (const [index, sql] of damage.entries()) {
      const path = damaged(index, sql);
      const before = rows(path);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(path);
          const operations: ReadonlyArray<Operation> = [
            store.inspect(i),
            store.accept(envelope({ requestId: "r3" })),
            store.stop(i, "stop-4", person),
            store.adoptOwner(i, { epoch: "epoch-4", expectedOrdinal: 3 }),
            store.resolveStop(i, absent(current, "stop-3", 3), []),
            store.resume(resumeOf("stop-3", 3, "release-3")),
            store.resume(resumeOf("stop-2", 2, "release-2")),
            store.lookup(envelope({ requestId: "r1" })),
            store.interruptedRuns(i),
          ];
          for (const operation of operations) {
            assert.strictEqual(yield* reasonOf(operation), "unclassified", sql);
          }
        }),
      );
      assert.deepStrictEqual(rows(path), before, sql);
    }

    // An earlier release is proven whenever it is read back; intake reads only the latest.
    for (const [index, sql] of [
      "UPDATE factory_intake_release SET release_key = 'unrelated-key' WHERE generation = 1",
      `UPDATE factory_intake_resolution SET evidence_json = ${otherStore} WHERE stop_id = 'stop-1'`,
      "UPDATE factory_intake_stop SET sequence = 5 WHERE generation = 2; UPDATE factory_intake_release SET sequence = 6 WHERE generation = 1",
    ].entries()) {
      const path = damaged(damage.length + index, sql);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(path);
          const readsBack: ReadonlyArray<Operation> = [
            store.inspect(i),
            store.resume(resumeOf("stop-1", 1, "release-1")),
            store.resume(resumeOf("stop-1", 1, "release-other")),
            store.stop(i, "stop-1", person),
          ];
          for (const operation of readsBack) {
            assert.strictEqual(yield* reasonOf(operation), "unclassified", sql);
          }
          assert.deepStrictEqual(yield* store.resume(resumeOf("stop-2", 2, "release-2")), replayed);
          assert.strictEqual((yield* store.accept(envelope({ requestId: "r3" }))).outcome, "saved");
        }),
      );
    }
    // Inspection lists only proven releases, also one that names no Stop at all.
    const orphan = damaged(
      damage.length + 3,
      "UPDATE factory_intake_release SET stop_id = 'ghost' WHERE generation = 1",
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(orphan);
        assert.strictEqual(yield* reasonOf(store.inspect(i)), "unclassified");
        assert.strictEqual(
          yield* reasonOf(store.resume(resumeOf("stop-1", 1, "release-1"))),
          "unclassified",
        );
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("rolls back failed submissions and Stops without consuming sequence numbers", () =>
  Effect.gen(function* () {
    const { dbPath, attachment } = yield* fixture;
    const input = envelope({ attachments: [attachment] });
    const i = input.instanceId;

    yield* Effect.scoped(
      Effect.gen(function* () {
        const first = yield* FactoryIntakeStore.open(dbPath);
        const second = yield* FactoryIntakeStore.open(dbPath);

        const injector = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
          (handle) => Effect.sync(() => handle.close()),
        );
        injector.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON");
        for (const byteSize of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5]) {
          assert.isTrue(
            yield* Effect.isFailure(
              first.accept({ ...input, attachments: [{ ...attachment, byteSize }] }),
            ),
          );
        }
        for (const store of [first, second]) {
          const { storeIncarnation, ...control } = yield* store.inspect(i);
          assert.match(storeIncarnation, /^[0-9a-f-]{36}$/);
          assert.deepStrictEqual(control, {
            instanceId: i,
            generation: 0,
            releasedGeneration: 0,
            holdGeneration: null,
            owner: null,
            stops: [],
            releases: [],
            receipts: [],
          });
        }
        assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_instance"), []);
        const saved = yield* second.accept(input);
        if (saved.outcome === "conflict") return assert.fail("unexpected conflict");
        assert.strictEqual(saved.receipt.sequence, 1);

        // A row outside the control history takes the next sequence, so each write below fails
        // after the store already advanced the instance, and must roll back whole.
        const occupy = (
          table: string,
          sequence: number,
          values: ReadonlyArray<NodeSqlite.SQLInputValue>,
        ) => {
          injector
            .prepare(`INSERT INTO factory_intake_${table} VALUES (${values.map(() => "?")})`)
            .run(...values);
          return () =>
            injector
              .prepare(`DELETE FROM factory_intake_${table} WHERE instance_id = ? AND sequence = ?`)
              .run(i, sequence);
        };
        const summary = () =>
          readRows(
            dbPath,
            "SELECT last_sequence, last_generation, released_generation, owner_ordinal FROM factory_intake_instance",
          );
        const failsWhole = <A, E, R>(operation: Effect.Effect<A, E, R>, vacate: () => unknown) =>
          Effect.gen(function* () {
            const before = summary();
            assert.isTrue(yield* Effect.isFailure(operation));
            assert.deepStrictEqual(summary(), before);
            vacate();
          });

        yield* failsWhole(
          first.accept({ ...input, requestId: "request-2" }),
          occupy("receipt", 2, ["ghost", "ghost", "ghost", "ghost", i, 2, "f", "{}", "", 0, null]),
        );
        assert.deepStrictEqual(
          (yield* second.inspect(i)).receipts.map((receipt) => receipt.requestId),
          [input.requestId],
        );
        const retried = yield* second.accept({ ...input, requestId: "request-2" });
        if (retried.outcome === "conflict") return assert.fail("unexpected conflict");
        assert.strictEqual(retried.receipt.sequence, 2);

        yield* failsWhole(
          first.stop(i, "stop", input.actor),
          occupy("stop", 3, [i, "ghost", -3, 3, "person", "ghost"]),
        );
        assert.strictEqual((yield* second.inspect(i)).holdGeneration, null);
        const { stop } = yield* second.stop(i, "stop", input.actor);
        assert.deepStrictEqual([stop.generation, stop.sequence], [1, 3]);

        // Owner adoption, resolution and release each commit whole or not at all.
        const adoption = { epoch: "epoch-1", expectedOrdinal: 0 };
        yield* failsWhole(first.adoptOwner(i, adoption), occupy("owner", 4, [i, -4, "ghost", 4]));
        assert.strictEqual((yield* second.inspect(i)).owner, null);
        const adopted = yield* second.adoptOwner(i, adoption);
        if (adopted.outcome !== "adopted") return assert.fail(`unexpected ${adopted.outcome}`);
        assert.strictEqual(adopted.owner.ordinal, 1);

        const evidence = absent(adopted.owner, "stop", 1);
        yield* failsWhole(
          first.resolveStop(i, evidence, []),
          occupy("resolution", 5, [i, "ghost", -5, "{}", "ghost", 5]),
        );
        assert.strictEqual((yield* second.inspect(i)).stops[0]?.status, "pending");
        const resolved = yield* second.resolveStop(i, evidence, []);
        if (resolved.outcome !== "resolved") return assert.fail(`unexpected ${resolved.outcome}`);
        assert.strictEqual(resolved.resolution.sequence, 5);

        const resume = {
          instanceId: i,
          stopId: "stop",
          generation: 1,
          releaseId: "release-1",
          authority: human,
        };
        yield* failsWhole(
          first.resume(resume),
          occupy("release", 6, [i, "ghost", "ghost", -6, -6, "ghost", "{}", 6]),
        );
        const held = yield* second.inspect(i);
        assert.deepStrictEqual([held.holdGeneration, held.releasedGeneration], [1, 0]);
        assert.deepStrictEqual(held.releases, []);
        const released = yield* second.resume(resume);
        if (released.outcome !== "released") return assert.fail(`unexpected ${released.outcome}`);
        assert.strictEqual(released.release.sequence, 6);
        assert.strictEqual((yield* first.inspect(i)).holdGeneration, null);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("adopts owners by compare-and-set and never brings back a replaced epoch", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* fixture;
    const instanceId = "instance-1";

    const latest = yield* Effect.scoped(
      Effect.gen(function* () {
        const first = yield* FactoryIntakeStore.open(dbPath);
        const second = yield* FactoryIntakeStore.open(dbPath);
        const fresh = yield* first.inspect(instanceId);
        assert.strictEqual(fresh.owner, null);
        assert.strictEqual(
          (yield* second.inspect(instanceId)).storeIncarnation,
          fresh.storeIncarnation,
        );

        // Intake and Stop never wait for an owner.
        assert.strictEqual((yield* second.stop(instanceId, "stop-1", person)).outcome, "recorded");
        assert.strictEqual((yield* first.accept(envelope())).outcome, "saved");

        for (const invalid of [
          { epoch: "", expectedOrdinal: 0 },
          { epoch: " ", expectedOrdinal: 0 },
          { epoch: "epoch-\ud800", expectedOrdinal: 0 },
          { epoch: "epoch-1", expectedOrdinal: -1 },
          { epoch: "epoch-1", expectedOrdinal: 0.5 },
        ]) {
          assert.isTrue(yield* Effect.isFailure(first.adoptOwner(instanceId, invalid)));
        }
        const e1 = yield* first.adoptOwner(instanceId, { epoch: "epoch-1", expectedOrdinal: 0 });
        const owner1 = {
          storeIncarnation: fresh.storeIncarnation,
          instanceId,
          epoch: "epoch-1",
          ordinal: 1,
        };
        assert.deepStrictEqual(e1, { outcome: "adopted", owner: owner1 });
        // A competing adoption that read the same ordinal loses; an exact retry reads the winner.
        assert.deepStrictEqual(
          yield* second.adoptOwner(instanceId, { epoch: "epoch-x", expectedOrdinal: 0 }),
          { outcome: "stale", owner: owner1 },
        );
        assert.deepStrictEqual(
          yield* second.adoptOwner(instanceId, { epoch: "epoch-1", expectedOrdinal: 0 }),
          { outcome: "replayed", owner: owner1 },
        );
        assert.deepStrictEqual(
          yield* second.adoptOwner(instanceId, { epoch: "epoch-1", expectedOrdinal: 1 }),
          { outcome: "stale", owner: owner1 },
        );

        const e2 = yield* second.adoptOwner(instanceId, { epoch: "epoch-2", expectedOrdinal: 1 });
        const owner2 = { ...owner1, epoch: "epoch-2", ordinal: 2 };
        assert.deepStrictEqual(e2, { outcome: "adopted", owner: owner2 });
        for (const expectedOrdinal of [0, 2]) {
          assert.deepStrictEqual(
            yield* first.adoptOwner(instanceId, { epoch: "epoch-1", expectedOrdinal }),
            { outcome: "retired" },
          );
        }
        assert.deepStrictEqual(
          yield* first.adoptOwner(instanceId, { epoch: "epoch-3", expectedOrdinal: 0 }),
          { outcome: "stale", owner: owner2 },
        );
        // Each instance has its own owner line.
        assert.deepStrictEqual(
          yield* first.adoptOwner("instance-2", { epoch: "epoch-1", expectedOrdinal: 0 }),
          { outcome: "adopted", owner: { ...owner1, instanceId: "instance-2" } },
        );
        return owner2;
      }),
    );

    const reopened = yield* Effect.scoped(
      Effect.flatMap(FactoryIntakeStore.open(dbPath), (store) => store.inspect(instanceId)),
    );
    assert.deepStrictEqual(reopened.owner, latest);
    assert.deepStrictEqual(
      [reopened.generation, reopened.holdGeneration, reopened.receipts[0]?.heldByGeneration],
      [1, 1, 1],
    );
    assert.deepStrictEqual(
      readRows(dbPath, "SELECT instance_id, ordinal, epoch, sequence FROM factory_intake_owner"),
      [
        { instance_id: "instance-1", ordinal: 1, epoch: "epoch-1", sequence: 3 },
        { instance_id: "instance-1", ordinal: 2, epoch: "epoch-2", sequence: 4 },
        { instance_id: "instance-2", ordinal: 1, epoch: "epoch-1", sequence: 1 },
      ],
    );

    // Persisted facts are checked as their writes are: counts, identities, positive sequences.
    const forger = new NodeSqlite.DatabaseSync(dbPath);
    forger.exec(`PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;
      INSERT INTO factory_intake_instance VALUES ('instance-3', 0, 0, 0, -1, 'forged');
      INSERT INTO factory_intake_instance VALUES ('instance-4', 1, 0, 0, 1, ' ');
      INSERT INTO factory_intake_owner VALUES ('instance-4', 1, ' ', 1);
      INSERT INTO factory_intake_instance VALUES ('instance-5', 1, 1, 0, 0, NULL);
      INSERT INTO factory_intake_stop VALUES ('instance-5', ' ', 1, 1, 'person', 'user-1');
      INSERT INTO factory_intake_instance VALUES ('instance-6', 1, 1, 0, 0, NULL);
      INSERT INTO factory_intake_stop VALUES ('instance-6', 'stop-1', 1, 0, 'person', 'user-1');`);
    forger.close();
    for (const forged of ["instance-3", "instance-4", "instance-5", "instance-6"]) {
      assert.isTrue(
        yield* Effect.isFailure(
          Effect.scoped(
            Effect.flatMap(FactoryIntakeStore.open(dbPath), (store) => store.inspect(forged)),
          ),
        ),
        forged,
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("tells a restored history from the observed one even under an identical last row", () =>
  Effect.gen(function* () {
    const { dbPath, factoryDir } = yield* fixture;
    const [i, j] = ["instance-1", "instance-2"];
    const call = <A>(
      f: (
        store: Effect.Success<ReturnType<typeof FactoryIntakeStore.open>>,
      ) => Effect.Effect<A, FactoryIntakeStore.FactoryIntakeStoreError>,
    ) => Effect.scoped(Effect.flatMap(FactoryIntakeStore.open(dbPath), f));
    const adopt = (instanceId: string, epoch: string, expectedOrdinal: number) =>
      Effect.map(
        call((store) => store.adoptOwner(instanceId, { epoch, expectedOrdinal })),
        (result) => (result.outcome === "adopted" ? result.owner : assert.fail(result.outcome)),
      );
    const accept = (requestId: string, instanceId = i) =>
      Effect.map(
        call((store) => store.accept(envelope({ requestId, instanceId }))),
        (result) => (result.outcome === "saved" ? result.receipt : assert.fail(result.outcome)),
      );
    // Only closed files are copied or restored, in place, as a backup restore would.
    const closed = () =>
      assert.deepStrictEqual(
        ["-wal", "-shm", "-journal"].filter((suffix) => NodeFS.existsSync(dbPath + suffix)),
        [],
      );
    const snap = (name: string) => (closed(), NodeFS.copyFileSync(dbPath, `${dbPath}.${name}`));
    const restore = (name: string) => {
      closed();
      const inode = NodeFS.statSync(dbPath).ino;
      NodeFS.copyFileSync(`${dbPath}.${name}`, dbPath);
      assert.strictEqual(NodeFS.statSync(dbPath).ino, inode);
    };
    type Mark = FactoryControl.ControlMark | null;
    // The caller proves the exact file, then reads once inside its own transaction.
    const observe = (instanceId: string, prior: Mark, limit = 100, path = dbPath) => {
      const bytes = NodeFS.readFileSync(path);
      const db = new NodeSqlite.DatabaseSync(`${NodeURL.pathToFileURL(path).href}?immutable=1`, {
        readOnly: true,
      });
      try {
        db.exec("BEGIN");
        const storeIncarnation = String(
          db.prepare("SELECT store_incarnation FROM factory_intake_meta").get()?.store_incarnation,
        );
        FactoryControl.requireOpenedFile(db, path, {
          identity: FactoryControl.fileIdentity(path),
          storeIncarnation,
        });
        const verdict = FactoryControl.controlProof(db, storeIncarnation).continuityOf(
          instanceId,
          prior,
          limit,
        );
        assert.isTrue(db.isTransaction);
        db.exec("ROLLBACK");
        return verdict;
      } finally {
        db.close();
        assert.deepStrictEqual(NodeFS.readFileSync(path), bytes);
      }
    };
    const continuous = (verdict: ReturnType<typeof observe>) =>
      verdict.outcome === "continuous" ? verdict : assert.fail(verdict.outcome);

    const j1 = yield* accept("j-1", j);
    const empty = continuous(observe(i, null));
    const ownerless = continuous(observe(j, null));
    yield* adopt(i, "epoch-a", 0);
    snap("a");
    yield* accept("r-1");
    const b = yield* adopt(i, "epoch-b", 1);
    snap("b");
    const cycle = (fork: {
      stopId?: string;
      actorId?: string;
      settled?: true;
      releaseId?: string;
      sessionId?: string;
      report?: ReadonlyArray<unknown>;
    }) =>
      Effect.gen(function* () {
        const stopId = fork.stopId ?? "stop-1";
        yield* call((store) => store.stop(i, stopId, { ...person, id: fork.actorId ?? "user-1" }));
        const evidence = (fork.settled ? settled : absent)(b, stopId, 1);
        assert.strictEqual(
          (yield* call((store) => store.resolveStop(i, evidence, (fork.report ?? []) as never)))
            .outcome,
          "resolved",
        );
        const authority = { ...human, sessionId: fork.sessionId ?? "session-1" };
        const releaseId = fork.releaseId ?? "release-1";
        const resume = { instanceId: i, stopId, generation: 1, releaseId, authority };
        assert.strictEqual((yield* call((store) => store.resume(resume))).outcome, "released");
        yield* call((store) => store.stop(i, "stop-2", person));
      });
    yield* cycle({});
    yield* adopt(j, "epoch-j0", 0);
    const jOwner = yield* adopt(j, "epoch-j", 1);
    snap("m");
    const observed = continuous(observe(i, null));
    const mark = observed.latest;
    const jMark = continuous(observe(j, null)).latest;
    assert.deepStrictEqual(observed, {
      outcome: "continuous",
      checked: null,
      latest: { ...mark, storeIncarnation: b.storeIncarnation, instanceId: i, sequence: 7 },
      generation: 2,
      releasedGeneration: 1,
      claimed: false,
    });
    assert.deepStrictEqual(
      [mark.ownerOrdinal, mark.ownerEpoch, /^[0-9a-f]{64}$/.test(mark.digest)],
      [2, "epoch-b", true],
    );
    // Pre-adoption observations, empty or ownerless, stay valid under a later takeover.
    assert.deepStrictEqual(
      [empty.latest.sequence, empty.latest.ownerOrdinal, empty.latest.ownerEpoch],
      [0, 0, null],
    );
    assert.deepStrictEqual([ownerless.latest.sequence, ownerless.latest.ownerOrdinal], [1, 0]);
    assert.deepStrictEqual(continuous(observe(i, empty.latest)).latest, mark);
    assert.deepStrictEqual(continuous(observe(j, ownerless.latest)).latest, jMark);
    assert.deepStrictEqual(
      [jMark.sequence, jMark.ownerOrdinal, jMark.ownerEpoch],
      [3, 2, "epoch-j"],
    );

    // Real calls after an in-place restore of a closed snapshot. A cycle from "b" ends in the
    // exact summary and last row observed; only an earlier fact differs.
    const lastRow = () =>
      readRows(
        dbPath,
        `SELECT * FROM factory_intake_instance i JOIN factory_intake_stop s USING (instance_id)
         WHERE instance_id = '${i}' AND s.sequence = i.last_sequence`,
        true,
      );
    const observedLast = lastRow();
    const replay = (change: Parameters<typeof cycle>[0]) =>
      Effect.map(cycle(change), () => assert.deepStrictEqual(lastRow(), observedLast));
    // A number is the latest sequence of a continuous history.
    const cases: ReadonlyArray<
      readonly [
        string,
        string,
        Effect.Effect<
          unknown,
          FactoryIntakeStore.FactoryIntakeStoreError | FactoryIntakeStore.FactoryIntakeFileRefusal
        >,
        "regressed" | "forked" | number,
      ]
    > = [
      ["clean", "m", Effect.all([accept("r-2"), adopt(i, "epoch-c", 2)]), 9],
      ["failed boots", "m", Effect.all([adopt(i, "epoch-c", 2), adopt(i, "epoch-d", 3)]), 9],
      ["identical replay", "b", replay({}), 7],
      ["rewound", "b", Effect.void, "regressed"],
      ["same ordinal after rewind", "a", adopt(i, "epoch-x", 1), "forked"],
      ["new adoption inside the lost prefix", "b", adopt(i, "epoch-c", 2), "forked"],
      [
        "catch-up after rewind",
        "a",
        Effect.all([adopt(i, "epoch-x", 1), adopt(i, "epoch-y", 2)]),
        "forked",
      ],
      [
        "receipt refill",
        "b",
        Effect.forEach(["r-3", "r-4", "r-5", "r-6"], (id) => accept(id)),
        "forked",
      ],
      ["earlier Stop", "b", replay({ stopId: "stop-x" }), "forked"],
      ["earlier actor", "b", replay({ actorId: "user-2" }), "forked"],
      ["resolution", "b", replay({ settled: true }), "forked"],
      [
        "declared store coverage",
        "b",
        replay({ report: [{ storageId: "storage-1", coverage: "complete", runs: [] }] }),
        "forked",
      ],
      ["release ID", "b", replay({ releaseId: "release-x" }), "forked"],
      ["authority", "b", replay({ sessionId: "session-2" }), "forked"],
    ];
    for (const [label, snapshot, history, expected] of cases) {
      restore(snapshot);
      yield* history;
      const verdict = observe(i, mark);
      if (typeof expected === "string") {
        assert.deepStrictEqual(verdict, { outcome: expected, checked: mark }, label);
        continue;
      }
      const { checked, latest } = continuous(verdict);
      assert.deepStrictEqual([checked, latest.sequence], [mark, expected], label);
      if (expected === mark.sequence) assert.deepStrictEqual(latest, mark, label);
    }

    restore("m");
    const supplied = { ...mark, extra: "unverified" };
    const accepted = continuous(observe(i, supplied));
    Object.assign(supplied, jMark);
    assert.deepStrictEqual(accepted.checked, mark);
    assert.isTrue(Object.isFrozen(accepted.checked));
    assert.isTrue(Object.isFrozen(accepted.latest));
    for (const id of ["", " ", "bad\ud800"]) {
      assert.throws(() => observe(id, null), /Invalid Factory continuity/);
    }

    // A budget counts rows; an invalid budget or mark is refused, never a verdict.
    assert.strictEqual(observe(i, mark, 7).outcome, "continuous");
    assert.deepStrictEqual(observe(i, mark, 6), { outcome: "exhausted", checked: mark });
    for (const [prior, limit] of [
      ...[0, -1, 1.5, Number.NaN, 2 ** 53].map((limit) => [mark, limit] as const),
      [{ ...mark, sequence: 1 }, 1] as const,
      [undefined as never, 100] as const,
      ...[
        jMark,
        { ...mark, storeIncarnation: "another" },
        { ...mark, sequence: -1 },
        { ...mark, sequence: 1.5 },
        { ...mark, ownerEpoch: null },
        { ...mark, ownerEpoch: "not-epoch-b" },
        { ...mark, ownerOrdinal: 0 },
        { ...mark, ownerOrdinal: 1, ownerEpoch: "epoch-a" },
        { ...mark, digest: "not-a-digest" },
      ].map((prior) => [prior, 100] as const),
    ]) {
      assert.throws(
        () => observe(i, prior, limit),
        /Invalid Factory continuity/,
        JSON.stringify(prior),
      );
    }
    for (const prior of [
      { ...mark, digest: "0".repeat(64) },
      { ...mark, sequence: 6 },
    ]) {
      assert.deepStrictEqual(observe(i, prior), { outcome: "forked", checked: prior });
    }
    // It never begins, commits or rolls back the caller's transaction.
    const bare = new NodeSqlite.DatabaseSync(`${NodeURL.pathToFileURL(dbPath).href}?immutable=1`, {
      readOnly: true,
    });
    try {
      const proof = FactoryControl.controlProof(bare, b.storeIncarnation);
      assert.throws(() => proof.continuityOf(i, null, 100), /transaction/);
      assert.isFalse(bare.isTransaction);
      bare.exec("BEGIN");
      assert.throws(
        () => FactoryControl.controlProof(bare, " ").continuityOf(i, null, 100),
        /Invalid Factory continuity/,
      );
      bare.exec("ROLLBACK");
    } finally {
      bare.close();
    }

    // A gap, a shared position, a missing tail or owner, or owners out of order is corruption.
    const owners = "UPDATE factory_intake_owner SET ordinal =";
    const jOnly = "WHERE instance_id = 'instance-2'";
    const damage = [
      [i, "DELETE FROM factory_intake_receipt WHERE instance_id = 'instance-1'"],
      [j, `UPDATE factory_intake_owner SET epoch = ' ' ${jOnly} AND ordinal = 1`],
      [
        i,
        "UPDATE factory_intake_stop SET generation = 3 WHERE generation = 2; UPDATE factory_intake_instance SET last_generation = 3 WHERE instance_id = 'instance-1'",
      ],
      [i, "UPDATE factory_intake_receipt SET sequence = 4 WHERE instance_id = 'instance-1'"],
      [i, "UPDATE factory_intake_instance SET last_sequence = 8 WHERE instance_id = 'instance-1'"],
      [
        i,
        `INSERT INTO factory_intake_receipt SELECT 'extra', environment_id, source_namespace, 'extra',
           instance_id, 8, fingerprint, envelope_json, body, release_eligible, held_by_generation
         FROM factory_intake_receipt WHERE request_id = 'r-1'`,
      ],
      [
        j,
        `${owners} 3 ${jOnly} AND ordinal = 2; UPDATE factory_intake_instance SET owner_ordinal = 3 ${jOnly}`,
      ],
      [
        j,
        `${owners} -ordinal ${jOnly}; ${owners} 3 + ordinal ${jOnly};
         UPDATE factory_intake_instance SET owner_epoch = 'epoch-j0' ${jOnly}`,
      ],
    ] as const;
    for (const [index, [instanceId, sql]] of damage.entries()) {
      const path = NodePath.join(factoryDir, `history-${index}.sqlite`);
      NodeFS.copyFileSync(`${dbPath}.m`, path);
      const writer = new NodeSqlite.DatabaseSync(path);
      writer.exec(`PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; ${sql}`);
      writer.close();
      for (const prior of [null, instanceId === i ? mark : jMark]) {
        assert.throws(
          () => observe(instanceId, prior, 100, path),
          /Inconsistent Factory control/,
          sql,
        );
      }
    }

    // Neither the owner's readiness record nor a claim consumes a sequence: the history mark
    // stays, only the creation guard moves.
    const unclaimed = continuous(observe(j, null));
    yield* call((store) => ready(store, jOwner));
    assert.deepStrictEqual(continuous(observe(j, unclaimed.latest)), {
      ...unclaimed,
      checked: unclaimed.latest,
    });
    yield* call((store) => store.claim(j1, jOwner, everyReceipt));
    assert.isFalse(continuous(observe(i, mark)).claimed);
    assert.deepStrictEqual(continuous(observe(j, unclaimed.latest)), {
      ...unclaimed,
      checked: unclaimed.latest,
      claimed: true,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "resolves and releases only the latest Stop for the current owner across two connections",
  () =>
    Effect.gen(function* () {
      const { dbPath } = yield* fixture;
      const i = "instance-1";
      const resumeOf = (
        instanceId: string,
        stopId: string,
        generation: number,
        releaseId: string,
        authority: FactoryIntakeStore.FactoryResumeAuthority = human,
      ) => ({ instanceId, stopId, generation, releaseId, authority });
      const stale = <R extends string>(reason: R) => ({ outcome: "stale", reason }) as const;
      const pending = { outcome: "blocked", reason: "stop-pending" } as const;

      const release = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* FactoryIntakeStore.open(dbPath);
          const b = yield* FactoryIntakeStore.open(dbPath);

          const before = yield* a.accept(envelope({ requestId: "before" }));
          const { stop: s1 } = yield* b.stop(i, "stop-1", schedule);
          const during = yield* a.accept(envelope({ requestId: "during" }));
          if (before.outcome === "conflict" || during.outcome === "conflict")
            return assert.fail("unexpected conflict");
          assert.deepStrictEqual(
            [before.receipt.heldByGeneration, during.receipt.heldByGeneration],
            [null, 1],
          );

          // With no owner there is no proof, and Resume never skips resolution.
          assert.deepStrictEqual(yield* a.resume(resumeOf(i, "stop-1", 1, "release-1")), pending);
          const { storeIncarnation } = yield* a.inspect(i);
          const unowned = { storeIncarnation, instanceId: i, epoch: "epoch-1", ordinal: 1 };
          assert.deepStrictEqual(
            // The owner and Stop are proven before any interrupted-run report is read.
            yield* a.resolveStop(i, settled(unowned, "stop-1", 1), undefined as never),
            stale("owner"),
          );

          const e1 = yield* a.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
          assert.deepStrictEqual(e1.owner, unowned);
          // Only the exact current owner of this instance and store can confirm.
          for (const owner of [
            { ...e1.owner, storeIncarnation: "other-store" },
            { ...e1.owner, instanceId: "instance-2" },
            { ...e1.owner, epoch: "epoch-0" },
            { ...e1.owner, ordinal: 2 },
          ]) {
            assert.deepStrictEqual(
              yield* b.resolveStop(i, settled(owner, "stop-1", 1), []),
              stale("owner"),
            );
          }
          assert.deepStrictEqual(
            yield* b.resolveStop(i, settled(e1.owner, "stop-1", 2), undefined as never),
            stale("generation"),
          );
          assert.deepStrictEqual(
            yield* b.resolveStop(i, settled(e1.owner, "unknown", 1), []),
            stale("generation"),
          );
          // A disconnect or an empty settlement is not evidence.
          for (const malformed of [
            { ...settled(e1.owner, "stop-1", 1), settledTaskIds: [] },
            { ...absent(e1.owner, "stop-1", 1), kind: "disconnected" },
            { ...settled(e1.owner, "stop-1", 1), generation: 0 },
            { ...settled(e1.owner, "stop-1", 1), settledTaskIds: ["task-\ud800"] },
            { ...settled(e1.owner, "stop-1", 1), settledTaskIds: [" "] },
            absent(e1.owner, " ", 1),
            absent({ ...e1.owner, epoch: "\t" }, "stop-1", 1),
          ]) {
            assert.isTrue(yield* Effect.isFailure(b.resolveStop(i, malformed as never, [])));
          }

          // Then a missing or partial report of interrupted runs resolves nothing.
          for (const report of [
            undefined,
            null,
            {},
            [{ storageId: "storage-1", coverage: "partial", runs: [] }],
          ]) {
            assert.deepStrictEqual(
              yield* b.resolveStop(i, settled(e1.owner, "stop-1", 1), report as never),
              { outcome: "unproven", reason: "report" },
            );
          }
          assert.deepStrictEqual(yield* a.resume(resumeOf(i, "stop-1", 1, "release-1")), pending);

          // Settled tasks are a set: order and repeats do not change the evidence.
          const tasks = (...settledTaskIds: ReadonlyArray<string>) => ({
            ...settled(e1.owner, "stop-1", 1),
            settledTaskIds: [...settledTaskIds],
          });
          const resolved = yield* b.resolveStop(i, tasks("task-2", "task-1", "task-2"), []);
          assert.deepStrictEqual(resolved, {
            outcome: "resolved",
            resolution: {
              instanceId: i,
              stopId: "stop-1",
              generation: 1,
              ownerOrdinal: 1,
              evidence: tasks("task-1", "task-2"),
              sequence: 5,
            },
          });
          if (resolved.outcome !== "resolved") return assert.fail(`unexpected ${resolved.outcome}`);
          // Resolution alone keeps the hold.
          const confirmed = yield* a.inspect(i);
          assert.deepStrictEqual(
            [confirmed.holdGeneration, confirmed.stops[0]?.status],
            [1, "resolved"],
          );
          const whileResolved = yield* a.accept(envelope({ requestId: "resolved" }));
          if (whileResolved.outcome === "conflict") return assert.fail("unexpected conflict");
          assert.strictEqual(whileResolved.receipt.heldByGeneration, 1);
          for (const replay of [tasks("task-1", "task-2"), tasks("task-2", "task-1")]) {
            assert.deepStrictEqual(yield* a.resolveStop(i, replay, []), {
              outcome: "replayed",
              resolution: resolved.resolution,
            });
          }
          for (const changed of [absent(e1.owner, "stop-1", 1), tasks("task-1")]) {
            assert.deepStrictEqual(yield* a.resolveStop(i, changed, []), { outcome: "conflict" });
          }
          // A forged proof learns nothing about what the current ordinal recorded.
          assert.deepStrictEqual(
            yield* a.resolveStop(i, absent({ ...e1.owner, epoch: "forged" }, "stop-1", 1), []),
            stale("owner"),
          );

          // A takeover invalidates the earlier confirmation for release.
          const e2 = yield* b.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 });
          if (e2.outcome !== "adopted") return assert.fail(`unexpected ${e2.outcome}`);
          assert.strictEqual((yield* a.inspect(i)).stops[0]?.status, "pending");
          assert.deepStrictEqual(yield* a.resume(resumeOf(i, "stop-1", 1, "release-1")), pending);
          // The retired owner's earlier resolution is never answered as current.
          assert.deepStrictEqual(
            yield* a.resolveStop(i, tasks("task-1", "task-2"), []),
            stale("owner"),
          );
          assert.strictEqual(
            (yield* b.resolveStop(i, absent(e2.owner, "stop-1", 1), [])).outcome,
            "resolved",
          );

          // Only a verified person may release; a schedule or agent cannot be expressed.
          for (const authority of [
            { kind: "schedule", actorId: "schedule-1", sessionId: "session-1" },
            { kind: "agent", actorId: "agent-1", sessionId: "session-1" },
            { kind: "person", actorId: "", sessionId: "session-1" },
            { kind: "person", actorId: "user-1", sessionId: "session-\udc00" },
            { kind: "person", actorId: " ", sessionId: "session-1" },
            { kind: "person", actorId: "user-1", sessionId: "\t" },
          ]) {
            assert.isTrue(
              yield* Effect.isFailure(
                a.resume(resumeOf(i, "stop-1", 1, "release-1", authority as never)),
              ),
            );
          }
          assert.isTrue(yield* Effect.isFailure(a.resume(resumeOf(i, "stop-1", 1, " "))));
          const released = yield* a.resume(resumeOf(i, "stop-1", 1, "release-1"));
          if (released.outcome !== "released") return assert.fail(`unexpected ${released.outcome}`);
          const { releaseKey, ...rest } = released.release;
          assert.match(releaseKey, /^factory-release:[0-9a-f]{64}$/);
          assert.deepStrictEqual(rest, {
            instanceId: i,
            releaseId: "release-1",
            stopId: "stop-1",
            generation: 1,
            ownerOrdinal: 2,
            authority: human,
            sequence: 9,
          });

          // Only the identical request reads the original release, on either connection. Another
          // request for the released Stop is an idempotent no-op that carries no one's release.
          const replayed = { outcome: "replayed", release: released.release } as const;
          const noop = { outcome: "replayed", release: null } as const;
          assert.deepStrictEqual(yield* b.resume(resumeOf(i, "stop-1", 1, "release-1")), replayed);
          for (const authority of [
            human,
            { ...human, actorId: "user-2", sessionId: "session-2" },
          ]) {
            assert.deepStrictEqual(
              yield* b.resume(resumeOf(i, "stop-1", 1, "release-other", authority)),
              noop,
            );
          }
          assert.deepStrictEqual(
            yield* b.resume(
              resumeOf(i, "stop-1", 1, "release-1", { ...human, sessionId: "session-2" }),
            ),
            { outcome: "conflict" },
          );
          assert.deepStrictEqual(
            yield* b.resume(resumeOf(i, "stop-x", 1, "release-x")),
            stale("not-held"),
          );
          assert.deepStrictEqual(
            yield* b.resolveStop(i, absent(e2.owner, "stop-1", 1), []),
            stale("not-held"),
          );

          // New intake is not stamped by the released hold; saved receipts keep theirs.
          const after = yield* a.accept(envelope({ requestId: "after" }));
          if (after.outcome === "conflict") return assert.fail("unexpected conflict");
          assert.strictEqual(after.receipt.heldByGeneration, null);

          // A later Stop holds again, and replaying the earlier release cannot lift it.
          const { stop: s2 } = yield* b.stop(i, "stop-2", person);
          assert.strictEqual(s2.generation, 2);
          assert.deepStrictEqual(yield* b.resume(resumeOf(i, "stop-1", 1, "release-1")), replayed);
          assert.deepStrictEqual(
            yield* a.resume(resumeOf(i, "stop-1", 1, "release-late", { ...human, actorId: "u" })),
            noop,
          );
          assert.deepStrictEqual(
            yield* a.resume(resumeOf(i, "stop-1", 2, "release-late")),
            stale("generation"),
          );
          assert.deepStrictEqual(yield* b.resume(resumeOf(i, "stop-2", 2, "release-1")), {
            outcome: "conflict",
          });
          assert.deepStrictEqual(yield* b.resume(resumeOf(i, "stop-2", 2, "release-2")), pending);
          const held = yield* a.inspect(i);
          assert.deepStrictEqual([held.holdGeneration, held.releasedGeneration], [2, 1]);
          // While a newer Stop holds, an earlier one is superseded, not released.
          assert.deepStrictEqual(
            yield* a.resolveStop(i, absent(e2.owner, "stop-1", 1), []),
            stale("generation"),
          );
          // A duplicate Stop keeps its original actor and reports where it stands now.
          assert.deepStrictEqual(yield* a.stop(i, "stop-1", person), {
            outcome: "replayed",
            stop: { ...s1, status: "released" },
          });

          // Other order: a newer Stop lands before Resume, and an old owner's proof after takeover.
          const j = "instance-2";
          yield* b.stop(j, "stop-1", person);
          const j1 = yield* a.adoptOwner(j, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (j1.outcome !== "adopted") return assert.fail(`unexpected ${j1.outcome}`);
          assert.strictEqual(
            (yield* a.resolveStop(j, settled(j1.owner, "stop-1", 1), [])).outcome,
            "resolved",
          );
          yield* b.stop(j, "stop-2", person);
          // A superseded Stop's resolution can release nothing, so it is not reported as resolved.
          assert.deepStrictEqual(
            (yield* a.inspect(j)).stops.map((s) => s.status),
            ["pending", "pending"],
          );
          assert.deepStrictEqual(
            yield* a.resolveStop(j, settled(j1.owner, "stop-1", 1), []),
            stale("generation"),
          );
          assert.deepStrictEqual(
            yield* a.resume(resumeOf(j, "stop-1", 1, "release-j1")),
            stale("generation"),
          );
          const j2 = yield* b.adoptOwner(j, { epoch: "epoch-2", expectedOrdinal: 1 });
          if (j2.outcome !== "adopted") return assert.fail(`unexpected ${j2.outcome}`);
          assert.deepStrictEqual(
            yield* a.resolveStop(j, settled(j1.owner, "stop-2", 2), []),
            stale("owner"),
          );
          assert.deepStrictEqual(
            yield* a.resolveStop(j, settled(j2.owner, "stop-1", 1), []),
            stale("generation"),
          );
          assert.strictEqual(
            (yield* b.resolveStop(j, settled(j2.owner, "stop-2", 2), [])).outcome,
            "resolved",
          );
          assert.deepStrictEqual(
            (yield* a.inspect(j)).stops.map((s) => s.status),
            ["pending", "resolved"],
          );
          assert.deepStrictEqual(
            yield* a.resume(resumeOf(j, "stop-1", 1, "release-j1")),
            stale("generation"),
          );
          assert.strictEqual(
            (yield* b.resume(resumeOf(j, "stop-2", 2, "release-j2"))).outcome,
            "released",
          );
          assert.deepStrictEqual(
            yield* a.resume(resumeOf(j, "stop-1", 1, "release-j3")),
            stale("not-held"),
          );
          const other = yield* a.inspect(j);
          assert.deepStrictEqual(
            [other.holdGeneration, other.releasedGeneration, other.stops.map((s) => s.status)],
            [null, 2, ["pending", "released"]],
          );
          yield* b.stop(j, "stop-3", person);
          assert.deepStrictEqual(
            yield* a.resolveStop(j, settled(j2.owner, "stop-1", 1), []),
            stale("generation"),
          );
          return released.release;
        }),
      );

      const control = yield* Effect.scoped(
        Effect.flatMap(FactoryIntakeStore.open(dbPath), (store) => store.inspect(i)),
      );
      assert.deepStrictEqual(control.releases, [release]);
      assert.deepStrictEqual(
        [control.generation, control.releasedGeneration, control.holdGeneration],
        [2, 1, 2],
      );
      assert.strictEqual(control.owner?.ordinal, 2);
      assert.deepStrictEqual(
        control.stops.map((stop) => [stop.stopId, stop.status, stop.actor]),
        [
          ["stop-1", "released", schedule],
          ["stop-2", "pending", person],
        ],
      );
      assert.deepStrictEqual(
        control.receipts.map((receipt) => [receipt.requestId, receipt.heldByGeneration]),
        [
          ["before", null],
          ["during", 1],
          ["resolved", 1],
          ["after", null],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "claims a released receipt once and settles it once from the current owner's exact reply",
  () =>
    Effect.gen(function* () {
      const { dbPath, factoryDir, attachment } = yield* fixture;
      const i = "instance-1";
      // This case proves owner, hold, settle and forgery rules, which hold on any conversation, so
      // each request gets its own. Order within one conversation is proven by the ordered claim.
      const main = (
        requestId: string,
        extra: Partial<FactoryIntakeStore.FactoryIntakeEnvelope> = {},
      ) =>
        envelope({ requestId, targetReservation: "main", factoryId: `f-${requestId}`, ...extra });
      const saved = (result: FactoryIntakeStore.FactoryAcceptResult) =>
        result.outcome === "conflict" ? assert.fail("unexpected conflict") : result.receipt;
      const deliveryOf = (
        receipt: FactoryIntakeStore.FactoryIntakeReceipt,
        overrides: Record<string, unknown> = {},
      ) => ({
        deliveryId: "delivery-1",
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        factoryId: receipt.factoryId,
        revisionId: receipt.revisionId,
        projectId: "project-1",
        workspaceRef: "workspace-1",
        role: "main",
        reservationId: "main",
        conversationId: "conversation-1",
        storageId: "storage-1",
        nativeRequestId: "t3f:delivery-1",
        nativeConversationId: 7,
        nativeSubmissionId: 11,
        ...overrides,
      });
      const accepted = (
        receipt: FactoryIntakeStore.FactoryIntakeReceipt,
        overrides: Record<string, unknown> = {},
      ) => ({ outcome: "accepted", delivery: deliveryOf(receipt, overrides) }) as const;
      const disposition = (
        receipt: FactoryIntakeStore.FactoryIntakeReceipt,
        state: FactoryIntakeStore.FactoryDeliveryDisposition["state"],
        refusal: FactoryIntakeStore.FactoryDeliveryRefusal | null = null,
      ): FactoryIntakeStore.FactoryDeliveryDisposition => ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        state,
        refusal,
      });
      const history = (path = dbPath) =>
        ["instance", "receipt", "envelope", "stop", "owner", "resolution", "release"].map((table) =>
          readRows(path, `SELECT * FROM factory_intake_${table}`),
        );
      const deliveries = (path = dbPath) =>
        readRows(path, "SELECT * FROM factory_intake_delivery ORDER BY receipt_id");
      const stale = { outcome: "stale", reason: "owner" } as const;
      const permanent = [
        { outcome: "conflict", deliveryId: "delivery-c" },
        { outcome: "refused", reason: "invalid-receipt" },
        { outcome: "refused", reason: "invalid-target" },
        { outcome: "refused", reason: "wrong-instance" },
        { outcome: "refused", reason: "wrong-target", deliveryId: "delivery-w" },
        { outcome: "refused", reason: "ambiguous", deliveryId: "delivery-a" },
        { outcome: "refused", reason: "unsupported" },
      ] as const;
      const transient = [
        "missing-grant",
        "stale-owner",
        "stopped",
        "workspace-missing",
        "revision-pending",
        "side-pending",
        "recovery-pending",
      ].map((reason) => ({ outcome: "deferred", reason }));

      const kept = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* FactoryIntakeStore.open(dbPath);
          const b = yield* FactoryIntakeStore.open(dbPath);
          const first = saved(yield* a.accept(main("first", { attachments: [attachment] })));
          const { storeIncarnation } = yield* a.inspect(i);
          const unowned = { storeIncarnation, instanceId: i, epoch: "epoch-1", ordinal: 1 };
          // Without an adopted owner nothing is claimed, and lookup reports the receipt as saved.
          assert.deepStrictEqual(yield* a.claim(first, unowned, everyReceipt), stale);
          assert.deepStrictEqual(yield* b.lookup(main("first", { attachments: [attachment] })), {
            outcome: "found",
            disposition: disposition(first, "saved"),
          });
          const e1 = yield* a.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
          yield* ready(b, e1.owner);
          const second = saved(yield* b.accept(main("second")));
          const open = saved(yield* b.accept(main("open")));
          const before = history();

          // Only the exact current owner claims, and only the exact saved receipt.
          for (const owner of [
            { ...e1.owner, storeIncarnation: "other-store" },
            { ...e1.owner, instanceId: "instance-2" },
            { ...e1.owner, epoch: "epoch-0" },
            { ...e1.owner, ordinal: 2 },
          ]) {
            assert.deepStrictEqual(yield* b.claim(first, owner, everyReceipt), stale);
          }
          const resealed = (change: Partial<FactoryIntakeStore.FactoryIntakeEnvelope>) => {
            const changed = { ...first, ...change };
            return { ...changed, fingerprint: v1Fingerprint(changed) };
          };
          for (const forged of [
            { ...first, receiptId: second.receiptId },
            { ...first, sequence: second.sequence },
            { ...first, heldByGeneration: 1 },
            ...[undefined, NaN, Infinity, -Infinity].map((heldByGeneration) => ({
              ...first,
              heldByGeneration,
            })),
            { ...first, releaseEligible: false },
            { ...first, fingerprint: second.fingerprint },
            { ...first, body: "changed" },
            { ...first, requestId: "unknown" },
            { ...first, environmentId: "env-2" },
            resealed({ body: "changed" }),
            resealed({ attachments: [] }),
            resealed({ revisionId: "revision-2" }),
            resealed({ targetReservation: "side:x" }),
            resealed({ actor: schedule }),
            { ...first, body: "split \ud800" },
            { ...first, sequence: "1" },
          ]) {
            assert.isTrue(
              yield* Effect.isFailure(a.claim(forged as never, e1.owner, everyReceipt)),
            );
            assert.isTrue(
              yield* Effect.isFailure(
                a.settle(forged as never, e1.owner, delivered(first, accepted(first))),
              ),
            );
          }
          for (const owner of [
            { ...e1.owner, ordinal: 0 },
            { ...e1.owner, epoch: " " },
            { ...e1.owner, storeIncarnation: "\ud800" },
            { ...e1.owner, instanceId: "\t" },
          ]) {
            assert.isTrue(yield* Effect.isFailure(a.claim(first, owner, everyReceipt)));
            assert.isTrue(
              yield* Effect.isFailure(a.settle(first, owner, delivered(first, accepted(first)))),
            );
          }
          assert.deepStrictEqual(deliveries(), []);

          // Claim-before-Stop on one connection, Stop and replay on the other.
          const claimed = {
            outcome: "claimed",
            disposition: disposition(first, "claimed"),
            claimOwner: e1.owner,
          } as const;
          assert.deepStrictEqual(yield* b.claim(first, e1.owner, everyReceipt), claimed);
          assert.deepStrictEqual(yield* a.claim(first, e1.owner, everyReceipt), {
            ...claimed,
            outcome: "replayed",
          });
          assert.strictEqual((yield* b.claim(second, e1.owner, everyReceipt)).outcome, "claimed");
          // A settle needs its claim first.
          assert.deepStrictEqual(yield* a.settle(open, e1.owner, delivered(open, accepted(open))), {
            outcome: "unclaimed",
          });
          // Claims and settle attempts consume no sequence and change no intake row.
          assert.deepStrictEqual(history(), before);
          yield* a.stop(i, "stop-1", person);
          assert.deepStrictEqual(yield* b.claim(first, e1.owner, everyReceipt), {
            ...claimed,
            outcome: "replayed",
          });
          // Stop-before-claim: neither an earlier nor a stamped receipt is claimed under the hold.
          const stamped = saved(yield* a.accept(main("stamped")));
          assert.strictEqual(stamped.heldByGeneration, 1);
          for (const receipt of [open, stamped]) {
            assert.deepStrictEqual(yield* b.claim(receipt, e1.owner, everyReceipt), {
              outcome: "held",
              holdGeneration: 1,
            });
          }
          // Waits, absences and invalid replies never settle anything.
          const claimedRows = deliveries();
          // A passive lookup's observation is never an acknowledgement, even of an accepted row.
          const observed = ["reserved", "accepted"].map((state) => ({
            outcome: "found",
            state,
            inputStatus: "unanswered",
            delivery: deliveryOf(second),
          }));
          const lookup = (result: unknown) => ({
            operation: "lookupReceipt",
            receiptId: second.receiptId,
            result,
          });
          for (const reply of [
            ...transient.map((result) => delivered(second, result)),
            ...[
              ...observed,
              { outcome: "absent", deliveryId: null },
              { outcome: "absent", deliveryId: "delivery-1" },
              { outcome: "conflict" },
              ...permanent,
              ...transient,
            ].map(lookup),
          ]) {
            assert.deepStrictEqual(yield* a.settle(second, e1.owner, reply), {
              outcome: "waiting",
              disposition: disposition(second, "claimed"),
            });
          }
          for (const invalid of [
            ...permanent,
            accepted(second),
            lookup({ outcome: "found" }),
            lookup({ ...observed[0], inputStatus: "missing" }),
            lookup({ outcome: "absent", deliveryId: 123 }),
            lookup(accepted(second)),
            delivered(second, observed[0]),
            delivered(first, permanent[5]),
            delivered(first, accepted(second)),
            { ...delivered(second, permanent[0]), operation: "unknown" },
          ]) {
            assert.isTrue(yield* Effect.isFailure(a.settle(second, e1.owner, invalid)));
          }
          for (const reply of [
            null,
            "accepted",
            { outcome: "accepted" },
            { outcome: "deferred", reason: "later" },
            { outcome: "refused", reason: "stopped" },
            { outcome: "refused", reason: "conflict" },
            { outcome: "conflict" },
            { outcome: "conflict", deliveryId: " " },
            { outcome: "refused", reason: "ambiguous", deliveryId: "\t" },
            ...[
              { receiptId: first.receiptId },
              { sequence: first.sequence },
              { factoryId: "factory-2" },
              { revisionId: "revision-2" },
              { role: "side" },
              { reservationId: "side-1" },
              { role: "side", reservationId: "main" },
              { nativeRequestId: "t3f:delivery-2" },
              { nativeRequestId: "delivery-1" },
              { nativeConversationId: 0 },
              { nativeSubmissionId: -1 },
              { nativeSubmissionId: 1.5 },
              { nativeConversationId: 2 ** 53 },
              { nativeSubmissionId: "11" },
              { deliveryId: " ", nativeRequestId: "t3f: " },
              { conversationId: "conversation-\ud800" },
              { storageId: "" },
            ].map((change) => accepted(second, change)),
          ]) {
            assert.isTrue(
              yield* Effect.isFailure(a.settle(second, e1.owner, delivered(second, reply))),
              JSON.stringify(reply),
            );
          }
          assert.deepStrictEqual(deliveries(), claimedRows);

          // An admission made before the Stop is acknowledged during the hold, once.
          const acknowledged = disposition(second, "acknowledged");
          assert.deepStrictEqual(
            yield* a.settle(second, e1.owner, delivered(second, accepted(second))),
            {
              outcome: "settled",
              disposition: acknowledged,
            },
          );
          assert.deepStrictEqual(
            yield* b.settle(
              second,
              e1.owner,
              delivered(second, { ...accepted(second), outcome: "replayed" }),
            ),
            { outcome: "replayed", disposition: acknowledged },
          );
          for (const reply of [
            accepted(second, { deliveryId: "delivery-2", nativeRequestId: "t3f:delivery-2" }),
            accepted(second, { nativeSubmissionId: 12 }),
            accepted(second, { conversationId: "conversation-2" }),
            permanent[0],
            permanent[6],
          ]) {
            assert.deepStrictEqual(yield* b.settle(second, e1.owner, delivered(second, reply)), {
              outcome: "conflict",
              disposition: acknowledged,
            });
          }
          assert.deepStrictEqual(
            yield* b.settle(second, e1.owner, delivered(second, transient[2])),
            {
              outcome: "waiting",
              disposition: acknowledged,
            },
          );
          assert.deepStrictEqual(yield* a.claim(second, e1.owner, everyReceipt), {
            outcome: "replayed",
            disposition: acknowledged,
            claimOwner: e1.owner,
          });

          // A retired owner's late result cannot settle; the current owner's can.
          const e2 = yield* b.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 });
          if (e2.outcome !== "adopted") return assert.fail(`unexpected ${e2.outcome}`);
          // The successor's comparison: the catalog holds `second` exactly as T3 acknowledged it.
          const secondFact = factOf(second, "delivery-1", "accepted", true, {
            delivery: {
              projectId: "project-1",
              conversationId: "conversation-1",
              nativeConversationId: 7,
              nativeSubmissionId: 11,
            },
          });
          yield* ready(a, e2.owner, [secondFact]);
          assert.deepStrictEqual(
            yield* a.settle(first, e1.owner, delivered(first, accepted(first))),
            stale,
          );
          assert.deepStrictEqual(yield* a.claim(first, e1.owner, everyReceipt), stale);
          // The successor reads back the original claimer, before and after it settles the claim.
          assert.deepStrictEqual(yield* a.claim(first, e2.owner, everyReceipt), {
            ...claimed,
            outcome: "replayed",
          });
          const fromNew = { deliveryId: "delivery-3", nativeRequestId: "t3f:delivery-3" };
          assert.strictEqual(
            (yield* b.settle(first, e2.owner, delivered(first, accepted(first, fromNew)))).outcome,
            "settled",
          );
          assert.deepStrictEqual(yield* a.claim(first, e2.owner, everyReceipt), {
            outcome: "replayed",
            disposition: disposition(first, "acknowledged"),
            claimOwner: e1.owner,
          });

          // Resume releases both the receipt saved before the Stop and the stamped one.
          yield* b.resolveStop(i, absent(e2.owner, "stop-1", 1), []);
          const resumeOf = (stopId: string, generation: number) => ({
            instanceId: i,
            stopId,
            generation,
            releaseId: `release-${generation}`,
            authority: human,
          });
          yield* a.resume(resumeOf("stop-1", 1));
          assert.deepStrictEqual(yield* a.claim(stamped, e2.owner, everyReceipt), {
            outcome: "claimed",
            disposition: disposition(stamped, "claimed"),
            claimOwner: e2.owner,
          });
          // Several missed Stops: only Resume of the latest releases receipts stamped by both.
          yield* a.stop(i, "stop-2", person);
          const g2 = saved(yield* b.accept(main("g2")));
          yield* b.stop(i, "stop-3", schedule);
          const g3 = saved(yield* a.accept(main("g3")));
          for (const receipt of [open, g2, g3]) {
            assert.deepStrictEqual(yield* b.claim(receipt, e2.owner, everyReceipt), {
              outcome: "held",
              holdGeneration: 3,
            });
          }
          yield* a.resolveStop(i, absent(e2.owner, "stop-3", 3), []);
          yield* b.resume(resumeOf("stop-3", 3));
          for (const receipt of [g2, g3])
            assert.strictEqual(
              (yield* a.claim(receipt, e2.owner, everyReceipt)).outcome,
              "claimed",
            );

          // Each permanent outcome refuses exactly once; acknowledgement cannot replace it.
          const refused: Array<
            readonly [
              FactoryIntakeStore.FactoryIntakeReceipt,
              FactoryIntakeStore.FactoryDeliveryRefusal,
            ]
          > = [];
          for (const [index, reply] of permanent.entries()) {
            const receipt = saved(yield* a.accept(main(`refused-${index}`)));
            yield* b.claim(receipt, e2.owner, everyReceipt);
            const reason = reply.outcome === "conflict" ? "conflict" : reply.reason;
            const state = disposition(receipt, "refused", reason);
            assert.deepStrictEqual(yield* a.settle(receipt, e2.owner, delivered(receipt, reply)), {
              outcome: "settled",
              disposition: state,
            });
            assert.deepStrictEqual(yield* b.settle(receipt, e2.owner, delivered(receipt, reply)), {
              outcome: "replayed",
              disposition: state,
            });
            for (const other of [
              accepted(receipt),
              permanent[(index + 1) % permanent.length] ?? permanent[0],
              { ...reply, deliveryId: "delivery-other" },
            ]) {
              assert.deepStrictEqual(
                yield* b.settle(receipt, e2.owner, delivered(receipt, other)),
                {
                  outcome: "conflict",
                  disposition: state,
                },
              );
            }
            refused.push([receipt, reason] as const);
          }
          // Intake history, receipts and their saved markers never change.
          const after = history();
          assert.deepStrictEqual(
            after[1]?.filter((row) => before[1]?.some((old) => old.receipt_id === row.receipt_id)),
            before[1],
          );
          assert.deepStrictEqual(
            readRows(dbPath, "SELECT DISTINCT delivery_state FROM factory_intake_envelope"),
            [{ delivery_state: "saved" }],
          );
          return { first, second, open, stamped, g2, e1: e1.owner, e2: e2.owner, refused };
        }),
      );

      // Closed after a claim, an acknowledgement and refusals: a reopen reads the same rows.
      const rows = deliveries();
      const sequence = history()[0];
      const { first, second, open, stamped, e1, e2 } = kept;
      assert.deepStrictEqual(
        readRows(
          dbPath,
          "SELECT receipt_id, state, claim_owner_ordinal, outcome_owner_ordinal FROM factory_intake_delivery WHERE outcome_json IS NULL OR state = 'acknowledged' ORDER BY claim_owner_ordinal, outcome_owner_ordinal",
        ).map((row) => [row.state, row.claim_owner_ordinal, row.outcome_owner_ordinal]),
        [
          ["acknowledged", 1, 1],
          ["acknowledged", 1, 2],
          ["claimed", 2, null],
          ["claimed", 2, null],
          ["claimed", 2, null],
        ],
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          assert.deepStrictEqual(
            yield* store.lookup(main("first", { attachments: [attachment] })),
            {
              outcome: "found",
              disposition: disposition(first, "acknowledged"),
            },
          );
          assert.deepStrictEqual(yield* store.lookup(main("open")), {
            outcome: "found",
            disposition: disposition(open, "saved"),
          });
          for (const [receipt, reason] of kept.refused) {
            assert.deepStrictEqual(yield* store.lookup(main(receipt.requestId)), {
              outcome: "found",
              disposition: disposition(receipt, "refused", reason),
            });
          }
          // Lookup discloses nothing for another body or an unknown key.
          assert.deepStrictEqual(yield* store.lookup(main("first")), { outcome: "conflict" });
          assert.deepStrictEqual(yield* store.lookup(main("unknown")), { outcome: "absent" });
          assert.deepStrictEqual(
            yield* store.settle(second, e2, delivered(second, accepted(second))),
            {
              outcome: "replayed",
              disposition: disposition(second, "acknowledged"),
            },
          );
          assert.deepStrictEqual(yield* store.claim(open, e2, everyReceipt), {
            outcome: "claimed",
            disposition: disposition(open, "claimed"),
            claimOwner: e2,
          });
          assert.deepStrictEqual(yield* store.claim(first, e2, everyReceipt), {
            outcome: "replayed",
            disposition: disposition(first, "acknowledged"),
            claimOwner: e1,
          });
          // Attachment references stay saved after acknowledgement.
          assert.deepStrictEqual(yield* store.stagedReferences(), new Set([attachment.stagedId]));
        }),
      );
      assert.deepStrictEqual(history()[0], sequence);
      assert.deepStrictEqual(
        deliveries().filter((row) => row.receipt_id !== open.receiptId),
        rows,
      );
      // A claim made after the reopen settles from the reply it waited for.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          assert.strictEqual(
            (yield* store.settle(open, e2, delivered(open, accepted(open)))).outcome,
            "settled",
          );
        }),
      );
      assert.deepStrictEqual(
        readRows(
          dbPath,
          `SELECT state, claim_owner_ordinal, outcome_owner_ordinal FROM factory_intake_delivery WHERE receipt_id = '${open.receiptId}'`,
        ),
        [{ state: "acknowledged", claim_owner_ordinal: 2, outcome_owner_ordinal: 2 }],
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          for (const [reservationId, valid] of [
            ["s:1_-.x", true],
            ["a".repeat(128), true],
            [".bad", false],
            ["with spaces", false],
            ["x".repeat(129), false],
          ] as const) {
            const side = main(reservationId, {
              actor: schedule,
              targetReservation: "side:" + reservationId,
            });
            const receipt = saved(yield* store.accept(side));
            yield* store.claim(receipt, e2, everyReceipt);
            const settle = store.settle(
              receipt,
              e2,
              delivered(receipt, accepted(receipt, { role: "side", reservationId })),
            );
            if (valid) {
              assert.strictEqual((yield* settle).outcome, "settled");
              assert.deepStrictEqual(yield* store.lookup(side), {
                outcome: "found",
                disposition: disposition(receipt, "acknowledged"),
              });
            } else {
              assert.isTrue(yield* Effect.isFailure(settle));
              assert.deepStrictEqual(yield* store.lookup(side), {
                outcome: "found",
                disposition: disposition(receipt, "claimed"),
              });
            }
          }
        }),
      );
      // After several takeovers each claim still names the owner whose adoption froze it.
      const takeover = NodePath.join(factoryDir, "takeover.sqlite");
      NodeFS.copyFileSync(dbPath, takeover);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* FactoryIntakeStore.open(takeover);
          const b = yield* FactoryIntakeStore.open(takeover);
          const e3 = yield* a.adoptOwner("instance-1", { epoch: "epoch-3", expectedOrdinal: 2 });
          if (e3.outcome !== "adopted") return assert.fail(`unexpected ${e3.outcome}`);
          // This fixture acknowledges every delivery with the one native submission (7, 11), which
          // no catalog can report, so no real comparison makes e3 ready.
          const compared = yield* b.recordDeliveryReadiness({
            instanceId: i,
            storageId: "storage-1",
            owner: e3.owner,
            limits: everyReceipt,
            facts: [],
          });
          assert.strictEqual(compared.outcome, "contradicted");
          legacyReady(takeover, e3.owner);
          const other = yield* b.adoptOwner("instance-2", { epoch: "other-1", expectedOrdinal: 0 });
          if (other.outcome !== "adopted") return assert.fail(`unexpected ${other.outcome}`);
          yield* ready(b, other.owner);
          const independent = saved(
            yield* b.accept(main("independent", { instanceId: "instance-2" })),
          );
          yield* a.claim(independent, other.owner, everyReceipt);
          yield* a.stop(i, "stop-4", person);
          yield* b.resolveStop(i, absent(e3.owner, "stop-4", 4), []);
          yield* a.resume({
            instanceId: i,
            stopId: "stop-4",
            generation: 4,
            releaseId: "release-4",
            authority: human,
          });
          const unchanged = [...history(takeover), deliveries(takeover)];
          assert.deepStrictEqual(yield* b.claim(independent, other.owner, everyReceipt), {
            outcome: "replayed",
            disposition: disposition(independent, "claimed"),
            claimOwner: other.owner,
          });
          for (const [receipt, reason] of kept.refused) {
            assert.deepStrictEqual(yield* a.claim(receipt, e3.owner, everyReceipt), {
              outcome: "replayed",
              disposition: disposition(receipt, "refused", reason),
              claimOwner: e2,
            });
          }
          for (const [receipt, state, claimOwner] of [
            [first, "acknowledged", e1],
            [second, "acknowledged", e1],
            [open, "acknowledged", e2],
            [stamped, "claimed", e2],
            [kept.g2, "claimed", e2],
          ] as const) {
            for (const store of [a, b]) {
              assert.deepStrictEqual(yield* store.claim(receipt, e3.owner, everyReceipt), {
                outcome: "replayed",
                disposition: disposition(receipt, state),
                claimOwner,
              });
            }
          }
          assert.deepStrictEqual(yield* a.claim(first, e2, everyReceipt), stale);
          assert.deepStrictEqual(yield* b.lookup(main("open")), {
            outcome: "found",
            disposition: disposition(open, "acknowledged"),
          });
          assert.deepStrictEqual(
            yield* b.settle(second, e3.owner, delivered(second, accepted(second))),
            { outcome: "replayed", disposition: disposition(second, "acknowledged") },
          );
          assert.deepStrictEqual([...history(takeover), deliveries(takeover)], unchanged);
          const later = saved(yield* a.accept(main("later")));
          const fresh = {
            outcome: "claimed",
            disposition: disposition(later, "claimed"),
            claimOwner: e3.owner,
          } as const;
          assert.deepStrictEqual(yield* b.claim(later, e3.owner, everyReceipt), fresh);
          assert.deepStrictEqual(yield* a.claim(later, e3.owner, everyReceipt), {
            ...fresh,
            outcome: "replayed",
          });
        }),
      );

      // Damaged delivery rows are never authority; each refuses without a write.
      const damage: ReadonlyArray<string> = [
        `UPDATE factory_intake_delivery SET state = 'claimed' WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET state = 'refused' WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET state = 'sent' WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_json = '{}' WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_json = replace(outcome_json, ',', ', ') WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_json = json_set(outcome_json, '$.delivery.receiptId', '${first.receiptId}') WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_json = json_set(outcome_json, '$.delivery.nativeRequestId', 't3f:other') WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_json = json_set(outcome_json, '$.delivery.nativeSubmissionId', 0) WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_json = NULL WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_owner_ordinal = NULL WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET claim_owner_ordinal = 0 WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET claim_owner_ordinal = 2 WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_owner_ordinal = 3 WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET claim_owner_ordinal = 3, outcome_owner_ordinal = 3 WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET state = 'claimed', outcome_owner_ordinal = NULL WHERE receipt_id = '${second.receiptId}'`,
        `UPDATE factory_intake_delivery SET outcome_json = (SELECT outcome_json FROM factory_intake_delivery WHERE receipt_id = '${first.receiptId}') WHERE receipt_id = '${second.receiptId}'`,
        "DELETE FROM factory_intake_readiness WHERE owner_ordinal = 1; DELETE FROM factory_intake_owner WHERE ordinal = 1",
        "UPDATE factory_intake_owner SET sequence = 9000 WHERE ordinal = 1",
        `UPDATE factory_intake_receipt SET held_by_generation = 4 WHERE receipt_id = '${second.receiptId}'`,
      ];
      // A saved envelope that no longer proves its fingerprint, under a settled and a claimed row.
      const reworded = (receipt: FactoryIntakeStore.FactoryIntakeReceipt) =>
        [
          `UPDATE factory_intake_receipt SET envelope_json = json_set(envelope_json, '$.revisionId', 'revision-2') WHERE receipt_id = '${receipt.receiptId}'`,
          receipt,
        ] as const;
      const cases = [
        ...damage.map((sql) => [sql, second] as const),
        reworded(second),
        reworded(stamped),
        ...["sequence = 0", "sequence = 9000", "held_by_generation = 0"].map(
          (change) =>
            [
              `UPDATE factory_intake_receipt SET ${change} WHERE receipt_id = '${stamped.receiptId}'`,
              stamped,
            ] as const,
        ),
        [
          `INSERT INTO factory_intake_owner VALUES ('instance-1', 0, 'ghost', 1);
          UPDATE factory_intake_delivery SET claim_owner_ordinal = 0 WHERE receipt_id = '${stamped.receiptId}'`,
          stamped,
        ] as const,
      ];
      for (const [index, [sql, receipt]] of cases.entries()) {
        const path = NodePath.join(factoryDir, `delivery-${index}.sqlite`);
        NodeFS.copyFileSync(dbPath, path);
        const writer = new NodeSqlite.DatabaseSync(path);
        writer.exec(`PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; ${sql}`);
        writer.close();
        const beforeRows = [...history(path), deliveries(path)];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* FactoryIntakeStore.open(path);
            const operations: ReadonlyArray<Operation> = [
              store.lookup(main(receipt.requestId)),
              store.claim(receipt, e2, everyReceipt),
              store.settle(receipt, e2, delivered(receipt, accepted(receipt))),
            ];
            for (const operation of operations) {
              assert.strictEqual(yield* reasonOf(operation), "unclassified", sql);
            }
          }),
        );
        assert.deepStrictEqual([...history(path), deliveries(path)], beforeRows, sql);
      }
      // A damaged historical owner fails every claim that could send, since each one proves the
      // whole instance: the claim it names and the replay of another unsettled claim. Settled and
      // redacted reads still answer.
      for (const [index, sql] of [
        "UPDATE factory_intake_owner SET epoch = ' ' WHERE ordinal = 1",
        "UPDATE factory_intake_owner SET sequence = 0 WHERE ordinal = 1",
      ].entries()) {
        const path = NodePath.join(factoryDir, `claim-owner-${index}.sqlite`);
        NodeFS.copyFileSync(dbPath, path);
        const writer = new NodeSqlite.DatabaseSync(path);
        writer.exec(`PRAGMA ignore_check_constraints = ON; ${sql}`);
        writer.close();
        const beforeRows = [...history(path), deliveries(path)];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* FactoryIntakeStore.open(path);
            assert.strictEqual(
              yield* reasonOf(store.claim(second, e2, everyReceipt)),
              "unclassified",
              sql,
            );
            assert.deepStrictEqual(yield* store.lookup(main("second")), {
              outcome: "found",
              disposition: disposition(second, "acknowledged"),
            });
            assert.deepStrictEqual(
              yield* store.settle(second, e2, delivered(second, accepted(second))),
              { outcome: "replayed", disposition: disposition(second, "acknowledged") },
            );
            assert.strictEqual(
              yield* reasonOf(store.claim(stamped, e2, everyReceipt)),
              "unclassified",
              sql,
            );
          }),
        );
        assert.deepStrictEqual([...history(path), deliveries(path)], beforeRows, sql);
      }
      // With no resolution to order the owners, the claim alone proves its owner's position.
      const unresolved = NodePath.join(factoryDir, "unresolved.sqlite");
      const early = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(unresolved);
          const o1 = yield* store.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (o1.outcome !== "adopted") return assert.fail(`unexpected ${o1.outcome}`);
          yield* ready(store, o1.owner);
          const receipt = saved(yield* store.accept(main("early")));
          yield* store.claim(receipt, o1.owner, everyReceipt);
          const o2 = yield* store.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 });
          if (o2.outcome !== "adopted") return assert.fail(`unexpected ${o2.outcome}`);
          yield* ready(store, o2.owner);
          assert.deepStrictEqual(yield* store.claim(receipt, o2.owner, everyReceipt), {
            outcome: "replayed",
            disposition: disposition(receipt, "claimed"),
            claimOwner: o1.owner,
          });
          const late = saved(yield* store.accept(main("late")));
          yield* store.claim(late, o2.owner, everyReceipt);
          const o3 = yield* store.adoptOwner(i, { epoch: "epoch-3", expectedOrdinal: 2 });
          if (o3.outcome !== "adopted") return assert.fail(`unexpected ${o3.outcome}`);
          // Ready, so each claim below reaches the proof of the damaged history.
          yield* ready(store, o3.owner);
          return { receipt, late, owner: o3.owner };
        }),
      );
      const wrongOwner = (receipt: FactoryIntakeStore.FactoryIntakeReceipt) =>
        `UPDATE factory_intake_delivery SET claim_owner_ordinal = 1 WHERE receipt_id = '${receipt.receiptId}'`;
      const unheld = (sql: string, receipt = early.receipt) =>
        [unresolved, sql, receipt, early.owner] as const;
      const damagedOwners = [
        unheld("UPDATE factory_intake_owner SET sequence = 9000 WHERE ordinal = 1"),
        unheld("UPDATE factory_intake_owner SET sequence = 2 WHERE ordinal = 1"),
        unheld("UPDATE factory_intake_owner SET sequence = 4 WHERE ordinal = 1"),
        unheld("UPDATE factory_intake_owner SET sequence = 2 WHERE ordinal = 2"),
        unheld(
          "DELETE FROM factory_intake_readiness WHERE owner_ordinal = 2; DELETE FROM factory_intake_owner WHERE ordinal = 2",
        ),
        unheld("UPDATE factory_intake_owner SET sequence = 4 WHERE ordinal = 1", early.late),
        unheld(
          "DELETE FROM factory_intake_readiness WHERE owner_ordinal = 1; DELETE FROM factory_intake_owner WHERE ordinal = 1",
          early.late,
        ),
        unheld(wrongOwner(early.late), early.late),
        [
          dbPath,
          "UPDATE factory_intake_release SET release_key = 'wrong' WHERE generation = 1",
          stamped,
          e2,
        ],
        [dbPath, wrongOwner(stamped), stamped, e2],
        [
          dbPath,
          "UPDATE factory_intake_receipt SET held_by_generation = 1 WHERE request_id = 'g2'",
          { ...kept.g2, heldByGeneration: 1 },
          e2,
        ],
      ] as const;
      for (const [index, [source, sql, receipt, owner]] of damagedOwners.entries()) {
        const path = NodePath.join(factoryDir, `claim-tenure-${index}.sqlite`);
        NodeFS.copyFileSync(source, path);
        const writer = new NodeSqlite.DatabaseSync(path);
        writer.exec(sql);
        writer.close();
        const unchanged = [...history(path), deliveries(path)];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* FactoryIntakeStore.open(path);
            assert.strictEqual(
              yield* reasonOf(store.claim(receipt, owner, everyReceipt)),
              "unclassified",
              sql,
            );
            assert.deepStrictEqual(yield* store.lookup(receipt), {
              outcome: "found",
              disposition: disposition(receipt, "claimed"),
            });
          }),
        );
        assert.deepStrictEqual([...history(path), deliveries(path)], unchanged, sql);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reports the earliest unresolved receipt of each target from one bounded read-only snapshot",
  () =>
    Effect.gen(function* () {
      const { dbPath, factoryDir, attachment } = yield* fixture;
      const i = "instance-1";
      type Owner = FactoryIntakeStore.FactoryOwnerProof;
      type Head = FactoryIntakeStore.FactoryDeliveryHead;
      const claimed = (store: Store, receipt: Receipt, owner: Owner) =>
        Effect.map(store.claim(receipt, owner, everyReceipt), ({ outcome }) =>
          assert.strictEqual(outcome, "claimed", receipt.requestId),
        );
      const settle = (store: Store, receipt: Receipt, owner: Owner, result: unknown) =>
        Effect.map(store.settle(receipt, owner, delivered(receipt, result)), ({ outcome }) =>
          assert.strictEqual(outcome, "settled", receipt.requestId),
        );
      const finish = (store: Store, receipt: Receipt, owner: Owner, result: unknown) =>
        Effect.andThen(claimed(store, receipt, owner), settle(store, receipt, owner, result));
      const head = (
        receipt: Receipt,
        state: Head["state"],
        refusal: FactoryIntakeStore.FactoryDeliveryRefusal | null = null,
      ): Head => ({ receiptId: receipt.receiptId, sequence: receipt.sequence, state, refusal });
      const observed = (heads: ReadonlyArray<Head>) => ({
        outcome: "observed" as const,
        heads: [...heads].toSorted((x, y) => x.sequence - y.sequence),
      });
      const all = everyReceipt;
      const stale = { outcome: "stale", reason: "owner" } as const;

      // Each row: target, envelope change, settled reply, and whether later work may pass it.
      const refusals = [
        ["main", {}, { outcome: "refused", reason: "invalid-receipt" }, true],
        ["main", {}, { outcome: "refused", reason: "wrong-instance" }, true],
        ["conversation:main", {}, { outcome: "refused", reason: "invalid-target" }, true],
        ["side:unopened", {}, { outcome: "refused", reason: "invalid-target" }, true],
        [
          "main",
          { delivery: "steer" },
          { outcome: "refused", reason: "unsupported", deliveryId: "d-steer" },
          true,
        ],
        [
          "main",
          { attachments: [attachment] },
          { outcome: "refused", reason: "unsupported", deliveryId: "d-files" },
          true,
        ],
        ["main", {}, { outcome: "refused", reason: "invalid-target" }, false],
        ["main", {}, { outcome: "refused", reason: "wrong-target" }, false],
        ["main", {}, { outcome: "refused", reason: "wrong-target", deliveryId: "d-w" }, false],
        ["main", {}, { outcome: "refused", reason: "ambiguous" }, false],
        ["main", {}, { outcome: "refused", reason: "ambiguous", deliveryId: "d-a" }, false],
        ["main", {}, { outcome: "conflict", deliveryId: "d-c" }, false],
        ["main", {}, { outcome: "refused", reason: "unsupported", deliveryId: "d-u" }, false],
        ["main", { delivery: "steer" }, { outcome: "refused", reason: "unsupported" }, false],
        ["main", {}, { outcome: "refused", reason: "invalid-receipt", deliveryId: "d-r" }, false],
        ["main", {}, { outcome: "refused", reason: "wrong-instance", deliveryId: "d-i" }, false],
        [
          "side:open",
          {},
          { outcome: "refused", reason: "invalid-target", deliveryId: "d-t" },
          false,
        ],
      ] as const;

      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* FactoryIntakeStore.open(dbPath);
          const b = yield* FactoryIntakeStore.open(dbPath);
          const observer = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { readOnly: true })),
            (db) => Effect.sync(() => db.close()),
          );
          const version = () => observer.prepare("PRAGMA data_version").get()?.data_version;
          // Both handles read the same answer and neither commits, claims or settles anything.
          const readBoth = (owner: Owner, limits: typeof all, instanceId = i) =>
            Effect.gen(function* () {
              const [rows, seen] = [everything(dbPath), version()];
              const left = yield* a.deliveryHeads(instanceId, owner, limits);
              const right = yield* b.deliveryHeads(instanceId, owner, limits);
              assert.deepStrictEqual(right, left);
              assert.deepStrictEqual([everything(dbPath), version()], [rows, seen]);
              return left;
            });

          const m1 = yield* save(a, "m1");
          const { storeIncarnation } = yield* a.inspect(i);
          const unowned = { storeIncarnation, instanceId: i, epoch: "epoch-1", ordinal: 1 };
          assert.deepStrictEqual(yield* readBoth(unowned, all), stale);
          const e1 = yield* a.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
          const owner = e1.owner;
          yield* ready(b, owner);

          // A new revision, source or author does not make a new conversation; side:main does.
          const m2 = yield* save(b, "m2", { revisionId: "revision-2", actor: schedule });
          const m3 = yield* save(a, "m3", { body: `\u0000${"🙂".repeat(4096)}š` });
          const sideMain = yield* save(b, "side-main", { targetReservation: "side:main" });
          const f2 = yield* save(a, "f2", { factoryId: "factory-2" });
          const f2Next = yield* save(b, "f2-next", { factoryId: "factory-2" });
          const steer = yield* save(a, "steer", { targetReservation: "side:s", delivery: "steer" });
          const files = yield* save(a, "files", {
            targetReservation: "side:f",
            attachments: [attachment],
          });
          const filesNext = yield* save(b, "files-next", { targetReservation: "side:f" });
          yield* save(b, "elsewhere", { instanceId: "instance-2", body: "x".repeat(65536) });
          yield* claimed(b, f2, owner);
          yield* finish(a, m1, owner, acceptedOf(m1, "d-m1"));

          // A later claim or outcome behind an unresolved receipt, whatever its revision. The claim
          // refuses to write one, so these are rows a pre-order claim left in an older file.
          const order = (name: string) => ({ factoryId: `factory-${name}` });
          const oA = yield* save(a, "oA", order("claim"));
          const oB = yield* save(b, "oB", { ...order("claim"), revisionId: "revision-2" });
          legacyClaim(dbPath, oB, owner.ordinal);
          const pA = yield* save(a, "pA", order("ack"));
          const pB = yield* save(b, "pB", order("ack"));
          legacyClaim(dbPath, pB, owner.ordinal);
          yield* settle(b, pB, owner, acceptedOf(pB, "d-pB"));
          const qA = yield* save(a, "qA", order("both"));
          const qB = yield* save(b, "qB", order("both"));
          yield* claimed(a, qA, owner);
          assert.deepStrictEqual(yield* b.claim(qB, owner, everyReceipt), { outcome: "blocked" });
          legacyClaim(dbPath, qB, owner.ordinal);
          const rA = yield* save(a, "rA", order("refused"));
          const rB = yield* save(b, "rB", order("refused"));
          legacyClaim(dbPath, rB, owner.ordinal);
          yield* settle(a, rB, owner, { outcome: "refused", reason: "invalid-receipt" });

          const table: Array<Head> = [];
          const routes: Array<readonly [Receipt, Receipt, Head["refusal"], boolean]> = [];
          for (const [n, [target, extra, result, passes]] of refusals.entries()) {
            const route = { factoryId: `factory-refusal-${n}`, targetReservation: target };
            const refused = yield* save(a, `refused-${n}`, { ...route, ...extra });
            const next = yield* save(b, `next-${n}`, route);
            yield* finish(n % 2 ? a : b, refused, owner, result);
            const reason = result.outcome === "conflict" ? "conflict" : result.reason;
            table.push(passes ? head(next, "candidate") : head(refused, "refused", reason));
            routes.push([refused, next, reason, passes]);
          }

          const heads = [
            head(m2, "candidate"),
            head(sideMain, "candidate"),
            head(f2, "claimed"),
            head(steer, "unsupported"),
            head(files, "unsupported"),
            head(oA, "out-of-order"),
            head(pA, "out-of-order"),
            head(qA, "out-of-order"),
            head(rA, "out-of-order"),
            ...table,
          ];
          const exact = charged(dbPath, i);
          const result = yield* readBoth(owner, exact);
          assert.deepStrictEqual(result, observed(heads));
          assert.deepStrictEqual(yield* readBoth(owner, all), observed(heads));

          // The claim shares that classification. It admits only a `candidate` or `unsupported`
          // head and reads back a settled row or the unsettled claim at the head. Every other
          // receipt is blocked from either handle, one short of the exact budget is exhausted
          // unless the row is settled, and none of it writes.
          const blocked = { outcome: "blocked" } as const;
          const exhausted = { outcome: "exhausted" } as const;
          const answer = (
            outcome: "claimed" | "replayed",
            receipt: Receipt,
            state: FactoryIntakeStore.FactoryDeliveryDisposition["state"],
            refusal: Head["refusal"] = null,
          ) => ({
            outcome,
            disposition: {
              receiptId: receipt.receiptId,
              sequence: receipt.sequence,
              state,
              refusal,
            },
            claimOwner: owner,
          });
          const answers: Array<readonly [Receipt, unknown, boolean]> = [
            [m1, answer("replayed", m1, "acknowledged"), true],
            [m3, blocked, false],
            [f2, answer("replayed", f2, "claimed"), false],
            [f2Next, blocked, false],
            [filesNext, blocked, false],
            [oA, blocked, false],
            [oB, blocked, false],
            [pA, blocked, false],
            [pB, answer("replayed", pB, "acknowledged"), true],
            [qA, blocked, false],
            [qB, blocked, false],
            [rA, blocked, false],
            [rB, answer("replayed", rB, "refused", "invalid-receipt"), true],
            ...routes.flatMap(([refused, next, reason, passes]) => [
              [refused, answer("replayed", refused, "refused", reason), true] as const,
              ...(passes ? [] : [[next, blocked, false] as const]),
            ]),
          ];
          const short = [
            { ...exact, maxBytes: exact.maxBytes - 1 },
            { ...exact, maxReceipts: exact.maxReceipts - 1 },
          ];
          const quiet = [everything(dbPath), version()];
          for (const [receipt, expected, isSettled] of answers)
            for (const store of [a, b]) {
              assert.deepStrictEqual(
                yield* store.claim(receipt, owner, exact),
                expected,
                receipt.requestId,
              );
              for (const limits of short)
                assert.deepStrictEqual(
                  yield* store.claim(receipt, owner, limits),
                  isSettled ? expected : exhausted,
                  receipt.requestId,
                );
            }
          assert.deepStrictEqual([everything(dbPath), version()], quiet);
          // Each head the selector reports as claimable claims once on a copy, within the budget.
          const claimable = [
            m2,
            sideMain,
            steer,
            files,
            ...routes.flatMap(([, next, , passes]) => (passes ? [next] : [])),
          ];
          const copy = NodePath.join(factoryDir, "claimable.sqlite");
          observer.exec(`VACUUM INTO '${copy}'`);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const c = yield* FactoryIntakeStore.open(copy);
              const d = yield* FactoryIntakeStore.open(copy);
              for (const receipt of claimable) {
                for (const limits of short)
                  assert.deepStrictEqual(yield* c.claim(receipt, owner, limits), exhausted);
                const fresh = answer("claimed", receipt, "claimed");
                assert.deepStrictEqual(yield* c.claim(receipt, owner, exact), fresh);
                assert.deepStrictEqual(yield* d.claim(receipt, owner, exact), {
                  ...fresh,
                  outcome: "replayed",
                });
                for (const limits of short)
                  assert.deepStrictEqual(yield* d.claim(receipt, owner, limits), exhausted);
              }
            }),
          );
          // Only IDs, positions and states leave the store: no body, target, claim or native ID.
          if (result.outcome !== "observed") return assert.fail(result.outcome);
          assert.deepStrictEqual(Object.keys(result), ["outcome", "heads"]);
          for (const entry of result.heads)
            assert.deepStrictEqual(Object.keys(entry), [
              "receiptId",
              "sequence",
              "state",
              "refusal",
            ]);

          // The budget is exact in rows and UTF-8 bytes, and either overrun answers nothing else.
          for (const limits of [
            { ...exact, maxBytes: exact.maxBytes - 1 },
            { ...exact, maxReceipts: exact.maxReceipts - 1 },
            { maxReceipts: 0, maxBytes: 0 },
          ])
            assert.deepStrictEqual(yield* readBoth(owner, limits), exhausted);

          // Any other owner, instance or incarnation learns nothing, not even the hold.
          for (const other of [
            { ...owner, storeIncarnation: "other-store" },
            { ...owner, instanceId: "instance-2" },
            { ...owner, epoch: "epoch-0" },
            { ...owner, ordinal: 2 },
          ])
            assert.deepStrictEqual(yield* readBoth(other, all), stale);
          assert.deepStrictEqual(yield* readBoth(owner, all, "instance-2"), stale);
          const invalid: Array<readonly [string, unknown, unknown]> = [
            ["", owner, all],
            [" ", owner, all],
            ["\ud800", owner, all],
            [i, { ...owner, ordinal: 0 }, all],
            [i, { ...owner, epoch: " " }, all],
            [i, { ...owner, instanceId: "\t" }, all],
            ...[-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "1", undefined].flatMap(
              (bad) =>
                [
                  [i, owner, { ...all, maxReceipts: bad }],
                  [i, owner, { ...all, maxBytes: bad }],
                ] as const,
            ),
          ];
          for (const [instanceId, proof, limits] of invalid)
            assert.isTrue(
              yield* Effect.isFailure(a.deliveryHeads(instanceId, proof as Owner, limits as never)),
            );

          // An instance with nothing unresolved is clear, which is not an exhausted budget.
          const x = "instance-3";
          const ex = yield* b.adoptOwner(x, { epoch: "epoch-x", expectedOrdinal: 0 });
          if (ex.outcome !== "adopted") return assert.fail(`unexpected ${ex.outcome}`);
          yield* ready(a, ex.owner);
          const none = { maxReceipts: 0, maxBytes: 0 };
          assert.deepStrictEqual(yield* readBoth(ex.owner, none, x), { outcome: "clear" });
          const only = yield* save(a, "only", { instanceId: x });
          assert.deepStrictEqual(yield* readBoth(ex.owner, none, x), exhausted);
          yield* finish(a, only, ex.owner, acceptedOf(only, "d-only"));
          assert.deepStrictEqual(yield* readBoth(ex.owner, charged(dbPath, x), x), {
            outcome: "clear",
          });

          // Any unreleased Stop holds the instance, even once resolved; Resume reads it again.
          yield* b.stop(i, "stop-1", person);
          const held = { outcome: "held", holdGeneration: 1 } as const;
          assert.deepStrictEqual(yield* readBoth(owner, all), held);
          assert.deepStrictEqual(yield* readBoth({ ...owner, epoch: "epoch-0" }, all), stale);
          // The hold claims nothing new, reads back only the claim at a head, and writes nothing.
          const heldRows = [everything(dbPath), version()];
          for (const [receipt, expected] of [
            [f2, answer("replayed", f2, "claimed")],
            [m1, answer("replayed", m1, "acknowledged")],
            [m2, held],
            [oA, held],
            [qA, blocked],
            [qB, blocked],
          ] as const)
            for (const store of [a, b])
              assert.deepStrictEqual(yield* store.claim(receipt, owner, all), expected);
          assert.deepStrictEqual([everything(dbPath), version()], heldRows);
          const stamped = yield* save(a, "stamped", order("held"));
          assert.strictEqual(stamped.heldByGeneration, 1);
          yield* a.resolveStop(i, settled(owner, "stop-1", 1), []);
          assert.deepStrictEqual(yield* readBoth(owner, all), held);
          const release = yield* b.resume({
            instanceId: i,
            stopId: "stop-1",
            generation: 1,
            releaseId: "release-1",
            authority: human,
          });
          assert.strictEqual(release.outcome, "released");
          const released = [...heads, head(stamped, "candidate")];
          assert.deepStrictEqual(yield* readBoth(owner, all), observed(released));

          // A successor sees the earlier claim as inherited and its own claim as current.
          const e2 = yield* b.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 });
          if (e2.outcome !== "adopted") return assert.fail(`unexpected ${e2.outcome}`);
          assert.deepStrictEqual(yield* readBoth(owner, all), stale);
          // Pre-order rows and one native submission (7, 11) for every acknowledgement: no catalog
          // can report this history, so no real comparison makes the successor ready.
          const compared = yield* a.recordDeliveryReadiness({
            instanceId: i,
            storageId: "storage-1",
            owner: e2.owner,
            limits: all,
            facts: [],
          });
          assert.strictEqual(compared.outcome, "contradicted");
          legacyReady(dbPath, e2.owner);
          yield* claimed(a, m2, e2.owner);
          const successor = released.map((entry) =>
            entry.receiptId === f2.receiptId
              ? head(f2, "inherited")
              : entry.receiptId === m2.receiptId
                ? head(m2, "claimed")
                : entry,
          );
          assert.deepStrictEqual(yield* readBoth(e2.owner, all), observed(successor));
          return { owner: e2.owner, successor, m1, m2, m3, f2, sideMain };
        }),
      );

      // A reopened handle reads the same snapshot.
      const reopened = yield* Effect.scoped(
        Effect.flatMap(FactoryIntakeStore.open(dbPath), (store) =>
          store.deliveryHeads(i, first.owner, all),
        ),
      );
      assert.deepStrictEqual(reopened, observed(first.successor));

      const renameReceipt = (request: string, id: string) => `BEGIN;
        PRAGMA defer_foreign_keys = ON;
        UPDATE factory_intake_envelope SET receipt_id = '${id}' WHERE receipt_id =
          (SELECT receipt_id FROM factory_intake_receipt WHERE request_id = '${request}');
        UPDATE factory_intake_receipt SET receipt_id = '${id}' WHERE request_id = '${request}';
        COMMIT;`;
      // Every receipt of the instance is proven, resolved or hidden, or nothing is answered.
      const damaged = [
        [
          `UPDATE factory_intake_receipt SET envelope_json = replace(envelope_json, '"main"', '"side:x"') WHERE request_id = 'm1'`,
          false,
        ],
        [`UPDATE factory_intake_receipt SET body = 'changed' WHERE request_id = 'm3'`, false],
        [renameReceipt("m3", "   "), false],
        [renameReceipt("side-main", ""), false],
        [`UPDATE factory_intake_receipt SET sequence = 9000 WHERE request_id = 'm3'`, false],
        [
          `UPDATE factory_intake_delivery SET claim_owner_ordinal = 9 WHERE receipt_id = '${first.f2.receiptId}'`,
          false,
        ],
        [
          `UPDATE factory_intake_delivery SET outcome_json = replace(outcome_json, '${first.m1.receiptId}', '${first.m2.receiptId}') WHERE receipt_id = '${first.m1.receiptId}'`,
          false,
        ],
        [`UPDATE factory_intake_receipt SET body = 'changed' WHERE request_id = 'elsewhere'`, true],
      ] as const;
      for (const [index, [sql, unrelated]] of damaged.entries()) {
        const path = NodePath.join(factoryDir, `heads-damaged-${index}.sqlite`);
        NodeFS.copyFileSync(dbPath, path);
        const writer = new NodeSqlite.DatabaseSync(path);
        writer.exec(sql);
        assert.strictEqual(writer.prepare("SELECT changes() AS n").get()?.n, 1, sql);
        writer.close();
        const before = readRows(path, "SELECT * FROM factory_intake_delivery ORDER BY receipt_id");
        // The claim reads the same snapshot, so damage on any target fails a fresh claim and a
        // replay of the claimed head alike.
        const [answer, fresh, replay] = yield* Effect.scoped(
          Effect.flatMap(FactoryIntakeStore.open(path), (store) =>
            Effect.all([
              Effect.exit(store.deliveryHeads(i, first.owner, all)),
              Effect.exit(store.claim(first.sideMain, first.owner, all)),
              Effect.exit(store.claim(first.m2, first.owner, all)),
            ]),
          ),
        );
        const claimExit = (receipt: Receipt, outcome: "claimed" | "replayed") =>
          Exit.succeed<FactoryIntakeStore.FactoryClaimResult>({
            outcome,
            disposition: {
              receiptId: receipt.receiptId,
              sequence: receipt.sequence,
              state: "claimed",
              refusal: null,
            },
            claimOwner: first.owner,
          });
        if (unrelated) {
          assert.deepStrictEqual(answer, Exit.succeed(observed(first.successor)), sql);
          assert.deepStrictEqual(fresh, claimExit(first.sideMain, "claimed"), sql);
          assert.deepStrictEqual(replay, claimExit(first.m2, "replayed"), sql);
          continue;
        }
        const failed = [Exit.isFailure(answer), Exit.isFailure(fresh), Exit.isFailure(replay)];
        assert.deepStrictEqual(failed, [true, true, true], sql);
        assert.deepStrictEqual(
          readRows(path, "SELECT * FROM factory_intake_delivery ORDER BY receipt_id"),
          before,
          sql,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "compares every receipt with one native comparison's delivery facts in one read-only snapshot",
  () =>
    Effect.gen(function* () {
      const { dbPath, factoryDir, attachment } = yield* fixture;
      const i = "instance-1";
      const storageId = "storage-1";
      type Receipt = FactoryIntakeStore.FactoryIntakeReceipt;
      type Store = Effect.Success<ReturnType<typeof FactoryIntakeStore.open>>;
      type Owner = FactoryIntakeStore.FactoryOwnerProof;
      type Custody = FactoryIntakeStore.FactoryDeliveryCustody;
      type Refusal = FactoryIntakeStore.FactoryDeliveryRefusal;
      type Contradiction = FactoryIntakeStore.FactoryCustodyContradiction;
      type Limits = FactoryIntakeStore.FactoryReceiptLimits;
      const all = { maxReceipts: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER };

      const save = (
        store: Store,
        name: string,
        extra: Partial<FactoryIntakeStore.FactoryIntakeEnvelope> = {},
      ) =>
        Effect.map(
          store.accept(
            envelope({
              requestId: name,
              sourceNamespace: `client:${name}`,
              targetReservation: "main",
              ...extra,
            }),
          ),
          (result) => (result.outcome === "saved" ? result.receipt : assert.fail(result.outcome)),
        );
      const freeze = <A>(value: A): A => {
        if (typeof value === "object" && value !== null)
          for (const child of Object.values(value)) freeze(child);
        return Object.freeze(value);
      };
      const bySequence = <A extends { readonly sequence: number }>(list: ReadonlyArray<A>) =>
        list.toSorted((x, y) => x.sequence - y.sequence);
      // Each receipt's expected custody, decided here from the store's history and the facts.
      const CUSTODY = [
        "fresh",
        "unreserved",
        "uncertain",
        "recoverable",
        "pending-acknowledgement",
        "acknowledged",
        "refused",
        "refused-unsupported",
        "refused-uncertain",
        "refused-admitted",
        "cancelled",
      ] as const;
      type Expected = ReadonlyArray<readonly [Receipt, Custody, Refusal | null]>;
      const consistent = (states: Expected) => ({
        outcome: "consistent" as const,
        counts: Object.fromEntries(
          CUSTODY.map((custody) => [custody, states.filter(([, c]) => c === custody).length]),
        ) as Record<Custody, number>,
        items: bySequence(
          states
            .filter(([, custody]) => custody !== "fresh" && custody !== "acknowledged")
            .map(([receipt, custody, refusal]) => ({
              receiptId: receipt.receiptId,
              sequence: receipt.sequence,
              custody,
              refusal,
            })),
        ),
      });
      const contradicted = (contradictions: ReadonlyArray<Contradiction>) => ({
        outcome: "contradicted" as const,
        contradictions,
      });
      const against = (receipt: Receipt, reason: Contradiction["reason"]): Contradiction => ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        reason,
      });
      const unmatched = (sequence: number): Contradiction => ({
        receiptId: null,
        sequence,
        reason: "foreign-delivery",
      });
      const stale = { outcome: "stale", reason: "owner" } as const;
      const exhausted = { outcome: "exhausted" } as const;
      const blocked = { outcome: "blocked" } as const;

      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          const observer = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { readOnly: true })),
            (db) => Effect.sync(() => db.close()),
          );
          const version = () => observer.prepare("PRAGMA data_version").get()?.data_version;
          const everything = () =>
            readRows(
              dbPath,
              "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
            ).map(({ name }) => readRows(dbPath, `SELECT * FROM "${String(name)}" ORDER BY rowid`));
          // Nothing is written, not even by a failure, and the caller's facts stay as they were.
          const compare = (
            owner: Owner,
            facts: unknown,
            limits: Limits = all,
            instanceId = i,
            storage = storageId,
          ) =>
            Effect.gen(function* () {
              const [rows, seen, input] = [everything(), version(), JSON.stringify(facts)];
              const exit = yield* Effect.exit(
                store.deliveryCustody({ instanceId, storageId: storage, owner, limits, facts }),
              );
              assert.deepStrictEqual([everything(), version()], [rows, seen]);
              assert.strictEqual(JSON.stringify(facts), input);
              return exit;
            });
          const answer = (owner: Owner, facts: unknown, limits: Limits = all, instanceId = i) =>
            Effect.flatMap(compare(owner, facts, limits, instanceId), (exit) =>
              Exit.isSuccess(exit) ? Effect.succeed(exit.value) : assert.fail(String(exit.cause)),
            );

          const e1 = yield* store.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
          yield* ready(store, e1.owner);
          const fresh = yield* save(store, "fresh");
          const uncertain = yield* save(store, "uncertain");
          const recoverable = yield* save(store, "recoverable");
          // The same request ID under two source namespaces is two distinct source keys.
          const pending = yield* save(store, "pending", { requestId: "same" });
          const side = yield* save(store, "side", {
            targetReservation: "side:main",
            actor: schedule,
          });
          const unreserved = yield* save(store, "unreserved", { targetReservation: "side:main" });
          const acked = yield* save(store, "acked", { requestId: "same" });
          const refused = yield* save(store, "refused");
          const conflicted = yield* save(store, "conflicted");
          const ambiguous = yield* save(store, "ambiguous");
          const admitted = yield* save(store, "admitted");
          const steer = yield* save(store, "steer", { delivery: "steer" });
          const files = yield* save(store, "files", { attachments: [attachment] });
          const mislabeled = yield* save(store, "mislabeled");
          const elsewhere = yield* save(store, "elsewhere", { instanceId: "instance-2" });
          // Pre-order history: `fresh` stays saved ahead of every later `main` receipt, and
          // `unreserved` is claimed before its side's opener. The ordered claim refuses each, so
          // these are the rows the old claim wrote.
          const claims = [unreserved, uncertain, recoverable, pending, side, acked, refused];
          for (const receipt of [
            ...claims,
            conflicted,
            ambiguous,
            admitted,
            steer,
            files,
            mislabeled,
          ]) {
            assert.deepStrictEqual(yield* store.claim(receipt, e1.owner, all), blocked);
            legacyClaim(dbPath, receipt, e1.owner.ordinal);
          }

          const facts = {
            uncertain: factOf(uncertain, "d-uncertain", "reserved", false),
            recoverable: factOf(recoverable, "d-recoverable", "reserved", true),
            pending: factOf(pending, "d-pending", "accepted", true),
            side: factOf(side, "d-side", "accepted", true),
            acked: factOf(acked, "d-acked", "accepted", true),
            ambiguous: factOf(ambiguous, "d-ambiguous", "reserved", false),
            admitted: factOf(admitted, "d-admitted", "reserved", true),
            steer: factOf(steer, "d-steer", "reserved", false),
            files: factOf(files, "d-files", "reserved", false),
            mislabeled: factOf(mislabeled, "d-mislabeled", "reserved", false),
          };
          const settle = (receipt: Receipt, result: unknown) =>
            Effect.map(store.settle(receipt, e1.owner, delivered(receipt, result)), (settled) =>
              assert.strictEqual(settled.outcome, "settled", receipt.requestId),
            );
          const refusal = (reason: Refusal, deliveryId?: string) => ({
            outcome: "refused",
            reason,
            ...(deliveryId === undefined ? {} : { deliveryId }),
          });
          yield* settle(acked, acceptedFrom(facts.acked));
          yield* settle(refused, refusal("invalid-receipt"));
          yield* settle(conflicted, { outcome: "conflict", deliveryId: "d-other" });
          yield* settle(ambiguous, refusal("ambiguous", "d-ambiguous"));
          yield* settle(admitted, refusal("ambiguous", "d-admitted"));
          yield* settle(steer, refusal("unsupported", "d-steer"));
          yield* settle(files, refusal("unsupported", "d-files"));
          yield* settle(mislabeled, refusal("unsupported", "d-mislabeled"));

          // A receipt saved under a Stop keeps its hold stamp in the catalog's reservation digest.
          const stop = yield* store.stop(i, "stop-1", person);
          const stamped = yield* save(store, "stamped", { revisionId: "revision-2" });
          assert.strictEqual(stamped.heldByGeneration, 1);
          yield* store.resolveStop(i, absent(e1.owner, "stop-1", 1), []);
          const release = yield* store.resume({
            instanceId: i,
            stopId: "stop-1",
            generation: 1,
            releaseId: "release-1",
            authority: human,
          });
          assert.strictEqual(release.outcome, "released");
          // Still behind the saved `fresh`: also a row only the old claim wrote.
          assert.deepStrictEqual(yield* store.claim(stamped, e1.owner, all), blocked);
          legacyClaim(dbPath, stamped, e1.owner.ordinal);
          const held = factOf(stamped, "d-stamped", "reserved", false);

          // The fresh owner compares; the first owner's claims and outcomes are all inherited.
          const e2 = yield* store.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 });
          if (e2.outcome !== "adopted") return assert.fail(`unexpected ${e2.outcome}`);
          const owner = e2.owner;
          const base = freeze(bySequence([...Object.values(facts), held]));
          const states: Expected = [
            [fresh, "fresh", null],
            [unreserved, "unreserved", null],
            [uncertain, "uncertain", null],
            [recoverable, "recoverable", null],
            [pending, "pending-acknowledgement", null],
            [side, "pending-acknowledgement", null],
            [acked, "acknowledged", null],
            [refused, "refused", "invalid-receipt"],
            [conflicted, "refused", "conflict"],
            [ambiguous, "refused-uncertain", "ambiguous"],
            [admitted, "refused-admitted", "ambiguous"],
            [steer, "refused-unsupported", "unsupported"],
            [files, "refused-unsupported", "unsupported"],
            [mislabeled, "refused-uncertain", "unsupported"],
            [stamped, "uncertain", null],
          ];
          const expected = consistent(states);
          const as = (receipt: Receipt, custody: Custody) =>
            consistent(
              states.map((state): Expected[number] =>
                state[0] === receipt ? [receipt, custody, state[2]] : state,
              ),
            );
          const swap = (...added: ReadonlyArray<Fact>) =>
            bySequence([
              ...base.filter((fact) => !added.some((next) => next.receiptId === fact.receiptId)),
              ...added,
            ]);
          const without = (...gone: ReadonlyArray<Receipt>) =>
            base.filter((fact) => !gone.some((receipt) => receipt.receiptId === fact.receiptId));
          const lastSequence = Number(
            readRows(
              dbPath,
              `SELECT last_sequence FROM factory_intake_instance WHERE instance_id = '${i}'`,
            )[0]?.last_sequence,
          );
          const late = (change: Parameters<typeof factOf>[4] = {}) =>
            factOf(
              {
                ...fresh,
                receiptId: "receipt-late",
                requestId: "late",
                sourceNamespace: "client:late",
                sequence: lastSequence + 1,
              },
              "d-late",
              "reserved",
              false,
              change,
            );

          const result = yield* answer(owner, base);
          assert.deepStrictEqual(result, expected);
          // Only redacted IDs, positions, states and counts leave the store.
          if (result.outcome !== "consistent") return assert.fail(result.outcome);
          assert.deepStrictEqual(Object.keys(result), ["outcome", "counts", "items"]);
          for (const item of result.items)
            assert.deepStrictEqual(Object.keys(item), [
              "receiptId",
              "sequence",
              "custody",
              "refusal",
            ]);

          const join = factOf(unreserved, "d-join", "accepted", true, {
            delivery: { nativeSubmissionId: facts.pending.delivery.nativeSubmissionId },
          });
          const unbound = factOf(side, "d-side", "reserved", true);
          const cases: ReadonlyArray<readonly [string, ReadonlyArray<Fact>, unknown]> = [
            ["join after scheduled opener", swap(join), as(unreserved, "pending-acknowledgement")],
            ["reserved scheduled opener", swap(unbound), as(side, "recoverable")],
            [
              "one catalog conversation for two targets",
              swap(
                factOf(side, "d-side", "reserved", true, {
                  delivery: { conversationId: facts.pending.delivery.conversationId },
                }),
              ),
              contradicted([against(side, "inconsistent-catalog")]),
            ],
            [
              "join before opener bound",
              swap(unbound, join),
              contradicted([against(unreserved, "inconsistent-catalog")]),
            ],
            [
              "side without a scheduled opener",
              bySequence([...without(side), join]),
              contradicted([against(unreserved, "inconsistent-catalog")]),
            ],
            ...(
              [
                [side, { nativeConversationId: facts.pending.delivery.nativeConversationId }],
                [stamped, { conversationId: "another-main" }],
                [stamped, { projectId: "project 1" }],
                [stamped, { workspaceRef: "workspace-2" }],
                [stamped, { nativeConversationId: 9 }],
                [stamped, { nativeSubmissionId: facts.acked.delivery.nativeSubmissionId }],
              ] as const
            ).map(
              ([receipt, delivery]) =>
                [
                  `conflicting catalog binding ${JSON.stringify(delivery)}`,
                  swap(
                    factOf(receipt, receipt === side ? "d-side" : "d-stamped", "accepted", true, {
                      delivery,
                    }),
                  ),
                  contradicted([against(receipt, "inconsistent-catalog")]),
                ] as const,
            ),
            // What the native comparison can change without contradicting T3.
            [
              "uncertain admitted",
              swap(factOf(uncertain, "d-uncertain", "reserved", true)),
              as(uncertain, "recoverable"),
            ],
            [
              "native tail lost",
              swap(factOf(recoverable, "d-recoverable", "reserved", false)),
              as(recoverable, "uncertain"),
            ],
            ["accepted row lost", without(pending), as(pending, "unreserved")],
            ["side row lost", without(side), as(side, "unreserved")],
            [
              "ambiguous admitted",
              swap(factOf(ambiguous, "d-ambiguous", "reserved", true)),
              as(ambiguous, "refused-admitted"),
            ],
            [
              "old ambiguous, tail gone",
              swap(factOf(admitted, "d-admitted", "reserved", false)),
              as(admitted, "refused-uncertain"),
            ],
            [
              "unsupported label admitted",
              swap(factOf(mislabeled, "d-mislabeled", "reserved", true)),
              as(mislabeled, "refused-admitted"),
            ],
            // A saved receipt explains no delivery, whatever its state.
            [
              "lost claim, reserved",
              swap(factOf(fresh, "d-fresh", "reserved", false)),
              contradicted([against(fresh, "missing-claim")]),
            ],
            [
              "lost claim, admitted",
              swap(factOf(fresh, "d-fresh", "reserved", true)),
              contradicted([against(fresh, "missing-claim")]),
            ],
            [
              "lost claim, accepted",
              swap(factOf(fresh, "d-fresh", "accepted", true)),
              contradicted([against(fresh, "missing-claim")]),
            ],
            // An acknowledgement needs exactly its accepted delivery.
            [
              "acknowledged, no row",
              without(acked),
              contradicted([against(acked, "missing-delivery")]),
            ],
            [
              "acknowledged, reserved",
              swap(factOf(acked, "d-acked", "reserved", true)),
              contradicted([against(acked, "incomplete-acknowledgement")]),
            ],
            [
              "acknowledged, reserved lost",
              swap(factOf(acked, "d-acked", "reserved", false)),
              contradicted([against(acked, "incomplete-acknowledgement")]),
            ],
            ...(
              [
                { delivery: { projectId: "project 1" } },
                { delivery: { workspaceRef: "workspace-2" } },
                { delivery: { conversationId: "conversation-2" } },
                { delivery: { nativeConversationId: 8 } },
                { delivery: { nativeSubmissionId: 1 } },
                {
                  fact: { deliveryId: "d-acked-2" },
                  delivery: { nativeRequestId: FactoryControl.nativeRequestKeyOf("d-acked-2") },
                },
              ] as const
            ).map(
              (change) =>
                [
                  `acknowledged, changed ${JSON.stringify(change)}`,
                  swap(factOf(acked, "d-acked", "accepted", true, change)),
                  contradicted([against(acked, "delivery-mismatch")]),
                ] as const,
            ),
            // A refusal without its own delivery explains no row; one with it needs that row.
            [
              "row under a refusal",
              swap(factOf(refused, "d-refused", "reserved", false)),
              contradicted([against(refused, "refused-delivery")]),
            ],
            [
              "row under a conflict",
              swap(factOf(conflicted, "d-other", "reserved", false)),
              contradicted([against(conflicted, "refused-delivery")]),
            ],
            [
              "refusal, no row",
              without(ambiguous),
              contradicted([against(ambiguous, "missing-delivery")]),
            ],
            [
              "refusal, another row",
              swap(factOf(ambiguous, "d-ambiguous-2", "reserved", false)),
              contradicted([against(ambiguous, "delivery-mismatch")]),
            ],
            [
              "refusal, accepted",
              swap(factOf(ambiguous, "d-ambiguous", "accepted", true)),
              contradicted([against(ambiguous, "refused-accepted")]),
            ],
            [
              "steer admitted",
              swap(factOf(steer, "d-steer", "reserved", true)),
              contradicted([against(steer, "unsupported-admitted")]),
            ],
            [
              "files accepted",
              swap(factOf(files, "d-files", "accepted", true)),
              contradicted([against(files, "unsupported-admitted")]),
            ],
            // Every identity the fact shares with T3's receipt, one at a time: first with the
            // catalog's digests following the change, then with the digests T3 would compute.
            ...(
              [
                [pending, { fact: { receiptId: "receipt-other" } }],
                [pending, { fact: { environmentId: "env-2" } }],
                [pending, { fact: { sourceNamespace: "client:other" } }],
                [pending, { fact: { requestId: "other" } }],
                [pending, { delivery: { factoryId: "factory-2" } }],
                [pending, { delivery: { revisionId: "revision-2" } }],
                [pending, { delivery: { role: "side" } }],
                [pending, { delivery: { reservationId: "other" } }],
                [pending, { delivery: { storageId: "storage-2" } }],
                [pending, { delivery: { nativeRequestId: "t3f:other" } }],
                [
                  pending,
                  {
                    fact: {
                      nativeDigest: factOf(
                        { ...pending, delivery: "steer" },
                        "d-pending",
                        "accepted",
                        true,
                      ).nativeDigest,
                    },
                  },
                ],
                [side, { delivery: { role: "main" } }],
                [
                  stamped,
                  {
                    fact: {
                      reservationDigest: FactoryControl.reservationDigestOf({
                        ...stamped,
                        heldByGeneration: null,
                      }),
                    },
                  },
                ],
              ] as const
            ).flatMap(([receipt, change]) => {
              const fact = base.find((entry) => entry.receiptId === receipt.receiptId)!;
              const kept = {
                ...fact,
                ...("fact" in change ? change.fact : {}),
                delivery: { ...fact.delivery, ...("delivery" in change ? change.delivery : {}) },
              };
              const digested = factOf(receipt, fact.deliveryId, fact.state, fact.admitted, change);
              return [digested, kept].map(
                (changed) =>
                  [
                    `identity ${JSON.stringify(change)}, ${changed === kept ? "kept" : "new"} digests`,
                    bySequence([...base.filter((entry) => entry !== fact), changed]),
                    contradicted([against(receipt, "foreign-delivery")]),
                  ] as const,
              );
            }),
            // A fact at a position T3 used for no receipt of this instance, between or after.
            [
              "fact at the Stop",
              swap(
                factOf(stamped, "d-stamped", "reserved", false, {
                  fact: { sequence: stop.stop.sequence },
                }),
              ),
              contradicted([unmatched(stop.stop.sequence)]),
            ],
            [
              "fact past the history",
              [...base, late()],
              contradicted([unmatched(lastSequence + 1)]),
            ],
            [
              "another instance",
              bySequence([...base, factOf(elsewhere, "d-elsewhere", "reserved", false)]),
              contradicted([unmatched(elsewhere.sequence)]),
            ],
            [
              "another receipt's position",
              swap(
                factOf(pending, "d-pending", "accepted", true, {
                  fact: { sequence: fresh.sequence },
                }),
              ),
              contradicted([against(fresh, "foreign-delivery")]),
            ],
            [
              "an explicit empty list",
              [],
              contradicted(
                [acked, ambiguous, admitted, steer, files, mislabeled].map((receipt) =>
                  against(receipt, "missing-delivery"),
                ),
              ),
            ],
            [
              "several at once",
              bySequence([...without(acked), factOf(fresh, "d-fresh", "reserved", false)]),
              contradicted([against(fresh, "missing-claim"), against(acked, "missing-delivery")]),
            ],
          ];
          for (const [label, input, want] of cases)
            assert.deepStrictEqual(yield* answer(owner, freeze(input)), want, label);
          // Facts routed from another storage match no receipt.
          const routed = yield* compare(owner, base, all, i, "storage-2");
          assert.deepStrictEqual(
            routed,
            Exit.succeed(
              contradicted(
                base.map((fact) => ({
                  receiptId: fact.receiptId,
                  sequence: fact.sequence,
                  reason: "foreign-delivery" as const,
                })),
              ),
            ),
          );

          // A missing or malformed report fails the whole call; none is read as an empty list.
          const { delivery: _, ...bare } = late();
          const malformed: ReadonlyArray<readonly [string, unknown]> = [
            ["missing", undefined],
            ["null", null],
            ["object", {}],
            ["text", "[]"],
            ["refused comparison", { outcome: "refused", reason: "exhausted" }],
            ["whole comparison", { outcome: "compared", facts: base }],
            ["sparse", [undefined]],
            ["duplicate trailing", [...base, base.at(-1)]],
            ["extra property", [...base, { ...late(), extra: 1 }]],
            [
              "nested extra property",
              [...base, { ...late(), delivery: { ...late().delivery, extra: 1 } }],
            ],
            ["missing nested", [...base, bare]],
            ["missing property", [...base, (({ admitted: _a, ...rest }) => rest)(late())]],
            ["null prototype", [...base, Object.assign(Object.create(null), late())]],
            ["inherited", [...base, Object.assign(Object.create({ kind: "fact" }), late())]],
            [
              "null prototype delivery",
              [
                ...base,
                { ...late(), delivery: Object.assign(Object.create(null), late().delivery) },
              ],
            ],
            ["uppercase digest", [...base, late({ fact: { reservationDigest: "A".repeat(64) } })]],
            ["short digest", [...base, late({ fact: { nativeDigest: "0".repeat(63) } })]],
            ["state", [...base, { ...late(), state: "done" }]],
            ["admitted text", [...base, { ...late(), admitted: "true" }]],
            ["fractional sequence", [...base, late({ fact: { sequence: lastSequence + 1.5 } })]],
            [
              "unsafe sequence",
              [...base, late({ fact: { sequence: Number.MAX_SAFE_INTEGER + 1 } })],
            ],
            [
              "reserved native IDs",
              [...base, late({ delivery: { nativeConversationId: 7, nativeSubmissionId: 9 } })],
            ],
            ["reserved one native ID", [...base, late({ delivery: { nativeSubmissionId: 9 } })]],
            [
              "accepted unadmitted",
              [
                ...base,
                {
                  ...late({ delivery: { nativeConversationId: 7, nativeSubmissionId: 9 } }),
                  state: "accepted",
                },
              ],
            ],
            ["accepted without IDs", [...base, { ...late(), state: "accepted", admitted: true }]],
            [
              "accepted zero ID",
              [
                ...base,
                {
                  ...late({ delivery: { nativeConversationId: 0, nativeSubmissionId: 9 } }),
                  state: "accepted",
                  admitted: true,
                },
              ],
            ],
            ["blank project", [...base, late({ delivery: { projectId: " " } })]],
            ["blank workspace", [...base, late({ delivery: { workspaceRef: "\u3000" } })]],
            ["blank delivery", [...base, late({ fact: { deliveryId: "\t" } })]],
            ["empty scope", [...base, late({ fact: { environmentId: "" } })]],
            ["lone surrogate", [...base, late({ fact: { requestId: "\ud800" } })]],
            ["out of order", [base[1], base[0], ...base.slice(2)]],
            ["same position", [...base, late({ fact: { sequence: stamped.sequence } })]],
            ["duplicate receipt", [...base, late({ fact: { receiptId: pending.receiptId } })]],
            [
              "duplicate delivery",
              [
                ...base,
                late({
                  fact: { deliveryId: "d-pending" },
                  delivery: { nativeRequestId: "t3f:late" },
                }),
              ],
            ],
            [
              "duplicate native request",
              [
                ...base,
                late({
                  delivery: { nativeRequestId: FactoryControl.nativeRequestKeyOf("d-pending") },
                }),
              ],
            ],
            [
              "duplicate source key",
              [
                ...base,
                late({
                  fact: {
                    environmentId: pending.environmentId,
                    sourceNamespace: pending.sourceNamespace,
                    requestId: "same",
                  },
                }),
              ],
            ],
          ];
          for (const [label, input] of malformed)
            assert.isTrue(Exit.isFailure(yield* compare(owner, input)), label);
          const request = { instanceId: i, storageId, owner, limits: all, facts: base };
          let reads = 0;
          const getter = {
            ...facts.pending,
            get delivery() {
              return ++reads === 1
                ? {}
                : Object.assign(Object.create(null), facts.pending.delivery);
            },
          };
          assert.isTrue(
            yield* Effect.isFailure(
              store.deliveryCustody({
                ...request,
                facts: base.map((fact) => (fact === facts.pending ? getter : fact)),
              }),
            ),
          );
          assert.strictEqual(reads, 0);
          for (const bad of [
            { instanceId: " " },
            { instanceId: "\ud800" },
            { storageId: "" },
            { storageId: " " },
            { owner: { ...owner, ordinal: 0 } },
            { owner: { ...owner, epoch: " " } },
            { limits: { ...all, maxReceipts: -1 } },
            { limits: { ...all, maxBytes: 1.5 } },
          ])
            assert.isTrue(
              yield* Effect.isFailure(store.deliveryCustody({ ...request, ...bad } as never)),
              JSON.stringify(bad),
            );

          // Both sides are bounded exactly before anything is decoded.
          const charged = readRows(
            dbPath,
            `SELECT r.*, d.outcome_json FROM factory_intake_receipt r
               LEFT JOIN factory_intake_delivery d USING (receipt_id) WHERE r.instance_id = '${i}'`,
          );
          const exact = {
            maxReceipts: charged.length,
            maxBytes: charged
              .flatMap((row) => Object.values(row))
              .reduce<number>(
                (sum, value) => sum + (typeof value === "string" ? Buffer.byteLength(value) : 0),
                0,
              ),
          };
          assert.deepStrictEqual(yield* answer(owner, base, exact), expected);
          for (const limits of [
            { ...exact, maxBytes: exact.maxBytes - 1 },
            { ...exact, maxReceipts: exact.maxReceipts - 1 },
            { maxReceipts: base.length - 1, maxBytes: Number.MAX_SAFE_INTEGER },
          ])
            assert.deepStrictEqual(yield* answer(owner, base, limits), exhausted);
          const x = "instance-3";
          const ex = yield* store.adoptOwner(x, { epoch: "epoch-x", expectedOrdinal: 0 });
          if (ex.outcome !== "adopted") return assert.fail(`unexpected ${ex.outcome}`);
          yield* ready(store, ex.owner);
          const scheduled = { instanceId: x, targetReservation: "side:main", actor: schedule };
          const only = yield* save(store, "only", scheduled);
          const one = { maxReceipts: 1, maxBytes: Number.MAX_SAFE_INTEGER };
          assert.deepStrictEqual(
            yield* answer(ex.owner, [], one, x),
            consistent([[only, "fresh", null]]),
          );
          assert.deepStrictEqual(yield* answer(ex.owner, [{}, {}], one, x), exhausted);
          assert.isTrue(Exit.isFailure(yield* compare(ex.owner, [{}], one, x)));
          const other = yield* save(store, "other-factory", {
            instanceId: x,
            factoryId: "factory-2",
          });
          const later = yield* save(store, "later", scheduled);
          // The opener and the other factory head their own targets; `later` waits behind the
          // claimed opener, so its claim is pre-order history.
          for (const receipt of [only, other])
            assert.strictEqual((yield* store.claim(receipt, ex.owner, all)).outcome, "claimed");
          assert.deepStrictEqual(yield* store.claim(later, ex.owner, all), blocked);
          legacyClaim(dbPath, later, ex.owner.ordinal);
          const next = yield* store.adoptOwner(x, { epoch: "next", expectedOrdinal: 1 });
          if (next.outcome !== "adopted") return assert.fail(next.outcome);
          assert.deepStrictEqual(
            yield* answer(
              next.owner,
              [
                factOf(only, "d-only", "reserved", false),
                factOf(other, "d-other", "reserved", false, {
                  delivery: { conversationId: "other-main" },
                }),
              ],
              all,
              x,
            ),
            contradicted([against(other, "inconsistent-catalog")]),
            "one revision cannot belong to two factories",
          );
          assert.deepStrictEqual(
            yield* answer(
              next.owner,
              [
                factOf(only, "d-only", "reserved", false),
                factOf(later, "d-later", "accepted", true),
              ],
              all,
              x,
            ),
            contradicted([against(later, "inconsistent-catalog")]),
            "a later schedule cannot bind another occurrence's reservation",
          );

          // A present-day history, all through the ordered claim: `lead` heads `main`, `queued`
          // waits behind it, and `apart` has its own target.
          const n = "instance-4";
          const n1 = yield* store.adoptOwner(n, { epoch: "epoch-n1", expectedOrdinal: 0 });
          if (n1.outcome !== "adopted") return assert.fail(n1.outcome);
          yield* ready(store, n1.owner);
          const lead = yield* save(store, "lead", { instanceId: n });
          const queued = yield* save(store, "queued", { instanceId: n });
          const apart = yield* save(store, "apart", { instanceId: n, factoryId: "factory-2" });
          const restored = NodePath.join(factoryDir, "ordered-before-claim.sqlite");
          observer.exec(`VACUUM INTO '${restored}'`);
          assert.strictEqual((yield* store.claim(lead, n1.owner, all)).outcome, "claimed");
          const untouched = [everything(), version()];
          assert.deepStrictEqual(yield* store.claim(queued, n1.owner, all), blocked);
          assert.deepStrictEqual([everything(), version()], untouched);
          type Head = FactoryIntakeStore.FactoryDeliveryHead["state"];
          const heads = (state: Head): FactoryIntakeStore.FactoryDeliveryHeadsResult => ({
            outcome: "observed",
            heads: [
              { receiptId: lead.receiptId, sequence: lead.sequence, state, refusal: null },
              {
                receiptId: apart.receiptId,
                sequence: apart.sequence,
                state: "candidate",
                refusal: null,
              },
            ],
          });
          assert.deepStrictEqual(yield* store.deliveryHeads(n, n1.owner, all), heads("claimed"));

          // Takeover. Before the new owner acts, the catalog's facts for `lead` match its claim,
          // whichever point the native side reached; the reply never came back to T3.
          const n2 = yield* store.adoptOwner(n, { epoch: "epoch-n2", expectedOrdinal: 1 });
          if (n2.outcome !== "adopted") return assert.fail(n2.outcome);
          for (const [fact, custody] of [
            [factOf(lead, "d-lead", "reserved", false), "uncertain"],
            [factOf(lead, "d-lead", "reserved", true), "recoverable"],
            [factOf(lead, "d-lead", "accepted", true), "pending-acknowledgement"],
          ] as const)
            assert.deepStrictEqual(
              yield* answer(n2.owner, freeze([fact]), all, n),
              consistent([
                [lead, custody, null],
                [queued, "fresh", null],
                [apart, "fresh", null],
              ]),
              custody,
            );
          // A consistent answer grants nothing: before the owner records its own comparison it
          // claims, replays and settles nothing.
          assert.deepStrictEqual(yield* store.deliveryHeads(n, n2.owner, all), heads("inherited"));
          const lost = freeze([factOf(lead, "d-lead", "accepted", true)]);
          const untouchedByN2 = [everything(), version()];
          for (const receipt of [lead, queued, apart])
            assert.deepStrictEqual(yield* store.claim(receipt, n2.owner, all), {
              outcome: "unready",
            });
          assert.deepStrictEqual(
            yield* store.settle(lead, n2.owner, delivered(lead, acceptedFrom(lost[0]!))),
            { outcome: "unready" },
          );
          assert.deepStrictEqual([everything(), version()], untouchedByN2);
          yield* ready(store, n2.owner, lost);
          // Ready, `lead` keeps its first claimant, `queued` still waits behind it, and only
          // `apart` can be claimed. The startup comparison then reads that claim as early, while
          // the record stays and is read back.
          assert.deepStrictEqual(yield* store.claim(lead, n2.owner, all), {
            outcome: "replayed",
            disposition: {
              receiptId: lead.receiptId,
              sequence: lead.sequence,
              state: "claimed",
              refusal: null,
            },
            claimOwner: n1.owner,
          });
          assert.deepStrictEqual(yield* store.claim(queued, n2.owner, all), blocked);
          assert.strictEqual((yield* store.claim(apart, n2.owner, all)).outcome, "claimed");
          assert.deepStrictEqual(
            yield* answer(n2.owner, lost, all, n),
            contradicted([against(apart, "early-claim")]),
          );
          assert.deepStrictEqual(
            yield* store.recordDeliveryReadiness({
              instanceId: n,
              storageId,
              owner: n2.owner,
              limits: all,
              facts: lost,
            }),
            { outcome: "replayed" },
          );

          // The file restored to before `lead`'s claim: the selector offers `lead` again, while
          // the surviving catalog fact shows a missing claim. Neither answer writes anything.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const back = yield* FactoryIntakeStore.open(restored);
              const n3 = yield* back.adoptOwner(n, { epoch: "epoch-n3", expectedOrdinal: 1 });
              if (n3.outcome !== "adopted") return assert.fail(n3.outcome);
              const deliveries = () =>
                readRows(restored, "SELECT * FROM factory_intake_delivery ORDER BY receipt_id");
              const rows = deliveries();
              assert.deepStrictEqual(
                yield* back.deliveryHeads(n, n3.owner, all),
                heads("candidate"),
              );
              assert.deepStrictEqual(
                yield* back.deliveryCustody({
                  instanceId: n,
                  storageId,
                  owner: n3.owner,
                  limits: all,
                  facts: lost,
                }),
                contradicted([against(lead, "missing-claim")]),
              );
              assert.deepStrictEqual(
                yield* back.deliveryHeads(n, n3.owner, all),
                heads("candidate"),
              );
              assert.deepStrictEqual(deliveries(), rows);
            }),
          );

          // Another owner, incarnation or instance learns nothing, before any fact is decoded.
          for (const other of [
            e1.owner,
            { ...owner, epoch: "epoch-0" },
            { ...owner, ordinal: 3 },
            { ...owner, storeIncarnation: "other-store" },
            { ...owner, instanceId: "instance-2" },
          ])
            assert.deepStrictEqual(yield* answer(other, [{}]), stale);
          assert.deepStrictEqual(yield* answer(owner, base, all, "instance-2"), stale);

          // A Stop, its resolution and the release change no custody.
          yield* store.stop(i, "stop-2", person);
          assert.deepStrictEqual(yield* answer(owner, base), expected);
          yield* store.resolveStop(i, absent(owner, "stop-2", 2), []);
          assert.deepStrictEqual(yield* answer(owner, base), expected);
          const resumed = yield* store.resume({
            instanceId: i,
            stopId: "stop-2",
            generation: 2,
            releaseId: "release-2",
            authority: human,
          });
          assert.strictEqual(resumed.outcome, "released");
          assert.deepStrictEqual(yield* answer(owner, base), expected);
          return { e1: e1.owner, owner, base, expected, fresh, unreserved, pending, acked };
        }),
      );

      // Damage to any receipt or claim of the instance fails the whole call; a stale reporter
      // learns so without any receipt being read.
      const damaged = [
        [`UPDATE factory_intake_receipt SET body = 'changed' WHERE request_id = 'fresh'`, "fails"],
        [
          `UPDATE factory_intake_delivery SET claim_owner_ordinal = 9 WHERE receipt_id = '${first.pending.receiptId}'`,
          "fails",
        ],
        [
          `UPDATE factory_intake_delivery SET outcome_json = replace(outcome_json, '" project 1 "', '"project 1"') WHERE receipt_id = '${first.acked.receiptId}'`,
          "acknowledgement",
        ],
        [
          `UPDATE factory_intake_receipt SET body = 'changed' WHERE request_id = 'elsewhere'`,
          "unrelated",
        ],
      ] as const;
      for (const [index, [sql, kind]] of damaged.entries()) {
        const path = NodePath.join(factoryDir, `custody-damaged-${index}.sqlite`);
        NodeFS.copyFileSync(dbPath, path);
        const writer = new NodeSqlite.DatabaseSync(path);
        writer.exec(sql);
        assert.strictEqual(writer.prepare("SELECT changes() AS n").get()?.n, 1, sql);
        writer.close();
        const before = readRows(path, "SELECT * FROM factory_intake_delivery ORDER BY receipt_id");
        const read = (owner: Owner) =>
          Effect.scoped(
            Effect.flatMap(FactoryIntakeStore.open(path), (store) =>
              Effect.exit(
                store.deliveryCustody({
                  instanceId: i,
                  storageId,
                  owner,
                  limits: all,
                  facts: first.base,
                }),
              ),
            ),
          );
        const answer = yield* read(first.owner);
        if (kind === "fails") assert.isTrue(Exit.isFailure(answer), sql);
        else if (kind === "unrelated")
          assert.deepStrictEqual(answer, Exit.succeed(first.expected), sql);
        else
          assert.deepStrictEqual(
            answer,
            Exit.succeed(contradicted([against(first.acked, "delivery-mismatch")])),
            sql,
          );
        assert.deepStrictEqual(yield* read(first.e1), Exit.succeed(stale), sql);
        assert.deepStrictEqual(
          readRows(path, "SELECT * FROM factory_intake_delivery ORDER BY receipt_id"),
          before,
          sql,
        );
      }

      // A claim by the fresh owner, even settled, or its settlement of an older claim, means T3
      // moved before this startup check finished. The owner never recorded its comparison, so the
      // store refuses each of them and only an older process can have written these rows.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          const read = () =>
            store.deliveryCustody({
              instanceId: i,
              storageId,
              owner: first.owner,
              limits: all,
              facts: first.base,
            });
          const refusal = { outcome: "refused", reason: "invalid-receipt" } as const;
          const refused = { kind: "refused", reason: "invalid-receipt", deliveryId: null } as const;
          const unready = { outcome: "unready" } as const;
          assert.deepStrictEqual(yield* store.claim(first.fresh, first.owner, all), unready);
          legacyClaim(dbPath, first.fresh, first.owner.ordinal);
          const early = against(first.fresh, "early-claim");
          assert.deepStrictEqual(yield* read(), contradicted([early]));
          assert.deepStrictEqual(
            yield* store.settle(first.fresh, first.owner, delivered(first.fresh, refusal)),
            unready,
          );
          legacySettle(dbPath, first.fresh, first.owner.ordinal, refused);
          assert.deepStrictEqual(yield* read(), contradicted([early]));
          assert.deepStrictEqual(
            yield* store.settle(
              first.unreserved,
              first.owner,
              delivered(first.unreserved, refusal),
            ),
            unready,
          );
          legacySettle(dbPath, first.unreserved, first.owner.ordinal, refused);
          assert.deepStrictEqual(
            yield* read(),
            contradicted([early, against(first.unreserved, "early-settlement")]),
          );
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses every claim and settlement until the current owner records its comparison of one store",
  () =>
    Effect.gen(function* () {
      const { dbPath, factoryDir } = yield* fixture;
      const i = "instance-1";
      const storageId = "storage-1";
      type Owner = FactoryIntakeStore.FactoryOwnerProof;
      type Reason = FactoryIntakeStore.FactoryCustodyContradiction["reason"];
      const unready = { outcome: "unready" } as const;
      const stale = { outcome: "stale", reason: "owner" } as const;
      const replayed = { outcome: "replayed" } as const;
      const exhausted = { outcome: "exhausted" } as const;
      const refusal = { outcome: "refused", reason: "invalid-receipt" } as const;
      const none = {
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
      };
      const against = (receipt: Receipt, reason: Reason) => ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        reason,
      });
      const contradicted = (...contradictions: ReadonlyArray<ReturnType<typeof against>>) => ({
        outcome: "contradicted" as const,
        contradictions,
      });
      const claimedBy = (receipt: Receipt, claimOwner: Owner) => ({
        outcome: "replayed" as const,
        disposition: {
          receiptId: receipt.receiptId,
          sequence: receipt.sequence,
          state: "claimed" as const,
          refusal: null,
        },
        claimOwner,
      });
      const readiness = (path = dbPath) =>
        readRows(path, "SELECT * FROM factory_intake_readiness ORDER BY rowid");
      const recordOf = (owner: Owner, storage = storageId) => ({
        instance_id: owner.instanceId,
        owner_ordinal: owner.ordinal,
        storage_id: storage,
      });
      const request = (owner: Owner, facts: unknown = [], change: object = {}) => ({
        instanceId: owner.instanceId,
        storageId,
        owner,
        limits: everyReceipt,
        facts,
        ...change,
      });
      const adopt = (store: Store, instanceId: string, epoch: string) =>
        Effect.gen(function* () {
          const expectedOrdinal = (yield* store.inspect(instanceId)).owner?.ordinal ?? 0;
          const result = yield* store.adoptOwner(instanceId, { epoch, expectedOrdinal });
          return result.outcome === "adopted" ? result.owner : assert.fail(result.outcome);
        });
      // Every call through these wrote nothing anywhere, not even by failing.
      const watching = (path: string) =>
        Effect.gen(function* () {
          const observer = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(path, { readOnly: true })),
            (db) => Effect.sync(() => db.close()),
          );
          const state = () => [
            everything(path),
            observer.prepare("PRAGMA data_version").get()?.data_version,
          ];
          const quiet = <A, E>(effect: Effect.Effect<A, E>) =>
            Effect.gen(function* () {
              const before = state();
              const exit = yield* Effect.exit(effect);
              assert.deepStrictEqual(state(), before);
              return exit;
            });
          return {
            answer: <A, E>(effect: Effect.Effect<A, E>) =>
              Effect.flatMap(quiet(effect), (exit) =>
                Exit.isSuccess(exit) ? Effect.succeed(exit.value) : assert.fail(String(exit.cause)),
              ),
            fails: <A, E>(effect: Effect.Effect<A, E>) =>
              Effect.map(quiet(effect), (exit) => Exit.isFailure(exit)),
          };
        });
      /** Every statement `connection` prepares or runs while `effect` runs. */
      const traced = <A, E, R>(
        connection: NodeSqlite.DatabaseSync,
        effect: Effect.Effect<A, E, R>,
      ) =>
        Effect.gen(function* () {
          const statements: Array<string> = [];
          const value = yield* intercepting((db, sql) => {
            if (db === connection) statements.push(sql);
          }, effect);
          return { value, statements };
        });
      const scans = (statements: ReadonlyArray<string>) =>
        statements.some((sql) => sql.includes("octet_length(r.receipt_id)"));
      const underWriter = (statements: ReadonlyArray<string>) =>
        statements.slice(statements.lastIndexOf("BEGIN IMMEDIATE"));
      const ambiguous = { outcome: "refused", reason: "ambiguous", deliveryId: "d-apart" } as const;

      const kept = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* FactoryIntakeStore.open(dbPath);
          const b = yield* FactoryIntakeStore.open(dbPath);
          const connection = yield* connectionOf(a);
          const { answer, fails } = yield* watching(dbPath);
          const e1 = yield* adopt(a, i, "epoch-1");
          // A fresh owner starts unready, even with no history at all.
          assert.deepStrictEqual(readiness(), []);
          const first = yield* save(a, "first");
          const firstFact = factOf(first, "d-first", "accepted", true);
          const sent = delivered(first, acceptedFrom(firstFact));

          // The gate answers after input validation and the owner check, before the hold, the
          // replay and the instance scan, and without the writer.
          const gated = yield* traced(connection, answer(a.claim(first, e1, everyReceipt)));
          assert.deepStrictEqual(gated.value, unready);
          assert.isFalse(scans(gated.statements));
          assert.notInclude(gated.statements, "BEGIN IMMEDIATE");
          for (const store of [a, b]) {
            assert.deepStrictEqual(yield* answer(store.claim(first, e1, everyReceipt)), unready);
            for (const reply of [sent, delivered(first, refusal)])
              assert.deepStrictEqual(yield* answer(store.settle(first, e1, reply)), unready);
          }
          assert.isTrue(yield* fails(a.claim(first, e1, {} as never)));
          assert.isTrue(yield* fails(a.claim({ ...first, body: "changed" }, e1, everyReceipt)));
          assert.isTrue(yield* fails(a.settle(first, e1, { ...sent, operation: "unknown" })));
          for (const other of [
            { ...e1, epoch: "epoch-0" },
            { ...e1, ordinal: 2 },
          ]) {
            assert.deepStrictEqual(yield* answer(a.claim(first, other, everyReceipt)), stale);
            assert.deepStrictEqual(yield* answer(a.settle(first, other, sent)), stale);
          }
          // A consistent passive comparison, repeated on both handles, records and permits nothing.
          for (const store of [a, b])
            assert.strictEqual(
              (yield* answer(store.deliveryCustody(request(e1)))).outcome,
              "consistent",
            );
          assert.deepStrictEqual(yield* answer(b.claim(first, e1, everyReceipt)), unready);

          // Stop, saved input, lookup and the selector stay available, and the gate comes first.
          assert.strictEqual((yield* b.stop(i, "stop-1", person)).outcome, "recorded");
          const held = yield* save(b, "held");
          assert.strictEqual(held.heldByGeneration, 1);
          for (const receipt of [first, held])
            assert.deepStrictEqual(yield* answer(a.claim(receipt, e1, everyReceipt)), unready);
          assert.deepStrictEqual(yield* answer(a.settle(first, e1, sent)), unready);
          assert.deepStrictEqual(yield* answer(a.lookup(at("first"))), {
            outcome: "found",
            disposition: {
              receiptId: first.receiptId,
              sequence: first.sequence,
              state: "saved",
              refusal: null,
            },
          });
          assert.deepStrictEqual(yield* answer(a.deliveryHeads(i, e1, everyReceipt)), {
            outcome: "held",
            holdGeneration: 1,
          });

          // Malformed requests fail; stale, exhausted and contradicted ones answer. None writes.
          for (const change of [
            { facts: undefined },
            { facts: {} },
            { facts: [{}] },
            { facts: [null] },
            { facts: [{ ...factOf(first, "d-first", "reserved", false), extra: 1 }] },
            { storageId: " " },
            { storageId: "" },
            { storageId: "\ud800" },
            { storageId: 7 },
            { instanceId: " " },
            { limits: undefined },
            { limits: { maxReceipts: -1, maxBytes: 0 } },
            { owner: { ...e1, ordinal: 0 } },
            { owner: { ...e1, epoch: " " } },
          ])
            assert.isTrue(
              yield* fails(a.recordDeliveryReadiness(request(e1, [], change) as never)),
              JSON.stringify(change),
            );
          assert.isTrue(yield* fails(a.recordDeliveryReadiness(null as never)));
          for (const invalid of [
            "\0storage-1",
            "  \0storage-1",
            Object(storageId),
            { isWellFormed: () => true, trim: () => storageId },
          ]) {
            const change = { storageId: invalid };
            assert.isTrue(yield* fails(a.deliveryCustody(request(e1, [], change))));
            assert.isTrue(
              yield* fails(a.recordDeliveryReadiness(request({ ...e1, ordinal: 2 }, [], change))),
            );
          }
          for (const other of [
            { ...e1, epoch: "epoch-0" },
            { ...e1, ordinal: 2 },
            { ...e1, storeIncarnation: "other-store" },
          ])
            assert.deepStrictEqual(
              yield* answer(a.recordDeliveryReadiness(request(other, [{}]))),
              stale,
            );
          assert.deepStrictEqual(
            yield* answer(a.recordDeliveryReadiness(request(e1, [], { instanceId: "instance-2" }))),
            stale,
          );
          const exact = charged(dbPath, i);
          for (const limits of [
            { ...exact, maxBytes: exact.maxBytes - 1 },
            { ...exact, maxReceipts: exact.maxReceipts - 1 },
          ])
            assert.deepStrictEqual(
              yield* answer(a.recordDeliveryReadiness(request(e1, [], { limits }))),
              exhausted,
            );
          const one = { maxReceipts: 1, maxBytes: Number.MAX_SAFE_INTEGER };
          assert.deepStrictEqual(
            yield* answer(
              a.recordDeliveryReadiness(request(e1, [firstFact, firstFact], { limits: one })),
            ),
            exhausted,
          );
          // A catalog fact for a receipt T3 never claimed contradicts; nothing is recorded.
          assert.deepStrictEqual(
            yield* answer(
              a.recordDeliveryReadiness(request(e1, [factOf(first, "d-first", "reserved", false)])),
            ),
            contradicted(against(first, "missing-claim")),
          );
          assert.deepStrictEqual(readiness(), []);

          // The first consistent comparison records, under the hold, at the exact budget. It moves
          // no sequence or control row, reads no ledger, and scans nothing under the writer.
          const control = readRows(dbPath, "SELECT * FROM factory_intake_instance ORDER BY rowid");
          const recorded = yield* traced(
            connection,
            a.recordDeliveryReadiness(request(e1, [], { limits: exact })),
          );
          assert.deepStrictEqual(recorded.value, {
            outcome: "ready",
            counts: { ...none, fresh: 2 },
            items: [],
          });
          assert.deepStrictEqual(readiness(), [recordOf(e1)]);
          assert.deepStrictEqual(
            readRows(dbPath, "SELECT * FROM factory_intake_instance ORDER BY rowid"),
            control,
          );
          assert.isTrue(scans(recorded.statements));
          assert.isFalse(recorded.statements.some((sql) => sql.includes("factory_accounting")));
          // Under the writer: the file, the owner's control, the record and the insert, 16 in all.
          const locked = underWriter(recorded.statements);
          assert.isFalse(locked.some((sql) => /factory_intake_(receipt|delivery)\b/.test(sql)));
          assert.deepStrictEqual(locked.slice(-3), [
            "SELECT storage_id FROM factory_intake_readiness WHERE instance_id = ? AND owner_ordinal = ?",
            "INSERT INTO factory_intake_readiness VALUES (?, ?, ?)",
            "COMMIT",
          ]);
          assert.strictEqual(locked.length, 16, locked.join("\n"));

          // A repeat on either handle reads the record back: nothing compared, nothing written.
          for (const store of [a, b])
            for (const facts of [[], [{}], [firstFact]])
              assert.deepStrictEqual(
                yield* answer(store.recordDeliveryReadiness(request(e1, facts))),
                replayed,
              );
          // Another store is no retry and replaces nothing.
          assert.deepStrictEqual(
            yield* answer(b.recordDeliveryReadiness(request(e1, [], { storageId: "storage-2" }))),
            { outcome: "wrong-store" },
          );
          assert.deepStrictEqual(readiness(), [recordOf(e1)]);

          assert.deepStrictEqual(
            yield* answer(
              b.recordDeliveryReadiness(request(e1, [], { storageId: "storage-1\0b" })),
            ),
            { outcome: "wrong-store" },
          );

          // Ready, the owner follows the ordinary rules.
          assert.deepStrictEqual(yield* answer(a.claim(first, e1, everyReceipt)), {
            outcome: "held",
            holdGeneration: 1,
          });
          assert.deepStrictEqual(yield* answer(a.settle(first, e1, sent)), {
            outcome: "unclaimed",
          });
          yield* a.resolveStop(i, absent(e1, "stop-1", 1), []);
          const release = yield* b.resume({
            instanceId: i,
            stopId: "stop-1",
            generation: 1,
            releaseId: "release-1",
            authority: human,
          });
          assert.strictEqual(release.outcome, "released");
          assert.strictEqual((yield* a.claim(first, e1, everyReceipt)).outcome, "claimed");
          assert.deepStrictEqual(yield* answer(b.claim(held, e1, everyReceipt)), {
            outcome: "blocked",
          });
          assert.strictEqual((yield* b.settle(first, e1, sent)).outcome, "settled");
          assert.strictEqual((yield* b.claim(held, e1, everyReceipt)).outcome, "claimed");
          const apart = yield* save(a, "apart", {
            factoryId: "factory-2",
            revisionId: "revision-2",
          });
          assert.strictEqual((yield* a.claim(apart, e1, everyReceipt)).outcome, "claimed");
          const settled = yield* a.settle(apart, e1, delivered(apart, ambiguous));
          assert.strictEqual(settled.outcome, "settled");

          // One instance's record is no authority for another instance's owner.
          const j1 = yield* adopt(b, "instance-2", "epoch-j1");
          const elsewhere = yield* save(b, "elsewhere", { instanceId: "instance-2" });
          assert.deepStrictEqual(yield* answer(a.claim(elsewhere, j1, everyReceipt)), unready);
          yield* ready(b, j1);
          assert.strictEqual((yield* a.claim(elsewhere, j1, everyReceipt)).outcome, "claimed");
          assert.deepStrictEqual(readiness(), [recordOf(e1), recordOf(j1)]);
          return { e1, j1, first, held, apart, firstFact, sent };
        }),
      );

      const { e1, j1, first, held, apart, firstFact, sent } = kept;
      const heldFact = factOf(held, "d-held", "reserved", true);
      const heldSent = delivered(held, acceptedFrom(factOf(held, "d-held", "accepted", true)));
      const apartFact = factOf(apart, "d-apart", "reserved", true, {
        delivery: { conversationId: "conversation:apart" },
      });
      const facts = [firstFact, heldFact, apartFact];
      const unreadyCopy = NodePath.join(factoryDir, "unready-owner.sqlite");
      const { e2, later } = yield* Effect.scoped(
        Effect.gen(function* () {
          // T3 restarts under the same owner: its record still admits claims, and a repeat reads it
          // back, although a new startup comparison would now see the owner's own claims.
          const c = yield* FactoryIntakeStore.open(dbPath);
          const { answer } = yield* watching(dbPath);
          assert.deepStrictEqual(
            yield* answer(c.claim(held, e1, everyReceipt)),
            claimedBy(held, e1),
          );
          assert.deepStrictEqual(
            yield* answer(c.deliveryCustody(request(e1))),
            contradicted(
              against(first, "early-claim"),
              against(held, "early-claim"),
              against(apart, "early-claim"),
            ),
          );
          assert.deepStrictEqual(yield* answer(c.recordDeliveryReadiness(request(e1))), replayed);

          const later = yield* save(c, "later", {
            factoryId: "factory-3",
            revisionId: "revision-3",
          });
          const e2 = yield* adopt(c, i, "epoch-2");
          // The retired owner is stale first, whatever it asks.
          assert.deepStrictEqual(yield* answer(c.claim(held, e1, everyReceipt)), stale);
          assert.deepStrictEqual(yield* answer(c.settle(held, e1, heldSent)), stale);
          assert.deepStrictEqual(yield* answer(c.recordDeliveryReadiness(request(e1))), stale);
          // A takeover needs its own check: no fresh claim, no replay of an inherited or settled
          // claim and no settlement, with or without a Stop.
          const gatedAll = Effect.gen(function* () {
            for (const receipt of [later, held, first, apart])
              assert.deepStrictEqual(
                yield* answer(c.claim(receipt, e2, everyReceipt)),
                unready,
                receipt.requestId,
              );
            for (const [receipt, reply] of [
              [first, sent],
              [held, heldSent],
              [apart, delivered(apart, ambiguous)],
              [later, delivered(later, refusal)],
            ] as const)
              assert.deepStrictEqual(
                yield* answer(c.settle(receipt, e2, reply)),
                unready,
                receipt.requestId,
              );
          });
          yield* gatedAll;
          const raw = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
          raw.exec(`VACUUM INTO '${unreadyCopy}'`);
          raw.close();
          yield* c.stop(i, "stop-2", person);
          yield* gatedAll;
          // Its Stop still resolves while it is unready.
          assert.strictEqual(
            (yield* c.resolveStop(i, absent(e2, "stop-2", 2), [])).outcome,
            "resolved",
          );
          yield* gatedAll;

          // Its own comparison records under the hold and keeps the redacted anomalies.
          assert.deepStrictEqual(yield* c.recordDeliveryReadiness(request(e2, facts)), {
            outcome: "ready",
            counts: {
              ...none,
              fresh: 1,
              recoverable: 1,
              acknowledged: 1,
              "refused-admitted": 1,
            },
            items: [
              {
                receiptId: held.receiptId,
                sequence: held.sequence,
                custody: "recoverable",
                refusal: null,
              },
              {
                receiptId: apart.receiptId,
                sequence: apart.sequence,
                custody: "refused-admitted",
                refusal: "ambiguous",
              },
            ],
          });
          assert.deepStrictEqual(readiness(), [recordOf(e1), recordOf(j1), recordOf(e2)]);
          // Ready, a prior admission settles under the Stop and a fresh claim is held.
          assert.deepStrictEqual(
            yield* answer(c.claim(held, e2, everyReceipt)),
            claimedBy(held, e1),
          );
          assert.strictEqual((yield* c.settle(held, e2, heldSent)).outcome, "settled");
          assert.deepStrictEqual(yield* answer(c.claim(later, e2, everyReceipt)), {
            outcome: "held",
            holdGeneration: 2,
          });
          assert.deepStrictEqual(
            yield* answer(c.recordDeliveryReadiness(request(e2, facts))),
            replayed,
          );
          return { e2, later };
        }),
      );

      // On the copy taken while e2 was unready, rows only an older process could write for e2 stay
      // contradictions, and e2 cannot repeat its own early claim or settle.
      legacyClaim(unreadyCopy, later, e2.ordinal);
      legacySettle(unreadyCopy, held, e2.ordinal, {
        kind: "refused",
        reason: "invalid-receipt",
        deliveryId: null,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(unreadyCopy);
          const { answer } = yield* watching(unreadyCopy);
          for (const receipt of [later, held])
            assert.deepStrictEqual(yield* answer(store.claim(receipt, e2, everyReceipt)), unready);
          for (const receipt of [later, held])
            assert.deepStrictEqual(
              yield* answer(store.settle(receipt, e2, delivered(receipt, refusal))),
              unready,
            );
          assert.deepStrictEqual(
            yield* answer(store.recordDeliveryReadiness(request(e2, facts))),
            contradicted(against(held, "early-settlement"), against(later, "early-claim")),
          );
          assert.deepStrictEqual(readiness(unreadyCopy), [recordOf(e1), recordOf(j1)]);
        }),
      );

      // Boots that disagree with the catalog: no owner erases a missing claim by claiming the
      // legitimate head before its record, with or without a Stop.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          const { answer } = yield* watching(dbPath);
          const x = "instance-3";
          const n1 = yield* adopt(store, x, "boot-1");
          yield* ready(store, n1);
          const seed = yield* save(store, "seed", { instanceId: x });
          const lost = yield* save(store, "lost", { instanceId: x });
          const seedFact = factOf(seed, "d-seed", "accepted", true);
          const seedSent = delivered(seed, acceptedFrom(seedFact));
          assert.strictEqual((yield* store.claim(seed, n1, everyReceipt)).outcome, "claimed");
          assert.strictEqual((yield* store.settle(seed, n1, seedSent)).outcome, "settled");
          for (const [index, [state, admitted]] of (
            [
              ["reserved", false],
              ["reserved", true],
              ["accepted", true],
            ] as const
          ).entries())
            for (const stopped of [false, true]) {
              if (stopped) yield* store.stop(x, `stop-${index}`, person);
              const owner = yield* adopt(store, x, `boot-${index}-${stopped}`);
              const lostFact = factOf(lost, "d-lost", state, admitted);
              assert.deepStrictEqual(
                yield* answer(store.recordDeliveryReadiness(request(owner, [seedFact, lostFact]))),
                contradicted(against(lost, "missing-claim")),
              );
              for (const receipt of [lost, seed])
                assert.deepStrictEqual(
                  yield* answer(store.claim(receipt, owner, everyReceipt)),
                  unready,
                );
              assert.deepStrictEqual(yield* answer(store.settle(seed, owner, seedSent)), unready);
            }
          assert.deepStrictEqual(
            readiness().filter((row) => row.instance_id === x),
            [recordOf(n1)],
          );
        }),
      );

      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- A competing operation must run between the recording's two transactions, inside its synchronous hook.
      const run = Effect.runSyncWith(yield* Effect.context<never>());
      interface World {
        readonly right: Store;
        readonly owner: Owner;
        readonly request: {
          storageId: string;
          instanceId: string;
          owner: Owner;
          limits: FactoryIntakeStore.FactoryReceiptLimits;
          facts: Array<unknown>;
        };
        readonly path: string;
        readonly writer: NodeSqlite.DatabaseSync;
      }
      // Another handle acts after the recording's comparison and before its writer phase.
      const races: ReadonlyArray<{
        readonly event: string;
        readonly act: (w: World) => void;
        readonly answer: string;
        readonly stores: ReadonlyArray<string> | null;
      }> = [
        { event: "none", act: () => undefined, answer: "ready", stores: [storageId] },
        {
          event: "stop",
          act: (w) => void run(w.right.stop(i, "stop-race", person)),
          answer: "ready",
          stores: [storageId],
        },
        {
          event: "receipt",
          act: (w) => void run(save(w.right, "racer")),
          answer: "ready",
          stores: [storageId],
        },
        {
          event: "takeover",
          act: (w) => void run(adopt(w.right, i, "epoch-race")),
          answer: "stale",
          stores: [],
        },
        {
          event: "rival",
          act: (w) => void run(ready(w.right, w.owner)),
          answer: "replayed",
          stores: [storageId],
        },
        {
          event: "rival-store",
          act: (w) =>
            assert.strictEqual(
              run(w.right.recordDeliveryReadiness(request(w.owner, [], { storageId: "storage-2" })))
                .outcome,
              "ready",
            ),
          answer: "wrong-store",
          stores: ["storage-2"],
        },
        {
          event: "changed-input",
          act: (w) => {
            Object.assign(w.request, { storageId: "storage-2", instanceId: "instance-2" });
            Object.assign(w.request.owner, { epoch: "epoch-other" });
            w.request.facts.push({});
          },
          answer: "ready",
          stores: [storageId],
        },
        {
          event: "replaced",
          act: (w) => {
            w.writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            NodeFS.renameSync(`${w.path}.fresh`, w.path);
          },
          answer: "inconsistent",
          stores: null,
        },
      ];
      for (const race of races)
        yield* Effect.scoped(
          Effect.gen(function* () {
            const path = NodePath.join(factoryDir, `readiness-${race.event}.sqlite`);
            yield* Effect.scoped(FactoryIntakeStore.open(`${path}.fresh`));
            const left = yield* FactoryIntakeStore.open(path);
            const right = yield* FactoryIntakeStore.open(path);
            const recorder = yield* connectionOf(left);
            yield* connectionOf(right);
            const writer = yield* writerOf(path);
            const owner = yield* adopt(left, i, "epoch-1");
            yield* save(left, "a");
            yield* save(right, "b", { factoryId: "factory-2" });
            const world: World = {
              right,
              owner,
              request: { ...request({ ...owner }), facts: [] },
              path,
              writer,
            };
            const during: {
              scan?: { snapshot: boolean; writer: boolean };
              gap?: boolean;
              insert?: boolean;
              statements: Array<string>;
            } = { statements: [] };
            const answer = yield* intercepting(
              (db, sql) => {
                if (db !== recorder) return;
                during.statements.push(sql);
                if (during.scan === undefined && sql.includes("octet_length(r.receipt_id)"))
                  during.scan = { snapshot: recorder.isTransaction, writer: reserves(writer) };
                if (during.gap === undefined && sql === "BEGIN IMMEDIATE") {
                  during.gap = reserves(writer);
                  race.act(world);
                }
                if (
                  during.insert === undefined &&
                  sql.startsWith("INSERT INTO factory_intake_readiness")
                )
                  during.insert = reserves(writer);
              },
              Effect.match(left.recordDeliveryReadiness(world.request), {
                onSuccess: ({ outcome }) => outcome,
                onFailure: (error) =>
                  isFileRefusal(error.cause) ? error.cause.reason : "unclassified",
              }),
            );
            // The comparison ran in a snapshot while another connection could take the writer,
            // the writer was free between the phases, and taken only for the insert.
            assert.deepStrictEqual(during.scan, { snapshot: true, writer: true }, race.event);
            assert.strictEqual(during.gap, true, race.event);
            assert.strictEqual(
              during.insert,
              race.answer === "ready" ? false : undefined,
              race.event,
            );
            assert.strictEqual(answer, race.answer, race.event);
            assert.isTrue(reserves(writer), race.event);
            if (race.stores === null) return;
            assert.deepStrictEqual(
              readiness(path).map((row) => row.storage_id),
              [...race.stores],
              race.event,
            );
            assert.isFalse(scans(underWriter(during.statements)), race.event);
          }),
        );

      // Writer contention fails the short insert at once; an injected insert failure rolls back.
      // Neither writes anything, and the next attempt records.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const path = NodePath.join(factoryDir, "readiness-contention.sqlite");
          const store = yield* FactoryIntakeStore.open(path);
          const recorder = yield* connectionOf(store);
          const writer = yield* writerOf(path);
          const { fails } = yield* watching(path);
          const owner = yield* adopt(store, i, "epoch-1");
          yield* save(store, "a");
          const busy = yield* whileWriting(
            writer,
            Effect.flip(store.recordDeliveryReadiness(request(owner))),
          );
          assert.strictEqual(busy.operation, "recordDeliveryReadiness");
          assert.isTrue(isBusy(busy.cause));
          const injected = intercepting(
            (db, sql) => {
              if (db === recorder && sql.startsWith("INSERT INTO factory_intake_readiness"))
                throw new Error("injected insert failure");
            },
            store.recordDeliveryReadiness(request(owner)),
          );
          assert.isTrue(yield* fails(injected));
          assert.isFalse(recorder.isTransaction);
          assert.deepStrictEqual(readiness(path), []);
          yield* ready(store, owner);
          assert.deepStrictEqual(readiness(path), [recordOf(owner)]);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "claims only the earliest unresolved receipt of its target and answers the rest without the writer",
  () =>
    Effect.gen(function* () {
      const { dbPath } = yield* fixture;
      const i = "instance-1";
      type Owner = FactoryIntakeStore.FactoryOwnerProof;
      const blocked = { outcome: "blocked" } as const;
      const exhausted = { outcome: "exhausted" } as const;
      const stale = { outcome: "stale", reason: "owner" } as const;
      const answer = (
        outcome: "claimed" | "replayed",
        receipt: Receipt,
        claimOwner: Owner,
        state: FactoryIntakeStore.FactoryDeliveryDisposition["state"] = "claimed",
      ) => ({
        outcome,
        disposition: {
          receiptId: receipt.receiptId,
          sequence: receipt.sequence,
          state,
          refusal: null,
        },
        claimOwner,
      });
      const settle = (store: Store, receipt: Receipt, owner: Owner, result: unknown) =>
        Effect.map(
          store.settle(receipt, owner, delivered(receipt, result)),
          ({ outcome }) => outcome,
        );

      const kept = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* FactoryIntakeStore.open(dbPath);
          const b = yield* FactoryIntakeStore.open(dbPath);
          const observer = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { readOnly: true })),
            (db) => Effect.sync(() => db.close()),
          );
          const version = () => observer.prepare("PRAGMA data_version").get()?.data_version;
          yield* connectionOf(a);
          yield* connectionOf(b);
          const writer = yield* writerOf(dbPath);
          // The same answer from both handles while another connection holds the writer slot, and
          // no row anywhere changes.
          const quiet = (
            receipt: Receipt,
            owner: Owner,
            expected: unknown,
            limits: FactoryIntakeStore.FactoryReceiptLimits = everyReceipt,
          ) =>
            whileWriting(
              writer,
              Effect.gen(function* () {
                const before = [everything(dbPath), version()];
                for (const store of [a, b])
                  assert.deepStrictEqual(
                    yield* store.claim(receipt, owner, limits),
                    expected,
                    receipt.requestId,
                  );
                assert.deepStrictEqual([everything(dbPath), version()], before, receipt.requestId);
              }),
            );
          const e1 = yield* a.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
          const owner = e1.owner;
          yield* ready(b, owner);

          // A schedule opens side:main; a person's input on another revision and a steer join the
          // same conversation. Main and the same target of another factory are independent.
          const side = { targetReservation: "side:main" };
          const opener = yield* save(a, "opener", { ...side, actor: schedule });
          const joiner = yield* save(b, "joiner", { ...side, revisionId: "revision-2" });
          const steer = yield* save(a, "steer", { ...side, delivery: "steer", actor: schedule });
          const main = yield* save(b, "main");
          const elsewhere = yield* save(a, "elsewhere", { ...side, factoryId: "factory-2" });

          // Only an actual insert needs the writer: it fails at once while another connection
          // holds it, writes nothing, and succeeds once the slot is free.
          const untouched = [everything(dbPath), version()];
          const busy = yield* whileWriting(
            writer,
            Effect.flip(b.claim(opener, owner, everyReceipt)),
          );
          assert.isTrue(busyClaim(busy));
          assert.deepStrictEqual([everything(dbPath), version()], untouched);
          // Two callers race for the head: one claims it, the other reads the same claim back.
          assert.deepStrictEqual(
            yield* b.claim(opener, owner, everyReceipt),
            answer("claimed", opener, owner),
          );
          yield* quiet(opener, owner, answer("replayed", opener, owner));
          // Nothing behind the unsettled opener is claimed, whatever a caller selected earlier.
          yield* quiet(joiner, owner, blocked);
          yield* quiet(steer, owner, blocked);
          for (const [store, receipt] of [
            [a, main],
            [b, elsewhere],
          ] as const)
            assert.deepStrictEqual(
              yield* store.claim(receipt, owner, everyReceipt),
              answer("claimed", receipt, owner),
            );
          const heads = [opener, main, elsewhere].map((receipt) => ({
            receiptId: receipt.receiptId,
            sequence: receipt.sequence,
            state: "claimed" as const,
            refusal: null,
          }));
          assert.deepStrictEqual(yield* a.deliveryHeads(i, owner, everyReceipt), {
            outcome: "observed",
            heads,
          });
          // A deferral opens nothing; a settled, passable outcome of the head does.
          for (const reason of ["missing-grant", "side-pending", "recovery-pending"]) {
            const deferred = { outcome: "deferred", reason };
            assert.strictEqual(yield* settle(a, opener, owner, deferred), "waiting");
            yield* quiet(joiner, owner, blocked);
          }
          const opened = acceptedOf(opener, "d-opener");
          assert.strictEqual(yield* settle(b, opener, owner, opened), "settled");
          assert.deepStrictEqual(
            yield* a.claim(joiner, owner, everyReceipt),
            answer("claimed", joiner, owner),
          );
          yield* quiet(joiner, owner, answer("replayed", joiner, owner));
          yield* quiet(steer, owner, blocked);
          const joined = acceptedOf(joiner, "d-joiner");
          assert.strictEqual(yield* settle(a, joiner, owner, joined), "settled");
          // A steer is claimable at the head only so that the writer's refusal can settle it.
          assert.deepStrictEqual(
            yield* b.claim(steer, owner, everyReceipt),
            answer("claimed", steer, owner),
          );
          const refused = { outcome: "refused", reason: "unsupported", deliveryId: "d-steer" };
          assert.strictEqual(yield* settle(b, steer, owner, refused), "settled");
          const after = yield* save(b, "after", side);
          assert.deepStrictEqual(
            yield* a.claim(after, owner, everyReceipt),
            answer("claimed", after, owner),
          );

          // A receipt saved after the caller sized its budget exhausts it. The exact budget claims
          // and repeats; one row or byte short refuses both, but a settled row still reads back.
          const first = yield* save(a, "first", { targetReservation: "side:first" });
          const sized = charged(dbPath, i);
          yield* save(b, "tail", { targetReservation: "side:tail", body: "x".repeat(4096) });
          yield* quiet(first, owner, exhausted, sized);
          const exact = charged(dbPath, i);
          const short = [
            { ...exact, maxBytes: exact.maxBytes - 1 },
            { ...exact, maxReceipts: exact.maxReceipts - 1 },
          ];
          for (const limits of short) yield* quiet(first, owner, exhausted, limits);
          assert.deepStrictEqual(
            yield* b.claim(first, owner, exact),
            answer("claimed", first, owner),
          );
          yield* quiet(first, owner, answer("replayed", first, owner), exact);
          for (const limits of short) {
            yield* quiet(first, owner, exhausted, limits);
            yield* quiet(opener, owner, answer("replayed", opener, owner, "acknowledged"), limits);
          }
          // The caller's budget is required and counted exactly.
          for (const limits of [
            undefined,
            {},
            { ...exact, maxBytes: -1 },
            { ...exact, maxReceipts: 1.5 },
            { ...exact, maxReceipts: Number.MAX_SAFE_INTEGER + 1 },
            { ...exact, maxBytes: String(exact.maxBytes) },
          ])
            assert.isTrue(yield* Effect.isFailure(a.claim(first, owner, limits as never)));

          // A new owner reads main's claim back as inherited and claims nothing behind it.
          const behind = yield* save(a, "behind");
          yield* quiet(behind, owner, blocked);
          const e2 = yield* b.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 });
          if (e2.outcome !== "adopted") return assert.fail(`unexpected ${e2.outcome}`);
          const successor = e2.owner;
          // Every acknowledgement here names one native submission (7, 11), which no catalog can
          // report, so no real comparison makes the successor ready.
          const compared = yield* a.recordDeliveryReadiness({
            instanceId: i,
            storageId: "storage-1",
            owner: successor,
            limits: everyReceipt,
            facts: [],
          });
          assert.strictEqual(compared.outcome, "contradicted");
          legacyReady(dbPath, successor);
          yield* quiet(behind, owner, stale);
          yield* quiet(main, owner, stale);
          yield* quiet(behind, successor, blocked);
          yield* quiet(main, successor, answer("replayed", main, owner));
          // Under a Stop a fresh claim is held; the head's claim and a settled row read back.
          yield* a.stop(i, "stop-1", person);
          const held = { outcome: "held", holdGeneration: 1 } as const;
          const stamped = yield* save(b, "stamped", { targetReservation: "side:stamped" });
          for (const receipt of [behind, stamped]) yield* quiet(receipt, successor, held);
          yield* quiet(main, successor, answer("replayed", main, owner));
          yield* quiet(opener, successor, answer("replayed", opener, owner, "acknowledged"));
          yield* a.resolveStop(i, absent(successor, "stop-1", 1), []);
          yield* quiet(behind, successor, held);
          const release = yield* b.resume({
            instanceId: i,
            stopId: "stop-1",
            generation: 1,
            releaseId: "release-1",
            authority: human,
          });
          assert.strictEqual(release.outcome, "released");
          // Resume releases the hold only: the target still waits for main; another one claims.
          yield* quiet(behind, successor, blocked);
          assert.deepStrictEqual(
            yield* a.claim(stamped, successor, everyReceipt),
            answer("claimed", stamped, successor),
          );
          const sent = acceptedOf(main, "d-main");
          assert.strictEqual(yield* settle(b, main, successor, sent), "settled");
          assert.deepStrictEqual(
            yield* b.claim(behind, successor, everyReceipt),
            answer("claimed", behind, successor),
          );
          const last = yield* save(a, "last");
          yield* quiet(last, successor, blocked);
          return { successor, behind, last };
        }),
      );

      // Later handles derive the order from the rows alone.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const c = yield* FactoryIntakeStore.open(dbPath);
          const d = yield* FactoryIntakeStore.open(dbPath);
          const { successor, behind, last } = kept;
          assert.deepStrictEqual(yield* c.claim(last, successor, everyReceipt), blocked);
          const sent = acceptedOf(behind, "d-behind");
          assert.strictEqual(yield* settle(d, behind, successor, sent), "settled");
          assert.deepStrictEqual(
            yield* c.claim(last, successor, everyReceipt),
            answer("claimed", last, successor),
          );
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("proves a claim in a read snapshot and holds the writer only to recheck and insert", () =>
  Effect.gen(function* () {
    const { factoryDir } = yield* fixture;
    const i = "instance-1";
    type Owner = FactoryIntakeStore.FactoryOwnerProof;
    interface World {
      readonly right: Store;
      readonly owner: Owner;
      readonly a: Receipt;
      readonly b: Receipt;
      readonly m: Receipt;
      readonly input: Receipt;
      readonly proof: Owner;
      readonly path: string;
    }
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- A competing operation must run between two SQLite statements of the claim, inside its synchronous hook.
    const run = Effect.runSyncWith(yield* Effect.context<never>());
    const outcomeNow = (
      effect: Effect.Effect<
        FactoryIntakeStore.FactoryClaimResult,
        FactoryIntakeStore.FactoryIntakeStoreError
      >,
    ) =>
      run(
        Effect.match(effect, {
          onSuccess: ({ outcome }) => outcome,
          onFailure: (error) => (busyClaim(error) ? "busy" : "failed"),
        }),
      );
    const stopped = (w: World) =>
      assert.strictEqual(run(w.right.stop(i, "stop-1", person)).outcome, "recorded");
    const claimedA = (w: World) =>
      assert.strictEqual(run(w.right.claim(w.a, w.owner, everyReceipt)).outcome, "claimed");
    // Another handle acts while the claim reads its snapshot of A, the head of `main`; B is behind
    // A and M is another factory's. Each row: the claim's answer, the rows left, then B and A.
    const races: ReadonlyArray<{
      readonly event: string;
      readonly act: (w: World) => void;
      readonly answer: "claimed" | "replayed" | "refused" | "held" | "stale" | "unready";
      readonly rows: ReadonlyArray<string>;
      readonly later: string;
      readonly again: string;
    }> = [
      {
        event: "none",
        act: () => undefined,
        answer: "claimed",
        rows: ["a:claimed:1"],
        later: "blocked",
        again: "replayed",
      },
      { event: "stop", act: stopped, answer: "held", rows: [], later: "held", again: "held" },
      {
        event: "takeover",
        act: (w) => {
          const next = run(w.right.adoptOwner(i, { epoch: "epoch-2", expectedOrdinal: 1 }));
          if (next.outcome !== "adopted") return assert.fail(next.outcome);
          run(ready(w.right, next.owner));
        },
        answer: "stale",
        rows: [],
        later: "blocked",
        again: "claimed",
      },
      {
        event: "claim",
        act: claimedA,
        answer: "replayed",
        rows: ["a:claimed:1"],
        later: "blocked",
        again: "replayed",
      },
      {
        event: "claim-settle",
        act: (w) => {
          claimedA(w);
          const refused = delivered(w.a, { outcome: "refused", reason: "invalid-receipt" });
          assert.strictEqual(run(w.right.settle(w.a, w.owner, refused)).outcome, "settled");
        },
        answer: "refused",
        rows: ["a:refused:1"],
        later: "claimed",
        again: "replayed",
      },
      {
        event: "claim-stop",
        act: (w) => {
          claimedA(w);
          stopped(w);
        },
        answer: "replayed",
        rows: ["a:claimed:1"],
        later: "held",
        again: "replayed",
      },
      {
        event: "stop-resume",
        act: (w) => {
          stopped(w);
          assert.strictEqual(
            run(w.right.resolveStop(i, absent(w.owner, "stop-1", 1), [])).outcome,
            "resolved",
          );
          const request = {
            instanceId: i,
            stopId: "stop-1",
            generation: 1,
            releaseId: "release-1",
            authority: human,
          };
          assert.strictEqual(run(w.right.resume(request)).outcome, "released");
        },
        answer: "claimed",
        rows: ["a:claimed:1"],
        later: "blocked",
        again: "replayed",
      },
      {
        event: "unrelated-claim",
        act: (w) =>
          assert.strictEqual(run(w.right.claim(w.m, w.owner, everyReceipt)).outcome, "claimed"),
        answer: "claimed",
        rows: ["m:claimed:1", "a:claimed:1"],
        later: "blocked",
        again: "replayed",
      },
      {
        event: "later-receipt",
        act: (w) => void run(save(w.right, "c")),
        answer: "claimed",
        rows: ["a:claimed:1"],
        later: "blocked",
        again: "replayed",
      },
      {
        event: "later-claim",
        act: (w) =>
          assert.strictEqual(outcomeNow(w.right.claim(w.b, w.owner, everyReceipt)), "blocked"),
        answer: "claimed",
        rows: ["a:claimed:1"],
        later: "blocked",
        again: "replayed",
      },
      {
        event: "readiness-lost",
        act: (w) => damageReadiness(w.path, "delete"),
        answer: "unready",
        rows: [],
        later: "unready",
        again: "unready",
      },
      {
        event: "readiness-replaced",
        act: (w) => damageReadiness(w.path, "replace"),
        answer: "unready",
        rows: [],
        later: "blocked",
        again: "claimed",
      },
      {
        event: "changed-input",
        act: (w) => {
          Object.assign(w.input, w.b);
          Object.assign(w.proof, { epoch: "epoch-other" });
        },
        answer: "claimed",
        rows: ["a:claimed:1"],
        later: "blocked",
        again: "replayed",
      },
    ];

    for (const race of races)
      yield* Effect.scoped(
        Effect.gen(function* () {
          const dbPath = NodePath.join(factoryDir, `${race.event}.sqlite`);
          const left = yield* FactoryIntakeStore.open(dbPath);
          const right = yield* FactoryIntakeStore.open(dbPath);
          const claimant = yield* connectionOf(left);
          yield* connectionOf(right);
          const writer = yield* writerOf(dbPath);
          const e1 = yield* left.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
          if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
          const owner = e1.owner;
          yield* ready(right, owner);
          const a = yield* save(left, "a");
          const m = yield* save(left, "m", { factoryId: "factory-2" });
          const b = yield* save(right, "b");
          const limits = charged(dbPath, i);
          const world: World = {
            right,
            owner,
            a,
            b,
            m,
            input: { ...a },
            proof: { ...owner },
            path: dbPath,
          };
          const during: {
            scan?: { snapshot: boolean; writer: boolean };
            write?: { writer: boolean; later: string; rival: string };
          } = {};
          const answer = yield* intercepting(
            (db, sql) => {
              if (db !== claimant) return;
              if (during.scan === undefined && sql.includes("octet_length(r.receipt_id)")) {
                during.scan = { snapshot: claimant.isTransaction, writer: reserves(writer) };
                if (during.scan.writer) race.act(world);
              }
              if (
                during.write === undefined &&
                sql.startsWith("INSERT INTO factory_intake_delivery")
              )
                during.write = {
                  writer: reserves(writer),
                  later: outcomeNow(right.claim(b, owner, everyReceipt)),
                  rival: outcomeNow(right.claim(a, owner, everyReceipt)),
                };
            },
            left.claim(world.input, world.proof, limits),
          );

          // Another connection took the writer during the scan, and none during the insert; a
          // read-only claim still answered then, and a rival insert failed at once.
          assert.deepStrictEqual(during.scan, { snapshot: true, writer: true }, race.event);
          assert.deepStrictEqual(
            during.write,
            race.answer === "claimed"
              ? { writer: false, later: "blocked", rival: "busy" }
              : undefined,
            race.event,
          );
          const disposition = (refusal: "invalid-receipt" | null) => ({
            receiptId: a.receiptId,
            sequence: a.sequence,
            state: refusal === null ? ("claimed" as const) : ("refused" as const),
            refusal,
          });
          assert.deepStrictEqual<unknown>(
            answer,
            {
              claimed: { outcome: "claimed", disposition: disposition(null), claimOwner: owner },
              replayed: { outcome: "replayed", disposition: disposition(null), claimOwner: owner },
              refused: {
                outcome: "replayed",
                disposition: disposition("invalid-receipt"),
                claimOwner: owner,
              },
              held: { outcome: "held", holdGeneration: 1 },
              stale: { outcome: "stale", reason: "owner" },
              unready: { outcome: "unready" },
            }[race.answer],
            race.event,
          );
          const names = new Map([a, b, m].map((receipt) => [receipt.receiptId, receipt.requestId]));
          assert.deepStrictEqual(
            readRows(
              dbPath,
              "SELECT receipt_id, state, claim_owner_ordinal FROM factory_intake_delivery ORDER BY rowid",
            ).map(
              (row) =>
                `${names.get(String(row.receipt_id))}:${row.state}:${row.claim_owner_ordinal}`,
            ),
            race.rows,
            race.event,
          );
          // The writer is free the moment the claim returns; later claims see what it left.
          assert.isTrue(reserves(writer), race.event);
          const current = (yield* right.inspect(i)).owner ?? assert.fail("no owner");
          const now = charged(dbPath, i);
          assert.deepStrictEqual(
            [outcomeNow(right.claim(b, current, now)), outcomeNow(right.claim(a, current, now))],
            [race.later, race.again],
            race.event,
          );
        }),
      );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("upgrades an authentic v1 copy into a new v2 file and refuses anything else", () =>
  Effect.gen(function* () {
    const { factoryDir, attachment } = yield* fixture;
    const source = NodePath.join(factoryDir, "v1-copy.sqlite");
    const target = NodePath.join(factoryDir, "intake-v2.sqlite");
    writeV1(source, attachment);
    const sourceBytes = NodeFS.readFileSync(source);
    const v1Receipts = readRows(
      source,
      "SELECT * FROM factory_intake_receipt ORDER BY receipt_id",
      true,
    );
    const listing = (directory = factoryDir) => NodeFS.readdirSync(directory).toSorted();

    const upgraded = yield* FactoryIntakeStore.upgradeV1Copy(source, target);
    assert.deepStrictEqual(NodeFS.readFileSync(source), sourceBytes);
    assert.deepStrictEqual(listing(), ["intake-v2.sqlite", "v1-copy.sqlite"]);
    assert.deepStrictEqual(
      readRows(target, "SELECT * FROM factory_intake_receipt ORDER BY receipt_id"),
      v1Receipts,
    );
    assert.deepStrictEqual(
      ["attempt", "conflict", "policy", "revocation"].flatMap((table) =>
        readRows(target, `SELECT * FROM factory_accounting_${table}`),
      ),
      [],
    );
    assert.deepStrictEqual(readRows(target, "SELECT * FROM factory_intake_observation"), []);
    assert.deepStrictEqual(readRows(target, "SELECT * FROM factory_intake_cancellation"), []);

    yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(target);
        const control = yield* store.inspect("instance-1");
        assert.strictEqual(control.storeIncarnation, upgraded.storeIncarnation);
        assert.deepStrictEqual(
          [control.generation, control.releasedGeneration, control.holdGeneration, control.owner],
          [1, 0, 1, null],
        );
        assert.deepStrictEqual(control.stops, [
          {
            instanceId: "instance-1",
            stopId: "stop-1",
            generation: 1,
            sequence: 2,
            actor: schedule,
            status: "pending",
          },
        ]);
        assert.deepStrictEqual(
          control.receipts.map((receipt) => [
            receipt.receiptId,
            receipt.sequence,
            receipt.heldByGeneration,
            receipt.releaseEligible,
          ]),
          [
            ["receipt-1", 1, null, true],
            ["receipt-2", 3, 1, false],
          ],
        );
        assert.deepStrictEqual(yield* store.stagedReferences(), new Set([attachment.stagedId]));
        // An upgraded copy carries no claims and no readiness: its receipts are saved, none is
        // claimable unowned, and its first owner starts unready.
        assert.deepStrictEqual(readRows(target, "SELECT * FROM factory_intake_delivery"), []);
        assert.deepStrictEqual(readRows(target, "SELECT * FROM factory_intake_readiness"), []);
        assert.deepStrictEqual(yield* store.lookup(envelope({ requestId: "r1" })), {
          outcome: "found",
          disposition: { receiptId: "receipt-1", sequence: 1, state: "saved", refusal: null },
        });
        const v1Owner = {
          storeIncarnation: upgraded.storeIncarnation,
          instanceId: "instance-1",
          epoch: "epoch-1",
          ordinal: 1,
        };
        const [first] = control.receipts;
        if (first === undefined) return assert.fail("missing receipt");
        assert.deepStrictEqual(yield* store.claim(first, v1Owner, everyReceipt), {
          outcome: "stale",
          reason: "owner",
        });
        // Replay, duplicate Stop and sequencing continue exactly where v1 left them.
        const replay = yield* store.replay(envelope({ requestId: "r1" }));
        assert.strictEqual(replay?.outcome === "replayed" && replay.receipt.receiptId, "receipt-1");
        assert.deepStrictEqual(yield* store.stop("instance-1", "stop-1", person), {
          outcome: "replayed",
          stop: control.stops[0],
        });
        const next = yield* store.stop("instance-1", "stop-2", person);
        assert.deepStrictEqual([next.stop.generation, next.stop.sequence], [2, 4]);
        assert.strictEqual((yield* store.inspect("instance-2")).holdGeneration, 1);
      }),
    );

    // A read-only source directory gains nothing, not even a lock file.
    const readOnly = NodePath.join(factoryDir, "read-only");
    NodeFS.mkdirSync(readOnly);
    writeV1(NodePath.join(readOnly, "v1.sqlite"), attachment);
    yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.chmodSync(readOnly, 0o555)),
      () => Effect.sync(() => NodeFS.chmodSync(readOnly, 0o755)),
    );
    const fromReadOnly = NodePath.join(factoryDir, "from-read-only.sqlite");
    yield* FactoryIntakeStore.upgradeV1Copy(NodePath.join(readOnly, "v1.sqlite"), fromReadOnly);
    assert.deepStrictEqual(listing(readOnly), ["v1.sqlite"]);
    NodeFS.rmSync(fromReadOnly);

    // A target must be free of the file and every SQLite companion, or a stale journal could
    // roll the new file back on its first open. Nothing found there is removed.
    const fresh = NodePath.join(factoryDir, "fresh.sqlite");
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      NodeFS.writeFileSync(`${fresh}${suffix}`, "stale companion");
      const before = listing();
      assert.strictEqual(
        yield* refusalOf(FactoryIntakeStore.upgradeV1Copy(source, fresh)),
        "target-exists",
        suffix,
      );
      assert.deepStrictEqual(listing(), before, suffix);
      assert.strictEqual(NodeFS.readFileSync(`${fresh}${suffix}`, "utf8"), "stale companion");
      NodeFS.rmSync(`${fresh}${suffix}`);
    }

    // A source with pages or a handle outside its main file is not a closed, complete copy.
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      NodeFS.writeFileSync(`${source}${suffix}`, "outside the copy");
      const before = listing();
      assert.strictEqual(
        yield* refusalOf(FactoryIntakeStore.upgradeV1Copy(source, fresh)),
        "incomplete",
        suffix,
      );
      assert.deepStrictEqual(listing(), before, suffix);
      NodeFS.rmSync(`${source}${suffix}`);
    }
    const live = new NodeSqlite.DatabaseSync(source);
    try {
      live.prepare("SELECT count(*) FROM factory_intake_receipt").get();
      assert.strictEqual(
        yield* refusalOf(FactoryIntakeStore.upgradeV1Copy(source, fresh)),
        "incomplete",
      );
    } finally {
      live.close();
    }
    assert.deepStrictEqual(NodeFS.readFileSync(source), sourceBytes);
    assert.isFalse(NodeFS.existsSync(fresh));

    // A published file is never overwritten, and a v2 file is not a v1 copy.
    const published = NodeFS.readFileSync(target);
    assert.strictEqual(
      yield* refusalOf(FactoryIntakeStore.upgradeV1Copy(source, target)),
      "target-exists",
    );
    assert.deepStrictEqual(NodeFS.readFileSync(target), published);
    assert.strictEqual(
      yield* refusalOf(
        FactoryIntakeStore.upgradeV1Copy(target, NodePath.join(factoryDir, "again.sqlite")),
      ),
      "unknown-version",
    );

    const garbage = NodePath.join(factoryDir, "garbage.sqlite");
    NodeFS.writeFileSync(garbage, "not a database ".repeat(40));
    const beforeGarbage = listing();
    assert.strictEqual(
      yield* refusalOf(FactoryIntakeStore.upgradeV1Copy(garbage, fresh)),
      "foreign",
    );
    assert.deepStrictEqual(listing(), beforeGarbage);
    NodeFS.rmSync(garbage);

    // Anything but an exact, consistent v1 file is refused before a target exists.
    const refusals: ReadonlyArray<readonly [string, string]> = [
      ["PRAGMA application_id = 7", "foreign"],
      ["PRAGMA user_version = 2", "unknown-version"],
      ["DROP TABLE factory_intake_envelope", "incomplete"],
      ["CREATE TABLE factory_intake_extra (id INTEGER)", "incomplete"],
      ["CREATE INDEX factory_intake_extra ON factory_intake_receipt (body)", "incomplete"],
      [
        "UPDATE factory_intake_stop SET status = 'resolved' WHERE stop_id = 'stop-1'",
        "inconsistent",
      ],
      ["UPDATE factory_intake_stop SET actor_kind = 'robot'", "inconsistent"],
      // A blank identity could never be resolved or released after the upgrade.
      [
        "UPDATE factory_intake_stop SET actor_id = ' ' WHERE instance_id = 'instance-2'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_stop SET stop_id = ' ' WHERE instance_id = 'instance-2'",
        "inconsistent",
      ],
      [
        "PRAGMA foreign_keys = OFF; UPDATE factory_intake_instance SET instance_id = ' ' WHERE instance_id = 'instance-2'; UPDATE factory_intake_stop SET instance_id = ' ' WHERE instance_id = 'instance-2'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_stop SET generation = 2 WHERE instance_id = 'instance-2'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_instance SET last_generation = 2 WHERE instance_id = 'instance-2'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_instance SET last_generation = '1x' WHERE instance_id = 'instance-2'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_instance SET last_sequence = 4 WHERE instance_id = 'instance-1'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_receipt SET body = 'changed' WHERE request_id = 'r2'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_receipt SET request_id = 'other' WHERE request_id = 'r2'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_receipt SET held_by_generation = NULL WHERE request_id = 'r2'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_receipt SET held_by_generation = 1 WHERE request_id = 'r1'",
        "inconsistent",
      ],
      [
        "UPDATE factory_intake_receipt SET release_eligible = 1 WHERE request_id = 'r2'",
        "inconsistent",
      ],
      ["DELETE FROM factory_intake_envelope WHERE receipt_id = 'receipt-1'", "inconsistent"],
      ["UPDATE factory_intake_envelope SET delivery_state = 'sent'", "inconsistent"],
    ];
    for (const [index, [damage, reason]] of refusals.entries()) {
      const damaged = NodePath.join(factoryDir, `damaged-${index}.sqlite`);
      writeV1(damaged, attachment, damage);
      const bytes = NodeFS.readFileSync(damaged);
      const before = listing();
      assert.strictEqual(
        yield* refusalOf(
          FactoryIntakeStore.upgradeV1Copy(damaged, NodePath.join(factoryDir, `out-${index}`)),
        ),
        reason,
        damage,
      );
      assert.deepStrictEqual(NodeFS.readFileSync(damaged), bytes, damage);
      assert.deepStrictEqual(listing(), before, damage);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("checks the account before a claim and writes nothing unless it claims", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* fixture;
    const i = "instance-1";
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- A Stop must commit inside the gate's synchronous eligibility read.
    const run = Effect.runSyncWith(yield* Effect.context<never>());
    const store = yield* FactoryIntakeStore.open(dbPath);
    const other = yield* FactoryIntakeStore.open(dbPath);
    const first = yield* save(store, "first");
    const apart = yield* save(store, "apart", { factoryId: "factory-2" });
    const e1 = yield* store.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
    if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
    const owner = e1.owner;
    yield* ready(store, owner);

    const payer = { kind: "directApi", ref: "payer-1" } as const;
    const expected = { payer, routeId: "route-1", providerInstanceId: "provider-1" };
    let generation = 0;
    const eligible = (change: Record<string, unknown> = {}) => ({
      kind: "eligible" as const,
      providerInstanceId: "provider-1",
      routeId: "route-1",
      payer,
      grant: { ref: "grant-1", expiresAt: 100_000 },
      generation,
      epoch: "epoch-1",
      ...change,
    });
    const wait = (reason: unknown, recheckAt?: unknown) => ({ kind: "wait", reason, recheckAt });
    const gateOf = (
      verdict: unknown,
      change: Record<string, unknown> = {},
    ): FactoryIntakeStore.FactoryClaimGate =>
      ({
        conversationIdle: true,
        now: () => 1_000,
        eligibility: () => (typeof verdict === "function" ? verdict() : verdict),
        expected,
        ...change,
      }) as never;
    const refused = (detail: string) =>
      ({ outcome: "refused", reason: "ineligible", detail }) as const;
    const waiting = (reason: string, detail: string, recheckAt: number | null = null) => ({
      outcome: "waiting",
      reason,
      detail,
      recheckAt,
    });
    const throwing = () => {
      throw new Error("synthetic reader failure");
    };

    // Each row: the gate and the answer; none writes a row anywhere, and the receipt stays the head.
    const rows: ReadonlyArray<readonly [FactoryIntakeStore.FactoryClaimGate, unknown]> = [
      [gateOf(eligible(), { conversationIdle: false }), { outcome: "busy" }],
      [gateOf(eligible(), { conversationIdle: () => false }), { outcome: "busy" }],
      [gateOf(eligible(), { conversationIdle: throwing }), refused("gate-error")],
      [gateOf(wait("sign-in-required")), waiting("sign-in", "sign-in-required")],
      [gateOf(wait("account-changed", 5_000)), waiting("sign-in", "account-changed", 5_000)],
      [gateOf(wait("grant-revoked")), waiting("grant", "grant-revoked")],
      [gateOf(wait("grant-expired", null)), waiting("grant", "grant-expired")],
      [gateOf(wait("no-grant")), waiting("grant", "no-grant")],
      [gateOf(wait("quota-exhausted", 5_000)), waiting("quota", "quota-exhausted", 5_000)],
      // A recheck time that is not ahead of the check is no recheck time.
      [gateOf(wait("quota-exhausted", 1_000)), waiting("quota", "quota-exhausted")],
      [gateOf(wait("quota-unknown", 999)), waiting("quota", "quota-unknown")],
      [gateOf(wait("quota-exhausted", 5_000.5)), waiting("quota", "quota-exhausted")],
      [gateOf(wait("toString")), refused("toString")],
      [gateOf(wait("__proto__")), refused("__proto__")],
      [gateOf(wait("binding-missing")), refused("binding-missing")],
      [gateOf(wait(42)), refused("unknown")],
      [
        gateOf(eligible({ payer: { kind: "account", ref: "payer-1" } })),
        { outcome: "refused", reason: "wrong-payer" },
      ],
      [
        gateOf(eligible({ payer: { kind: "directApi", ref: "payer-2" } })),
        { outcome: "refused", reason: "wrong-payer" },
      ],
      [gateOf(eligible({ routeId: "route-2" })), { outcome: "refused", reason: "wrong-payer" }],
      [
        gateOf(eligible({ providerInstanceId: "provider-2" })),
        { outcome: "refused", reason: "wrong-payer" },
      ],
      [gateOf(eligible({ generation: 1 })), refused("stale-eligibility")],
      [gateOf(eligible({ epoch: "epoch-2" })), refused("stale-eligibility")],
      [
        gateOf(eligible({ grant: { ref: "grant-1", expiresAt: 1_000 } })),
        refused("stale-eligibility"),
      ],
      [gateOf(eligible({ grant: undefined })), refused("stale-eligibility")],
      [gateOf(throwing), refused("gate-error")],
    ];
    const head = (receipt: Receipt) =>
      ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        state: "candidate",
        refusal: null,
      }) as const;
    const candidate = { outcome: "observed", heads: [head(first), head(apart)] } as const;
    for (const [index, [gate, answer]] of rows.entries()) {
      const before = everything(dbPath);
      assert.deepStrictEqual(
        yield* store.claim(first, owner, everyReceipt, gate),
        answer,
        `${index}`,
      );
      assert.deepStrictEqual(everything(dbPath), before, `${index}`);
    }
    assert.deepStrictEqual(yield* store.deliveryHeads(i, owner, everyReceipt), candidate);
    assert.deepStrictEqual(
      [
        "sign-in-required",
        "grant-mismatch",
        "quota-unknown",
        "toString",
        "__proto__",
        "hasOwnProperty",
        "constructor",
        "grant",
        undefined,
        7,
      ].map(FactoryControl.waitCategoryOf),
      [
        "sign-in",
        "grant",
        "quota",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ],
    );

    // A Stop committed while the gate reads eligibility wins over the eligible answer.
    const stopInside = gateOf(() => {
      assert.strictEqual(run(other.stop(i, "stop-1", person)).outcome, "recorded");
      return eligible();
    });
    assert.deepStrictEqual(yield* store.claim(first, owner, everyReceipt, stopInside), {
      outcome: "held",
      holdGeneration: 1,
    });
    assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_delivery"), []);
    // An active Stop holds the waiting receipt even once eligibility returns.
    assert.deepStrictEqual(yield* store.claim(first, owner, everyReceipt, gateOf(eligible())), {
      outcome: "held",
      holdGeneration: 1,
    });
    assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_delivery"), []);

    // A Stop and its Resume between the check and the insert change the generation it proved.
    yield* store.resolveStop(i, absent(owner, "stop-1", 1), []);
    const resumeOf = (stopId: string, at: number) => ({
      instanceId: i,
      stopId,
      generation: at,
      releaseId: `release-${at}`,
      authority: human,
    });
    yield* store.resume(resumeOf("stop-1", 1));
    generation = 1;
    const stopAndResume = gateOf(() => {
      run(other.stop(i, "stop-2", person));
      run(other.resolveStop(i, absent(owner, "stop-2", 2), []));
      run(other.resume(resumeOf("stop-2", 2)));
      return eligible();
    });
    assert.deepStrictEqual(
      yield* store.claim(first, owner, everyReceipt, stopAndResume),
      refused("generation-changed"),
    );
    assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_delivery"), []);

    // Eligible for the current owner and generation: the same claim claims once, then replays.
    generation = 2;
    const claimed = yield* store.claim(first, owner, everyReceipt, gateOf(eligible()));
    assert.strictEqual(claimed.outcome, "claimed");
    assert.deepStrictEqual(
      yield* store.claim(first, owner, everyReceipt, gateOf(wait("quota-exhausted"))),
      {
        ...claimed,
        outcome: "replayed",
      },
    );
    // Without a gate, a claim is exactly as before.
    assert.strictEqual((yield* store.claim(apart, owner, everyReceipt)).outcome, "claimed");
    assert.strictEqual(readRows(dbPath, "SELECT * FROM factory_intake_delivery").length, 2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "cancels a saved receipt only for a person and only before any claim, and the next moves up",
  () =>
    Effect.gen(function* () {
      const { dbPath } = yield* fixture;
      const i = "instance-1";
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- A cancel must commit inside the gate's synchronous eligibility read.
      const run = Effect.runSyncWith(yield* Effect.context<never>());
      const store = yield* FactoryIntakeStore.open(dbPath);
      const other = yield* FactoryIntakeStore.open(dbPath);
      const e1 = yield* store.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
      if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
      const owner = e1.owner;
      yield* ready(store, owner);
      const r1 = yield* save(store, "r1");
      const r2 = yield* save(store, "r2");
      const foreign = yield* save(store, "foreign", { instanceId: "instance-2" });
      const request = (receiptId: string, cancelId: string, authority: unknown, instanceId = i) =>
        ({
          instanceId,
          cancelId,
          receiptId,
          authority,
        }) as FactoryIntakeStore.FactoryCancelReceiptRequest;
      const cancel = (receipt: Receipt, cancelId: string, authority: unknown = human) =>
        store.cancelReceipt(request(receipt.receiptId, cancelId, authority));
      const cancellation = (receipt: Receipt, cancelId: string) => ({
        instanceId: i,
        cancelId,
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        authority: human,
      });
      type State = FactoryIntakeStore.FactoryDeliveryDisposition["state"];
      type Refusal = FactoryIntakeStore.FactoryDeliveryRefusal | null;
      const disposition = (receipt: Receipt, state: State, refusal: Refusal = null) => ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        state,
        refusal,
      });
      const head = (receipt: Receipt) => ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        state: "candidate" as const,
        refusal: null,
      });
      const cancelled = () => readRows(dbPath, "SELECT * FROM factory_intake_cancellation").length;
      const deliveries = () => readRows(dbPath, "SELECT * FROM factory_intake_delivery").length;

      // Agents, schedules and blank identities cannot be expressed; nothing is written.
      const before = everything(dbPath);
      for (const authority of [
        { kind: "agent", actorId: "agent-1", sessionId: "session-1" },
        { kind: "schedule", actorId: "schedule-1", sessionId: "session-1" },
        { ...human, actorId: "" },
        { ...human, sessionId: "" },
        { ...human, actorId: " " },
      ]) {
        const refused = yield* Effect.flip(cancel(r1, "cancel-1", authority));
        assert.strictEqual(refused._tag, "FactoryIntakeStoreError", JSON.stringify(authority));
      }
      assert.deepStrictEqual(everything(dbPath), before);

      // A person cancels the waiting head: it stays in history as cancelled and the next moves up.
      assert.deepStrictEqual(yield* cancel(r1, "cancel-1"), {
        outcome: "cancelled",
        cancellation: cancellation(r1, "cancel-1"),
      });
      assert.deepStrictEqual(
        (yield* store.inspect(i)).receipts.map((receipt) => receipt.receiptId),
        [r1.receiptId, r2.receiptId],
      );
      assert.deepStrictEqual(yield* store.cancellations(i), [cancellation(r1, "cancel-1")]);
      assert.deepStrictEqual(yield* store.lookup(at("r1")), {
        outcome: "found",
        disposition: disposition(r1, "cancelled"),
      });
      assert.deepStrictEqual(yield* store.deliveryHeads(i, owner, everyReceipt), {
        outcome: "observed",
        heads: [head(r2)],
      });

      // Only the exact retry replays; anything else under a used ID or for a cancelled receipt conflicts.
      const settledBefore = everything(dbPath);
      assert.deepStrictEqual(yield* cancel(r1, "cancel-1"), {
        outcome: "replayed",
        cancellation: cancellation(r1, "cancel-1"),
      });
      const rows: ReadonlyArray<
        readonly [FactoryIntakeStore.FactoryCancelReceiptRequest, "conflict" | "unknown"]
      > = [
        [request(r2.receiptId, "cancel-1", human), "conflict"],
        [request(r1.receiptId, "cancel-1", { ...human, actorId: "user-2" }), "conflict"],
        [request(r1.receiptId, "cancel-1", { ...human, sessionId: "session-2" }), "conflict"],
        [request(r1.receiptId, "cancel-2", human), "conflict"],
        [request("receipt-missing", "cancel-3", human), "unknown"],
        [request(foreign.receiptId, "cancel-3", human), "unknown"],
        [request(r2.receiptId, "cancel-3", human, "instance-2"), "unknown"],
      ];
      for (const [input, outcome] of rows)
        assert.deepStrictEqual(
          yield* store.cancelReceipt(input),
          { outcome },
          JSON.stringify(input),
        );
      assert.deepStrictEqual(everything(dbPath), settledBefore);

      // A cancelled receipt is never claimed or settled, and its original request only replays.
      assert.deepStrictEqual(yield* store.claim(r1, owner, everyReceipt), { outcome: "cancelled" });
      assert.deepStrictEqual(
        yield* store.settle(r1, owner, delivered(r1, acceptedOf(r1, "delivery-1"))),
        { outcome: "unclaimed" },
      );
      assert.deepStrictEqual(yield* store.accept(at("r1")), { outcome: "replayed", receipt: r1 });
      assert.deepStrictEqual(everything(dbPath), settledBefore);

      // Once a claim handed a receipt over, cancelling says so in every state and writes nothing.
      assert.strictEqual((yield* store.claim(r2, owner, everyReceipt)).outcome, "claimed");
      const handedOver = (receipt: Receipt, state: State, refusal: Refusal = null) =>
        Effect.map(cancel(receipt, `cancel-${receipt.requestId}`), (result) =>
          assert.deepStrictEqual(result, {
            outcome: "already-handed-over",
            disposition: disposition(receipt, state, refusal),
          }),
        );
      yield* handedOver(r2, "claimed");
      yield* store.settle(r2, owner, delivered(r2, acceptedOf(r2, "delivery-2")));
      yield* handedOver(r2, "acknowledged");
      const r3 = yield* save(store, "r3");
      assert.strictEqual((yield* store.claim(r3, owner, everyReceipt)).outcome, "claimed");
      yield* store.settle(
        r3,
        owner,
        delivered(r3, { outcome: "refused", reason: "invalid-receipt" }),
      );
      yield* handedOver(r3, "refused", "invalid-receipt");
      assert.deepStrictEqual([cancelled(), deliveries()], [1, 2]);

      // A cancel committed while the claim reads eligibility wins: nothing is claimed, the next moves up.
      const r4 = yield* save(store, "r4");
      const r5 = yield* save(store, "r5");
      const payer = { kind: "directApi", ref: "payer-1" } as const;
      const gate = {
        conversationIdle: true,
        now: () => 1_000,
        eligibility: () => {
          const inside = run(other.cancelReceipt(request(r4.receiptId, "cancel-r4", human)));
          assert.strictEqual(inside.outcome, "cancelled");
          return {
            kind: "eligible",
            providerInstanceId: "provider-1",
            routeId: "route-1",
            payer,
            grant: { ref: "grant-1", expiresAt: 100_000 },
            generation: 0,
            epoch: "epoch-1",
          } as const;
        },
        expected: { payer, routeId: "route-1", providerInstanceId: "provider-1" },
      } satisfies FactoryIntakeStore.FactoryClaimGate;
      assert.deepStrictEqual(yield* store.claim(r4, owner, everyReceipt, gate), {
        outcome: "cancelled",
      });
      assert.deepStrictEqual([cancelled(), deliveries()], [2, 2]);
      assert.deepStrictEqual(yield* store.deliveryHeads(i, owner, everyReceipt), {
        outcome: "observed",
        heads: [head(r5)],
      });
      assert.strictEqual((yield* store.claim(r5, owner, everyReceipt)).outcome, "claimed");
      assert.deepStrictEqual(yield* store.cancellations(i), [
        cancellation(r1, "cancel-1"),
        cancellation(r4, "cancel-r4"),
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "cancels behind a head, before an owner and under Stop, and counts it after a reopen",
  () =>
    Effect.gen(function* () {
      const { dbPath } = yield* fixture;
      const i = "instance-1";
      const request = (receipt: Receipt, cancelId: string) => ({
        instanceId: i,
        cancelId,
        receiptId: receipt.receiptId,
        authority: human,
      });
      const cancellation = (receipt: Receipt, cancelId: string) => ({
        instanceId: i,
        cancelId,
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        authority: human,
      });
      const head = (receipt: Receipt) => ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        state: "candidate" as const,
        refusal: null,
      });
      const found = (receipt: Receipt) => ({
        outcome: "found" as const,
        disposition: { ...head(receipt), state: "cancelled" as const },
      });

      // No owner yet, then an active Stop: cancelling prevents work, so neither waits for anything.
      const [b1, b2, b3, b4] = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          const b1 = yield* save(store, "b1");
          const b2 = yield* save(store, "b2");
          const b3 = yield* save(store, "b3");
          assert.strictEqual(
            (yield* store.cancelReceipt(request(b2, "cancel-b2"))).outcome,
            "cancelled",
          );
          yield* store.stop(i, "stop-1", person);
          const b4 = yield* save(store, "b4");
          assert.strictEqual(b4.heldByGeneration, 1);
          assert.strictEqual(
            (yield* store.cancelReceipt(request(b4, "cancel-b4"))).outcome,
            "cancelled",
          );
          return [b1, b2, b3, b4] as const;
        }),
      );

      const store = yield* FactoryIntakeStore.open(dbPath);
      const e1 = yield* store.adoptOwner(i, { epoch: "epoch-1", expectedOrdinal: 0 });
      if (e1.outcome !== "adopted") return assert.fail(`unexpected ${e1.outcome}`);
      const owner = e1.owner;
      yield* store.resolveStop(i, absent(owner, "stop-1", 1), []);
      yield* store.resume({
        instanceId: i,
        stopId: "stop-1",
        generation: 1,
        releaseId: "release-1",
        authority: human,
      });
      assert.deepStrictEqual(yield* store.cancellations(i), [
        cancellation(b2, "cancel-b2"),
        cancellation(b4, "cancel-b4"),
      ]);
      assert.deepStrictEqual(yield* store.lookup(at("b2")), found(b2));
      assert.deepStrictEqual(yield* store.lookup(at("b4")), found(b4));

      // A catalog fact for a cancelled receipt is a delivery T3 never claimed.
      const scope = { instanceId: i, storageId: "storage-1", owner, limits: everyReceipt };
      assert.deepStrictEqual(
        yield* store.deliveryCustody({
          ...scope,
          facts: [factOf(b2, "delivery-b2", "reserved", false)],
        }),
        {
          outcome: "contradicted",
          contradictions: [
            { receiptId: b2.receiptId, sequence: b2.sequence, reason: "missing-claim" },
          ],
        },
      );
      const counts = {
        fresh: 2,
        unreserved: 0,
        uncertain: 0,
        recoverable: 0,
        "pending-acknowledgement": 0,
        acknowledged: 0,
        refused: 0,
        "refused-unsupported": 0,
        "refused-uncertain": 0,
        "refused-admitted": 0,
        cancelled: 2,
      };
      assert.deepStrictEqual(yield* ready(store, owner), { outcome: "ready", counts, items: [] });

      // Cancelled behind the unresolved head, b2 never marks it out of order; after it, b3 moves up.
      const heads = () => store.deliveryHeads(i, owner, everyReceipt);
      assert.deepStrictEqual(yield* heads(), { outcome: "observed", heads: [head(b1)] });
      assert.strictEqual((yield* store.claim(b1, owner, everyReceipt)).outcome, "claimed");
      yield* store.settle(b1, owner, delivered(b1, acceptedOf(b1, "delivery-1")));
      assert.deepStrictEqual(yield* heads(), { outcome: "observed", heads: [head(b3)] });
      assert.strictEqual(
        (yield* store.cancelReceipt(request(b3, "cancel-b3"))).outcome,
        "cancelled",
      );
      assert.deepStrictEqual(yield* heads(), { outcome: "clear" });

      // A receipt both claimed and cancelled is no state this store writes; every read refuses it.
      legacyClaim(dbPath, b2, owner.ordinal);
      const operations: ReadonlyArray<Operation> = [
        store.lookup(at("b2")),
        heads(),
        store.cancellations(i),
        store.claim(b2, owner, everyReceipt),
      ];
      for (const operation of operations) {
        const cause = yield* Effect.match(operation, {
          onFailure: (error) => String(error.cause),
          onSuccess: () => "succeeded",
        });
        assert.include(cause, "Inconsistent Factory cancellation");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
