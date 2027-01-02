// @effect-diagnostics nodeBuiltinImport:off - The fixture checks reports on a raw handle over a real private v2 intake file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as FactoryControl from "@t3tools/provider-pi-durable/factory-control";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

import * as FactoryIntakeStore from "./FactoryIntakeStore.ts";
import { interruptedHistory } from "./FactoryInterruptedRuns.ts";
import { checkRunEvidence } from "./FactoryRunEvidence.ts";
import {
  compareRunPass,
  decodeCore,
  encodeCore,
  type FactoryRunComparison,
  type FactoryRunCore,
  type FactoryRunIdentities,
  type FactoryRunKey,
  type FactoryRunPass,
  keyOf,
} from "./FactoryRunIdentity.ts";

const INSTANCE = "instance-1";
const STORAGE = "storage-1";
const person = { kind: "person", id: "user-1" } as const;
const schedule = { kind: "schedule", id: "schedule-1" } as const;
const human = { kind: "person", actorId: "user-1", sessionId: "session-1" } as const;
const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const QUEUE = `queue-v1:${"0123456789abcdef".repeat(4)}`;
const DRAINED = `queue-v1:${"fedcba9876543210".repeat(4)}`;

type Receipt = FactoryIntakeStore.FactoryIntakeReceipt;
type Owner = FactoryIntakeStore.FactoryOwnerProof;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Input = { [key: string]: Json };
type Call = { entry: number; id: string; name: string };
/** J1's report after JSON, typed loosely enough for the rows to damage it. */
interface Report {
  storageId: string;
  run: {
    storeIncarnation: string;
    instanceId: string;
    storageId: string;
    conversationId: number;
    reason: string;
    taskId: number;
    first: number;
    last: number;
    queueDigest: string;
    toolCalls: Call[];
  };
  interrupted: Input[];
  queued: Input[];
  effects: string;
}

// The native proof digest from its documented inputs, independent of the shared encoder.
const proofDigest = (receipt: Receipt, deliveryId: string) =>
  sha(
    JSON.stringify([
      "t3-factory-delivery-v2",
      receipt.instanceId,
      receipt.factoryId,
      receipt.revisionId,
      "main",
      "main",
      "conversation-1",
      deliveryId,
      receipt.receiptId,
      receipt.sequence,
      receipt.fingerprint,
      receipt.delivery,
    ]),
  );

/** A J1 receipt input after JSON: a queued one has no `entryId` key. */
const item = (
  receipt: Receipt,
  nativeSubmissionId: number,
  entryId?: number,
  storage = STORAGE,
) => {
  const deliveryId = `delivery-${receipt.requestId}`;
  return {
    kind: "receipt",
    nativeSubmissionId,
    inputStatus: entryId === undefined ? "queued" : "unanswered",
    ...(entryId !== undefined && { entryId }),
    bodyChecked: entryId !== undefined,
    bodySha256: sha(receipt.body),
    claim: {
      target: {
        storageId: storage,
        instanceId: INSTANCE,
        factoryId: "factory-1",
        role: "main",
        reservationId: "main",
        conversationId: "conversation-1",
      },
      revisionId: receipt.revisionId,
      deliveryId,
      receiptId: receipt.receiptId,
      requestKey: `t3f:${deliveryId}`,
      digest: proofDigest(receipt, deliveryId),
    },
  } as Input;
};
const keyless = (nativeSubmissionId: number, status: "unanswered" | "queued", type = "input") => ({
  kind: "unattributed",
  nativeSubmissionId,
  type,
  status,
});
const call = (entry: number, id: string, name: string): Call => ({ entry, id, name });

const delivery = (receipt: Receipt, nativeSubmissionId: number) => ({
  deliveryId: `delivery-${receipt.requestId}`,
  receiptId: receipt.receiptId,
  sequence: receipt.sequence,
  factoryId: receipt.factoryId,
  revisionId: receipt.revisionId,
  projectId: "project-1",
  workspaceRef: "workspace-1",
  role: "main",
  reservationId: "main",
  conversationId: "conversation-1",
  storageId: STORAGE,
  nativeRequestId: `t3f:delivery-${receipt.requestId}`,
  nativeConversationId: 7,
  nativeSubmissionId,
});

/** The catalog's admitted fact for the delivery the report's claim names, in the same storage. */
const factOf = (receipt: Receipt, nativeSubmissionId: number) => {
  const { deliveryId, receiptId, sequence, ...native } = delivery(receipt, nativeSubmissionId);
  return {
    sequence,
    receiptId,
    deliveryId,
    environmentId: receipt.environmentId,
    sourceNamespace: receipt.sourceNamespace,
    requestId: receipt.requestId,
    reservationDigest: FactoryControl.reservationDigestOf(receipt),
    nativeDigest: FactoryControl.nativeDigestOf({
      ...receipt,
      ...native,
      role: "main",
      deliveryId,
    }),
    state: "accepted",
    admitted: true,
    delivery: native,
  };
};

/** A caller's explicit budget that no fixture here reaches; a claim has no default. */
const everyReceipt = { maxReceipts: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER };
// The exact unsettled row the pre-order claim wrote. Only such a legacy file can hold a claim
// behind its target's head; the store offers no way to write one.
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
// Readiness for an owner whose real comparison of this legacy history is contradicted; each call
// follows that asserted refusal.
const legacyReady = (dbPath: string, owner: Owner) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.prepare("INSERT INTO factory_intake_readiness VALUES (?, ?, ?)").run(
      owner.instanceId,
      owner.ordinal,
      STORAGE,
    );
  } finally {
    db.close();
  }
};

/**
 * A real v2 file: owner 1 saves B1, B2, U, C and C2 (revision 2), records readiness, claims B1,
 * settles it and claims B2. C and C2 wait behind unsettled B2 and unclaimed U. Each observation
 * checks J1-shaped reports with the reviewed reader in one read transaction.
 */
const ordered = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-run-identity-" });
  const dbPath = NodePath.join(root, "intake.sqlite");
  const intake = yield* FactoryIntakeStore.open(dbPath);
  const adopt = (epoch: string, expectedOrdinal: number, instanceId = INSTANCE) =>
    Effect.map(intake.adoptOwner(instanceId, { epoch, expectedOrdinal }), (result) =>
      result.outcome === "adopted" ? result.owner : assert.fail(result.outcome),
    );
  const accept = (requestId: string, actor: Receipt["actor"], revisionId = "revision-1") =>
    Effect.map(
      intake.accept({
        environmentId: "env-1",
        sourceNamespace: "client:web-1",
        requestId,
        instanceId: requestId === "other" ? "instance-2" : INSTANCE,
        factoryId: "factory-1",
        revisionId,
        targetReservation: "main",
        delivery: "followUp",
        body: `Synthetic ${requestId}\r\n\t"\\ é e\u0301 😀`,
        attachments: [],
        actor,
      }),
      (result) => (result.outcome === "saved" ? result.receipt : assert.fail(result.outcome)),
    );
  const settle = (receipt: Receipt, owner: Owner, nativeSubmissionId: number) =>
    Effect.map(
      intake.settle(receipt, owner, {
        operation: "deliver",
        receiptId: receipt.receiptId,
        result: { outcome: "accepted", delivery: delivery(receipt, nativeSubmissionId) },
      }),
      (settled) => assert.strictEqual(settled.outcome, "settled"),
    );
  const claim = (receipt: Receipt, owner: Owner) =>
    Effect.map(intake.claim(receipt, owner, everyReceipt), ({ outcome }) => outcome);
  const owner1 = yield* adopt("epoch-1", 0);
  const b1 = yield* accept("b1", person);
  const b2 = yield* accept("b2", schedule);
  const u = yield* accept("u", person);
  const c = yield* accept("c", person);
  const c2 = yield* accept("c2", schedule, "revision-2");
  /** Every fact the catalog holds for this instance: each input run A names was admitted. */
  const catalog = () => [
    factOf(b1, 11),
    factOf(b2, 12),
    factOf(u, 16),
    factOf(c, 14),
    factOf(c2, 18),
  ];
  const ready = (owner: Owner, facts: ReadonlyArray<unknown> = catalog()) =>
    intake.recordDeliveryReadiness({
      instanceId: INSTANCE,
      storageId: STORAGE,
      owner,
      limits: everyReceipt,
      facts,
    });
  // Owner 1 compares before its first claim, while the catalog holds no delivery.
  assert.strictEqual((yield* ready(owner1, [])).outcome, "ready");
  assert.strictEqual(yield* claim(b1, owner1), "claimed");
  yield* settle(b1, owner1, 11);
  assert.strictEqual(yield* claim(b2, owner1), "claimed");
  // B2's reply stays lost: C and C2 wait behind it and behind unclaimed U.
  for (const receipt of [c, c2]) assert.strictEqual(yield* claim(receipt, owner1), "blocked");
  const { storeIncarnation } = yield* intake.inspect(INSTANCE);
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
    (handle) => Effect.sync(() => handle.close()),
  );

  /** One complete or partial pass: the caller's trusted scope, reporter and current control. */
  const observe = (
    reporter: Owner,
    reports: ReadonlyArray<Report>,
    coverage: FactoryRunPass["coverage"] = "complete",
    storageId = STORAGE,
    instanceId = INSTANCE,
  ) =>
    Effect.map(intake.inspect(instanceId), (control): FactoryRunPass => {
      db.exec("BEGIN");
      try {
        const runs = reports.map((report) => {
          const checked = checkRunEvidence({
            db,
            path: dbPath,
            file: { identity: FactoryControl.fileIdentity(dbPath), storeIncarnation },
            instanceId,
            storageId,
            reporter,
            report,
          });
          return checked.outcome === "checked" ? checked : assert.fail(JSON.stringify(checked));
        });
        return {
          scope: { storeIncarnation, instanceId, storageId },
          reporter,
          control: {
            generation: control.generation,
            releasedGeneration: control.releasedGeneration,
            hold: control.holdGeneration,
            resolved: control.stops.at(-1)?.status === "resolved",
          },
          coverage,
          runs,
        };
      } finally {
        db.exec("ROLLBACK");
      }
    });

  const report = (shape: {
    readonly storageId?: string;
    readonly taskId: number;
    readonly first: number;
    readonly last: number;
    readonly queueDigest?: string;
    readonly toolCalls: Call[];
    readonly interrupted: Input[];
    readonly queued: Input[];
  }): Report => {
    const storageId = shape.storageId ?? STORAGE;
    return {
      storageId,
      run: {
        storeIncarnation,
        instanceId: INSTANCE,
        storageId,
        conversationId: 7,
        reason: "interrupted",
        taskId: shape.taskId,
        first: shape.first,
        last: shape.last,
        queueDigest: shape.queueDigest ?? QUEUE,
        toolCalls: shape.toolCalls,
      },
      interrupted: shape.interrupted,
      queued: shape.queued,
      effects: shape.toolCalls.length > 0 ? "possible" : "none-recorded",
    };
  };
  /** Run A: three interrupted receipts and a keyless input; two tool calls share entry 22. */
  const runA = (queue: "kept" | "drained" = "kept") =>
    report({
      taskId: 41,
      first: 20,
      last: 30,
      queueDigest: queue === "kept" ? QUEUE : DRAINED,
      toolCalls: [
        call(22, "call-1", "offline"),
        call(22, "call-2", "offline"),
        call(26, "call-3", "read"),
      ],
      interrupted: [item(b1, 11, 20), item(b2, 12, 21), keyless(13, "unanswered"), item(u, 16, 24)],
      queued:
        queue === "kept"
          ? [item(c, 14), item(c2, 18), keyless(19, "queued", "write")]
          : [keyless(19, "queued", "write")],
    });

  return {
    intake,
    db,
    dbPath,
    adopt,
    accept,
    claim,
    settle,
    ready,
    observe,
    report,
    runA,
    owner1,
    storeIncarnation,
    receipts: { b1, b2, u, c, c2 },
  };
});
/** The same file as the pre-order claim left it: C and C2 claimed behind B2 and U. */
const history = Effect.tap(ordered, (f) =>
  Effect.sync(() => {
    for (const receipt of [f.receipts.c, f.receipts.c2])
      legacyClaim(f.dbPath, receipt, f.owner1.ordinal);
  }),
);
type History = Effect.Success<typeof history>;

const receiptCore = (receipt: Receipt, nativeSubmissionId: number, entryId: number) => ({
  kind: "receipt" as const,
  nativeSubmissionId,
  inputStatus: "unanswered" as const,
  entryId,
  bodyChecked: true,
  receiptId: receipt.receiptId,
  sequence: receipt.sequence,
  deliveryId: `delivery-${receipt.requestId}`,
  revisionId: receipt.revisionId,
  actor: receipt.actor,
  releaseEligible: receipt.actor.kind === "person",
  heldByGeneration: receipt.heldByGeneration,
});
const TARGET = {
  storageId: STORAGE,
  instanceId: INSTANCE,
  factoryId: "factory-1",
  role: "main",
  reservationId: "main",
  conversationId: "conversation-1",
} as const;
const KEY_A: FactoryRunKey = { storageId: STORAGE, conversationId: 7, taskId: 41, first: 20 };
const KEY_B: FactoryRunKey = { storageId: STORAGE, conversationId: 7, taskId: 42, first: 40 };

/** Run A's immutable facts, written out from the report fixture and T3's receipts. */
const coreA = (f: History): FactoryRunCore => {
  const { b1, b2, u } = f.receipts;
  return {
    reason: "interrupted",
    last: 30,
    target: TARGET,
    interrupted: [
      receiptCore(b1, 11, 20),
      receiptCore(b2, 12, 21),
      { kind: "unattributed", nativeSubmissionId: 13, type: "input", status: "unanswered" },
      receiptCore(u, 16, 24),
    ],
    toolCalls: [
      { entry: 22, id: "call-1", name: "offline" },
      { entry: 22, id: "call-2", name: "offline" },
      { entry: 26, id: "call-3", name: "read" },
    ],
    effects: "possible",
  };
};

const identitiesOf = (result: FactoryRunComparison): FactoryRunIdentities =>
  result.outcome === "compared" ? result.identities : assert.fail(JSON.stringify(result));
const omitted = (key: FactoryRunKey): FactoryRunComparison => ({
  outcome: "contradiction",
  reason: "omitted",
  key,
});
const deepFrozen = (value: unknown): boolean =>
  typeof value !== "object" ||
  value === null ||
  (Object.isFrozen(value) && Object.values(value).every(deepFrozen));

