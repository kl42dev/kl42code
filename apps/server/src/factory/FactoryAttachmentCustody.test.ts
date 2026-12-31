// @effect-diagnostics nodeBuiltinImport:off - The test stages synthetic uploads and inspects the private files and SQLite file directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { sweepStalePendingAttachments } from "../attachmentStore.ts";
import * as FactoryAttachmentCustody from "./FactoryAttachmentCustody.ts";
import * as FactoryIntakeStore from "./FactoryIntakeStore.ts";

const bytesA = Buffer.from("synthetic image bytes A\n", "utf8");
const bytesB = Buffer.from([0, 255, 1, 254, 10, 13, 0]);
const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const ORDINARY = "thread-1-00000000-0000-4000-8000-000000000001.png";
const CUSTODY_ID = /^factory-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-custody-" });
  const attachmentsDir = NodePath.join(root, "attachments");
  const factoryDir = NodePath.join(root, "factory");
  NodeFS.mkdirSync(attachmentsDir);
  NodeFS.mkdirSync(factoryDir);
  NodeFS.writeFileSync(NodePath.join(attachmentsDir, ORDINARY), bytesA);
  const custodyDir = NodePath.join(factoryDir, "attachments");
  let uploads = 0;
  return {
    root,
    attachmentsDir,
    custodyDir,
    dbPath: NodePath.join(factoryDir, "intake.sqlite"),
    /** Writes a pending upload the way `storeAttachmentUpload` names it. */
    upload: (bytes: Uint8Array, fileExtension?: string) => {
      uploads += 1;
      const pendingId = `pending-00000000-0000-4000-8000-${String(uploads).padStart(12, "0")}${fileExtension ? `-${fileExtension}` : ""}`;
      NodeFS.writeFileSync(
        NodePath.join(attachmentsDir, `${pendingId}.${fileExtension ?? "png"}`),
        bytes,
      );
      return { pendingId, sha256: sha256(bytes), byteSize: bytes.byteLength };
    },
    custodyFiles: () => NodeFS.readdirSync(custodyDir).toSorted(),
    readCustody: (stagedId: string) => NodeFS.readFileSync(NodePath.join(custodyDir, stagedId)),
    options: (store: FactoryAttachmentCustody.FactoryIntakeStoreHandle) => ({
      attachmentsDir,
      custodyDir,
      store,
    }),
  };
});

