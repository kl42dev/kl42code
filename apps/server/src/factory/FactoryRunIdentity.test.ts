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
import { checkRunEvidence } from "./FactoryRunEvidence.ts";
import {
  compareRunPass,
  encodeCore,
  type FactoryRunComparison,
  type FactoryRunCore,
  type FactoryRunIdentities,
  type FactoryRunKey,
  type FactoryRunPass,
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

/**
 * A real v2 file: owner 1 saves B1, B2, U, C and C2 (revision 2), claims all but U and settles
 * B1. Each observation checks J1-shaped reports with the reviewed reader in one read transaction.
 */
const history = Effect.gen(function* () {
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
    Effect.map(intake.claim(receipt, owner), (claimed) =>
      assert.strictEqual(claimed.outcome, "claimed"),
    );
  const owner1 = yield* adopt("epoch-1", 0);
  const b1 = yield* accept("b1", person);
  const b2 = yield* accept("b2", schedule);
  const u = yield* accept("u", person);
  const c = yield* accept("c", person);
  const c2 = yield* accept("c2", schedule, "revision-2");
  for (const receipt of [b1, b2, c, c2]) yield* claim(receipt, owner1);
  yield* settle(b1, owner1, 11);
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
    observe,
    report,
    runA,
    owner1,
    storeIncarnation,
    receipts: { b1, b2, u, c, c2 },
  };
});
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

      // U is claimed and acknowledged: a disposition, not a second interruption.
      yield* f.claim(u, f.owner1);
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
const RUN_TABLES = ["resolution", "run_store", "run", "run_receipt", "run_sighting"] as const;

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
      const resolve = (input: ReturnType<typeof evidence>, report: unknown) =>
        f.intake.resolveStop(INSTANCE, input, report as never);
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
      const runAChanged = edited(f.runA(), (r) => (r.run.reason = "aborted"));
      const runABody = edited(f.runA(), (r) => (r.interrupted[0]!.bodySha256 = sha("other")));
      const changedA = { outcome: "contradiction", reason: "run-changed", key: KEY_A } as const;
      const omittedA = { outcome: "contradiction", reason: "omitted", key: KEY_A } as const;
      const refused = <R extends string>(reason: R) => ({ outcome: "unproven", reason }) as const;
      const unproven = <E extends string>(evidence: E) =>
        ({ outcome: "unproven", reason: "evidence", evidence }) as const;

      yield* f.intake.stop(INSTANCE, "stop-1", person);
      const owner2 = yield* f.adopt("epoch-2", 1);
      const first = evidence(owner2, "stop-1", 1, ["task-2", "task-1"]);
      assert.deepStrictEqual(yield* f.intake.interruptedRuns(INSTANCE), {
        outcome: "recorded",
        stores: [],
        identities: null,
      });

      // After the owner and Stop are proven, nothing but a complete, checked report resolves.
      const refusals: ReadonlyArray<readonly [string, unknown, unknown]> = [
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
          unproven("scope"),
        ],
        ["a changed body", [group([runABody])], unproven("mismatch")],
        ["a malformed run", [{ ...group([]), runs: [{}] }], unproven("malformed")],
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
      for (const [name, report, expected] of refusals)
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