it.effect(
  "keeps one interrupted run across acknowledgements, queues, owners and superseding holds",
  () =>
    Effect.gen(function* () {
      const f = yield* history;
      const { b2, u, c, c2 } = f.receipts;
      const kept: Array<readonly [FactoryRunIdentities, FactoryRunIdentities]> = [];
      const keep = (identities: FactoryRunIdentities) => {
        assert.isTrue(deepFrozen(identities));
        kept.push([identities, structuredClone(identities)]);
        return identities;
      };
      const identities = (
        runs: FactoryRunIdentities["runs"],
        generation: number,
        releasedGeneration: number,
        ordinal: number,
      ): FactoryRunIdentities => ({
        storeIncarnation: f.storeIncarnation,
        instanceId: INSTANCE,
        observed: { generation, releasedGeneration, ordinal },
        runs,
      });

      // Open, owner 1: the first observation has no Stop and is still kept, with U unclaimed.
      const open = yield* f.observe(f.owner1, [f.runA()]);
      assert.deepStrictEqual(open.runs[0]!.interrupted[3], {
        ...receiptCore(u, 16, 24),
        verdict: { state: "unclaimed" },
      });
      const seenOpen = identities([{ key: KEY_A, core: coreA(f), heldGeneration: null }], 0, 0, 1);
      const s0 = keep(identitiesOf(compareRunPass(null, open)));
      assert.deepStrictEqual(s0, seenOpen);

      // U is claimed and acknowledged: a disposition, not a second interruption. It waits behind
      // B2, so only the pre-order claim wrote its row.
      assert.strictEqual(yield* f.claim(u, f.owner1), "blocked");
      legacyClaim(f.dbPath, u, f.owner1.ordinal);
      yield* f.settle(u, f.owner1, 16);
      const acknowledged = yield* f.observe(f.owner1, [f.runA()]);
      assert.deepStrictEqual(acknowledged.runs[0]!.interrupted[3]!, {
        ...receiptCore(u, 16, 24),
        verdict: { state: "acknowledged", claimant: 1, settler: 1 },
      });
      assert.deepStrictEqual(compareRunPass(s0, acknowledged), {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "replayed" }],
        identities: seenOpen,
      });

      // Stop 1 and a new owner; the queue lost C and its digest changed.
      yield* f.intake.stop(INSTANCE, "stop-1", person);
      const owner2 = yield* f.adopt("epoch-2", 1);
      // Its real comparison under the hold: B2, C and C2 await their lost acknowledgement.
      const pending = (receipt: Receipt) => ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        custody: "pending-acknowledgement" as const,
        refusal: null,
      });
      const compared = yield* f.ready(owner2);
      assert.deepStrictEqual(compared.outcome === "ready" && compared.items, [
        pending(b2),
        pending(c),
        pending(c2),
      ]);
      const drained = yield* f.observe(owner2, [f.runA("drained")]);
      // A run seen only while open has no hold evidence: its absence infers no release.
      const neverHeld = yield* f.observe(owner2, []);
      assert.deepStrictEqual(compareRunPass(s0, neverHeld), {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "not-re-observed" }],
        identities: identities(seenOpen.runs, 1, 0, 2),
      });
      const seenHeld1 = identities([{ key: KEY_A, core: coreA(f), heldGeneration: 1 }], 1, 0, 2);
      const s1Result = compareRunPass(s0, drained);
      assert.deepStrictEqual(s1Result, {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "replayed" }],
        identities: seenHeld1,
      });
      const s1 = keep(identitiesOf(s1Result));

      const restored = structuredClone(s1);
      const refusal = compareRunPass(restored, neverHeld);
      assert.isFalse(Object.isFrozen(restored.runs[0]!.key));
      (restored.runs[0]!.key as { taskId: number }).taskId = 99;
      assert.deepStrictEqual(refusal, omitted(KEY_A));
      assert.isTrue(deepFrozen(refusal));

      // Only a queued receipt supplies the target when the interrupted input is keyless.
      const nativeOnly = (queue: "kept" | "drained") =>
        f.observe(owner2, [{ ...f.runA(queue), interrupted: [keyless(13, "unanswered")] }]);
      const withQueue = yield* nativeOnly("kept");
      const withoutQueue = yield* nativeOnly("drained");
      assert.deepStrictEqual(withQueue.runs[0]!.target, TARGET);
      assert.isNull(withoutQueue.runs[0]!.target);
      const keylessIdentity = identitiesOf(compareRunPass(null, withQueue));
      assert.deepStrictEqual(compareRunPass(keylessIdentity, withoutQueue), {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "replayed" }],
        identities: keylessIdentity,
      });
      assert.isNull(keylessIdentity.runs[0]!.core.target);
      const initiallyDrained = identitiesOf(compareRunPass(null, withoutQueue));
      assert.deepStrictEqual(
        identitiesOf(compareRunPass(initiallyDrained, withQueue)),
        keylessIdentity,
      );

      // Under that hold no release can explain an absence, however the pass is complete.
      assert.deepStrictEqual(compareRunPass(s1, neverHeld), omitted(KEY_A));
      assert.deepStrictEqual(compareRunPass(s1, yield* f.observe(owner2, [], "partial")), {
        outcome: "compared",
        coverage: "partial",
        runs: [{ key: KEY_A, status: "not-covered" }],
        identities: seenHeld1,
      });

      // The new owner settles B2 late under the hold; the queue is back. Same run.
      yield* f.settle(b2, owner2, 12);
      const late = yield* f.observe(owner2, [f.runA()]);
      assert.deepStrictEqual(late.runs[0]!.interrupted[1]!, {
        ...receiptCore(b2, 12, 21),
        verdict: { state: "acknowledged", claimant: 1, settler: 2 },
      });
      assert.deepStrictEqual(compareRunPass(s1, late), {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "replayed" }],
        identities: seenHeld1,
      });

      // Stop 2 supersedes Stop 1 without a Resume: the hold continues under another number.
      yield* f.intake.stop(INSTANCE, "stop-2", schedule);
      assert.deepStrictEqual(compareRunPass(s1, yield* f.observe(owner2, [])), omitted(KEY_A));
      const s2 = keep(identitiesOf(compareRunPass(s1, yield* f.observe(owner2, [f.runA()]))));
      assert.deepStrictEqual(s2.runs, [{ key: KEY_A, core: coreA(f), heldGeneration: 2 }]);

      // Resume 2 may have let the run be released: absence is shown, nothing is dropped.
      const resolved = yield* f.intake.resolveStop(
        INSTANCE,
        {
          kind: "absent",
          owner: owner2,
          stopId: "stop-2",
          generation: 2,
        },
        [],
      );
      assert.strictEqual(resolved.outcome, "resolved");
      const resumed = yield* f.intake.resume({
        instanceId: INSTANCE,
        stopId: "stop-2",
        generation: 2,
        releaseId: "release-2",
        authority: human,
      });
      assert.strictEqual(resumed.outcome, "released");
      const resumedPass = yield* f.observe(owner2, []);
      const observedOpen = yield* f.observe(owner2, [f.runA()]);
      assert.deepStrictEqual(identitiesOf(compareRunPass(s2, observedOpen)).runs, s2.runs);
      // Seen under Stop 2 itself: Resume 2 is the release that may have let it go.
      assert.deepStrictEqual(compareRunPass(s2, resumedPass), {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "not-re-observed" }],
        identities: identities(s2.runs, 2, 2, 2),
      });
      const afterResume = compareRunPass(s1, resumedPass);
      assert.deepStrictEqual(afterResume, {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "not-re-observed" }],
        identities: identities(seenHeld1.runs, 2, 2, 2),
      });
      const s3 = keep(identitiesOf(afterResume));

      // Stop 3 and owner 3. Had A been released, the same conversation's next run B would
      // interrupt C and C2, queued in A before, and a Repeat of B2 saved as a new receipt.
      yield* f.intake.stop(INSTANCE, "stop-3", person);
      const owner3 = yield* f.adopt("epoch-3", 2);
      const repeat = yield* f.accept("b2-repeat", person);
      const runB = f.report({
        taskId: 42,
        first: 40,
        last: 50,
        toolCalls: [],
        interrupted: [item(c, 14, 40), item(c2, 18, 41), item(repeat, 21, 42)],
        queued: [],
      });
      const coreB: FactoryRunCore = {
        reason: "interrupted",
        last: 50,
        target: TARGET,
        interrupted: [receiptCore(c, 14, 40), receiptCore(c2, 18, 41), receiptCore(repeat, 21, 42)],
        toolCalls: [],
        effects: "none-recorded",
      };
      assert.strictEqual(repeat.heldByGeneration, 3);
      const next = yield* f.observe(owner3, [runB]);
      const sBResult = compareRunPass(s3, next);
      assert.deepStrictEqual(sBResult, {
        outcome: "compared",
        coverage: "complete",
        runs: [
          { key: KEY_B, status: "new" },
          { key: KEY_A, status: "not-re-observed" },
        ],
        identities: identities(
          [
            { key: KEY_A, core: coreA(f), heldGeneration: 1 },
            { key: KEY_B, core: coreB, heldGeneration: 3 },
          ],
          3,
          2,
          3,
        ),
      });
      const sB = keep(identitiesOf(sBResult));

      // It was not released: A is seen again under Stop 3, now held since that sighting.
      const again = yield* f.observe(owner3, [f.runA("drained")]);
      const s4Result = compareRunPass(s3, again);
      assert.deepStrictEqual(s4Result, {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "replayed" }],
        identities: identities([{ key: KEY_A, core: coreA(f), heldGeneration: 3 }], 3, 2, 3),
      });
      const s4 = keep(identitiesOf(s4Result));
      // The result owns its data: emptying the caller's pass afterwards changes nothing.
      (again.runs as Array<unknown>).length = 0;
      assert.strictEqual(s4.runs.length, 1);

      // Stop 4 supersedes Stop 3. The sighting under Stop 3 is newer than Resume 2.
      yield* f.intake.stop(INSTANCE, "stop-4", person);
      const gone = yield* f.observe(owner3, []);
      assert.deepStrictEqual(compareRunPass(s4, gone), omitted(KEY_A));
      assert.deepStrictEqual(compareRunPass(sB, gone), omitted(KEY_B));
      // Only the first held sighting, already released by Resume 2, would have let it go.
      assert.deepStrictEqual(compareRunPass(s3, gone), {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: KEY_A, status: "not-re-observed" }],
        identities: identities(seenHeld1.runs, 4, 2, 3),
      });
      // Identities a caller rebuilt as plain objects are neither frozen nor shared by the result.
      const rebuilt: FactoryRunIdentities = structuredClone(s3);
      const fromRebuilt = compareRunPass(rebuilt, gone);
      assert.isFalse(Object.isFrozen(rebuilt.runs[0]!.key));
      (rebuilt.runs[0]!.key as { taskId: number }).taskId = 99;
      assert.deepStrictEqual(fromRebuilt, compareRunPass(s3, gone));

      // The same numbers in another store are another run; this pass says nothing about store 1.
      const otherStore = yield* f.observe(
        owner3,
        [
          f.report({
            storageId: "storage-2",
            taskId: 41,
            first: 20,
            last: 30,
            toolCalls: [call(22, "call-1", "offline")],
            interrupted: [keyless(13, "unanswered")],
            queued: [],
          }),
        ],
        "complete",
        "storage-2",
      );
      const keyS = { ...KEY_A, storageId: "storage-2" };
      assert.deepStrictEqual(compareRunPass(s4, otherStore), {
        outcome: "compared",
        coverage: "complete",
        runs: [{ key: keyS, status: "new" }],
        identities: identities(
          [
            ...s4.runs,
            {
              key: keyS,
              core: {
                reason: "interrupted",
                last: 30,
                target: null,
                interrupted: [
                  {
                    kind: "unattributed",
                    nativeSubmissionId: 13,
                    type: "input",
                    status: "unanswered",
                  },
                ],
                toolCalls: [{ entry: 22, id: "call-1", name: "offline" }],
                effects: "possible",
              },
              heldGeneration: 4,
            },
          ],
          4,
          2,
          3,
        ),
      });

      // No comparison changed an earlier result.
      for (const [identities, snapshot] of kept) assert.deepStrictEqual(identities, snapshot);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const STORAGE_2 = "storage-2";
/** One store's complete observation, as the daemon hands it to `resolveStop`. */
const group = (runs: ReadonlyArray<Report>, storageId = STORAGE) =>
  ({ storageId, coverage: "complete", runs }) as const;
const RUN_TABLES = [
  "resolution",
  "observation",
  "run_store",
  "run",
  "run_receipt",
  "run_sighting",
] as const;

/** Full rows, control and record of a fixture, and proof that an operation changed none of them. */
const ledger = (f: History) => {
  const rows = () =>
    Object.fromEntries(
      RUN_TABLES.map((table) => [
        table,
        f.db.prepare(`SELECT * FROM factory_intake_${table} ORDER BY rowid`).all(),
      ]),
    );
  const state = Effect.gen(function* () {
    return {
      control: yield* f.intake.inspect(INSTANCE),
      recorded: yield* f.intake.interruptedRuns(INSTANCE),
      rows: rows(),
    };
  });
  // Another connection's commit moves the data version; reads and refusals never do.
  const version = () => f.db.prepare("PRAGMA data_version").get()?.data_version;
  const unchanged = <A, E>(operation: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const before = yield* state;
      const at = version();
      const exit = yield* Effect.exit(operation);
      assert.strictEqual(version(), at);
      assert.deepStrictEqual(yield* state, before);
      return exit;
    });
  const answer = <A, E>(operation: Effect.Effect<A, E>) =>
    Effect.map(unchanged(operation), (exit) =>
      Exit.isSuccess(exit) ? exit.value : assert.fail(String(exit.cause)),
    );
  const recorded = (
    runs: FactoryRunIdentities["runs"],
    observed: FactoryRunIdentities["observed"],
    stores: ReadonlyArray<string> = [STORAGE],
  ) => ({
    outcome: "recorded" as const,
    stores,
    identities: { storeIncarnation: f.storeIncarnation, instanceId: INSTANCE, observed, runs },
  });
  const markOf = (path: string, prior: FactoryControl.ControlMark | null) => {
    const reader = new NodeSqlite.DatabaseSync(path);
    try {
      reader.exec("BEGIN");
      return FactoryControl.controlProof(reader, f.storeIncarnation).continuityOf(
        INSTANCE,
        prior,
        1000,
      );
    } finally {
      if (reader.isTransaction) reader.exec("ROLLBACK");
      reader.close();
    }
  };
  return { rows, state, version, unchanged, answer, recorded, markOf };
};

const refused = <R extends string>(reason: R) => ({ outcome: "unproven", reason }) as const;
const unprovenEvidence = <E extends string>(evidence: E) =>
  ({ outcome: "unproven", reason: "evidence", evidence }) as const;

/** Reports no owner may record, under a Stop or open: each is refused before any write. */
const reportRefusals = (f: History): ReadonlyArray<readonly [string, unknown, unknown]> => {
  const { c } = f.receipts;
  const runABody = edited(f.runA(), (r) => (r.interrupted[0]!.bodySha256 = sha("other")));
  return [
    ["missing", undefined, refused("report")],
    ["not a list", {}, refused("report")],
    ["a partial store", [{ ...group([f.runA()]), coverage: "partial" }], refused("report")],
    ["parked runs", [{ ...group([f.runA()]), parked: [] }], refused("report")],
    ["no run list", [{ storageId: STORAGE, coverage: "complete" }], refused("report")],
    ["a blank store", [group([], " ")], refused("report")],
    ["a store with zero length in SQLite", [group([], "\0store")], refused("report")],
    ["one store twice", [group([f.runA()]), group([])], refused("report")],
    [
      "too many stores",
      Array.from({ length: 17 }, (_, n) => group([], `storage-${n}`)),
      refused("limit"),
    ],
    [
      "too many runs",
      [{ ...group([]), runs: Array.from({ length: 65 }, () => ({})) }],
      refused("limit"),
    ],
    [
      "too many runs in all",
      [
        { ...group([]), runs: Array.from({ length: 40 }, () => ({})) },
        { ...group([], STORAGE_2), runs: Array.from({ length: 40 }, () => ({})) },
      ],
      refused("limit"),
    ],
    [
      "another store's run",
      [group([{ ...f.runA(), storageId: STORAGE_2 }])],
      unprovenEvidence("scope"),
    ],
    ["a changed body", [group([runABody])], unprovenEvidence("mismatch")],
    ["a malformed run", [{ ...group([]), runs: [{}] }], unprovenEvidence("malformed")],
    ["one run twice", [group([f.runA(), f.runA("drained")])], refused("duplicate")],
    [
      "the queued copy sorts before the interruption",
      [group([f.runA(), runX(f, [item(c, 31, 40)])])],
      { outcome: "contradiction", reason: "receipt-moved", key: KEY_A },
    ],
    [
      "one queued receipt in two stores",
      [
        group([f.runA()]),
        group(
          [
            f.report({
              storageId: STORAGE_2,
              taskId: 45,
              first: 70,
              last: 71,
              toolCalls: [],
              interrupted: [keyless(70, "unanswered")],
              queued: [item(c, 14, undefined, STORAGE_2)],
            }),
          ],
          STORAGE_2,
        ),
      ],
      {
        outcome: "contradiction",
        reason: "receipt-moved",
        key: { storageId: STORAGE_2, conversationId: 7, taskId: 45, first: 70 },
      },
    ],
  ];
};

