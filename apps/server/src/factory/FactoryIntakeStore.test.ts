// @effect-diagnostics nodeBuiltinImport:off - The test reads the intake file through a raw SQLite handle and stages fixture bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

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

const readRows = (dbPath: string, sql: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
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

          for (const change of [{ body: "split \ud800" }, { requestId: "id-\udc00" }]) {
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
      const person = { kind: "person", id: "user-1" } as const;
      const schedule = { kind: "schedule", id: "schedule-1" } as const;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const submitter = yield* FactoryIntakeStore.open(dbPath);
          const stopper = yield* FactoryIntakeStore.open(dbPath);

          assert.isTrue(yield* Effect.isFailure(stopper.stop("instance-\ud800", "stop", person)));
          assert.strictEqual((yield* submitter.inspect("instance-\ufffd")).holdGeneration, null);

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
    const { dbPath } = yield* fixture;
    const db = new NodeSqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA application_id = 123");
    db.close();
    assert.isTrue(yield* Effect.isFailure(Effect.scoped(FactoryIntakeStore.open(dbPath))));
    const unrelated = new NodeSqlite.DatabaseSync(dbPath);
    unrelated.exec("PRAGMA application_id = 0; CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    unrelated.close();
    for (const version of [0, 1, 2]) {
      const writer = new NodeSqlite.DatabaseSync(dbPath);
      writer.exec(`PRAGMA user_version = ${version}`);
      writer.close();
      const before = NodeFS.readFileSync(dbPath);
      assert.isTrue(yield* Effect.isFailure(Effect.scoped(FactoryIntakeStore.open(dbPath))));
      assert.deepStrictEqual(NodeFS.readFileSync(dbPath), before);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses an unknown stored Stop state instead of reporting contradictory holds", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* fixture;
    const store = yield* FactoryIntakeStore.open(dbPath);
    const input = envelope();
    yield* store.stop(input.instanceId, "stop", input.actor);
    const writer = new NodeSqlite.DatabaseSync(dbPath);
    writer.exec("UPDATE factory_intake_stop SET status = 'unknown'");
    writer.close();
    assert.isTrue(yield* Effect.isFailure(store.inspect(input.instanceId)));
    assert.isTrue(yield* Effect.isFailure(store.stop(input.instanceId, "stop", input.actor)));
    assert.isTrue(yield* Effect.isFailure(store.accept(input)));
    assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_receipt"), []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("rolls back failed submissions and Stops without consuming sequence numbers", () =>
  Effect.gen(function* () {
    const { dbPath, attachment } = yield* fixture;
    const input = envelope({ attachments: [attachment] });

    yield* Effect.scoped(
      Effect.gen(function* () {
        const first = yield* FactoryIntakeStore.open(dbPath);
        const second = yield* FactoryIntakeStore.open(dbPath);

        const injector = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
          (handle) => Effect.sync(() => handle.close()),
        );
        for (const byteSize of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0.5]) {
          assert.isTrue(
            yield* Effect.isFailure(
              first.accept({ ...input, attachments: [{ ...attachment, byteSize }] }),
            ),
          );
        }
        injector.exec(
          "CREATE TRIGGER inject_envelope_failure BEFORE INSERT ON factory_intake_envelope BEGIN SELECT RAISE(ABORT, 'injected envelope failure'); END;",
        );
        const failed = yield* Effect.exit(first.accept(input));
        assert.isTrue(Exit.isFailure(failed));

        for (const store of [first, second]) {
          const control = yield* store.inspect(input.instanceId);
          assert.deepStrictEqual(control, {
            instanceId: input.instanceId,
            holdGeneration: null,
            stops: [],
            receipts: [],
          });
        }
        assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_receipt"), []);
        assert.deepStrictEqual(readRows(dbPath, "SELECT * FROM factory_intake_instance"), []);

        injector.exec("DROP TRIGGER inject_envelope_failure;");
        const retried = yield* second.accept(input);
        assert.strictEqual(retried.outcome, "saved");
        if (retried.outcome === "conflict") return assert.fail("unexpected conflict");
        assert.strictEqual(retried.receipt.sequence, 1);
        injector.exec(
          "CREATE TRIGGER reject_stop BEFORE INSERT ON factory_intake_stop BEGIN SELECT RAISE(ABORT, 'stop failed'); END;",
        );
        assert.isTrue(yield* Effect.isFailure(first.stop(input.instanceId, "stop", input.actor)));
        assert.strictEqual((yield* second.inspect(input.instanceId)).holdGeneration, null);
        injector.exec("DROP TRIGGER reject_stop");
        const { stop } = yield* second.stop(input.instanceId, "stop", input.actor);
        assert.strictEqual(stop.generation, 1);
        assert.strictEqual(stop.sequence, 2);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