const admission = (
  overrides: Partial<FactoryAttachmentCustody.FactoryAdmission> = {},
): FactoryAttachmentCustody.FactoryAdmission => ({
  environmentId: "env-1",
  sourceNamespace: "client:web-1",
  requestId: "request-1",
  instanceId: "instance-1",
  factoryId: "factory-1",
  revisionId: "revision-1",
  targetReservation: "conversation:main",
  delivery: "followUp",
  body: "Review the attached screenshot.",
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
  "keeps verified bytes in private custody across a Stop, lost replies, expired originals and reopen",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const a = f.upload(bytesA);
      const b = f.upload(bytesB, "pdf");
      const input = admission({ attachments: [a, b] });

      const saved = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(f.dbPath);
          yield* store.stop(input.instanceId, "stop-1", input.actor);
          const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
          assert.deepStrictEqual(custody.reclaimed, []);

          const first = yield* custody.admit(input);
          if (first.outcome !== "saved") return assert.fail(`unexpected ${first.outcome}`);
          assert.deepStrictEqual(first.attachments, ["available", "available"]);
          assert.strictEqual(first.receipt.heldByGeneration, 1);
          const ids = first.receipt.attachments.map((ref) => ref.stagedId);
          for (const id of ids) assert.match(id, CUSTODY_ID);
          assert.notStrictEqual(ids[0], ids[1]);
          assert.deepStrictEqual(
            first.receipt.attachments.map((ref) => [ref.sha256, ref.byteSize]),
            [
              [a.sha256, a.byteSize],
              [b.sha256, b.byteSize],
            ],
          );
          assert.deepStrictEqual(f.custodyFiles(), ids.toSorted());
          assert.deepStrictEqual(f.readCustody(ids[0]!), bytesA);
          assert.deepStrictEqual(f.readCustody(ids[1]!), bytesB);
          assert.strictEqual(NodeFS.statSync(f.custodyDir).mode & 0o777, 0o700);
          assert.strictEqual(
            NodeFS.statSync(NodePath.join(f.custodyDir, ids[0]!)).mode & 0o777,
            0o400,
          );

          // A lost reply and a fresh upload handle with the same bytes both replay the receipt.
          const sameBytes = f.upload(bytesA);
          for (const retry of [input, { ...input, attachments: [sameBytes, b] }]) {
            assert.deepStrictEqual(yield* custody.admit(retry), {
              outcome: "replayed",
              receipt: first.receipt,
              attachments: ["available", "available"],
            });
          }
          assert.deepStrictEqual(f.custodyFiles(), ids.toSorted());
          return first.receipt;
        }),
      );

      // The ordinary 24-hour sweep removes every original; custody is outside its directory.
      for (const name of NodeFS.readdirSync(f.attachmentsDir)) {
        NodeFS.utimesSync(NodePath.join(f.attachmentsDir, name), 1_000, 1_000);
      }
      const swept = sweepStalePendingAttachments({
        attachmentsDir: f.attachmentsDir,
        nowMs: 1_000_000 + 25 * 60 * 60 * 1000,
      });
      assert.strictEqual(swept.deleted, 3);
      assert.deepStrictEqual(NodeFS.readdirSync(f.attachmentsDir), [ORDINARY]);

      const savedIds = saved.attachments.map((ref) => ref.stagedId);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(f.dbPath);
          const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
          assert.deepStrictEqual(custody.reclaimed, []);
          assert.deepStrictEqual(yield* custody.admit(input), {
            outcome: "replayed",
            receipt: saved,
            attachments: ["available", "available"],
          });

          // Changed bytes under the same key conflict and leave the winning bytes alone.
          const changed = f.upload(Buffer.from("changed payload"));
          assert.deepStrictEqual(yield* custody.admit({ ...input, attachments: [changed, b] }), {
            outcome: "conflict",
            receiptId: saved.receiptId,
          });
          assert.deepStrictEqual((yield* store.inspect(input.instanceId)).receipts, [saved]);
        }),
      );

      const reopened = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(f.dbPath);
          const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
          return { reclaimed: custody.reclaimed, control: yield* store.inspect(input.instanceId) };
        }),
      );
      assert.strictEqual(reopened.reclaimed.length, 1);
      assert.notInclude(savedIds, reopened.reclaimed[0]);
      assert.deepStrictEqual(reopened.control.receipts, [saved]);
      assert.deepStrictEqual(f.custodyFiles(), savedIds.toSorted());
      assert.deepStrictEqual(f.readCustody(savedIds[0]!), bytesA);
      assert.deepStrictEqual(f.readCustody(savedIds[1]!), bytesB);
      assert.deepStrictEqual(
        readRows(f.dbPath, "SELECT receipt_id, envelope_json FROM factory_intake_receipt").map(
          (row) => [
            row.receipt_id,
            (JSON.parse(String(row.envelope_json)) as FactoryIntakeStore.FactoryIntakeEnvelope)
              .attachments,
          ],
        ),
        [[saved.receiptId, saved.attachments]],
      );
      assert.deepStrictEqual(
        NodeFS.readFileSync(NodePath.join(f.attachmentsDir, ORDINARY)),
        bytesA,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses unverifiable attachments without a receipt and reclaims partial copies", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const good = f.upload(bytesA);
    const goodPath = NodePath.join(f.attachmentsDir, `${good.pendingId}.png`);
    const cases: ReadonlyArray<
      readonly [
        string,
        ReadonlyArray<FactoryAttachmentCustody.FactoryPendingAttachment>,
        string,
        number | undefined,
      ]
    > = [
      ["wrong-digest", [{ ...good, sha256: sha256(bytesB) }], "mismatch", 0],
      ["short-claim", [{ ...good, byteSize: good.byteSize - 1 }], "mismatch", 0],
      [
        "missing-upload",
        [good, { ...good, pendingId: "pending-00000000-0000-4000-8000-0000000000ff" }],
        "missing",
        1,
      ],
      ["ordinary-attachment", [{ ...good, pendingId: ORDINARY.slice(0, -4) }], "invalid", 0],
      ["traversal", [{ ...good, pendingId: `../attachments/${good.pendingId}` }], "invalid", 0],
      ["uppercase-digest", [{ ...good, sha256: good.sha256.toUpperCase() }], "invalid", 0],
      ["oversize", [{ ...good, byteSize: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1 }], "invalid", 0],
      [
        "too-many",
        Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1 }, () => good),
        "invalid",
        undefined,
      ],
    ];

    yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(f.dbPath);
        const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
        for (const [requestId, attachments, reason, index] of cases) {
          const error = yield* Effect.flip(custody.admit(admission({ requestId, attachments })));
          assert.deepStrictEqual(
            [requestId, error._tag, error._tag === "FactoryAttachmentCustodyError" && error.reason],
            [requestId, "FactoryAttachmentCustodyError", reason],
          );
          if (error._tag === "FactoryAttachmentCustodyError")
            assert.strictEqual(error.index, index);
        }
        assert.deepStrictEqual((yield* store.inspect("instance-1")).receipts, []);
        // Only the first copy of the partially missing request was published; no temp file remains.
        assert.strictEqual(f.custodyFiles().length, 1);
        assert.match(f.custodyFiles()[0]!, CUSTODY_ID);
      }),
    );

    const reclaimed = yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(f.dbPath);
        return (yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store))).reclaimed;
      }),
    );
    assert.strictEqual(reclaimed.length, 1);
    assert.deepStrictEqual(f.custodyFiles(), []);
    assert.deepStrictEqual(NodeFS.readFileSync(goodPath), bytesA);
    assert.deepStrictEqual(NodeFS.readdirSync(f.attachmentsDir).toSorted(), [
      `${good.pendingId}.png`,
      ORDINARY,
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "recovers only unreferenced Factory files and reports lost committed bytes as unavailable",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const a = f.upload(bytesA);
      const b = f.upload(bytesB);
      const keptInput = admission({ requestId: "kept", attachments: [a] });
      const cutInput = admission({ requestId: "cut", attachments: [a, b] });
      const unrelated = [
        "notes.txt",
        ORDINARY,
        "factory-00000000-0000-4000-8000-000000000009.png",
        "nested",
      ];

      const kept = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(f.dbPath);
          const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
          const injector = yield* Effect.acquireRelease(
            Effect.sync(() => new NodeSqlite.DatabaseSync(f.dbPath)),
            (handle) => Effect.sync(() => handle.close()),
          );
          // Committed, but the reply is lost.
          const committed = yield* custody.admit(keptInput);
          if (committed.outcome !== "saved") return assert.fail("expected a saved receipt");

          // Cut before F1 commits: both copies are published, no receipt exists.
          injector.exec(
            "CREATE TRIGGER cut BEFORE INSERT ON factory_intake_envelope BEGIN SELECT RAISE(ABORT, 'cut'); END;",
          );
          const cut = yield* Effect.flip(custody.admit(cutInput));
          assert.strictEqual(cut._tag, "FactoryIntakeStoreError");
          injector.exec("DROP TRIGGER cut");
          assert.isNull(yield* store.replay({ ...cutInput, attachments: [] }));
          return committed.receipt;
        }),
      );
      const keptIds = kept.attachments.map((ref) => ref.stagedId);
      const published = f.custodyFiles();
      assert.strictEqual(published.length, 3);
      const temp = ".factory-00000000-0000-4000-8000-000000000001.tmp";
      NodeFS.writeFileSync(NodePath.join(f.custodyDir, temp), bytesA.subarray(0, 4));
      for (const name of unrelated.slice(0, 3)) {
        NodeFS.writeFileSync(NodePath.join(f.custodyDir, name), "unrelated");
      }
      NodeFS.mkdirSync(NodePath.join(f.custodyDir, "nested"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(f.dbPath);
          const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
          assert.deepStrictEqual(
            custody.reclaimed.toSorted(),
            [...published.filter((name) => !keptIds.includes(name)), temp].toSorted(),
          );
          assert.deepStrictEqual(f.custodyFiles(), [...keptIds, ...unrelated].toSorted());

          const retried = yield* custody.admit(cutInput);
          if (retried.outcome !== "saved") return assert.fail("expected the cut request to save");
          assert.deepStrictEqual(retried.attachments, ["available", "available"]);
          const [cutA, cutB] = retried.receipt.attachments.map((ref) => ref.stagedId);

          // Acknowledged bytes lost with their original: replay keeps the receipt, never resends.
          NodeFS.rmSync(NodePath.join(f.attachmentsDir, `${a.pendingId}.png`));
          NodeFS.rmSync(NodePath.join(f.custodyDir, keptIds[0]!));
          assert.deepStrictEqual(yield* custody.admit(keptInput), {
            outcome: "replayed",
            receipt: kept,
            attachments: ["unavailable"],
          });

          // A corrupt retained file stays as found, even while a valid original exists.
          const corruptPath = NodePath.join(f.custodyDir, cutB!);
          NodeFS.chmodSync(corruptPath, 0o600);
          NodeFS.writeFileSync(corruptPath, "corrupt");
          assert.deepStrictEqual(yield* custody.admit(cutInput), {
            outcome: "replayed",
            receipt: retried.receipt,
            attachments: ["available", "unavailable"],
          });
          assert.strictEqual(NodeFS.readFileSync(corruptPath, "utf8"), "corrupt");
          assert.deepStrictEqual(f.readCustody(cutA!), bytesA);
          assert.strictEqual((yield* store.inspect("instance-1")).receipts.length, 2);
        }),
      );

      // An unreadable receipt inventory preserves every file.
      const orphan = "factory-00000000-0000-4000-8000-0000000000aa";
      NodeFS.writeFileSync(NodePath.join(f.custodyDir, orphan), "orphan");
      const before = f.custodyFiles();
      const writer = new NodeSqlite.DatabaseSync(f.dbPath);
      writer.exec(
        "UPDATE factory_intake_receipt SET envelope_json = '{' WHERE request_id = 'kept'",
      );
      writer.close();
      const refused = yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(f.dbPath);
          return yield* Effect.flip(
            FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store)),
          );
        }),
      );
      assert.strictEqual(refused._tag, "FactoryIntakeStoreError");
      assert.deepStrictEqual(f.custodyFiles(), before);
      assert.include(before, orphan);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets concurrent claimers share one copy and never deletes the winning bytes", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const a = f.upload(bytesA);
    const sameBytes = f.upload(bytesA);
    const other = f.upload(bytesB);
    const pairs = [
      ["duplicate", [a], [a], ["replayed", "saved"]],
      ["new-handle", [a], [sameBytes], ["replayed", "saved"]],
      ["conflict", [a], [other], ["conflict", "saved"]],
    ] as const;

    const referenced = yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(f.dbPath);
        const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
        const ids: string[] = [];
        for (const [requestId, left, right, outcomes] of pairs) {
          const results = yield* Effect.all(
            [
              custody.admit(admission({ requestId, attachments: left })),
              custody.admit(admission({ requestId, attachments: right })),
            ],
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(results.map((result) => result.outcome).toSorted(), [...outcomes]);
          const winner = results.find((result) => result.outcome === "saved");
          if (winner?.outcome !== "saved") return assert.fail("expected one saved receipt");
          for (const result of results) {
            if (result.outcome === "replayed") {
              assert.deepStrictEqual(result, { ...winner, outcome: "replayed" });
            }
            if (result.outcome === "conflict")
              assert.strictEqual(result.receiptId, winner.receipt.receiptId);
          }
          const [ref] = winner.receipt.attachments;
          assert.deepStrictEqual(sha256(f.readCustody(ref!.stagedId)), ref!.sha256);
          ids.push(ref!.stagedId);
        }
        assert.isFalse(f.custodyFiles().some((name) => name.endsWith(".tmp")));
        return ids;
      }),
    );

    const reclaimed = yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(f.dbPath);
        return (yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store))).reclaimed;
      }),
    );
    // Only the conflict loser's copy was unreferenced.
    assert.strictEqual(reclaimed.length, 1);
    assert.deepStrictEqual(f.custodyFiles(), referenced.toSorted());
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a custody directory without trusted private ownership", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const target = NodePath.join(f.root, "elsewhere");
    NodeFS.mkdirSync(target, { mode: 0o700 });
    const shared = NodePath.join(f.root, "shared");
    NodeFS.mkdirSync(shared);
    NodeFS.chmodSync(shared, 0o770);
    const file = NodePath.join(f.root, "file");
    NodeFS.writeFileSync(file, "");
    const link = NodePath.join(f.root, "link");
    NodeFS.symlinkSync(target, link);

    const store = yield* FactoryIntakeStore.open(f.dbPath);
    for (const custodyDir of [link, shared, file, f.attachmentsDir]) {
      const error = yield* Effect.flip(
        FactoryAttachmentCustody.openAtExclusiveStartup({ ...f.options(store), custodyDir }),
      );
      assert.deepStrictEqual(
        [custodyDir, error._tag === "FactoryAttachmentCustodyError" && error.reason],
        [custodyDir, "untrusted"],
      );
    }
    assert.deepStrictEqual(NodeFS.readdirSync(target), []);
    assert.deepStrictEqual(NodeFS.readdirSync(f.attachmentsDir), [ORDINARY]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