it.effect(
  "records each checked interrupted set with its Stop resolution and keeps it after Resume",
  () =>
    Effect.gen(function* () {
      const f = yield* history;
      const { b1, b2, u, c, c2 } = f.receipts;
      const evidence = (
        owner: Owner,
        stopId: string,
        generation: number,
        settledTaskIds?: ReadonlyArray<string>,
      ) =>
        settledTaskIds === undefined
          ? ({ kind: "absent", owner, stopId, generation } as const)
          : ({ kind: "settled", owner, stopId, generation, settledTaskIds } as const);
      const { rows, unchanged, answer, recorded, markOf } = ledger(f);
      const resolve = (input: ReturnType<typeof evidence>, report: unknown) =>
        f.intake.resolveStop(INSTANCE, input, report as never);
      const runAChanged = edited(f.runA(), (r) => (r.run.reason = "aborted"));
      const runABody = edited(f.runA(), (r) => (r.interrupted[0]!.bodySha256 = sha("other")));
      const changedA = { outcome: "contradiction", reason: "run-changed", key: KEY_A } as const;
      const omittedA = { outcome: "contradiction", reason: "omitted", key: KEY_A } as const;
      const unproven = unprovenEvidence;

      yield* f.intake.stop(INSTANCE, "stop-1", person);
      const owner2 = yield* f.adopt("epoch-2", 1);
      const first = evidence(owner2, "stop-1", 1, ["task-2", "task-1"]);
      assert.deepStrictEqual(yield* f.intake.interruptedRuns(INSTANCE), {
        outcome: "recorded",
        stores: [],
        identities: null,
      });

      // After the owner and Stop are proven, nothing but a complete, checked report resolves.
      for (const [name, report, expected] of reportRefusals(f))
        assert.deepStrictEqual(yield* answer(resolve(first, report)), expected, name);
      // A stale owner learns nothing, with or without a report.
      assert.deepStrictEqual(yield* answer(resolve(evidence(f.owner1, "stop-1", 1), undefined)), {
        outcome: "stale",
        reason: "owner",
      });

      // A closed copy of this exact prefix, for a refill at the same sequence below.
      const prefix = NodePath.join(NodePath.dirname(f.dbPath), "prefix.sqlite");
      f.db.exec(`VACUUM INTO '${prefix}'`);

      // First resolution with a live-task list: one run, its receipts and one sighting.
      const resolved = yield* f.intake.resolveStop(INSTANCE, first, [group([f.runA()])]);
      if (resolved.outcome !== "resolved") return assert.fail(JSON.stringify(resolved));
      const mark = markOf(f.dbPath, null);
      if (mark.outcome !== "continuous") return assert.fail(mark.outcome);
      const sequence = resolved.resolution.sequence;
      assert.deepStrictEqual(
        yield* f.intake.interruptedRuns(INSTANCE),
        recorded([{ key: KEY_A, core: coreA(f), heldGeneration: 1 }], {
          generation: 1,
          releasedGeneration: 0,
          ordinal: 2,
        }),
      );
      const written = rows();
      const runKey = { instance_id: INSTANCE, storage_id: STORAGE, conversation_id: 7 };
      const keyA = { ...runKey, task_id: 41, first_entry: 20 };
      assert.match(String(written.resolution![0]!.runs_digest), /^[0-9a-f]{64}$/);
      assert.deepStrictEqual(written.run_store, [
        { instance_id: INSTANCE, storage_id: STORAGE, sequence },
      ]);
      assert.deepStrictEqual(
        written.run!.map(({ core_json: _, ...rest }) => rest),
        [keyA],
      );
      // The core keeps IDs, positions, tool names and effects: no body, queue, verdict or request key.
      const coreJson = String(written.run![0]!.core_json);
      assert.strictEqual(JSON.parse(coreJson)[0], "run-core-v1");
      // Written out independently: notes/factory-master/f2b3cj2b3b0/vectors.log, STORED_RUN_A.
      assert.strictEqual(
        coreJson,
        `["run-core-v1","interrupted",30,["storage-1","instance-1","factory-1","main","main","conversation-1"],[["receipt",11,"unanswered",20,true,"${b1.receiptId}",${b1.sequence},"delivery-b1","revision-1","person","user-1",true,null],["receipt",12,"unanswered",21,true,"${b2.receiptId}",${b2.sequence},"delivery-b2","revision-1","schedule","schedule-1",false,null],["unattributed",13,"input","unanswered"],["receipt",16,"unanswered",24,true,"${u.receiptId}",${u.sequence},"delivery-u","revision-1","person","user-1",true,null]],[[22,"call-1","offline"],[22,"call-2","offline"],[26,"call-3","read"]],"possible"]`,
      );
      for (const absentText of [
        "Synthetic",
        QUEUE,
        "verdict",
        "t3f:",
        "acknowledged",
        "bodySha256",
      ])
        assert.notInclude(coreJson, absentText);
      for (const presentText of ["call-3", "read", "possible", b1.receiptId, "delivery-u"])
        assert.include(coreJson, presentText);
      assert.sameDeepMembers(written.run_receipt!, [
        { receipt_id: b1.receiptId, ...keyA },
        { receipt_id: b2.receiptId, ...keyA },
        { receipt_id: u.receiptId, ...keyA },
      ]);
      assert.deepStrictEqual(written.run_sighting, [
        {
          instance_id: INSTANCE,
          sequence,
          storage_id: STORAGE,
          conversation_id: 7,
          task_id: 41,
          first_entry: 20,
        },
      ]);

      // Replays write nothing: reordered tasks, a drained queue, a late acknowledgement.
      const replayed = { outcome: "replayed", resolution: resolved.resolution } as const;
      assert.deepStrictEqual(yield* answer(resolve(first, [group([f.runA()])])), replayed);
      assert.deepStrictEqual(
        yield* answer(
          resolve(evidence(owner2, "stop-1", 1, ["task-1", "task-2", "task-1"]), [
            group([f.runA("drained")]),
          ]),
        ),
        replayed,
      );
      // The complete comparison is contradicted, since the catalog admitted U without a claim.
      assert.deepStrictEqual(yield* f.ready(owner2), {
        outcome: "contradicted",
        contradictions: [{ receiptId: u.receiptId, sequence: u.sequence, reason: "missing-claim" }],
      });
      legacyReady(f.dbPath, owner2);
      yield* f.settle(b2, owner2, 12);
      assert.deepStrictEqual(yield* answer(resolve(first, [group([f.runA()])])), replayed);
      // Another membership, coverage or evidence for the same Stop and owner is a conflict.
      const conflicts: ReadonlyArray<readonly [ReturnType<typeof evidence>, unknown]> = [
        [first, [group([f.runA(), runX(f, [keyless(31, "unanswered")])])]],
        [first, [group([f.runA()]), group([], STORAGE_2)]],
        [evidence(owner2, "stop-1", 1), [group([f.runA()])]],
      ];
      for (const [input, report] of conflicts)
        assert.deepStrictEqual(yield* answer(resolve(input, report)), { outcome: "conflict" });
      assert.deepStrictEqual(yield* answer(resolve(first, [group([runAChanged])])), changedA);
      assert.deepStrictEqual(yield* answer(resolve(first, [group([])])), omittedA);

      let groupReads = 0;
      const snapshot = {
        ...group([]),
        get runs() {
          return ++groupReads <= 2 ? [f.runA()] : Array.from({ length: 65 }, () => ({}));
        },
      };
      assert.deepStrictEqual(yield* answer(resolve(first, [snapshot])), replayed);
      assert.strictEqual(groupReads, 1);
      const earlier = edited(f.runA(), (report) => (report.run.taskId = 40));
      assert.deepStrictEqual(yield* answer(resolve(first, [group([earlier, f.runA()])])), {
        outcome: "contradiction",
        reason: "receipt-moved",
        key: { ...KEY_A, taskId: 40 },
      });
      const queuedFirst = f.report({
        taskId: 39,
        first: 10,
        last: 12,
        toolCalls: [],
        interrupted: [keyless(9, "unanswered")],
        queued: [item(u, 16)],
      });
      assert.deepStrictEqual(yield* answer(resolve(first, [group([queuedFirst, f.runA()])])), {
        outcome: "contradiction",
        reason: "receipt-moved",
        key: { ...KEY_A, taskId: 39, first: 10 },
      });

      // Stop 2 supersedes Stop 1 without a Resume: the held run must be accounted for again.
      yield* f.intake.stop(INSTANCE, "stop-2", schedule);
      const second = evidence(owner2, "stop-2", 2);
      for (const [report, expected] of [
        [[], refused("store-missing")],
        [[group([])], omittedA],
        [[group([runAChanged])], changedA],
        [[group([runABody])], unproven("mismatch")],
      ] as const)
        assert.deepStrictEqual<unknown>(yield* answer(resolve(second, report)), expected);
      assert.strictEqual((yield* resolve(second, [group([f.runA()])])).outcome, "resolved");
      const heldA2 = [{ key: KEY_A, core: coreA(f), heldGeneration: 2 }];
      assert.deepStrictEqual(
        yield* f.intake.interruptedRuns(INSTANCE),
        recorded(heldA2, { generation: 2, releasedGeneration: 0, ordinal: 2 }),
      );

      // A takeover under the same hold: the new owner proves the run again, with a new store.
      const owner3 = yield* f.adopt("epoch-3", 2);
      const pending = yield* f.intake.inspect(INSTANCE);
      assert.strictEqual(pending.stops.at(-1)?.status, "pending");
      const resume2 = {
        instanceId: INSTANCE,
        stopId: "stop-2",
        generation: 2,
        releaseId: "release-2",
        authority: human,
      };
      assert.deepStrictEqual(yield* f.intake.resume(resume2), {
        outcome: "blocked",
        reason: "stop-pending",
      });
      assert.deepStrictEqual(yield* answer(resolve(second, undefined)), {
        outcome: "stale",
        reason: "owner",
      });
      const third = evidence(owner3, "stop-2", 2);
      assert.deepStrictEqual(yield* answer(resolve(third, [group([])])), omittedA);
      assert.deepStrictEqual(
        yield* answer(resolve(third, [group([], STORAGE_2), group([])])),
        omittedA,
      );
      // Enumeration order of stores is not identity.
      assert.strictEqual(
        (yield* resolve(third, [group([], STORAGE_2), group([f.runA()])])).outcome,
        "resolved",
      );
      const afterTakeover = recorded(heldA2, { generation: 2, releasedGeneration: 0, ordinal: 3 }, [
        STORAGE,
        STORAGE_2,
      ]);
      assert.deepStrictEqual(yield* f.intake.interruptedRuns(INSTANCE), afterTakeover);
      assert.strictEqual(
        (yield* answer(resolve(third, [group([f.runA()]), group([], STORAGE_2)]))).outcome,
        "replayed",
      );

      // Resume 2, then a new handle reads the same evidence with no native file at all.
      assert.strictEqual((yield* f.intake.resume(resume2)).outcome, "released");
      const reopened = yield* Effect.scoped(
        Effect.flatMap(FactoryIntakeStore.open(f.dbPath), (store) =>
          store.interruptedRuns(INSTANCE),
        ),
      );
      assert.deepStrictEqual(reopened, afterTakeover);

      // Stop 3: every known store is reported; A may be gone after Resume 2, B is new.
      yield* f.intake.stop(INSTANCE, "stop-3", person);
      const repeat = yield* f.accept("b2-repeat", person);
      const runB = f.report({
        taskId: 42,
        first: 40,
        last: 50,
        toolCalls: [],
        interrupted: [item(c, 14, 40), item(c2, 18, 41), item(repeat, 21, 42)],
        queued: [],
      });
      const fourth = evidence(owner3, "stop-3", 3);
      assert.deepStrictEqual(
        yield* answer(resolve(fourth, [group([runB])])),
        refused("store-missing"),
      );
      const elsewhere = f.report({
        storageId: STORAGE_2,
        taskId: 44,
        first: 60,
        last: 61,
        toolCalls: [],
        interrupted: [item(c, 30, 60, STORAGE_2)],
        queued: [],
      });
      assert.deepStrictEqual(
        yield* answer(resolve(fourth, [group([runB]), group([elsewhere], STORAGE_2)])),
        {
          outcome: "contradiction",
          reason: "receipt-moved",
          key: { storageId: STORAGE_2, conversationId: 7, taskId: 44, first: 60 },
        },
      );
      // An ownership row valid for every constraint makes the insert fail after the resolution row.
      f.db
        .prepare("INSERT INTO factory_intake_run_receipt VALUES (?, ?, ?, ?, ?, ?)")
        .run(c.receiptId, INSTANCE, STORAGE, 7, 41, 20);
      const failed = yield* unchanged(resolve(fourth, [group([runB]), group([], STORAGE_2)]));
      assert.isTrue(Exit.isFailure(failed));
      f.db.prepare("DELETE FROM factory_intake_run_receipt WHERE receipt_id = ?").run(c.receiptId);
      assert.strictEqual(
        (yield* resolve(fourth, [group([runB]), group([], STORAGE_2)])).outcome,
        "resolved",
      );
      const coreB: FactoryRunCore = {
        reason: "interrupted",
        last: 50,
        target: TARGET,
        interrupted: [receiptCore(c, 14, 40), receiptCore(c2, 18, 41), receiptCore(repeat, 21, 42)],
        toolCalls: [],
        effects: "none-recorded",
      };
      assert.deepStrictEqual(
        yield* f.intake.interruptedRuns(INSTANCE),
        recorded(
          [...heldA2, { key: KEY_B, core: coreB, heldGeneration: 3 }],
          { generation: 3, releasedGeneration: 2, ordinal: 3 },
          [STORAGE, STORAGE_2],
        ),
      );
      // Insert-only: the first resolution's rows are all still there, unchanged.
      const now = rows();
      for (const table of RUN_TABLES)
        assert.deepStrictEqual(now[table]!.slice(0, written[table]!.length), written[table], table);

      // Placement and dispatch read the control rows only, never the interrupted evidence.
      const reads = new Set<string>();
      const probe = new NodeSqlite.DatabaseSync(f.dbPath);
      try {
        probe.setAuthorizer((action, table) => {
          if (action === NodeSqlite.constants.SQLITE_READ && table !== null) reads.add(table);
          return NodeSqlite.constants.SQLITE_OK;
        });
        probe.exec("BEGIN");
        const proof = FactoryControl.claimProof(probe, f.storeIncarnation);
        proof.controlOf(INSTANCE);
        proof.verifiedReceiptOf(c.receiptId);
        FactoryControl.controlProof(probe, f.storeIncarnation).continuityOf(INSTANCE, null, 1000);
        probe.exec("ROLLBACK");
      } finally {
        probe.close();
      }
      assert.include([...reads], "factory_intake_resolution");
      assert.deepStrictEqual(
        [...reads].filter((table) => table.startsWith("factory_intake_run")),
        [],
      );

      // Rows changed behind the store are refused on read and on resolution, never rebuilt.
      const phantom = encodeCore({
        ...coreB,
        target: null,
        interrupted: coreA(f).interrupted.filter((input) => input.kind === "unattributed"),
      });
      const damages = [
        null,
        // The digest for the first resolution excludes a store only covered later.
        `INSERT INTO factory_intake_run VALUES ('${INSTANCE}', '${STORAGE_2}', 7, 45, 40, '${phantom}');
         INSERT INTO factory_intake_run_sighting VALUES ('${INSTANCE}', ${sequence}, '${STORAGE_2}', 7, 45, 40)`,
        `UPDATE factory_intake_run SET core_json = replace(core_json, '"read"', '"write"')`,
        "UPDATE factory_intake_run SET core_json = ' ' || core_json WHERE task_id = 42",
        `DELETE FROM factory_intake_run_sighting WHERE sequence = (SELECT max(sequence) FROM factory_intake_run_sighting)`,
        `UPDATE factory_intake_resolution SET runs_digest = '${"0".repeat(64)}' WHERE owner_ordinal = 2`,
        `DELETE FROM factory_intake_run_receipt WHERE receipt_id = '${b1.receiptId}'`,
        `UPDATE factory_intake_run_receipt SET task_id = 42, first_entry = 40 WHERE receipt_id = '${u.receiptId}'`,
        `INSERT INTO factory_intake_run_store VALUES ('${INSTANCE}', 'storage-3', ${sequence})`,
      ];
      for (const [index, damage] of damages.entries()) {
        const copy = NodePath.join(NodePath.dirname(f.dbPath), `damaged-${index}.sqlite`);
        f.db.exec(`VACUUM INTO '${copy}'`);
        const writer = new NodeSqlite.DatabaseSync(copy, { enableForeignKeyConstraints: true });
        if (damage !== null) writer.exec(damage);
        assert.deepStrictEqual(writer.prepare("PRAGMA foreign_key_check").all(), [], damage ?? "");
        writer.close();
        const exits: ReadonlyArray<Exit.Exit<{ readonly outcome: string }, unknown>> =
          yield* Effect.scoped(
            Effect.flatMap(FactoryIntakeStore.open(copy), (store) =>
              Effect.all([
                Effect.exit(store.interruptedRuns(INSTANCE)),
                Effect.exit(
                  store.resolveStop(INSTANCE, fourth, [group([runB]), group([], STORAGE_2)]),
                ),
              ]),
            ),
          );
        if (damage === null) {
          // The undamaged copy reads and replays exactly as the original.
          assert.deepStrictEqual(
            exits.map((exit) => (Exit.isSuccess(exit) ? exit.value.outcome : "failed")),
            ["recorded", "replayed"],
          );
          continue;
        }
        for (const exit of exits) assert.isTrue(Exit.isFailure(exit), damage);
      }

      // A refill of the prefix at the same sequence forks unless its interrupted set is the same.
      const refills: ReadonlyArray<readonly [string, unknown, "continuous" | "forked"]> = [
        ["the same set", [group([f.runA()])], "continuous"],
        ["another queue only", [group([f.runA("drained")])], "continuous"],
        ["an empty store", [group([])], "forked"],
        ["no store", [], "forked"],
        ["another reason", [group([runAChanged])], "forked"],
        ["another store too", [group([f.runA()]), group([], STORAGE_2)], "forked"],
      ];
      for (const [index, [name, report, expected]] of refills.entries()) {
        const copy = NodePath.join(NodePath.dirname(f.dbPath), `refill-${index}.sqlite`);
        NodeFS.copyFileSync(prefix, copy);
        const refilled = yield* Effect.scoped(
          Effect.flatMap(FactoryIntakeStore.open(copy), (store) =>
            store.resolveStop(INSTANCE, first, report as never),
          ),
        );
        assert.deepStrictEqual(
          refilled,
          { outcome: "resolved", resolution: resolved.resolution },
          name,
        );
        const verdict = markOf(copy, mark.latest);
        assert.strictEqual(verdict.outcome, expected, name);
        if (verdict.outcome === "continuous") assert.deepStrictEqual(verdict.latest, mark.latest);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "records each open observation by owner and ID beside the Stop resolutions and keeps it",
  () =>
    Effect.gen(function* () {
      const f = yield* history;
      const { c, c2 } = f.receipts;
      const { rows, unchanged, answer, recorded, markOf } = ledger(f);
      const observe = (owner: Owner, observationId: string, report: unknown) =>
        f.intake.recordInterrupted(INSTANCE, owner, observationId, report as never);
      const observation = (owner: Owner, observationId: string, sequence: number) => ({
        instanceId: INSTANCE,
        ownerOrdinal: owner.ordinal,
        observationId,
        sequence,
      });
      const absent = (owner: Owner, stopId: string, generation: number) =>
        ({ kind: "absent", owner, stopId, generation }) as const;
      const runAChanged = edited(f.runA(), (r) => (r.run.reason = "aborted"));
      const omittedA = { outcome: "contradiction", reason: "omitted", key: KEY_A } as const;
      const stale = { outcome: "stale", reason: "owner" } as const;
      // Stale and held answers come before the report is read at all.
      let reads = 0;
      const unread = new Proxy([group([f.runA()])], {
        get: (target, key, receiver) => (reads++, Reflect.get(target, key, receiver)),
      });

      // Open at generation 0: a stale owner or a malformed ID learns nothing and writes nothing.
      for (const owner of [
        { ...f.owner1, epoch: "epoch-x" },
        { ...f.owner1, ordinal: 2 },
      ])
        assert.deepStrictEqual(yield* answer(observe(owner, "boot-1", unread)), stale);
      // The ID is checked before the owner, as a Stop's identities are.
      for (const id of ["", " ", "\0boot", "bad\ud800", "x".repeat(513)])
        for (const owner of [f.owner1, { ...f.owner1, epoch: "epoch-x" }])
          assert.isTrue(
            Exit.isFailure(yield* unchanged(observe(owner, id, [group([])]))),
            JSON.stringify(id),
          );
      for (const [name, report, expected] of reportRefusals(f))
        assert.deepStrictEqual(yield* answer(observe(f.owner1, "boot-1", report)), expected, name);

      // The owner's first recovery found no interrupted run in its one store.
      const empty = yield* observe(f.owner1, "boot-1", [group([])]);
      assert.deepStrictEqual(empty, {
        outcome: "recorded",
        observation: observation(f.owner1, "boot-1", 7),
      });
      assert.deepStrictEqual(
        yield* f.intake.interruptedRuns(INSTANCE),
        recorded([], { generation: 0, releasedGeneration: 0, ordinal: 1 }),
      );
      const replayedEmpty = {
        outcome: "replayed",
        observation: observation(f.owner1, "boot-1", 7),
      } as const;
      assert.deepStrictEqual(
        yield* answer(observe(f.owner1, "boot-1", [group([])])),
        replayedEmpty,
      );
      // Another membership under the ID conflicts; the store every report must cover comes first.
      assert.deepStrictEqual(yield* answer(observe(f.owner1, "boot-1", [group([f.runA()])])), {
        outcome: "conflict",
      });
      assert.deepStrictEqual(
        yield* answer(observe(f.owner1, "boot-1", [])),
        refused("store-missing"),
      );

      // A closed copy of this exact prefix, for a refill at the same sequence below.
      const prefix = NodePath.join(NodePath.dirname(f.dbPath), "open-prefix.sqlite");
      f.db.exec(`VACUUM INTO '${prefix}'`);

      // The same owner survives a failed Session and verifies a new interruption under a new ID.
      const SECOND = "boot-2\u0000é";
      const cut = yield* observe(f.owner1, SECOND, [group([f.runA()])]);
      assert.deepStrictEqual(cut, {
        outcome: "recorded",
        observation: observation(f.owner1, SECOND, 8),
      });
      const openA = [{ key: KEY_A, core: coreA(f), heldGeneration: null }];
      assert.deepStrictEqual(
        yield* f.intake.interruptedRuns(INSTANCE),
        recorded(openA, { generation: 0, releasedGeneration: 0, ordinal: 1 }),
      );
      const written = rows();
      assert.deepStrictEqual(
        written.observation!.map((row) => [row.owner_ordinal, row.observation_id, row.sequence]),
        [
          [1, "boot-1", 7],
          [1, SECOND, 8],
        ],
      );
      assert.deepStrictEqual(
        [written.run_store, written.run_sighting].map((table) => table!.map((row) => row.sequence)),
        [[7], [8]],
      );
      assert.throws(
        () => f.db.exec("INSERT INTO factory_intake_run_store VALUES ('missing', 's', 1)"),
        /FOREIGN KEY constraint failed/,
      );
      for (const table of ["run_store", "run_sighting"]) {
        assert.throws(
          () => f.db.exec(`UPDATE factory_intake_${table} SET sequence = 0`),
          /CHECK constraint failed/,
          table,
        );
      }
      const mark = markOf(f.dbPath, null);
      if (mark.outcome !== "continuous") return assert.fail(mark.outcome);

      // Exact retries replay with zero writes, the earlier empty ID as it was recorded.
      assert.deepStrictEqual(
        yield* answer(observe(f.owner1, SECOND, [group([f.runA("drained")])])),
        { outcome: "replayed", observation: observation(f.owner1, SECOND, 8) },
      );
      assert.deepStrictEqual(
        yield* answer(observe(f.owner1, "boot-1", [group([])])),
        replayedEmpty,
      );
      assert.deepStrictEqual(yield* answer(observe(f.owner1, "boot-3", [group([runAChanged])])), {
        outcome: "contradiction",
        reason: "run-changed",
        key: KEY_A,
      });

      // Any held Stop, pending or resolved, refuses an open observation by any owner.
      yield* f.intake.stop(INSTANCE, "stop-1", person);
      assert.deepStrictEqual(yield* answer(observe(f.owner1, "boot-3", unread)), {
        outcome: "held",
        holdGeneration: 1,
      });
      const owner2 = yield* f.adopt("epoch-2", 1);
      assert.deepStrictEqual(yield* answer(observe(f.owner1, "boot-3", unread)), stale);
      // The open sighting set no held generation, so this resolution may leave A out.
      const first = yield* f.intake.resolveStop(INSTANCE, absent(owner2, "stop-1", 1), [group([])]);
      assert.strictEqual(first.outcome, "resolved");
      assert.deepStrictEqual(
        yield* f.intake.interruptedRuns(INSTANCE),
        recorded(openA, { generation: 1, releasedGeneration: 0, ordinal: 2 }),
      );
      assert.deepStrictEqual(yield* answer(observe(owner2, "boot-3", unread)), {
        outcome: "held",
        holdGeneration: 1,
      });
      // Once sighted under Stop 2, A cannot be left out while that hold lasts, even by a new owner.
      yield* f.intake.stop(INSTANCE, "stop-2", schedule);
      const second = absent(owner2, "stop-2", 2);
      assert.strictEqual(
        (yield* f.intake.resolveStop(INSTANCE, second, [group([f.runA()])])).outcome,
        "resolved",
      );
      const owner3 = yield* f.adopt("epoch-3", 2);
      assert.deepStrictEqual(yield* answer(observe(owner3, "boot-1", unread)), {
        outcome: "held",
        holdGeneration: 2,
      });
      const third = absent(owner3, "stop-2", 2);
      assert.deepStrictEqual(
        yield* answer(f.intake.resolveStop(INSTANCE, third, [group([])])),
        omittedA,
      );
      assert.strictEqual(
        (yield* f.intake.resolveStop(INSTANCE, third, [group([f.runA()])])).outcome,
        "resolved",
      );
      assert.strictEqual(reads, 0);
      const resumed = yield* f.intake.resume({
        instanceId: INSTANCE,
        stopId: "stop-2",
        generation: 2,
        releaseId: "release-2",
        authority: human,
      });
      assert.strictEqual(resumed.outcome, "released");

      // Open after the Resume: owner 3 reuses owner 1's ID, and A keeps its held generation.
      const late = yield* f.accept("late", person);
      assert.deepStrictEqual(yield* observe(owner3, "boot-1", [group([])]), {
        outcome: "recorded",
        observation: observation(owner3, "boot-1", 18),
      });
      const heldA = [{ key: KEY_A, core: coreA(f), heldGeneration: 2 }];
      assert.deepStrictEqual(
        yield* f.intake.interruptedRuns(INSTANCE),
        recorded(heldA, { generation: 2, releasedGeneration: 2, ordinal: 3 }),
      );
      // A new run B in one store and a new empty store, with A sighted again only while open.
      const runB = f.report({
        taskId: 42,
        first: 40,
        last: 50,
        toolCalls: [],
        interrupted: [item(c, 14, 40), item(c2, 18, 41)],
        queued: [],
      });
      const both = [group([f.runA("drained"), runB]), group([], STORAGE_2)];
      // An ownership row valid for every constraint makes the insert fail after the observation row.
      f.db
        .prepare("INSERT INTO factory_intake_run_receipt VALUES (?, ?, ?, ?, ?, ?)")
        .run(c.receiptId, INSTANCE, STORAGE, 7, 41, 20);
      assert.isTrue(Exit.isFailure(yield* unchanged(observe(owner3, "boot-4", both))));
      f.db.prepare("DELETE FROM factory_intake_run_receipt WHERE receipt_id = ?").run(c.receiptId);
      assert.deepStrictEqual(yield* observe(owner3, "boot-4", both), {
        outcome: "recorded",
        observation: observation(owner3, "boot-4", 19),
      });
      const coreB: FactoryRunCore = {
        reason: "interrupted",
        last: 50,
        target: TARGET,
        interrupted: [receiptCore(c, 14, 40), receiptCore(c2, 18, 41)],
        toolCalls: [],
        effects: "none-recorded",
      };
      const runs = [...heldA, { key: KEY_B, core: coreB, heldGeneration: null }];
      assert.deepStrictEqual(
        yield* f.intake.interruptedRuns(INSTANCE),
        recorded(runs, { generation: 2, releasedGeneration: 2, ordinal: 3 }, [STORAGE, STORAGE_2]),
      );

      // A takeover while open must cover every known store again; omissions stay recorded.
      const owner4 = yield* f.adopt("epoch-4", 3);
      for (const report of [[], [group([])], [group([], STORAGE_2)]])
        assert.deepStrictEqual(
          yield* answer(observe(owner4, "boot-1", report)),
          refused("store-missing"),
        );
      const final = [group([]), group([], STORAGE_2)];
      assert.deepStrictEqual(yield* observe(owner4, "boot-1", final), {
        outcome: "recorded",
        observation: observation(owner4, "boot-1", 21),
      });
      const kept = recorded(runs, { generation: 2, releasedGeneration: 2, ordinal: 4 }, [
        STORAGE,
        STORAGE_2,
      ]);
      assert.deepStrictEqual(yield* f.intake.interruptedRuns(INSTANCE), kept);
      // Insert-only: every earlier row is still there, unchanged.
      const now = rows();
      for (const table of RUN_TABLES)
        assert.deepStrictEqual(now[table]!.slice(0, written[table]!.length), written[table], table);
      const reopened = yield* Effect.scoped(
        Effect.flatMap(FactoryIntakeStore.open(f.dbPath), (store) =>
          store.interruptedRuns(INSTANCE),
        ),
      );
      assert.deepStrictEqual(reopened, kept);

      // A refill of the prefix at the same sequence forks unless its ID and set are the same.
      const refills: ReadonlyArray<readonly [string, string, unknown, "continuous" | "forked"]> = [
        ["the same ID and set", SECOND, [group([f.runA()])], "continuous"],
        ["another queue only", SECOND, [group([f.runA("drained")])], "continuous"],
        ["another ID", "boot-x", [group([f.runA()])], "forked"],
        ["an empty store", SECOND, [group([])], "forked"],
        ["another reason", SECOND, [group([runAChanged])], "forked"],
        ["another store too", SECOND, [group([f.runA()]), group([], STORAGE_2)], "forked"],
      ];
      for (const [index, [name, id, report, expected]] of refills.entries()) {
        const copy = NodePath.join(NodePath.dirname(f.dbPath), `open-refill-${index}.sqlite`);
        NodeFS.copyFileSync(prefix, copy);
        const refilled = yield* Effect.scoped(
          Effect.flatMap(FactoryIntakeStore.open(copy), (store) =>
            store.recordInterrupted(INSTANCE, f.owner1, id, report as never),
          ),
        );
        assert.deepStrictEqual(
          refilled,
          { outcome: "recorded", observation: observation(f.owner1, id, 8) },
          name,
        );
        const verdict = markOf(copy, mark.latest);
        assert.strictEqual(verdict.outcome, expected, name);
        if (verdict.outcome === "continuous") assert.deepStrictEqual(verdict.latest, mark.latest);
      }

      // Control and receipt proofs read no run table, and observations only by an index.
      const tables = new Set<string>();
      const statements: Array<string> = [];
      const probe = new NodeSqlite.DatabaseSync(f.dbPath);
      try {
        const prepare = probe.prepare.bind(probe);
        probe.prepare = (sql: string) => (statements.push(sql), prepare(sql));
        probe.setAuthorizer((action, table) => {
          if (action === NodeSqlite.constants.SQLITE_READ && table !== null) tables.add(table);
          return NodeSqlite.constants.SQLITE_OK;
        });
        probe.exec("BEGIN");
        const proof = FactoryControl.claimProof(probe, f.storeIncarnation);
        proof.controlOf(INSTANCE);
        assert.isDefined(proof.verifiedReceiptOf(late.receiptId));
        FactoryControl.controlProof(probe, f.storeIncarnation).continuityOf(INSTANCE, null, 1000);
        assert.include([...tables], "factory_intake_observation");
        assert.deepStrictEqual(
          [...tables].filter((table) => table.startsWith("factory_intake_run")),
          [],
        );
        assert.notStrictEqual(interruptedHistory(probe, f.storeIncarnation, INSTANCE), "limit");
        // Every statement of those proofs and of the loader searches an index; none scans.
        const planned = [...new Set(statements)].map((sql) => ({
          sql,
          plan: probe
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all()
            .map((row) => String(row.detail)),
        }));
        for (const { sql, plan } of planned)
          assert.isFalse(
            plan.some((detail) => detail.startsWith("SCAN")),
            `${sql}\n${plan.join("\n")}`,
          );
        const observed = planned.filter(({ sql }) => sql.includes("factory_intake_observation"));
        assert.lengthOf(observed, 3);
        for (const { plan } of observed)
          assert.isTrue(
            plan.some((detail) =>
              /INDEX sqlite_autoindex_factory_intake_observation_2/.test(detail),
            ),
            plan.join("\n"),
          );
        probe.exec("ROLLBACK");
      } finally {
        probe.close();
      }

      // Damage that every constraint accepts is refused on read and on both write paths.
      const damages: ReadonlyArray<readonly [string, string | null]> = [
        ["undamaged", null],
        [
          "an observation under a hold",
          `INSERT INTO factory_intake_stop SELECT instance_id, 'stop-9', 3, last_sequence + 1, 'person', 'user-1'
             FROM factory_intake_instance;
           INSERT INTO factory_intake_observation
             SELECT o.instance_id, 4, 'held', o.runs_digest, i.last_sequence + 2
             FROM factory_intake_observation o JOIN factory_intake_instance i USING (instance_id)
             WHERE o.owner_ordinal = 4;
           UPDATE factory_intake_instance SET last_sequence = last_sequence + 2, last_generation = 3`,
        ],
        [
          "an observation before its owner's adoption",
          "UPDATE factory_intake_observation SET owner_ordinal = 4 WHERE observation_id = 'boot-4'",
        ],
        [
          "an observation after its owner's successor",
          "UPDATE factory_intake_observation SET owner_ordinal = 2 WHERE observation_id = 'boot-4'",
        ],
        [
          "an upper-case digest",
          "UPDATE factory_intake_observation SET runs_digest = upper(runs_digest) WHERE observation_id = 'boot-4'",
        ],
        [
          "another digest",
          `UPDATE factory_intake_observation SET runs_digest = '${"0".repeat(64)}' WHERE observation_id = 'boot-4'`,
        ],
        [
          "a missing sighting",
          "DELETE FROM factory_intake_run_sighting WHERE sequence = 19 AND task_id = 41",
        ],
        [
          "an observation beyond the summary",
          `INSERT INTO factory_intake_observation
             SELECT o.instance_id, 4, 'ahead', o.runs_digest, i.last_sequence + 1
             FROM factory_intake_observation o JOIN factory_intake_instance i USING (instance_id)
             WHERE o.owner_ordinal = 4`,
        ],
        [
          "a sighting at no pass",
          `INSERT INTO factory_intake_run_sighting VALUES ('${INSTANCE}', 20, '${STORAGE}', 7, 42, 40)`,
        ],
        [
          "a store first covered at no pass",
          "UPDATE factory_intake_run_store SET sequence = 6 WHERE storage_id = 'storage-1'",
        ],
        [
          "an observation at a receipt's position",
          "UPDATE factory_intake_observation SET sequence = 17 WHERE sequence = 18",
        ],
        [
          "a resolution at an observation's position",
          "UPDATE factory_intake_resolution SET sequence = 18 WHERE stop_id = 'stop-1'",
        ],
      ];
      const receiptProofOf = (path: string) => {
        const reader = new NodeSqlite.DatabaseSync(path);
        try {
          reader.exec("BEGIN");
          return FactoryControl.claimProof(reader, f.storeIncarnation).verifiedReceiptOf(
            late.receiptId,
          );
        } finally {
          if (reader.isTransaction) reader.exec("ROLLBACK");
          reader.close();
        }
      };
      for (const [index, [name, damage]] of damages.entries()) {
        const copy = NodePath.join(NodePath.dirname(f.dbPath), `open-damaged-${index}.sqlite`);
        f.db.exec(`VACUUM INTO '${copy}'`);
        const writer = new NodeSqlite.DatabaseSync(copy, { enableForeignKeyConstraints: true });
        if (damage !== null) writer.exec(damage);
        assert.deepStrictEqual(writer.prepare("PRAGMA foreign_key_check").all(), [], name);
        writer.close();
        if (name === "an observation at a receipt's position")
          assert.throws(() => receiptProofOf(copy), /Corrupt Factory/);
        else assert.isDefined(receiptProofOf(copy), name);
        const outcomes = yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* FactoryIntakeStore.open(copy);
            const outcome = <A extends { readonly outcome: string }, E>(
              operation: Effect.Effect<A, E>,
            ) =>
              Effect.map(Effect.exit(operation), (exit) =>
                Exit.isSuccess(exit) ? exit.value.outcome : "failed",
              );
            const read = yield* outcome(store.interruptedRuns(INSTANCE));
            const open = yield* outcome(store.recordInterrupted(INSTANCE, owner4, "boot-1", final));
            const { stop } = yield* store.stop(INSTANCE, "stop-z", person);
            const held = yield* outcome(
              store.resolveStop(INSTANCE, absent(owner4, "stop-z", stop.generation), final),
            );
            return [read, open, held];
          }),
        );
        assert.deepStrictEqual(
          outcomes,
          damage === null
            ? ["recorded", "replayed", "resolved"]
            : ["failed", name === "an observation under a hold" ? "held" : "failed", "failed"],
          name,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps ordered custody and a recorded interruption across takeover, held resolution and Resume",
  () =>
    Effect.gen(function* () {
      const f = yield* ordered;
      const { b1, b2, u, c } = f.receipts;
      const { answer, recorded } = ledger(f);
      // Only what the ordered store admitted: B1 acknowledged, B2 accepted with its reply lost.
      const runA = f.report({
        taskId: 41,
        first: 20,
        last: 30,
        toolCalls: [call(22, "call-1", "offline")],
        interrupted: [item(b1, 11, 20), item(b2, 12, 21), keyless(13, "unanswered")],
        queued: [keyless(19, "queued", "write")],
      });
      const catalog = [factOf(b1, 11), factOf(b2, 12)];
      const accepted = (receipt: Receipt, nativeSubmissionId: number) => ({
        operation: "deliver",
        receiptId: receipt.receiptId,
        result: { outcome: "accepted", delivery: delivery(receipt, nativeSubmissionId) },
      });
      // A refused operation commits nothing; these are the rows a claim, readiness or report adds.
      const custody = () =>
        ["delivery", "readiness", "observation"].map((table) =>
          f.db.prepare(`SELECT * FROM factory_intake_${table} ORDER BY rowid`).all(),
        );
      const refused = <A, E>(operation: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const before = custody();
          const result = yield* answer(operation);
          assert.deepStrictEqual(custody(), before);
          return result;
        });

      // Owner 2 takes over while open. It reports what it recovered before its comparison, and
      // even then it can neither claim nor settle; owner 1 is stale everywhere.
      const owner2 = yield* f.adopt("epoch-2", 1);
      const boot = yield* f.intake.recordInterrupted(INSTANCE, owner2, "boot-2", [group([runA])]);
      assert.strictEqual(boot.outcome, "recorded");
      const unready: ReadonlyArray<
        Effect.Effect<unknown, FactoryIntakeStore.FactoryIntakeStoreError>
      > = [
        f.intake.claim(b2, owner2, everyReceipt),
        f.intake.claim(u, owner2, everyReceipt),
        f.intake.settle(b2, owner2, accepted(b2, 12)),
      ];
      for (const operation of unready)
        assert.deepStrictEqual(yield* refused(operation), { outcome: "unready" });
      const stale: ReadonlyArray<
        Effect.Effect<unknown, FactoryIntakeStore.FactoryIntakeStoreError>
      > = [
        f.intake.claim(u, f.owner1, everyReceipt),
        f.intake.settle(b2, f.owner1, accepted(b2, 12)),
        f.intake.recordInterrupted(INSTANCE, f.owner1, "boot-1", [group([runA])]),
        f.ready(f.owner1, catalog),
      ];
      for (const operation of stale)
        assert.deepStrictEqual(yield* refused(operation), { outcome: "stale", reason: "owner" });

      // Its real comparison of the catalog records readiness for this store only.
      assert.deepStrictEqual(yield* f.ready(owner2, catalog), {
        outcome: "ready",
        counts: {
          fresh: 3,
          unreserved: 0,
          uncertain: 0,
          recoverable: 0,
          "pending-acknowledgement": 1,
          acknowledged: 1,
          refused: 0,
          "refused-unsupported": 0,
          "refused-uncertain": 0,
          "refused-admitted": 0,
          cancelled: 0,
        },
        items: [
          {
            receiptId: b2.receiptId,
            sequence: b2.sequence,
            custody: "pending-acknowledgement",
            refusal: null,
          },
        ],
      });
      const otherStore = f.intake.recordDeliveryReadiness({
        instanceId: INSTANCE,
        storageId: STORAGE_2,
        owner: owner2,
        limits: everyReceipt,
        facts: [],
      });
      assert.deepStrictEqual(yield* refused(otherStore), { outcome: "wrong-store" });
      assert.strictEqual((yield* f.intake.settle(b2, owner2, accepted(b2, 12))).outcome, "settled");
      assert.strictEqual(yield* f.claim(u, owner2), "claimed");
      assert.deepStrictEqual(yield* refused(f.intake.claim(c, owner2, everyReceipt)), {
        outcome: "blocked",
      });

      // A Stop holds new claims and open reports; only a matching report resolves it.
      yield* f.intake.stop(INSTANCE, "stop-1", person);
      const held = { outcome: "held", holdGeneration: 1 } as const;
      assert.deepStrictEqual(yield* refused(f.intake.claim(c, owner2, everyReceipt)), held);
      assert.deepStrictEqual(
        yield* refused(f.intake.recordInterrupted(INSTANCE, owner2, "boot-3", [group([runA])])),
        held,
      );
      const stop1 = { kind: "absent", owner: owner2, stopId: "stop-1", generation: 1 } as const;
      const changed = edited(runA, (r) => (r.run.reason = "aborted"));
      for (const [report, expected] of [
        [[], { outcome: "unproven", reason: "store-missing" }],
        [[group([changed])], { outcome: "contradiction", reason: "run-changed", key: KEY_A }],
      ] as const)
        assert.deepStrictEqual<unknown>(
          yield* refused(f.intake.resolveStop(INSTANCE, stop1, report)),
          expected,
        );
      const resolved = yield* f.intake.resolveStop(INSTANCE, stop1, [group([runA])]);
      assert.strictEqual(resolved.outcome, "resolved");
      const release = yield* f.intake.resume({
        instanceId: INSTANCE,
        stopId: "stop-1",
        generation: 1,
        releaseId: "release-1",
        authority: human,
      });
      assert.strictEqual(release.outcome, "released");

      // A new handle keeps the interruption and the owner's record; custody continues in order.
      const coreOf: FactoryRunCore = {
        reason: "interrupted",
        last: 30,
        target: TARGET,
        interrupted: [
          receiptCore(b1, 11, 20),
          receiptCore(b2, 12, 21),
          { kind: "unattributed", nativeSubmissionId: 13, type: "input", status: "unanswered" },
        ],
        toolCalls: [{ entry: 22, id: "call-1", name: "offline" }],
        effects: "possible",
      };
      const reopened = yield* Effect.scoped(
        Effect.flatMap(FactoryIntakeStore.open(f.dbPath), (store) =>
          Effect.all([
            store.interruptedRuns(INSTANCE),
            store.recordDeliveryReadiness({
              instanceId: INSTANCE,
              storageId: STORAGE,
              owner: owner2,
              limits: everyReceipt,
              facts: catalog,
            }),
            Effect.map(store.claim(u, owner2, everyReceipt), ({ outcome }) => outcome),
            Effect.map(store.claim(c, owner2, everyReceipt), ({ outcome }) => outcome),
          ]),
        ),
      );
      assert.deepStrictEqual(reopened, [
        recorded([{ key: KEY_A, core: coreOf, heldGeneration: 1 }], {
          generation: 1,
          releasedGeneration: 0,
          ordinal: 2,
        }),
        { outcome: "replayed" },
        "replayed",
        "blocked",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "records a person's Repeat or Leave of each recorded interrupted receipt once, and nothing else",
  () =>
    Effect.gen(function* () {
      const f = yield* history;
      const { b1, b2, u, c, c2 } = f.receipts;
      const { unchanged, answer, markOf } = ledger(f);
      const boot = yield* f.intake.recordInterrupted(INSTANCE, f.owner1, "boot-1", [
        group([f.runA()]),
      ]);
      assert.strictEqual(boot.outcome, "recorded");
      const other = yield* f.accept("other", person);
      const fresh = yield* f.accept("fresh", person);
      const decide = (
        decisionId: string,
        receipt: Receipt,
        choice: string,
        authority: unknown = human,
        instanceId = INSTANCE,
      ) =>
        f.intake.decideInterrupted({
          instanceId,
          decisionId,
          receiptId: receipt.receiptId,
          choice,
          authority,
        } as FactoryIntakeStore.FactoryInterruptionDecisionRequest);
      const receipts = () => f.db.prepare("SELECT * FROM factory_intake_receipt").all();
      const runs = yield* f.intake.interruptedRuns(INSTANCE);

      // Only a verified person decides: anything else is refused before it is read.
      for (const [authority, choice] of [
        [{ kind: "agent", actorId: "agent-1", sessionId: "session-1" }, "leave"],
        [{ kind: "schedule", actorId: "schedule-1", sessionId: "session-1" }, "repeat"],
        [{ ...human, actorId: " " }, "repeat"],
        [{ ...human, sessionId: "" }, "leave"],
        [human, "retry"],
      ] as const)
        assert.isTrue(Exit.isFailure(yield* unchanged(decide("d-1", b1, choice, authority))));
      // Only a recorded interrupted receipt of this instance can be decided.
      const unknown = { outcome: "unknown" } as const;
      for (const [receipt, instanceId] of [
        [c, INSTANCE],
        [c2, INSTANCE],
        [fresh, INSTANCE],
        [other, INSTANCE],
        [{ ...b1, receiptId: "missing" }, INSTANCE],
        [b1, "instance-2"],
        [b1, "instance-3"],
      ] as const) {
        for (const choice of ["leave", "repeat"])
          assert.deepStrictEqual(
            yield* answer(decide("d-1", receipt, choice, human, instanceId)),
            unknown,
          );
      }

      // Leave records the person's choice and creates no work and no history position.
      const before = markOf(f.dbPath, null);
      if (before.outcome !== "continuous") return assert.fail(before.outcome);
      const left = yield* decide("leave-1", b1, "leave");
      const leave = {
        instanceId: INSTANCE,
        decisionId: "leave-1",
        receiptId: b1.receiptId,
        choice: "leave",
        authority: human,
        repeatReceiptId: null,
      } as const;
      assert.deepStrictEqual(left, { outcome: "decided", decision: leave, receipt: null });
      assert.deepStrictEqual(markOf(f.dbPath, null), before);
      assert.deepStrictEqual(yield* answer(decide("leave-1", b1, "leave")), {
        ...left,
        outcome: "replayed",
      });
      // Its ID never names another choice, and its receipt takes no second decision.
      const conflict = { outcome: "conflict" } as const;
      for (const operation of [
        decide("leave-1", b2, "leave"),
        decide("leave-1", b1, "repeat"),
        decide("leave-1", b1, "leave", { ...human, sessionId: "session-2" }),
        decide("leave-2", b1, "leave"),
        decide("repeat-0", b1, "repeat"),
      ])
        assert.deepStrictEqual(yield* answer(operation), conflict);

      // Repeat saves one new receipt of the deciding person with B2's content, while open.
      const count = receipts().length;
      const repeated = yield* decide("repeat-1", b2, "repeat");
      if (repeated.outcome !== "decided" || repeated.receipt === null)
        return assert.fail(repeated.outcome);
      const { receipt } = repeated;
      const { receiptId, sequence, fingerprint, requestId } = receipt;
      assert.deepStrictEqual(receipt, {
        ...b2,
        sourceNamespace: "factory-repeat",
        actor: { kind: "person", id: "user-1" },
        releaseEligible: true,
        heldByGeneration: null,
        receiptId,
        sequence,
        fingerprint,
        requestId,
      });
      assert.notStrictEqual(receiptId, b2.receiptId);
      assert.strictEqual(sequence, before.latest.sequence + 1);
      assert.match(requestId, /^repeat:[0-9a-f]{64}$/u);
      assert.deepStrictEqual(repeated.decision, {
        ...leave,
        decisionId: "repeat-1",
        receiptId: b2.receiptId,
        choice: "repeat",
        repeatReceiptId: receiptId,
      });
      assert.strictEqual(receipts().length, count + 1);
      assert.deepStrictEqual(yield* answer(decide("repeat-1", b2, "repeat")), {
        ...repeated,
        outcome: "replayed",
      });
      for (const operation of [decide("repeat-2", b2, "repeat"), decide("leave-3", b2, "leave")])
        assert.deepStrictEqual(yield* answer(operation), conflict);
      assert.strictEqual(markOf(f.dbPath, before.latest).outcome, "continuous");

      // Under a Stop a Repeat waits held like any new receipt; the originals stay as they were.
      yield* f.intake.stop(INSTANCE, "stop-1", person);
      const held = yield* decide("repeat-u", u, "repeat", { ...human, sessionId: "session-2" });
      if (held.outcome !== "decided" || held.receipt === null) return assert.fail(held.outcome);
      assert.strictEqual(held.receipt.heldByGeneration, 1);
      assert.strictEqual(yield* f.claim(held.receipt, f.owner1), "held");
      assert.deepStrictEqual(yield* f.intake.interruptedRuns(INSTANCE), runs);
      const saved = (yield* f.intake.inspect(INSTANCE)).receipts;
      for (const original of [b1, b2, u])
        assert.deepStrictEqual(
          saved.find((row) => row.receiptId === original.receiptId),
          original,
        );

      // A new handle reads every decision back in receipt order and replays the same receipts.
      const reopened = yield* Effect.scoped(
        Effect.flatMap(FactoryIntakeStore.open(f.dbPath), (store) =>
          Effect.all([
            store.interruptedDecisions(INSTANCE),
            store.interruptedDecisions("instance-3"),
            store.decideInterrupted({
              instanceId: INSTANCE,
              decisionId: "repeat-u",
              receiptId: u.receiptId,
              choice: "repeat",
              authority: { ...human, sessionId: "session-2" },
            }),
          ]),
        ),
      );
      assert.deepStrictEqual(reopened, [
        [leave, repeated.decision, held.decision],
        [],
        { ...held, outcome: "replayed" },
      ]);
      assert.strictEqual(receipts().length, count + 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps a summarized run's context unsafe: Repeat is refused without a write, Leave is recorded",
  () =>
    Effect.gen(function* () {
      const f = yield* history;
      const { b1, b2 } = f.receipts;
      const { answer, unchanged } = ledger(f);
      const report = { ...f.runA(), unsafeContext: true };
      const boot = yield* f.intake.recordInterrupted(INSTANCE, f.owner1, "boot-1", [
        group([report as Report]),
      ]);
      assert.strictEqual(boot.outcome, "recorded");
      const recorded = yield* f.intake.interruptedRuns(INSTANCE);
      if (recorded.outcome !== "recorded") return assert.fail(recorded.outcome);
      assert.deepStrictEqual(
        recorded.identities?.runs.map(({ core }) => core),
        [{ ...coreA(f), unsafeContext: true }],
      );
      const decide = (decisionId: string, receipt: Receipt, choice: "repeat" | "leave") =>
        f.intake.decideInterrupted({
          instanceId: INSTANCE,
          decisionId,
          receiptId: receipt.receiptId,
          choice,
          authority: human,
        });
      const count = () =>
        [
          f.db.prepare("SELECT count(*) AS n FROM factory_intake_receipt").get()?.n,
          f.db.prepare("SELECT count(*) AS n FROM factory_intake_interruption_decision").get()?.n,
        ] as const;
      const before = count();
      const refusal = { outcome: "refused", reason: "unsafe-context" } as const;
      // No receipt and no decision row: nothing repeats into a context a summary of the run already carries.
      assert.deepStrictEqual(yield* answer(decide("repeat-1", b1, "repeat")), refusal);
      assert.deepStrictEqual(count(), before);
      const left = yield* decide("leave-1", b1, "leave");
      assert.deepStrictEqual(left, {
        outcome: "decided",
        decision: {
          instanceId: INSTANCE,
          decisionId: "leave-1",
          receiptId: b1.receiptId,
          choice: "leave",
          authority: human,
          repeatReceiptId: null,
        },
        receipt: null,
      });
      assert.deepStrictEqual(yield* answer(decide("repeat-2", b1, "repeat")), {
        outcome: "conflict",
      });
      // A refused Repeat leaves the receipt open for Leave.
      assert.deepStrictEqual(yield* answer(decide("repeat-3", b2, "repeat")), refusal);
      assert.strictEqual((yield* decide("leave-2", b2, "leave")).outcome, "decided");
      assert.deepStrictEqual(count(), [before[0], Number(before[1]) + 2]);
      assert.isTrue(Exit.isSuccess(yield* unchanged(decide("leave-2", b2, "leave"))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "checks the reporting owner and released Stop at the observation even after a later Resume",
  () =>
    Effect.gen(function* () {
      const f = yield* history;
      yield* f.adopt("epoch-2", 1);
      const third = yield* f.adopt("epoch-3", 2);
      yield* f.intake.recordInterrupted(INSTANCE, third, "before", []);
      const current = yield* f.adopt("epoch-4", 3);
      for (const generation of [1, 2]) {
        const stopId = "stop-" + generation;
        yield* f.intake.stop(INSTANCE, stopId, person);
        yield* f.intake.resolveStop(
          INSTANCE,
          { kind: "absent", owner: current, stopId, generation },
          [],
        );
        const release = yield* f.intake.resume({
          instanceId: INSTANCE,
          stopId,
          generation,
          releaseId: "r-" + generation,
          authority: human,
        });
        assert.strictEqual(release.outcome, "released");
        yield* f.intake.recordInterrupted(INSTANCE, current, stopId, []);
      }
      assert.strictEqual((yield* f.intake.interruptedRuns(INSTANCE)).outcome, "recorded");
      const damage = [
        [
          "missing intermediate owner",
          `DELETE FROM factory_intake_owner WHERE ordinal = 2;
           UPDATE factory_intake_observation SET owner_ordinal = 1 WHERE observation_id = 'before'`,
        ],
        [
          "out-of-order adoptions",
          `UPDATE factory_intake_owner SET sequence = 9 WHERE ordinal = 2;
           UPDATE factory_intake_owner SET sequence = 7 WHERE ordinal = 3;
           UPDATE factory_intake_observation SET owner_ordinal = 1, sequence = 8 WHERE observation_id = 'before'`,
        ],
        [
          "release before its Stop",
          `UPDATE factory_intake_stop SET sequence = 13 WHERE generation = 1;
           UPDATE factory_intake_release SET sequence = 11 WHERE generation = 1`,
        ],
      ] as const;
      for (const [index, [name, sql]] of damage.entries()) {
        const copy = NodePath.join(NodePath.dirname(f.dbPath), `prior-${index}.sqlite`);
        f.db.exec(`VACUUM INTO '${copy}'`);
        using db = new NodeSqlite.DatabaseSync(copy);
        db.exec(sql);
        assert.deepStrictEqual(db.prepare("PRAGMA foreign_key_check").all(), [], name);
        const store = yield* FactoryIntakeStore.open(copy);
        const version = () => db.prepare("PRAGMA data_version").get()?.data_version;
        const before = version();
        // The current owner and latest release are valid in every damaged history.
        assert.strictEqual(
          FactoryControl.claimProof(db, f.storeIncarnation).controlOf(INSTANCE).ownerOrdinal,
          current.ordinal,
        );
        const read = yield* Effect.exit(store.interruptedRuns(INSTANCE));
        const write = yield* Effect.exit(store.recordInterrupted(INSTANCE, current, "new", []));
        assert.isTrue(Exit.isFailure(read), name);
        assert.isTrue(Exit.isFailure(write), name);
        assert.strictEqual(version(), before, name);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the last readable Stop resolution at the recorded run limit", () =>
  Effect.gen(function* () {
    const f = yield* history;
    const pass = (generation: number, size: number) => {
      const evidence = {
        kind: "absent",
        owner: f.owner1,
        stopId: "stop-" + generation,
        generation,
      } as const;
      const runs = Array.from({ length: size }, (_, i) =>
        f.report({
          taskId: generation * 64 + i,
          first: 2,
          last: 3,
          toolCalls: [],
          interrupted: [keyless(generation * 64 + i, "unanswered")],
          queued: [],
        }),
      );
      return f.intake.resolveStop(INSTANCE, evidence, [group(runs)]);
    };
    for (let n = 1; n <= 16; n++) {
      const stopId = "stop-" + n;
      yield* f.intake.stop(INSTANCE, stopId, person);
      assert.strictEqual((yield* pass(n, 64)).outcome, "resolved");
      if (n === 16) assert.strictEqual((yield* pass(n, 64)).outcome, "replayed");
      assert.strictEqual(
        (yield* f.intake.resume({
          instanceId: INSTANCE,
          stopId,
          generation: n,
          releaseId: "r-" + n,
          authority: human,
        })).outcome,
        "released",
      );
    }
    yield* f.intake.stop(INSTANCE, "stop-17", person);
    const before = yield* f.intake.interruptedRuns(INSTANCE);
    if (before.outcome !== "recorded") return assert.fail(before.outcome);
    assert.strictEqual(before.identities?.runs.length, 1024);
    const version = () => f.db.prepare("PRAGMA data_version").get()?.data_version;
    const prior = version();
    assert.deepStrictEqual(yield* pass(17, 1), { outcome: "unproven", reason: "limit" });
    assert.strictEqual(version(), prior);
    assert.deepStrictEqual(yield* f.intake.interruptedRuns(INSTANCE), before);
    assert.strictEqual((yield* pass(17, 0)).outcome, "resolved");

    // Open again: an observation is bound by the same cap, and an empty one still fits it.
    const resumed = yield* f.intake.resume({
      instanceId: INSTANCE,
      stopId: "stop-17",
      generation: 17,
      releaseId: "r-17",
      authority: human,
    });
    assert.strictEqual(resumed.outcome, "released");
    const observe = (observationId: string, size: number) =>
      f.intake.recordInterrupted(INSTANCE, f.owner1, observationId, [
        group(
          Array.from({ length: size }, (_, i) =>
            f.report({
              taskId: 17 * 64 + i,
              first: 2,
              last: 3,
              toolCalls: [],
              interrupted: [keyless(17 * 64 + i, "unanswered")],
              queued: [],
            }),
          ),
        ),
      ]);
    const atCap = version();
    assert.deepStrictEqual(yield* observe("boot-1", 1), { outcome: "unproven", reason: "limit" });
    assert.strictEqual(version(), atCap);
    const empty = yield* observe("boot-1", 0);
    if (empty.outcome !== "recorded") return assert.fail(empty.outcome);
    assert.deepStrictEqual(yield* observe("boot-1", 0), { ...empty, outcome: "replayed" });
    assert.deepStrictEqual(yield* observe("boot-2", 1), { outcome: "unproven", reason: "limit" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("budgets each open observation and replays it at the history row limit", () =>
  Effect.gen(function* () {
    const f = yield* history;
    const { version } = ledger(f);
    const observe = (observationId: string, report: unknown) =>
      f.intake.recordInterrupted(INSTANCE, f.owner1, observationId, report as never);
    const seed = yield* observe("boot-0", [group([])]);
    if (seed.outcome !== "recorded") return assert.fail(seed.outcome);
    // Repeat the empty observation: with its store the history leaves exactly five rows.
    const n = 16384 - 5 - 2;
    f.db.exec(`
      WITH RECURSIVE boots(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM boots WHERE k < ${n})
      INSERT INTO factory_intake_observation
        SELECT instance_id, owner_ordinal, 'boot-'||k, runs_digest, sequence+k
        FROM boots, factory_intake_observation WHERE observation_id = 'boot-0';
      UPDATE factory_intake_instance SET last_sequence = last_sequence + ${n}
        WHERE instance_id = '${INSTANCE}';
    `);
    assert.strictEqual((yield* f.intake.interruptedRuns(INSTANCE)).outcome, "recorded");
    const prior = version();
    // One observation, one run, its sighting and three receipts: six rows.
    assert.deepStrictEqual(yield* observe("cut", [group([f.runA()])]), {
      outcome: "unproven",
      reason: "limit",
    });
    assert.strictEqual(version(), prior);
    const exact = edited(f.runA(), (report) => {
      report.interrupted.pop();
    });
    const saved = yield* observe("cut", [group([exact])]);
    if (saved.outcome !== "recorded") return assert.fail(saved.outcome);
    const full = version();
    assert.deepStrictEqual(yield* observe("cut", [group([exact])]), {
      ...saved,
      outcome: "replayed",
    });
    assert.strictEqual(version(), full);
    const recorded = yield* f.intake.interruptedRuns(INSTANCE);
    assert.strictEqual(recorded.outcome, "recorded");
    assert.deepStrictEqual(yield* observe("next", [group([exact])]), {
      outcome: "unproven",
      reason: "limit",
    });
    assert.deepStrictEqual(yield* f.intake.interruptedRuns(INSTANCE), recorded);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("budgets every new sighting and receipt before writing a Stop resolution", () =>
  Effect.gen(function* () {
    const f = yield* history;
    const evidence = (generation: number) =>
      ({ kind: "absent", owner: f.owner1, stopId: "s" + generation, generation }) as const;
    yield* f.intake.stop(INSTANCE, "s1", person);
    const seed = yield* f.intake.resolveStop(INSTANCE, evidence(1), []);
    if (seed.outcome !== "resolved") return assert.fail(seed.outcome);
    // Copy the empty resolution for superseding Stops, leaving exactly six history rows.
    const n = 16384 - 6;
    const last = seed.resolution.sequence;
    f.db.exec(`
      WITH RECURSIVE stops(g) AS (SELECT 2 UNION ALL SELECT g+1 FROM stops WHERE g < ${n})
      INSERT INTO factory_intake_stop
        SELECT '${INSTANCE}', 's'||g, g, ${last}+2*g-3, 'person', 'user-1' FROM stops;
      INSERT INTO factory_intake_resolution
        SELECT s.instance_id, s.stop_id, r.owner_ordinal,
               json_set(r.evidence_json,'$.stopId',s.stop_id,'$.generation',s.generation),
               r.runs_digest, s.sequence+1
        FROM factory_intake_stop s JOIN factory_intake_resolution r ON s.instance_id = r.instance_id
        WHERE r.stop_id='s1' AND s.generation>1;
      UPDATE factory_intake_instance SET last_sequence=${last + 2 * (n - 1)}, last_generation=${n}
        WHERE instance_id='${INSTANCE}';
    `);
    const next = evidence(n + 1);
    yield* f.intake.stop(INSTANCE, next.stopId, person);
    const version = () => f.db.prepare("PRAGMA data_version").get()?.data_version;
    const prior = version();
    assert.deepStrictEqual(yield* f.intake.resolveStop(INSTANCE, next, [group([f.runA()])]), {
      outcome: "unproven",
      reason: "limit",
    });
    assert.strictEqual(version(), prior);
    const exact = edited(f.runA(), (report) => {
      report.interrupted.pop();
    });
    const save = () => f.intake.resolveStop(INSTANCE, next, [group([exact])]);
    assert.strictEqual((yield* save()).outcome, "resolved");
    assert.strictEqual((yield* save()).outcome, "replayed");
    const recorded = yield* f.intake.interruptedRuns(INSTANCE);
    assert.strictEqual(recorded.outcome, "recorded");
    const full = evidence(n + 2);
    yield* f.intake.stop(INSTANCE, full.stopId, person);
    assert.deepStrictEqual(yield* f.intake.resolveStop(INSTANCE, full, [group([exact])]), {
      outcome: "unproven",
      reason: "limit",
    });
    assert.deepStrictEqual(yield* f.intake.interruptedRuns(INSTANCE), recorded);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

interface Row {
  readonly name: string;
  readonly reports: (f: History) => ReadonlyArray<Report>;
  readonly storageId?: string;
  /** The pass alone already contradicts itself, with nothing recorded before. */
  readonly alone?: true;
  readonly expected: (f: History) => FactoryRunComparison;
}
const edited = (report: Report, edit: (copy: Report) => void): Report => {
  const copy = structuredClone(report);
  edit(copy);
  return copy;
};
const changed: FactoryRunComparison = {
  outcome: "contradiction",
  reason: "run-changed",
  key: KEY_A,
};
const KEY_X: FactoryRunKey = { storageId: STORAGE, conversationId: 7, taskId: 43, first: 40 };
const runX = (f: History, interrupted: Input[], queued: Input[] = []) =>
  f.report({ taskId: 43, first: 40, last: 50, toolCalls: [], interrupted, queued });

const rows: ReadonlyArray<Row> = [
  {
    name: "a later last entry",
    reports: (f) => [edited(f.runA(), (r) => (r.run.last = 31))],
    expected: () => changed,
  },
  {
    name: "another interrupted reason",
    reports: (f) => [edited(f.runA(), (r) => (r.run.reason = "aborted"))],
    expected: () => changed,
  },
  {
    name: "one of two calls at one entry dropped",
    reports: (f) => [edited(f.runA(), (r) => r.run.toolCalls.splice(1, 1))],
    expected: () => changed,
  },
  {
    name: "every call dropped, no effects recorded",
    reports: (f) => [
      edited(f.runA(), (r) => {
        r.run.toolCalls = [];
        r.effects = "none-recorded";
      }),
    ],
    expected: () => changed,
  },
  {
    name: "a call at another entry",
    reports: (f) => [edited(f.runA(), (r) => (r.run.toolCalls[2]!.entry = 27))],
    expected: () => changed,
  },
  {
    name: "a call under another name",
    reports: (f) => [edited(f.runA(), (r) => (r.run.toolCalls[2]!.name = "write"))],
    expected: () => changed,
  },
  {
    name: "the keyless input reported first",
    reports: (f) => [edited(f.runA(), (r) => r.interrupted.unshift(...r.interrupted.splice(2, 1)))],
    expected: () => changed,
  },
  {
    name: "a receipt under another native submission",
    reports: (f) => [edited(f.runA(), (r) => (r.interrupted[1]!.nativeSubmissionId = 22))],
    expected: () => changed,
  },
  {
    name: "a receipt at a later entry",
    reports: (f) => [edited(f.runA(), (r) => (r.interrupted[3]!.entryId = 27))],
    expected: () => changed,
  },
  {
    name: "an extra last input",
    reports: (f) => [edited(f.runA(), (r) => r.interrupted.push(keyless(17, "unanswered")))],
    expected: () => changed,
  },
  {
    name: "another receipt at the last native input and entry",
    reports: (f) => [
      edited(f.runA(), (r) => {
        r.interrupted[3] = item(f.receipts.c, 16, 24);
        r.queued.shift();
      }),
    ],
    expected: () => changed,
  },
  {
    name: "an interrupted receipt under another task",
    reports: (f) => [edited(f.runA(), (r) => (r.run.taskId = 43))],
    expected: () => ({
      outcome: "contradiction",
      reason: "receipt-moved",
      key: { ...KEY_A, taskId: 43 },
    }),
  },
  {
    name: "an interrupted receipt queued in another run",
    reports: (f) => [f.runA(), runX(f, [keyless(31, "unanswered")], [item(f.receipts.b2, 32)])],
    alone: true,
    expected: () => ({ outcome: "contradiction", reason: "receipt-moved", key: KEY_X }),
  },
  {
    name: "one receipt queued in two runs of one pass",
    reports: (f) => [
      f.runA(),
      edited(
        runX(f, [keyless(31, "unanswered")], [item(f.receipts.c, 32)]),
        (r) => (r.run.conversationId = 8),
      ),
    ],
    alone: true,
    expected: () => ({
      outcome: "contradiction",
      reason: "receipt-moved",
      key: { ...KEY_X, conversationId: 8 },
    }),
  },
  {
    name: "one receipt interrupted in two runs of one pass",
    reports: (f) => [f.runA(), runX(f, [item(f.receipts.b2, 32, 40)])],
    alone: true,
    expected: () => ({ outcome: "contradiction", reason: "receipt-moved", key: KEY_X }),
  },
  {
    name: "an interrupted receipt in another store of the instance",
    storageId: "storage-2",
    reports: (f) => [
      f.report({
        storageId: "storage-2",
        taskId: 41,
        first: 20,
        last: 30,
        toolCalls: [],
        interrupted: [item(f.receipts.b2, 12, 21, "storage-2")],
        queued: [],
      }),
    ],
    expected: () => ({
      outcome: "contradiction",
      reason: "receipt-moved",
      key: { ...KEY_A, storageId: "storage-2" },
    }),
  },
  {
    name: "the same run twice in one pass",
    reports: (f) => [f.runA(), f.runA("drained")],
    alone: true,
    expected: () => ({ outcome: "invalid", reason: "duplicate" }),
  },
  {
    name: "runs whose keys concatenate alike",
    reports: (f) => [
      f.runA(),
      f.report({
        taskId: 1,
        first: 20,
        last: 30,
        toolCalls: [],
        interrupted: [keyless(40, "unanswered")],
        queued: [],
      }),
      edited(
        f.report({
          taskId: 11,
          first: 20,
          last: 30,
          toolCalls: [],
          interrupted: [keyless(41, "unanswered")],
          queued: [],
        }),
        (r) => (r.run.conversationId = 74),
      ),
      edited(
        f.report({
          taskId: 1,
          first: 20,
          last: 30,
          toolCalls: [],
          interrupted: [keyless(42, "unanswered")],
          queued: [],
        }),
        (r) => (r.run.conversationId = 741),
      ),
    ],
    expected: (f) => ({
      outcome: "compared",
      coverage: "complete",
      runs: [
        { key: KEY_A, status: "replayed" },
        { key: { ...KEY_A, taskId: 1 }, status: "new" },
        { key: { ...KEY_A, conversationId: 74, taskId: 11 }, status: "new" },
        { key: { ...KEY_A, conversationId: 741, taskId: 1 }, status: "new" },
      ],
      identities: {
        storeIncarnation: f.storeIncarnation,
        instanceId: INSTANCE,
        observed: { generation: 1, releasedGeneration: 0, ordinal: 2 },
        runs: [
          { key: KEY_A, core: coreA(f), heldGeneration: 1 },
          ...[
            [7, 1, 40],
            [74, 11, 41],
            [741, 1, 42],
          ].map(([conversationId, taskId, nativeSubmissionId]) => ({
            key: { ...KEY_A, conversationId: conversationId!, taskId: taskId! },
            core: {
              reason: "interrupted",
              last: 30,
              target: null,
              interrupted: [
                {
                  kind: "unattributed" as const,
                  nativeSubmissionId: nativeSubmissionId!,
                  type: "input" as const,
                  status: "unanswered" as const,
                },
              ],
              toolCalls: [],
              effects: "none-recorded" as const,
            },
            heldGeneration: 1,
          })),
        ],
      },
    }),
  },
];

it.effect("refuses changed interrupted facts and never replaces the recorded run", () =>
  Effect.gen(function* () {
    const f = yield* history;
    yield* f.intake.stop(INSTANCE, "stop-1", person);
    const owner2 = yield* f.adopt("epoch-2", 1);
    const recorded = identitiesOf(compareRunPass(null, yield* f.observe(owner2, [f.runA()])));
    const snapshot = structuredClone(recorded);
    for (const row of rows) {
      const pass = yield* f.observe(owner2, row.reports(f), "complete", row.storageId);
      const result = compareRunPass(recorded, pass);
      assert.deepStrictEqual(result, row.expected(f), row.name);
      assert.isTrue(deepFrozen(result), row.name);
      if (row.alone) assert.deepStrictEqual(compareRunPass(null, pass), row.expected(f), row.name);
      assert.deepStrictEqual(recorded, snapshot, row.name);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a pass outside the recorded scope, observation or chronology", () =>
  Effect.gen(function* () {
    const f = yield* history;
    type Invalid = Extract<FactoryRunComparison, { outcome: "invalid" }>["reason"];
    const open = yield* f.observe(f.owner1, [f.runA()]);
    yield* f.intake.stop(INSTANCE, "stop-1", person);
    const owner2 = yield* f.adopt("epoch-2", 1);
    const held = yield* f.observe(owner2, [f.runA()]);
    const recorded = identitiesOf(compareRunPass(null, held));
    const snapshot = structuredClone(recorded);

    // Another instance in the same file is an unrelated store with its own identities.
    yield* f.accept("other", person);
    const other = yield* f.adopt("epoch-other", 0, "instance-2");
    const elsewhere = yield* f.observe(other, [], "complete", STORAGE, "instance-2");
    assert.deepStrictEqual(compareRunPass(null, elsewhere), {
      outcome: "compared",
      coverage: "complete",
      runs: [],
      identities: {
        storeIncarnation: f.storeIncarnation,
        instanceId: "instance-2",
        observed: { generation: 0, releasedGeneration: 0, ordinal: 1 },
        runs: [],
      },
    });

    for (const bad of ["", "  ", "\ud800"]) {
      for (const field of ["storageId", "storeIncarnation", "instanceId"] as const) {
        const scope = { ...held.scope, [field]: bad };
        const reporter = {
          ...owner2,
          instanceId: scope.instanceId,
          storeIncarnation: scope.storeIncarnation,
        };
        assert.deepStrictEqual(
          compareRunPass(null, { ...held, scope, reporter, runs: [] }),
          { outcome: "invalid", reason: "scope" },
          field,
        );
      }
      assert.deepStrictEqual(
        compareRunPass(null, { ...held, reporter: { ...owner2, epoch: bad }, runs: [] }),
        { outcome: "invalid", reason: "control" },
      );
    }

    const resolution = yield* f.intake.resolveStop(
      INSTANCE,
      {
        kind: "absent",
        owner: owner2,
        stopId: "stop-1",
        generation: 1,
      },
      [],
    );
    assert.strictEqual(resolution.outcome, "resolved");
    const resolved = yield* f.observe(owner2, [runX(f, [keyless(31, "unanswered")])]);
    assert.isTrue(resolved.control.resolved);
    const cases: ReadonlyArray<readonly [string, FactoryRunPass, Invalid]> = [
      [
        "a run from before resolution in a resolved pass",
        { ...resolved, runs: [...resolved.runs, ...held.runs] },
        "observation",
      ],
      ["a resolved run in a pending pass", { ...held, runs: resolved.runs }, "observation"],
      [
        "a resolution without a hold",
        { ...open, control: { ...open.control, resolved: true }, runs: [] },
        "control",
      ],
      ["another instance", elsewhere, "scope"],
      [
        "another file incarnation",
        { ...held, scope: { ...held.scope, storeIncarnation: "incarnation-2" }, runs: [] },
        "scope",
      ],
      [
        "a store-1 run in a store-2 pass",
        { ...held, scope: { ...held.scope, storageId: "storage-2" } },
        "scope",
      ],
      [
        "a reporter of another instance",
        { ...held, reporter: { ...owner2, instanceId: "instance-2" }, runs: [] },
        "scope",
      ],
      [
        "a hold that does not follow from the generations",
        { ...held, control: { ...held.control, hold: null } },
        "control",
      ],
      [
        "a released generation beyond the current one",
        {
          ...held,
          control: { ...held.control, generation: 1, releasedGeneration: 2, hold: null },
          runs: [],
        },
        "control",
      ],
      [
        "a run checked under another control",
        { ...held, control: { ...held.control, generation: 2, releasedGeneration: 0, hold: 2 } },
        "observation",
      ],
      ["a run checked for another reporter", { ...held, runs: open.runs }, "observation"],
      ["an earlier generation", open, "chronology"],
      ["an earlier owner", { ...held, reporter: f.owner1, runs: [] }, "chronology"],
    ];
    for (const [name, pass, reason] of cases) {
      const result = compareRunPass(recorded, pass);
      assert.deepStrictEqual(result, { outcome: "invalid", reason }, name);
      assert.isTrue(deepFrozen(result), name);
      assert.deepStrictEqual(recorded, snapshot, name);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Literal bytes from notes/factory-master/f2b3cj2b3b0/vectors.py, computed without T3 code.
const MAX = Number.MAX_SAFE_INTEGER;
const CORE_ATTRIBUTED: FactoryRunCore = {
  reason: "interrupted",
  last: MAX,
  target: {
    storageId: "storage-1",
    instanceId: "instance-1",
    factoryId: "factory-1",
    role: "side",
    reservationId: "review.2:a",
    conversationId: "conversation-é😀",
  },
  interrupted: [
    {
      kind: "receipt",
      nativeSubmissionId: MAX - 1,
      inputStatus: "unanswered",
      entryId: 0,
      bodyChecked: true,
      receiptId: "5d4c8a1e-0b3f-4c2a-9e7d-1f6a2b3c4d5e",
      sequence: 2 ** 52,
      deliveryId: 'delivery-"b1"\\n',
      revisionId: "revision-1",
      actor: { kind: "person", id: "user-1" },
      releaseEligible: true,
      heldByGeneration: null,
    },
    { kind: "unattributed", nativeSubmissionId: 13, type: "input", status: "unanswered" },
    {
      kind: "receipt",
      nativeSubmissionId: 12,
      inputStatus: "queued",
      entryId: null,
      bodyChecked: false,
      receiptId: "9e1f0a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b",
      sequence: 2,
      deliveryId: "delivery-b2",
      revisionId: "revision-2",
      actor: { kind: "schedule", id: "schedule-1" },
      releaseEligible: false,
      heldByGeneration: MAX,
    },
    {
      kind: "receipt",
      nativeSubmissionId: 16,
      inputStatus: "unanswered",
      entryId: 24,
      bodyChecked: true,
      receiptId: "receipt-ü",
      sequence: 3,
      deliveryId: "delivery-u",
      revisionId: "revision-1",
      actor: { kind: "agent", id: "agent:ü" },
      releaseEligible: false,
      heldByGeneration: 3,
    },
    { kind: "unattributed", nativeSubmissionId: 19, type: "write", status: "queued" },
  ],
  toolCalls: [
    { entry: 22, id: "call-1", name: "offline" },
    { entry: 22, id: "call-2", name: 'tab\there "q"\nline' },
    { entry: MAX, id: "call-😀", name: "read" },
  ],
  effects: "possible",
};
const ATTRIBUTED = String.raw`["run-core-v1","interrupted",9007199254740991,["storage-1","instance-1","factory-1","side","review.2:a","conversation-é😀"],[["receipt",9007199254740990,"unanswered",0,true,"5d4c8a1e-0b3f-4c2a-9e7d-1f6a2b3c4d5e",4503599627370496,"delivery-\"b1\"\\n","revision-1","person","user-1",true,null],["unattributed",13,"input","unanswered"],["receipt",12,"queued",null,false,"9e1f0a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b",2,"delivery-b2","revision-2","schedule","schedule-1",false,9007199254740991],["receipt",16,"unanswered",24,true,"receipt-ü",3,"delivery-u","revision-1","agent","agent:ü",false,3],["unattributed",19,"write","queued"]],[[22,"call-1","offline"],[22,"call-2","tab\there \"q\"\nline"],[9007199254740991,"call-😀","read"]],"possible"]`;
const REORDERED = String.raw`["run-core-v1","interrupted",9007199254740991,["storage-1","instance-1","factory-1","side","review.2:a","conversation-é😀"],[["unattributed",19,"write","queued"],["receipt",16,"unanswered",24,true,"receipt-ü",3,"delivery-u","revision-1","agent","agent:ü",false,3],["receipt",12,"queued",null,false,"9e1f0a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b",2,"delivery-b2","revision-2","schedule","schedule-1",false,9007199254740991],["unattributed",13,"input","unanswered"],["receipt",9007199254740990,"unanswered",0,true,"5d4c8a1e-0b3f-4c2a-9e7d-1f6a2b3c4d5e",4503599627370496,"delivery-\"b1\"\\n","revision-1","person","user-1",true,null]],[[9007199254740991,"call-😀","read"],[22,"call-2","tab\there \"q\"\nline"],[22,"call-1","offline"]],"possible"]`;
const KEYLESS = `["run-core-v1","aborted",0,null,[["unattributed",1,"continue","queued"]],[],"none-recorded"]`;
const reversedKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(reversedKeys)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([name, part]) => [name, reversedKeys(part)]),
        )
      : value;

it("pins the stored run key and run-core-v1 bytes and decodes only their canonical text", () => {
  assert.strictEqual(keyOf(KEY_A), `["storage-1",7,41,20]`);
  const edgeKey = { first: MAX - 1, taskId: 0, conversationId: MAX, storageId: 'store "α"\\\t😀' };
  assert.strictEqual(
    keyOf(edgeKey),
    String.raw`["store \"α\"\\\t😀",9007199254740991,0,9007199254740990]`,
  );
  assert.strictEqual(keyOf(reversedKeys(edgeKey) as FactoryRunKey), keyOf(edgeKey));

  const canonical: ReadonlyArray<readonly [string, FactoryRunCore, string]> = [
    ["attributed receipts, keyless inputs and tools", CORE_ATTRIBUTED, ATTRIBUTED],
    [
      "the same facts in reverse order",
      {
        ...CORE_ATTRIBUTED,
        interrupted: CORE_ATTRIBUTED.interrupted.toReversed(),
        toolCalls: CORE_ATTRIBUTED.toolCalls.toReversed(),
      },
      REORDERED,
    ],
    [
      "keyless only, no target or tool",
      {
        reason: "aborted",
        last: 0,
        target: null,
        interrupted: [
          { kind: "unattributed", nativeSubmissionId: 1, type: "continue", status: "queued" },
        ],
        toolCalls: [],
        effects: "none-recorded",
      },
      KEYLESS,
    ],
    [
      "a historical target without receipts, blank text and zero positions",
      {
        reason: "",
        last: 0,
        target: {
          storageId: "",
          instanceId: "",
          factoryId: "",
          role: "main",
          reservationId: "",
          conversationId: "",
        },
        interrupted: [
          { kind: "unattributed", nativeSubmissionId: 0, type: "continue", status: "queued" },
          {
            kind: "receipt",
            nativeSubmissionId: 0,
            inputStatus: "queued",
            entryId: null,
            bodyChecked: false,
            receiptId: "",
            sequence: 0,
            deliveryId: "",
            revisionId: "",
            actor: { kind: "agent", id: "" },
            releaseEligible: false,
            heldByGeneration: null,
          },
        ],
        toolCalls: [],
        effects: "possible",
      },
      `["run-core-v1","",0,["","","","main","",""],[["unattributed",0,"continue","queued"],["receipt",0,"queued",null,false,"",0,"","","agent","",false,null]],[],"possible"]`,
    ],
    [
      "a lone surrogate",
      {
        reason: "\ud800",
        last: 1,
        target: null,
        interrupted: [],
        toolCalls: [],
        effects: "none-recorded",
      },
      String.raw`["run-core-v1","\ud800",1,null,[],[],"none-recorded"]`,
    ],
    [
      "a summary that covers the run",
      {
        reason: "aborted",
        last: 0,
        target: null,
        interrupted: [
          { kind: "unattributed", nativeSubmissionId: 1, type: "continue", status: "queued" },
        ],
        toolCalls: [],
        effects: "none-recorded",
        unsafeContext: true,
      },
      KEYLESS.replace(`"none-recorded"]`, `"none-recorded","unsafe-context"]`),
    ],
  ];
  for (const [name, core, text] of canonical) {
    assert.strictEqual(encodeCore(core), text, name);
    assert.strictEqual(encodeCore(reversedKeys(core) as FactoryRunCore), text, name);
    const decoded = decodeCore(text);
    assert.deepStrictEqual(decoded, core, name);
    assert.isTrue(deepFrozen(decoded), name);
    assert.strictEqual(encodeCore(decoded!), text, name);
  }
  assert.notStrictEqual(ATTRIBUTED, REORDERED);
  // A checked input's verdict and body digest are facts of one observation, never core bytes.
  const observed = CORE_ATTRIBUTED.interrupted.map((input) => ({
    ...input,
    verdict: { state: "unclaimed" },
    bodySha256: "0".repeat(64),
  }));
  assert.strictEqual(encodeCore({ ...CORE_ATTRIBUTED, interrupted: observed }), ATTRIBUTED);

  const receiptB1 = `true,null],["unattributed",13`;
  const refused: ReadonlyArray<readonly [string, string]> = [
    ["another version tag", KEYLESS.replace("run-core-v1", "run-core-v2")],
    [
      "a keyed object",
      `{"tag":"run-core-v1","reason":"aborted","last":0,"target":null,"interrupted":[],"toolCalls":[],"effects":"none-recorded"}`,
    ],
    ["JSON spacing", KEYLESS.replace(`"aborted",0`, `"aborted", 0`)],
    ["pretty printed", JSON.stringify(JSON.parse(KEYLESS), null, 2)],
    ["a trailing newline", `${KEYLESS}\n`],
    ["an escaped letter", KEYLESS.replace(`"aborted"`, String.raw`"\u0061borted"`)],
    ["an escaped non-ASCII letter", ATTRIBUTED.replace("receipt-ü", String.raw`receipt-\u00fc`)],
    ["an exponent", KEYLESS.replace(`"aborted",0`, `"aborted",0e0`)],
    ["negative zero", KEYLESS.replace(`"aborted",0`, `"aborted",-0`)],
    ["a zero fraction", KEYLESS.replace(`"aborted",0`, `"aborted",0.0`)],
    ["a fraction", KEYLESS.replace(`"aborted",0`, `"aborted",0.5`)],
    ["a negative position", KEYLESS.replace(`"aborted",0`, `"aborted",-1`)],
    ["a numeric string", KEYLESS.replace(`"aborted",0`, `"aborted","0"`)],
    [
      "beyond safe integers",
      ATTRIBUTED.replace(`"interrupted",9007199254740991`, `"interrupted",9007199254740992`),
    ],
    ["swapped reason and last", KEYLESS.replace(`"aborted",0`, `0,"aborted"`)],
    ["a missing element", KEYLESS.replace(`,"none-recorded"]`, `]`)],
    ["an extra element", KEYLESS.replace(`"none-recorded"]`, `"none-recorded",null]`)],
    ["a safe marker", KEYLESS.replace(`"none-recorded"]`, `"none-recorded","safe-context"]`)],
    ["a boolean marker", KEYLESS.replace(`"none-recorded"]`, `"none-recorded",true]`)],
    [
      "a marker and more",
      KEYLESS.replace(`"none-recorded"]`, `"none-recorded","unsafe-context","unsafe-context"]`),
    ],
    ["another effects value", KEYLESS.replace(`"none-recorded"`, `"maybe"`)],
    ["another role", ATTRIBUTED.replace(`"factory-1","side"`, `"factory-1","both"`)],
    ["a short target", ATTRIBUTED.replace(`,"review.2:a",`, `,`)],
    ["another input kind", KEYLESS.replace(`"unattributed"`, `"receipts"`)],
    ["another keyless type", KEYLESS.replace(`"continue"`, `"other"`)],
    ["a placed keyless input", KEYLESS.replace(`"continue","queued"`, `"continue","placed"`)],
    ["a done receipt", ATTRIBUTED.replace(`12,"queued"`, `12,"done"`)],
    ["a keyless input without status", KEYLESS.replace(`"continue","queued"`, `"continue"`)],
    ["a receipt without its hold", ATTRIBUTED.replace(receiptB1, `true],["unattributed",13`)],
    [
      "a receipt with an extra field",
      ATTRIBUTED.replace(receiptB1, `true,null,null],["unattributed",13`),
    ],
    ["a numeric body check", ATTRIBUTED.replace(`"unanswered",0,true,`, `"unanswered",0,1,`)],
    ["another actor kind", ATTRIBUTED.replace(`"agent","agent:ü"`, `"bot","agent:ü"`)],
    ["a keyed actor", ATTRIBUTED.replace(`"person","user-1"`, `{"kind":"person","id":"user-1"}`)],
    ["a negative entry", ATTRIBUTED.replace(`"unanswered",24,`, `"unanswered",-24,`)],
    ["a fractional hold", ATTRIBUTED.replace(`"agent:ü",false,3]`, `"agent:ü",false,3.5]`)],
    ["a short tool call", ATTRIBUTED.replace(`[22,"call-1","offline"]`, `[22,"call-1"]`)],
    [
      "a keyed tool call",
      ATTRIBUTED.replace(`[22,"call-1","offline"]`, `{"entry":22,"id":"call-1","name":"offline"}`),
    ],
    ["a numeric tool name", ATTRIBUTED.replace(`"read"]]`, `7]]`)],
    ["truncated", ATTRIBUTED.slice(0, -1)],
    ["not JSON", "run-core-v1"],
    ["empty", ""],
    ["null", "null"],
  ];
  for (const [name, text] of refused) {
    assert.notInclude([ATTRIBUTED, REORDERED, KEYLESS], text, name);
    assert.isNull(decodeCore(text), name);
  }
});

it("pins the release-core-v2 digest of a recorded run and refuses cores no release can claim", () => {
  const receipt = (change: Partial<FactoryControl.FactoryInterruptedReceipt> = {}) =>
    ({
      kind: "receipt",
      nativeSubmissionId: 12,
      inputStatus: "unanswered",
      entryId: 24,
      bodyChecked: true,
      receiptId: "receipt-1",
      sequence: 3,
      deliveryId: "delivery-1",
      revisionId: "revision-1",
      actor: person,
      releaseEligible: true,
      heldByGeneration: null,
      ...change,
    }) as const;
  const keyless = {
    kind: "unattributed",
    nativeSubmissionId: 13,
    type: "input",
    status: "queued",
  } as const;
  const target = {
    storageId: STORAGE,
    instanceId: INSTANCE,
    factoryId: "factory-1",
    role: "main",
    reservationId: "main",
    conversationId: "conversation-1",
  } as const;
  const tool = { entry: 22, id: "call-1", name: "offline" };
  const queued = receipt({
    nativeSubmissionId: 14,
    inputStatus: "queued",
    entryId: null,
    bodyChecked: false,
    receiptId: "receipt-2",
    deliveryId: "delivery-2",
    revisionId: "revision-2",
  });
  const key = `["storage-1",7,41,20]`;
  const targeted = `["storage-1","instance-1","factory-1","main","main","conversation-1"]`;
  const keylessCore: FactoryRunCore = {
    reason: "aborted",
    last: 30,
    target: null,
    interrupted: [keyless],
    toolCalls: [],
    effects: "none-recorded",
  };
  const vectors: ReadonlyArray<readonly [string, FactoryRunCore, string, string]> = [
    [
      "keyless",
      keylessCore,
      `["release-core-v2",${key},"aborted",30,null,[["keyless",13,"input","queued"]],[],"none-recorded"]`,
      "4b20195d22e99e80362e5ae5d26c29e4312941652ee83f78a9ece739b36a7cfb",
    ],
    // Only receipts among the queued inputs name the target; an all-keyless interruption binds none.
    [
      "keyless with a queued receipt's target",
      { ...keylessCore, target },
      `["release-core-v2",${key},"aborted",30,null,[["keyless",13,"input","queued"]],[],"none-recorded"]`,
      "4b20195d22e99e80362e5ae5d26c29e4312941652ee83f78a9ece739b36a7cfb",
    ],
    [
      "receipt",
      {
        reason: "interrupted",
        last: 30,
        target,
        interrupted: [receipt()],
        toolCalls: [tool],
        effects: "possible",
      },
      `["release-core-v2",${key},"interrupted",30,${targeted},[["keyed",12,"unanswered",24,"t3f:delivery-1","receipt-1","revision-1"]],[[22,"call-1","offline"]],"possible"]`,
      "b93a10e298dd061f3ac8a841033f14235aad71b2f2dfcae3994412fb317701e4",
    ],
    [
      "mixed",
      {
        reason: "aborted",
        last: 30,
        target,
        interrupted: [receipt(), keyless, queued],
        toolCalls: [tool],
        effects: "possible",
      },
      `["release-core-v2",${key},"aborted",30,${targeted},[["keyed",12,"unanswered",24,"t3f:delivery-1","receipt-1","revision-1"],["keyless",13,"input","queued"],["keyed",14,"queued",null,"t3f:delivery-2","receipt-2","revision-2"]],[[22,"call-1","offline"]],"possible"]`,
      "84ad9eb03f92406a90cda86320253f70b526f8aef628f231092d7fcc47a1452c",
    ],
  ];
  for (const [name, core, preimage, hex] of vectors) {
    const digest = `release-core-v2:${hex}`;
    assert.strictEqual(sha(preimage), hex, name);
    assert.strictEqual(FactoryControl.recordedReleaseCore(KEY_A, core), digest, name);
    // What T3 stored decodes to the same digest.
    const stored = decodeCore(encodeCore(core));
    assert.strictEqual(FactoryControl.recordedReleaseCore(KEY_A, stored!), digest, name);
    assert.isTrue(FactoryControl.isReleaseCore(digest), name);
    // The writer projects the same inputs from native rows and their ledger proofs alone.
    const inputs = core.interrupted.map((input) =>
      input.kind === "receipt"
        ? {
            kind: "keyed" as const,
            nativeSubmissionId: input.nativeSubmissionId,
            status: input.inputStatus,
            entryId: input.entryId,
            requestKey: `t3f:${input.deliveryId}`,
            receiptId: input.receiptId,
            revisionId: input.revisionId,
          }
        : {
            kind: "keyless" as const,
            nativeSubmissionId: input.nativeSubmissionId,
            type: input.type,
            status: input.status,
          },
    );
    const projected = {
      reason: core.reason,
      last: core.last,
      target: inputs.some((input) => input.kind === "keyed") ? core.target : null,
      inputs,
      toolCalls: core.toolCalls,
      effects: core.effects,
    };
    assert.strictEqual(FactoryControl.releaseCoreDigest(KEY_A, projected), digest, name);
    assert.notStrictEqual(
      FactoryControl.releaseCoreDigest({ ...KEY_A, first: KEY_A.first + 1 }, projected),
      digest,
      name,
    );
  }

  // Each keyed binding changes the digest: another receipt, revision or target is another release.
  const receiptVector = vectors[2]![1];
  const bound = (
    change: Partial<FactoryControl.FactoryInterruptedReceipt>,
    to: FactoryRunCore["target"] = target,
  ) =>
    FactoryControl.recordedReleaseCore(KEY_A, {
      ...receiptVector,
      target: to,
      interrupted: [receipt(change)],
    });
  const expected = `release-core-v2:${vectors[2]![3]}`;
  assert.strictEqual(bound({}), expected);
  for (const [name, digest] of [
    ["another receipt", bound({ receiptId: "receipt-9" })],
    ["another revision", bound({ revisionId: "revision-9" })],
    ["another conversation", bound({}, { ...target, conversationId: "conversation-9" })],
    ["another reservation", bound({}, { ...target, reservationId: "side" })],
  ] as const) {
    assert.isTrue(FactoryControl.isReleaseCore(digest), name);
    assert.notStrictEqual(digest, expected, name);
  }

  const base = vectors[3]![1];
  const unreleasable: ReadonlyArray<readonly [string, FactoryRunCore]> = [
    ["no interrupted input", { ...base, interrupted: [] }],
    ["an unchecked body at an entry", { ...base, interrupted: [receipt({ bodyChecked: false })] }],
    [
      "a checked body without an entry",
      { ...base, interrupted: [{ ...queued, bodyChecked: true }] },
    ],
    ["possible effects without a tool call", { ...base, toolCalls: [] }],
    ["no recorded effects with a tool call", { ...base, effects: "none-recorded" }],
    ["a target in another store", { ...base, target: { ...target, storageId: "storage-2" } }],
    ["a receipt without a target", { ...base, target: null }],
  ];
  for (const [name, core] of unreleasable)
    assert.isNull(FactoryControl.recordedReleaseCore(KEY_A, core), name);
  assert.isTrue(FactoryControl.isReleaseCore(`release-core-v2:${"0".repeat(64)}`));
  for (const value of [
    `release-core-v1:${"0".repeat(64)}`,
    `release-core-v2:${"A".repeat(64)}`,
    `release-core-v2:${"0".repeat(63)}`,
    `release-core-v3:${"0".repeat(64)}`,
    `release-core-v2:${"0".repeat(64)}\n`,
    ` release-core-v2:${"0".repeat(64)}`,
    "0".repeat(64),
    null,
    42,
  ])
    assert.isFalse(FactoryControl.isReleaseCore(value), String(value));
});
