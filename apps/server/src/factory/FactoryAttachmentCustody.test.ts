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
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";

import {
  createDeterministicAttachmentId,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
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

      // A consistent intake copy taken before the save, for a restore at the same path below.
      const snapshot = NodePath.join(f.root, "older-intake.sqlite");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(f.dbPath);
          const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
          assert.strictEqual(
            (yield* custody.admit(admission({ requestId: "older", instanceId: "instance-0" })))
              .outcome,
            "saved",
          );
        }),
      );
      assert.isFalse(NodeFS.existsSync(`${f.dbPath}-wal`));
      NodeFS.copyFileSync(f.dbPath, snapshot);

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

      // An older intake restored at the same path and an unrelated new intake prove nothing about
      // newer files: both open, neither reclaims, and the unreferenced files are reported as parked.
      const savedIds = saved.attachments.map((ref) => ref.stagedId);
      const latest = NodePath.join(f.root, "latest-intake.sqlite");
      NodeFS.renameSync(f.dbPath, latest);
      NodeFS.copyFileSync(snapshot, f.dbPath);
      for (const dbPath of [f.dbPath, NodePath.join(f.root, "new-intake.sqlite")]) {
        const opened = yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* FactoryIntakeStore.open(dbPath);
            const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(
              f.options(store),
            );
            return [custody.reclaimed, custody.parked];
          }),
        );
        assert.deepStrictEqual(opened, [[], savedIds.toSorted()]);
        assert.deepStrictEqual(f.custodyFiles(), savedIds.toSorted());
      }
      NodeFS.rmSync(f.dbPath);
      NodeFS.renameSync(latest, f.dbPath);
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
          return {
            recovery: [custody.reclaimed, custody.parked],
            control: yield* store.inspect(input.instanceId),
          };
        }),
      );
      // The conflict was answered before staging, so it left no copy to reclaim.
      assert.deepStrictEqual(reopened.recovery, [[], []]);
      assert.deepStrictEqual(reopened.control.receipts, [saved]);
      assert.deepStrictEqual(f.custodyFiles(), savedIds.toSorted());
      assert.deepStrictEqual(f.readCustody(savedIds[0]!), bytesA);
      assert.deepStrictEqual(f.readCustody(savedIds[1]!), bytesB);
      assert.deepStrictEqual(
        readRows(
          f.dbPath,
          "SELECT receipt_id, envelope_json FROM factory_intake_receipt WHERE request_id = 'request-1'",
        ).map((row) => [
          row.receipt_id,
          (JSON.parse(String(row.envelope_json)) as FactoryIntakeStore.FactoryIntakeEnvelope)
            .attachments,
        ]),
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
    const uuid = good.pendingId.slice("pending-".length);
    const directory = "pending-00000000-0000-4000-8000-0000000000dd";
    NodeFS.mkdirSync(NodePath.join(f.attachmentsDir, `${directory}.png`));
    // An earlier attempt of "unknown" published its first copy and stopped before its outcome.
    const unknown = String(
      createDeterministicAttachmentId(
        "factory",
        JSON.stringify(["env-1", "client:web-1", "unknown", 0, good.sha256]),
      ),
    );
    NodeFS.mkdirSync(f.custodyDir, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(f.custodyDir, unknown), bytesA, { mode: 0o400 });
    NodeFS.writeFileSync(NodePath.join(f.custodyDir, `.${unknown}.pending`), "");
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
      [
        "reused",
        [good, { ...good, pendingId: "pending-00000000-0000-4000-8000-0000000000ff" }],
        "missing",
        1,
      ],
      [
        "unknown",
        [good, { ...good, pendingId: "pending-00000000-0000-4000-8000-0000000000ff" }],
        "missing",
        1,
      ],
      ["ordinary-attachment", [{ ...good, pendingId: ORDINARY.slice(0, -4) }], "invalid", 0],
      ["traversal", [{ ...good, pendingId: `../attachments/${good.pendingId}` }], "invalid", 0],
      ["collapsed", [{ ...good, pendingId: `x/../${good.pendingId}` }], "invalid", 0],
      ["rooted", [{ ...good, pendingId: `/${good.pendingId}` }], "invalid", 0],
      ["dotted", [{ ...good, pendingId: `./${good.pendingId}` }], "invalid", 0],
      ["uppercase-id", [{ ...good, pendingId: `PENDING-${uuid.toUpperCase()}` }], "invalid", 0],
      ["partial-upload", [{ ...good, pendingId: `${good.pendingId}-part` }], "invalid", 0],
      ["directory-upload", [{ ...good, pendingId: directory }], "missing", 0],
      ["uppercase-digest", [{ ...good, sha256: good.sha256.toUpperCase() }], "invalid", 0],
      ["oversize", [{ ...good, byteSize: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1 }], "invalid", 0],
      [
        "too-many",
        Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1 }, () => good),
        "invalid",
        undefined,
      ],
    ];

    const reused = yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(f.dbPath);
        let crashAfterCommit = false;
        const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(
          f.options({
            ...store,
            accept: (envelope) =>
              store
                .accept(envelope)
                .pipe(
                  Effect.andThen((result) =>
                    crashAfterCommit ? Effect.interrupt : Effect.succeed(result),
                  ),
                ),
          }),
        );
        for (const [requestId, attachments, reason, index] of cases) {
          const error = yield* Effect.flip(custody.admit(admission({ requestId, attachments })));
          assert.deepStrictEqual(
            [requestId, error._tag, error._tag === "FactoryAttachmentCustodyError" && error.reason],
            [requestId, "FactoryAttachmentCustodyError", reason],
          );
          if (error._tag === "FactoryAttachmentCustodyError")
            assert.strictEqual(error.index, index);
        }
        // The retained copy has the claimed digest but not the claimed size: the claim is wrong.
        const resized = yield* Effect.flip(
          custody.admit(
            admission({
              requestId: "missing-upload",
              attachments: [{ ...good, byteSize: good.byteSize - 3 }],
            }),
          ),
        );
        assert.deepStrictEqual(
          resized._tag === "FactoryAttachmentCustodyError" && [resized.reason, resized.index],
          ["mismatch", 0],
        );
        // Intake fields are validated before any file is staged.
        const malformed = yield* Effect.flip(
          custody.admit(
            admission({ requestId: "bad-text", body: "split \ud800", attachments: [good] }),
          ),
        );
        assert.strictEqual(malformed._tag, "FactoryIntakeStoreError");

        assert.deepStrictEqual((yield* store.inspect("instance-1")).receipts, []);
        // Only the first copies of the partially missing requests were published; no temp remains.
        const copies = f.custodyFiles().filter((name) => CUSTODY_ID.test(name));
        assert.strictEqual(copies.length, 3);
        assert.isFalse(f.custodyFiles().some((name) => name.endsWith(".tmp")));

        // A retry reuses its abandoned copy and the process stops right after the commit.
        crashAfterCommit = true;
        const crashed = yield* Fiber.await(
          yield* Effect.forkChild(
            custody.admit(admission({ requestId: "reused", attachments: [good] })),
          ),
        );
        assert.isTrue(Exit.hasInterrupts(crashed));
        const [receipt] = (yield* store.inspect("instance-1")).receipts;
        return receipt!.attachments[0]!.stagedId;
      }),
    );

    // An inventory without that receipt must still keep the committed copy; the abandoned one goes.
    const recover = (dbPath: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* FactoryIntakeStore.open(dbPath);
          const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
          return [custody.reclaimed.length, custody.parked];
        }),
      );
    // A refusal never abandons a copy it did not publish, so the earlier attempt's copy stays.
    assert.deepStrictEqual(yield* recover(NodePath.join(f.root, "new-intake.sqlite")), [
      1,
      [reused, unknown].toSorted(),
    ]);
    assert.deepStrictEqual(yield* recover(f.dbPath), [0, [unknown]]);
    assert.deepStrictEqual(f.custodyFiles(), [reused, unknown, `.${unknown}.pending`].toSorted());
    assert.deepStrictEqual(NodeFS.readFileSync(goodPath), bytesA);
    assert.deepStrictEqual(NodeFS.readdirSync(f.attachmentsDir).toSorted(), [
      `${good.pendingId}.png`,
      `${directory}.png`,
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
        // Matching names without a claim prove nothing: an unclaimed temp and an unreferenced copy.
        ".factory-00000000-0000-4000-8000-000000000001.tmp",
        "factory-00000000-0000-4000-8000-0000000000c3",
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

          // Cut before F1 commits: both copies are published, no receipt exists. A row holding the
          // next sequence fails the insert; a changed schema would be refused before any copy.
          injector.exec(
            `INSERT INTO factory_intake_receipt VALUES ('cut', 'cut', 'cut', 'cut', '${keptInput.instanceId}', 2, 'f', '{}', '', 0, NULL)`,
          );
          const cut = yield* Effect.flip(custody.admit(cutInput));
          assert.strictEqual(cut._tag, "FactoryIntakeStoreError");
          injector.exec("DELETE FROM factory_intake_receipt WHERE receipt_id = 'cut'");
          assert.isNull(yield* store.replay({ ...cutInput, attachments: [] }));
          return committed.receipt;
        }),
      );
      const keptIds = kept.attachments.map((ref) => ref.stagedId);
      const published = f.custodyFiles().filter((name) => CUSTODY_ID.test(name));
      assert.strictEqual(published.length, 3);
      const claim = (id: string, state: "pending" | "abandoned") =>
        NodePath.join(f.custodyDir, `.${id}.${state}`);
      // Left by admissions that crashed: a temp under its pending claim, a published copy whose
      // commit is unknown, and the pending claim of a receipt that did commit.
      const crashed = "factory-00000000-0000-4000-8000-0000000000c1";
      const temp = `.${crashed}.00000000-0000-4000-8000-000000000002.tmp`;
      const unknown = "factory-00000000-0000-4000-8000-0000000000c2";
      for (const name of [temp, unknown]) {
        NodeFS.writeFileSync(NodePath.join(f.custodyDir, name), bytesA.subarray(0, 4));
      }
      for (const id of [crashed, unknown, keptIds[0]!])
        NodeFS.writeFileSync(claim(id, "pending"), "");
      for (const name of unrelated.slice(0, -1)) {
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
          assert.deepStrictEqual(custody.parked, [unrelated[4]!, unknown].toSorted());
          assert.deepStrictEqual(
            f.custodyFiles(),
            [...keptIds, ...unrelated, unknown, `.${unknown}.pending`].toSorted(),
          );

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

      // An unreadable receipt inventory, or one that no longer matches its fingerprint, preserves
      // every file, even copies whose claims would otherwise allow reclaiming them.
      const orphan = "factory-00000000-0000-4000-8000-0000000000aa";
      NodeFS.writeFileSync(NodePath.join(f.custodyDir, orphan), "orphan");
      const cutCopy = published.find((name) => !keptIds.includes(name))!;
      for (const id of [orphan, cutCopy]) NodeFS.writeFileSync(claim(id, "abandoned"), "");
      const before = f.custodyFiles();
      for (const change of ["json_set(envelope_json, '$.attachments', json('[]'))", "'{'"]) {
        const writer = new NodeSqlite.DatabaseSync(f.dbPath);
        writer.exec(`UPDATE factory_intake_receipt SET envelope_json = ${change}`);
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
      }
      assert.includeMembers(before, [orphan, cutCopy]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not abandon a sibling handle's committed copy after an interrupted reply", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const a = f.upload(bytesA);
    const b = f.upload(bytesB);
    const missing = f.upload(bytesB);
    NodeFS.unlinkSync(NodePath.join(f.attachmentsDir, `${missing.pendingId}.png`));
    const input = admission({ attachments: [a, b] });
    const ids = yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(f.dbPath);
        const peer = yield* FactoryIntakeStore.open(f.dbPath);
        const reached = yield* Queue.unbounded<void>();
        const resume = yield* Queue.unbounded<void>();
        let attempts = 0;
        const partial = yield* FactoryAttachmentCustody.openAtExclusiveStartup(
          f.options({
            ...store,
            replay: (envelope) =>
              Effect.gen(function* () {
                if (++attempts === 2) {
                  yield* Queue.offer(reached, undefined);
                  yield* Queue.take(resume);
                }
                return yield* store.replay(envelope);
              }),
          }),
        );
        let overlapped = false;
        const winner = yield* FactoryAttachmentCustody.openAtExclusiveStartup(
          f.options({
            ...peer,
            replay: (envelope) =>
              Effect.gen(function* () {
                overlapped ||= f.custodyFiles().some((name) => name.endsWith(".pending"));
                return yield* peer.replay(envelope);
              }),
            accept: (envelope) => peer.accept(envelope).pipe(Effect.andThen(Effect.interrupt)),
          }),
        );
        const incomplete = yield* Effect.forkChild(
          partial.admit({ ...input, attachments: [a, missing] }).pipe(Effect.exit),
        );
        yield* Queue.take(reached);
        const committed = yield* Effect.forkChild(winner.admit(input), { startImmediately: true });
        yield* Queue.offer(resume, undefined);
        assert.isTrue(Exit.isFailure(yield* Fiber.join(incomplete)));
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(committed)));
        assert.isFalse(overlapped);
        const [saved] = (yield* store.inspect("instance-1")).receipts;
        return saved!.attachments.map((ref) => ref.stagedId);
      }),
    );
    const stale = yield* FactoryIntakeStore.open(NodePath.join(f.root, "stale.sqlite"));
    const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(stale));
    assert.deepStrictEqual(custody.reclaimed, []);
    assert.deepStrictEqual(custody.parked, ids.toSorted());
    assert.deepStrictEqual(f.readCustody(ids[0]!), bytesA);
    assert.deepStrictEqual(f.readCustody(ids[1]!), bytesB);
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

        // A retry whose original already expired finds no file, then a second writer commits the
        // same bytes before the retry reads the receipt. The retry must report the committed bytes.
        const live = f.upload(bytesB);
        const expired = f.upload(bytesB);
        NodeFS.rmSync(NodePath.join(f.attachmentsDir, `${expired.pendingId}.png`));
        const reached = yield* Queue.unbounded<void>();
        const permits = yield* Queue.unbounded<void>();
        const gated = yield* FactoryIntakeStore.open(f.dbPath);
        const retrier = yield* FactoryAttachmentCustody.openAtExclusiveStartup(
          f.options({
            ...gated,
            replay: (envelope) =>
              Queue.offer(reached, undefined).pipe(
                Effect.andThen(Queue.take(permits)),
                Effect.andThen(gated.replay(envelope)),
              ),
          }),
        );
        const retry = yield* Effect.forkChild(
          retrier.admit(admission({ requestId: "race", attachments: [expired] })),
        );
        // The first receipt read validates the request before anything is staged.
        yield* Queue.take(reached);
        yield* Queue.offer(permits, undefined);
        const second = yield* Effect.raceFirst(
          Queue.take(reached).pipe(Effect.as("receipt read after the missing original")),
          Fiber.await(retry).pipe(Effect.as("finished without reading the receipt again")),
        );
        assert.strictEqual(second, "receipt read after the missing original");
        const winner = yield* custody.admit(admission({ requestId: "race", attachments: [live] }));
        if (winner.outcome !== "saved") return assert.fail("expected the live upload to save");
        yield* Queue.offer(permits, undefined);
        assert.deepStrictEqual(yield* Fiber.join(retry), {
          outcome: "replayed",
          receipt: winner.receipt,
          attachments: ["available"],
        });
        ids.push(winner.receipt.attachments[0]!.stagedId);
        return ids;
      }),
    );

    const reopened = yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* FactoryIntakeStore.open(f.dbPath);
        const custody = yield* FactoryAttachmentCustody.openAtExclusiveStartup(f.options(store));
        return [custody.reclaimed, custody.parked];
      }),
    );
    // Conflicts are answered before staging, so nothing was left unreferenced.
    assert.deepStrictEqual(reopened, [[], []]);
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
    // The ordinary directory reached through an aliased parent, and directories nested either way.
    const alias = NodePath.join(f.root, "alias");
    NodeFS.symlinkSync(f.root, alias);
    const lookalike = "factory-00000000-0000-4000-8000-0000000000ee";
    NodeFS.writeFileSync(NodePath.join(f.attachmentsDir, lookalike), "owned by uploads");
    NodeFS.writeFileSync(NodePath.join(f.attachmentsDir, `.${lookalike}.abandoned`), "");
    const child = NodePath.join(f.attachmentsDir, "child");
    NodeFS.mkdirSync(child);
    const childLink = NodePath.join(f.root, "child-link");
    NodeFS.symlinkSync(child, childLink);
    const inside = [
      `${childLink}/../unowned`,
      `${link}/`,
      NodePath.join(alias, "attachments"),
      NodePath.join(f.attachmentsDir, "custody"),
      NodePath.join(alias, "attachments", "deeper", "custody"),
      f.root,
    ];

    const store = yield* FactoryIntakeStore.open(f.dbPath);
    for (const custodyDir of [link, shared, file, f.attachmentsDir, ...inside]) {
      const error = yield* Effect.flip(
        FactoryAttachmentCustody.openAtExclusiveStartup({ ...f.options(store), custodyDir }),
      );
      assert.deepStrictEqual(
        [custodyDir, error._tag === "FactoryAttachmentCustodyError" && error.reason],
        [custodyDir, "untrusted"],
      );
    }
    assert.deepStrictEqual(NodeFS.readdirSync(target), []);
    NodeFS.rmdirSync(child);
    assert.deepStrictEqual(NodeFS.readdirSync(f.attachmentsDir).toSorted(), [
      `.${lookalike}.abandoned`,
      lookalike,
      ORDINARY,
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
