// @effect-diagnostics nodeBuiltinImport:off - The fixture reads, restores and damages the private v2 intake file through raw SQLite handles.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  fileIdentity,
  nativeDigestOf,
  reservationDigestOf,
} from "@t3tools/provider-pi-durable/factory-control";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as FactoryIntakeStore from "./FactoryIntakeStore.ts";
import {
  checkRunEvidence,
  type FactoryCheckedRun,
  type FactoryReceiptVerdict,
  type FactoryRunEvidence,
  type FactoryRunEvidenceFailure,
  type FactoryRunEvidenceItem,
} from "./FactoryRunEvidence.ts";

const INSTANCE = "instance-1";
const STORAGE = "storage-1";
const person = { kind: "person", id: "user-1" } as const;
const schedule = { kind: "schedule", id: "schedule-1" } as const;
const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const QUEUE = `queue-v1:${"0123456789abcdef".repeat(4)}`;

type Receipt = FactoryIntakeStore.FactoryIntakeReceipt;
type Mode = "open" | "held" | "resolved";
type Json = null | boolean | number | string | undefined | Json[] | { [key: string]: Json };

// The native proof digest from its documented inputs, independent of the shared encoder.
const proofDigest = (
  receipt: Receipt,
  deliveryId: string,
  conversationId = "conversation-1",
  facts: { readonly revisionId?: string; readonly fingerprint?: string } = {},
) =>
  sha(
    JSON.stringify([
      "t3-factory-delivery-v2",
      receipt.instanceId,
      receipt.factoryId,
      facts.revisionId ?? receipt.revisionId,
      "main",
      "main",
      conversationId,
      deliveryId,
      receipt.receiptId,
      receipt.sequence,
      facts.fingerprint ?? receipt.fingerprint,
      receipt.delivery,
    ]),
  );

/** A J1 receipt item as it arrives after JSON: a queued one has no `entryId` key at all. */
const item = (receipt: Receipt, nativeSubmissionId: number, entryId?: number) => {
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
        storageId: STORAGE,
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
  } as { [key: string]: Json };
};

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
    reservationDigest: reservationDigestOf(receipt),
    nativeDigest: nativeDigestOf({ ...receipt, ...native, role: "main", deliveryId }),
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
const legacyReady = (dbPath: string, owner: FactoryIntakeStore.FactoryOwnerProof) => {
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
 * A real v2 history: owner 1 records readiness, claims and settles, then optionally a Stop (and its
 * resolution by owner 2) and a receipt saved under the hold, then owner 2 adopts. R, C and C2 are
 * legacy claims behind unsettled B2 and unclaimed U. `restoredPath` is a copy taken after every
 * receipt was saved and before any claim.
 */
const history = (mode: Mode) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-run-evidence-" });
    const dbPath = NodePath.join(root, "intake.sqlite");
    const restoredPath = NodePath.join(root, "restored.sqlite");
    const intake = yield* FactoryIntakeStore.open(dbPath);
    const adopt = (store: typeof intake, epoch: string, expectedOrdinal: number) =>
      Effect.map(store.adoptOwner(INSTANCE, { epoch, expectedOrdinal }), (result) =>
        result.outcome === "adopted" ? result.owner : assert.fail(result.outcome),
      );
    const accept = (
      requestId: string,
      actor: Receipt["actor"],
      revisionId = "revision-1",
      instanceId = INSTANCE,
    ) =>
      Effect.map(
        intake.accept({
          environmentId: "env-1",
          sourceNamespace: "client:web-1",
          requestId,
          instanceId,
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
    const first = yield* adopt(intake, "epoch-1", 0);
    const b1 = yield* accept("b1", person);
    const b2 = yield* accept("b2", schedule);
    const r = yield* accept("r", schedule);
    const u = yield* accept("u", { kind: "agent", id: "agent-1" });
    const c = yield* accept("c", person);
    const c2 = yield* accept("c2", schedule, "revision-2");
    const foreign = yield* accept("foreign", person, "revision-1", "instance-2");
    const snapshot = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      snapshot.prepare("VACUUM INTO ?").run(restoredPath);
    } finally {
      snapshot.close();
    }
    const ready = (owner: FactoryIntakeStore.FactoryOwnerProof, facts: ReadonlyArray<unknown>) =>
      intake.recordDeliveryReadiness({
        instanceId: INSTANCE,
        storageId: STORAGE,
        owner,
        limits: everyReceipt,
        facts,
      });
    // Owner 1 compares before its first claim, while the catalog holds no delivery.
    assert.strictEqual((yield* ready(first, [])).outcome, "ready");
    const claim = (receipt: Receipt) =>
      Effect.map(intake.claim(receipt, first, everyReceipt), ({ outcome }) => outcome);
    const settle = (receipt: Receipt, result: unknown) =>
      Effect.map(
        intake.settle(receipt, first, {
          operation: "deliver",
          receiptId: receipt.receiptId,
          result,
        }),
        (settled) => assert.strictEqual(settled.outcome, "settled"),
      );
    assert.strictEqual(yield* claim(b1), "claimed");
    yield* settle(b1, { outcome: "accepted", delivery: delivery(b1, 11) });
    assert.strictEqual(yield* claim(b2), "claimed");
    // B2's reply stays lost: R, C and C2 wait behind it, and C and C2 behind unclaimed U too.
    for (const receipt of [r, c, c2]) {
      assert.strictEqual(yield* claim(receipt), "blocked");
      legacyClaim(dbPath, receipt, first.ordinal);
    }
    yield* settle(r, { outcome: "conflict", deliveryId: "delivery-r-earlier" });
    let h: Receipt | undefined;
    if (mode !== "open") {
      yield* intake.stop(INSTANCE, "stop-1", person);
      h = yield* accept("h", person);
    }
    const second = yield* adopt(intake, "epoch-2", 1);
    if (mode === "resolved") {
      const resolved = yield* intake.resolveStop(
        INSTANCE,
        {
          kind: "absent",
          owner: second,
          stopId: "stop-1",
          generation: 1,
        },
        [],
      );
      assert.strictEqual(resolved.outcome, "resolved");
    }
    const { storeIncarnation } = yield* intake.inspect(INSTANCE);
    const connect = (path: string) =>
      Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(path)),
        (handle) => Effect.sync(() => handle.close()),
      );
    const db = yield* connect(dbPath);
    const report = () => ({
      storageId: STORAGE,
      run: {
        storeIncarnation,
        instanceId: INSTANCE,
        storageId: STORAGE,
        conversationId: 7,
        reason: "interrupted",
        taskId: 41,
        first: 20,
        last: 30,
        queueDigest: QUEUE,
        toolCalls: [
          { entry: 22, id: "call-1", name: "offline" },
          { entry: 22, id: "call-2", name: "offline" },
          { entry: 26, id: "call-3", name: "read" },
        ] as Json[],
      } as { [key: string]: Json },
      interrupted: [
        item(b1, 11, 20),
        item(b2, 12, 21),
        { kind: "unattributed", nativeSubmissionId: 13, type: "input", status: "unanswered" },
        item(r, 15, 23),
        item(u, 16, 24),
      ] as Json[],
      queued: [
        item(c, 14),
        item(c2, 18),
        { kind: "unattributed", nativeSubmissionId: 19, type: "write", status: "queued" },
        ...(h === undefined ? [] : [item(h, 17)]),
      ] as Json[],
      effects: "possible",
    });
    return {
      intake,
      dbPath,
      restoredPath,
      db,
      connect,
      adopt,
      first,
      second,
      ready,
      storeIncarnation,
      receipts: { b1, b2, r, u, c, c2, h, foreign },
      report,
    };
  });
type History = Effect.Success<ReturnType<typeof history>>;

const receiptVerdict = (
  receipt: Receipt,
  nativeSubmissionId: number,
  entryId: number | null,
  verdict: FactoryReceiptVerdict,
  deliveryId = `delivery-${receipt.requestId}`,
): FactoryRunEvidenceItem => ({
  kind: "receipt",
  nativeSubmissionId,
  inputStatus: entryId === null ? "queued" : "unanswered",
  entryId,
  bodyChecked: entryId !== null,
  receiptId: receipt.receiptId,
  sequence: receipt.sequence,
  deliveryId,
  revisionId: receipt.revisionId,
  actor: receipt.actor,
  releaseEligible: receipt.actor.kind === "person",
  heldByGeneration: receipt.heldByGeneration,
  verdict,
});

/** The expected checked record, written out from T3's own facts and the report fixture. */
const expected = (f: History, mode: Mode, restored = false): FactoryCheckedRun => {
  const { b1, b2, r, u, c, c2, h } = f.receipts;
  const claimed: FactoryReceiptVerdict = restored
    ? { state: "unclaimed" }
    : { state: "claimed", claimant: 1 };
  return {
    outcome: "checked",
    reporter: {
      storeIncarnation: f.storeIncarnation,
      instanceId: INSTANCE,
      epoch: "epoch-2",
      ordinal: 2,
    },
    control:
      mode === "open"
        ? { generation: 0, releasedGeneration: 0, hold: null, resolved: false }
        : { generation: 1, releasedGeneration: 0, hold: 1, resolved: mode === "resolved" },
    run: {
      storeIncarnation: f.storeIncarnation,
      instanceId: INSTANCE,
      storageId: STORAGE,
      conversationId: 7,
      reason: "interrupted",
      taskId: 41,
      first: 20,
      last: 30,
      inputs: [11, 12, 13, 15, 16],
      queued: h === undefined ? [14, 18, 19] : [14, 18, 19, 17],
      queueDigest: QUEUE,
      toolCalls: [
        { entry: 22, id: "call-1", name: "offline" },
        { entry: 22, id: "call-2", name: "offline" },
        { entry: 26, id: "call-3", name: "read" },
      ],
    },
    target: {
      storageId: STORAGE,
      instanceId: INSTANCE,
      factoryId: "factory-1",
      role: "main",
      reservationId: "main",
      conversationId: "conversation-1",
    },
    interrupted: [
      receiptVerdict(
        b1,
        11,
        20,
        restored ? { state: "unclaimed" } : { state: "acknowledged", claimant: 1, settler: 1 },
      ),
      receiptVerdict(b2, 12, 21, claimed),
      { kind: "unattributed", nativeSubmissionId: 13, type: "input", status: "unanswered" },
      receiptVerdict(
        r,
        15,
        23,
        restored
          ? { state: "unclaimed" }
          : {
              state: "refused-admitted",
              claimant: 1,
              settler: 1,
              refusal: "conflict",
              refusedDelivery: "contradicts",
            },
      ),
      receiptVerdict(u, 16, 24, { state: "unclaimed" }),
    ],
    queued: [
      receiptVerdict(c, 14, null, claimed),
      receiptVerdict(c2, 18, null, claimed),
      { kind: "unattributed", nativeSubmissionId: 19, type: "write", status: "queued" },
      ...(h === undefined ? [] : [receiptVerdict(h, 17, null, { state: "unclaimed" })]),
    ],
    effects: "possible",
  };
};

const put = (root: Json, path: ReadonlyArray<string | number>, value: Json) => {
  let node = root as Record<string | number, Json>;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, Json>;
  node[path.at(-1)!] = value;
};
const drop = (root: Json, path: ReadonlyArray<string | number>) => {
  let node = root as Record<string | number, Json>;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, Json>;
  delete node[path.at(-1)!];
};
/** Reissues one item's claim as a consistent writer would for other IDs: key and digest follow. */
const reissue = (
  report: ReturnType<History["report"]>,
  list: "interrupted" | "queued",
  index: number,
  receipt: Receipt,
  facts: { readonly deliveryId?: string; readonly conversationId?: string },
) => {
  const claim = (report[list][index] as { claim: { [key: string]: Json } }).claim;
  const deliveryId = facts.deliveryId ?? String(claim.deliveryId);
  const conversationId = facts.conversationId ?? "conversation-1";
  put(claim, ["deliveryId"], deliveryId);
  put(claim, ["requestKey"], `t3f:${deliveryId}`);
  put(claim, ["target", "conversationId"], conversationId);
  put(claim, ["digest"], proofDigest(receipt, deliveryId, conversationId));
};

type Edit = (report: ReturnType<History["report"]>, f: History) => Json | void;
type Damage = (db: NodeSqlite.DatabaseSync, f: History) => void;
interface Row {
  readonly name: string;
  readonly edit?: Edit;
  readonly damage?: Damage;
  readonly reporter?: (f: History) => unknown;
  /** A function derives an accepted record from the unedited one. */
  readonly expected: FactoryRunEvidence | ((valid: FactoryCheckedRun) => FactoryRunEvidence);
}
const unproven = (reason: FactoryRunEvidenceFailure): FactoryRunEvidence => ({
  outcome: "unproven",
  reason,
});
const interruptedAt = (index: number, ...path: Array<string | number>) => [
  "interrupted",
  index,
  ...path,
];
const queuedAt = (index: number, ...path: Array<string | number>) => ["queued", index, ...path];
const filler = (count: number, from: number) =>
  Array.from({ length: count }, (_, n) => ({
    kind: "unattributed",
    nativeSubmissionId: from + n,
    type: "input",
    status: "queued",
  }));

const rows: ReadonlyArray<Row> = [
  // Scope comes from the caller and T3's file, never from the report.
  {
    name: "top-level storage",
    edit: (r) => put(r, ["storageId"], "storage-2"),
    expected: unproven("scope"),
  },
  {
    name: "run storage",
    edit: (r) => put(r, ["run", "storageId"], "storage-2"),
    expected: unproven("scope"),
  },
  {
    name: "run instance",
    edit: (r) => put(r, ["run", "instanceId"], "instance-2"),
    expected: unproven("scope"),
  },
  {
    name: "run incarnation",
    edit: (r) => put(r, ["run", "storeIncarnation"], "incarnation-2"),
    expected: unproven("scope"),
  },
  {
    name: "same IDs under a second storage",
    edit: (r) => {
      for (const list of ["interrupted", "queued"] as const)
        r[list].forEach((entry, n) => {
          if ((entry as { kind: string }).kind === "receipt")
            put(r, [list, n, "claim", "target", "storageId"], "storage-2");
        });
    },
    expected: unproven("scope"),
  },
  {
    name: "one claim names another instance",
    edit: (r) => put(r, interruptedAt(1, "claim", "target", "instanceId"), "instance-2"),
    expected: unproven("scope"),
  },
  // Run shape: the owner's word, checked for consistency only.
  {
    name: "same native ID interrupted and queued",
    edit: (r) => put(r, queuedAt(0, "nativeSubmissionId"), 11),
    expected: unproven("shape"),
  },
  {
    name: "keyless row repeats a receipt's native ID",
    edit: (r) => put(r, queuedAt(2, "nativeSubmissionId"), 12),
    expected: unproven("shape"),
  },
  {
    name: "duplicate receipt",
    edit: (r, f) => void r.queued.push(item(f.receipts.b2, 40)),
    expected: unproven("shape"),
  },
  {
    name: "duplicate delivery",
    edit: (r, f) => reissue(r, "queued", 0, f.receipts.c, { deliveryId: "delivery-b2" }),
    expected: unproven("shape"),
  },
  {
    name: "two interrupted receipts share an entry across a keyless input",
    edit: (r) => put(r, interruptedAt(3, "entryId"), 21),
    expected: unproven("shape"),
  },
  {
    name: "interrupted receipts in reverse entry order",
    edit: (r) => {
      r.interrupted.reverse();
    },
    expected: unproven("shape"),
  },
  {
    name: "an assistant tool call names a receipt's user entry",
    edit: (r) => put(r, ["run", "toolCalls", 2, "entry"], 24),
    expected: unproven("shape"),
  },
  {
    name: "entry after the range",
    edit: (r) => put(r, interruptedAt(1, "entryId"), 31),
    expected: unproven("shape"),
  },
  {
    name: "entry before the range",
    edit: (r) => put(r, interruptedAt(1, "entryId"), 19),
    expected: unproven("shape"),
  },
  {
    name: "interrupted receipt without an entry",
    edit: (r) => {
      drop(r, interruptedAt(1, "entryId"));
      put(r, interruptedAt(1, "bodyChecked"), false);
    },
    expected: unproven("shape"),
  },
  {
    name: "queued receipt with an entry",
    edit: (r) => {
      put(r, queuedAt(0, "entryId"), 25);
      put(r, queuedAt(0, "bodyChecked"), true);
    },
    expected: unproven("shape"),
  },
  {
    name: "unchecked placed body",
    edit: (r) => put(r, interruptedAt(1, "bodyChecked"), false),
    expected: unproven("shape"),
  },
  {
    name: "checked queued body",
    edit: (r) => put(r, queuedAt(0, "bodyChecked"), true),
    expected: unproven("shape"),
  },
  {
    name: "interrupted receipt still placed",
    edit: (r) => put(r, interruptedAt(1, "inputStatus"), "placed"),
    expected: unproven("shape"),
  },
  {
    name: "queued receipt unanswered",
    edit: (r) => put(r, queuedAt(0, "inputStatus"), "unanswered"),
    expected: unproven("shape"),
  },
  {
    name: "keyless interrupted row done",
    edit: (r) => put(r, interruptedAt(2, "status"), "done"),
    expected: unproven("shape"),
  },
  {
    name: "keyless queued continue",
    edit: (r) => put(r, queuedAt(2, "type"), "continue"),
    expected: unproven("shape"),
  },
  {
    name: "empty interrupted",
    edit: (r) => put(r, ["interrupted"], []),
    expected: unproven("shape"),
  },
  {
    name: "no effects despite tool calls",
    edit: (r) => put(r, ["effects"], "none-recorded"),
    expected: unproven("shape"),
  },
  {
    name: "effects without a tool call",
    edit: (r) => put(r, ["run", "toolCalls"], []),
    expected: unproven("shape"),
  },
  {
    name: "tool call outside the range",
    edit: (r) => put(r, ["run", "toolCalls", 2, "entry"], 31),
    expected: unproven("shape"),
  },
  {
    name: "tool calls out of order",
    edit: (r) =>
      put(
        r,
        ["run", "toolCalls"],
        [
          { entry: 26, id: "call-3", name: "read" },
          { entry: 22, id: "call-1", name: "offline" },
        ],
      ),
    expected: unproven("shape"),
  },
  {
    name: "first after last",
    edit: (r) => {
      put(r, ["run", "first"], 31);
    },
    expected: unproven("shape"),
  },
  {
    name: "tool-free ordinary failure awaits its advance, never a person",
    edit: (r) => {
      put(r, ["run", "reason"], "model_error");
      put(r, ["run", "toolCalls"], []);
      put(r, ["effects"], "none-recorded");
    },
    expected: unproven("shape"),
  },
  {
    name: "unknown reason",
    edit: (r) => put(r, ["run", "reason"], "made_up"),
    expected: unproven("shape"),
  },
  {
    name: "unsafe context is only ever true",
    edit: (r) => put(r, ["unsafeContext"], false),
    expected: unproven("malformed"),
  },
  // Complete failures a person decides: an ordinary failure after a tool call, and every other ending without answer.
  ...[
    "model_error",
    "turn_limit",
    "faulted",
    "no_model",
    "orphaned",
    "nothing_to_answer",
    "reset",
  ].map((reason): Row => ({
    name: `recordable ${reason}`,
    edit: (r) => put(r, ["run", "reason"], reason),
    expected: (valid) => ({ ...valid, run: { ...valid.run, reason } }) as FactoryRunEvidence,
  })),
  {
    name: "unsafe context stays visible",
    edit: (r) => put(r, ["unsafeContext"], true),
    expected: (valid) => ({ ...valid, unsafeContext: true }) as FactoryRunEvidence,
  },
  {
    name: "tool-free ordinary failure in unsafe context waits for a person",
    edit: (r) => {
      put(r, ["run", "reason"], "model_error");
      put(r, ["run", "toolCalls"], []);
      put(r, ["effects"], "none-recorded");
      put(r, ["unsafeContext"], true);
    },
    expected: (valid) =>
      ({
        ...valid,
        run: { ...valid.run, reason: "model_error", toolCalls: [] },
        effects: "none-recorded",
        unsafeContext: true,
      }) as FactoryRunEvidence,
  },
  // Strict decoding of plain JSON.
  {
    name: "extra top-level field",
    edit: (r) => put(r, ["extra"], 1),
    expected: unproven("malformed"),
  },
  {
    name: "extra run field",
    edit: (r) => put(r, ["run", "inputs"], [11]),
    expected: unproven("malformed"),
  },
  {
    name: "extra claim target field",
    edit: (r) => put(r, interruptedAt(1, "claim", "target", "extra"), "x"),
    expected: unproven("malformed"),
  },
  {
    name: "claim keeps its scope",
    edit: (r) => put(r, interruptedAt(1, "claim", "scope"), "t3-factory-delivery-v2"),
    expected: unproven("malformed"),
  },
  {
    name: "extra tool call field",
    edit: (r) => put(r, ["run", "toolCalls", 0, "arguments"], "{}"),
    expected: unproven("malformed"),
  },
  {
    name: "extra keyless field",
    edit: (r) => put(r, interruptedAt(2, "requestId"), "t3f:x"),
    expected: unproven("malformed"),
  },
  {
    name: "string numeric ID",
    edit: (r) => put(r, interruptedAt(1, "nativeSubmissionId"), "12"),
    expected: unproven("malformed"),
  },
  {
    name: "unsafe numeric ID",
    edit: (r) => put(r, interruptedAt(1, "nativeSubmissionId"), 2 ** 53),
    expected: unproven("malformed"),
  },
  {
    name: "fractional entry",
    edit: (r) => put(r, interruptedAt(1, "entryId"), 21.5),
    expected: unproven("malformed"),
  },
  {
    name: "zero submission ID",
    edit: (r) => put(r, interruptedAt(2, "nativeSubmissionId"), 0),
    expected: unproven("malformed"),
  },
  {
    name: "negative task",
    edit: (r) => put(r, ["run", "taskId"], -1),
    expected: unproven("malformed"),
  },
  {
    name: "queued entry explicitly undefined",
    edit: (r) => put(r, queuedAt(0, "entryId"), undefined),
    expected: unproven("malformed"),
  },
  {
    name: "uppercase claim digest",
    edit: (r) => {
      const claim = (r.interrupted[1] as { claim: { digest: string } }).claim;
      claim.digest = claim.digest.toUpperCase();
    },
    expected: unproven("malformed"),
  },
  {
    name: "short body digest",
    edit: (r) => put(r, interruptedAt(1, "bodySha256"), "ab"),
    expected: unproven("malformed"),
  },
  {
    name: "other queue digest version",
    edit: (r) => put(r, ["run", "queueDigest"], QUEUE.replace("v1", "v2")),
    expected: unproven("malformed"),
  },
  {
    name: "uppercase queue digest",
    edit: (r) =>
      put(r, ["run", "queueDigest"], QUEUE.toUpperCase().replace("QUEUE-V1", "queue-v1")),
    expected: unproven("malformed"),
  },
  {
    name: "lone surrogate tool name",
    edit: (r) => put(r, ["run", "toolCalls", 0, "name"], "off\ud800line"),
    expected: unproven("malformed"),
  },
  {
    name: "blank tool ID",
    edit: (r) => put(r, ["run", "toolCalls", 0, "id"], "  "),
    expected: unproven("malformed"),
  },
  {
    name: "blank delivery ID",
    edit: (r) => put(r, interruptedAt(1, "claim", "deliveryId"), " "),
    expected: unproven("malformed"),
  },
  {
    name: "unknown item kind",
    edit: (r) => put(r, interruptedAt(2, "kind"), "other"),
    expected: unproven("malformed"),
  },
  { name: "missing effects", edit: (r) => drop(r, ["effects"]), expected: unproven("malformed") },
  { name: "not an object", edit: () => "report", expected: unproven("malformed") },
  { name: "null report", edit: () => null, expected: unproven("malformed") },
  // Private limits, reported.
  {
    name: "oversized interrupted before decoding its items",
    edit: (r) =>
      put(
        r,
        ["interrupted"],
        Array.from({ length: 65 }, () => null),
      ),
    expected: unproven("limit"),
  },
  {
    name: "oversized queued before decoding its items",
    edit: (r) =>
      put(
        r,
        ["queued"],
        Array.from({ length: 257 }, () => null),
      ),
    expected: unproven("limit"),
  },
  {
    name: "oversized toolCalls before decoding its items",
    edit: (r) =>
      put(
        r,
        ["run", "toolCalls"],
        Array.from({ length: 1025 }, () => null),
      ),
    expected: unproven("limit"),
  },
  {
    name: "oversized blank tool name",
    edit: (r) => put(r, ["run", "toolCalls", 0, "name"], " ".repeat(129)),
    expected: unproven("limit"),
  },
  {
    name: "oversized ill-formed claim identity",
    edit: (r) => put(r, interruptedAt(0, "claim", "revisionId"), "\uD800".repeat(513)),
    expected: unproven("limit"),
  },
  {
    name: "oversized reporter epoch",
    reporter: (f) => ({ ...f.second, epoch: "x".repeat(513) }),
    expected: unproven("limit"),
  },
  {
    name: "tool ID over 256",
    edit: (r) => put(r, ["run", "toolCalls", 0, "id"], "x".repeat(257)),
    expected: unproven("limit"),
  },
  {
    name: "tool name over 128",
    edit: (r) => put(r, ["run", "toolCalls", 0, "name"], "x".repeat(129)),
    expected: unproven("limit"),
  },
  {
    name: "claimed conversation over 512",
    edit: (r) => put(r, interruptedAt(1, "claim", "target", "conversationId"), "x".repeat(513)),
    expected: unproven("limit"),
  },
  {
    name: "over 1024 tool calls",
    edit: (r) =>
      put(
        r,
        ["run", "toolCalls"],
        Array.from({ length: 1025 }, (_, n) => ({ entry: 22, id: `call-${n}`, name: "offline" })),
      ),
    expected: unproven("limit"),
  },
  {
    name: "over 64 interrupted inputs",
    edit: (r) => void r.interrupted.push(...filler(60, 100)),
    expected: unproven("limit"),
  },
  {
    name: "over 256 queued inputs",
    edit: (r) => void r.queued.push(...filler(254, 100)),
    expected: unproven("limit"),
  },
  // Each receipt against T3's own rows.
  {
    name: "unknown receipt",
    edit: (r) => put(r, interruptedAt(1, "claim", "receiptId"), "receipt-missing"),
    expected: unproven("receipt"),
  },
  {
    name: "receipt of another instance",
    edit: (r, f) => put(r, interruptedAt(1, "claim", "receiptId"), f.receipts.foreign.receiptId),
    expected: unproven("receipt"),
  },
  {
    name: "claim names another revision",
    edit: (r) => put(r, interruptedAt(1, "claim", "revisionId"), "revision-2"),
    expected: unproven("mismatch"),
  },
  {
    name: "digest of another body",
    edit: (r, f) =>
      put(
        r,
        interruptedAt(1, "claim", "digest"),
        proofDigest(f.receipts.b2, "delivery-b2", "conversation-1", {
          fingerprint: "0".repeat(64),
        }),
      ),
    expected: unproven("mismatch"),
  },
  {
    name: "digest and revision of another revision",
    edit: (r, f) => {
      put(r, interruptedAt(1, "claim", "revisionId"), "revision-2");
      put(
        r,
        interruptedAt(1, "claim", "digest"),
        proofDigest(f.receipts.b2, "delivery-b2", "conversation-1", { revisionId: "revision-2" }),
      );
    },
    expected: unproven("mismatch"),
  },
  {
    name: "other body digest",
    edit: (r) => put(r, interruptedAt(1, "bodySha256"), sha("other")),
    expected: unproven("mismatch"),
  },
  {
    name: "request key not of the delivery",
    edit: (r) => put(r, interruptedAt(1, "claim", "requestKey"), "t3f:delivery-other"),
    expected: unproven("mismatch"),
  },
  {
    name: "side role for a main receipt",
    edit: (r) => {
      for (const list of ["interrupted", "queued"] as const)
        r[list].forEach((entry, n) => {
          if ((entry as { kind: string }).kind === "receipt")
            put(r, [list, n, "claim", "target", "role"], "side");
        });
    },
    expected: unproven("mismatch"),
  },
  {
    name: "other reservation",
    edit: (r) => put(r, interruptedAt(1, "claim", "target", "reservationId"), "side:main"),
    expected: unproven("mismatch"),
  },
  {
    name: "other factory",
    edit: (r) => put(r, interruptedAt(1, "claim", "target", "factoryId"), "factory-2"),
    expected: unproven("mismatch"),
  },
  {
    name: "cross-target mix",
    edit: (r, f) => reissue(r, "queued", 0, f.receipts.c, { conversationId: "conversation-2" }),
    expected: unproven("mismatch"),
  },
  // An acknowledged delivery's saved native identity decides.
  {
    name: "acknowledged under another native submission",
    edit: (r) => put(r, interruptedAt(0, "nativeSubmissionId"), 99),
    expected: unproven("contradiction"),
  },
  {
    name: "acknowledged under another native conversation",
    edit: (r) => put(r, ["run", "conversationId"], 8),
    expected: unproven("contradiction"),
  },
  {
    name: "acknowledged under another delivery",
    edit: (r, f) =>
      reissue(r, "interrupted", 0, f.receipts.b1, { deliveryId: "delivery-b1-other" }),
    expected: unproven("contradiction"),
  },
  {
    name: "acknowledged under another logical conversation",
    edit: (r, f) => {
      const { b1, b2, r: refused, u, c, c2, h } = f.receipts;
      const claims: Array<readonly ["interrupted" | "queued", number, Receipt]> = [
        ["interrupted", 0, b1],
        ["interrupted", 1, b2],
        ["interrupted", 3, refused],
        ["interrupted", 4, u],
        ["queued", 0, c],
        ["queued", 1, c2],
      ];
      if (h !== undefined) claims.push(["queued", 3, h]);
      for (const [list, index, receipt] of claims)
        reissue(r, list, index, receipt, { conversationId: "conversation-2" });
    },
    expected: unproven("contradiction"),
  },
  {
    name: "saved delivery names another submission",
    damage: (db, f) =>
      db
        .prepare(
          "UPDATE factory_intake_delivery SET outcome_json = json_set(outcome_json, '$.delivery.nativeSubmissionId', 99) WHERE receipt_id = ?",
        )
        .run(f.receipts.b1.receiptId),
    expected: unproven("contradiction"),
  },
  {
    name: "saved delivery names another storage",
    damage: (db, f) =>
      db
        .prepare(
          "UPDATE factory_intake_delivery SET outcome_json = json_set(outcome_json, '$.delivery.storageId', 'storage-2') WHERE receipt_id = ?",
        )
        .run(f.receipts.b1.receiptId),
    expected: unproven("contradiction"),
  },
  // Damaged T3 rows are never evidence.
  {
    name: "changed saved body",
    damage: (db, f) =>
      db
        .prepare("UPDATE factory_intake_receipt SET body = body || '!' WHERE receipt_id = ?")
        .run(f.receipts.b2.receiptId),
    expected: unproven("unreadable"),
  },
  {
    name: "claim by an owner never adopted",
    damage: (db, f) =>
      db
        .prepare("UPDATE factory_intake_delivery SET claim_owner_ordinal = 3 WHERE receipt_id = ?")
        .run(f.receipts.b2.receiptId),
    expected: unproven("unreadable"),
  },
  {
    name: "control row of another epoch",
    damage: (db) =>
      db
        .prepare("UPDATE factory_intake_instance SET owner_epoch = 'epoch-x' WHERE instance_id = ?")
        .run(INSTANCE),
    expected: unproven("unreadable"),
  },
  // Only the exact current adopted owner reports; stale answers before any receipt read.
  {
    name: "the owner before the takeover",
    reporter: (f) => f.first,
    expected: { outcome: "stale" },
  },
  {
    name: "current ordinal under an old epoch",
    reporter: (f) => ({ ...f.second, epoch: "epoch-1" }),
    expected: { outcome: "stale" },
  },
  {
    name: "current epoch under an old ordinal",
    reporter: (f) => ({ ...f.second, ordinal: 1 }),
    expected: { outcome: "stale" },
  },
  {
    name: "owner of another store",
    reporter: (f) => ({ ...f.second, storeIncarnation: "incarnation-2" }),
    expected: { outcome: "stale" },
  },
  {
    name: "owner of another instance",
    reporter: (f) => ({ ...f.second, instanceId: "instance-2" }),
    expected: { outcome: "stale" },
  },
  {
    name: "reporter with an extra field",
    reporter: (f) => ({ ...f.second, lease: "x" }),
    expected: unproven("malformed"),
  },
];

/** Runs `body` in the caller's read transaction under `query_only`, proving it wrote nothing. */
const readOnly = <A>(db: NodeSqlite.DatabaseSync, body: () => A, damage?: () => void) => {
  db.exec("BEGIN");
  try {
    damage?.();
    db.exec("PRAGMA query_only = ON");
    const before = db.prepare("SELECT total_changes() AS n").get()?.n;
    const result = body();
    assert.deepStrictEqual(
      [db.prepare("SELECT total_changes() AS n").get()?.n, db.isTransaction],
      [before, true],
    );
    return result;
  } finally {
    db.exec("PRAGMA query_only = OFF");
    db.exec("ROLLBACK");
  }
};

const checkWith = (f: History, report: unknown, reporter: unknown = f.second) =>
  checkRunEvidence({
    db: f.db,
    path: f.dbPath,
    file: { identity: fileIdentity(f.dbPath), storeIncarnation: f.storeIncarnation },
    instanceId: INSTANCE,
    storageId: STORAGE,
    reporter,
    report,
  });

/** Every SQL text the check prepares on the handle, in order. */
const recording = (db: NodeSqlite.DatabaseSync) => {
  const seen: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    seen.push(sql);
    return prepare(sql);
  };
  return { seen, restore: () => void (db.prepare = prepare) };
};

it.effect.each(["open", "held", "resolved"] as const)(
  "checks one J1 report against T3's rows, %s",
  (mode) =>
    Effect.gen(function* () {
      const f = yield* history(mode);
      const valid = expected(f, mode);
      const receiptItems = mode === "open" ? 6 : 7;
      const probe = recording(f.db);
      const checked = readOnly(f.db, () => checkWith(f, f.report()));
      probe.restore();
      assert.deepStrictEqual(checked, valid);
      // Plain data only: no handle, function or alias of the input, and nothing left mutable.
      assert.deepStrictEqual(JSON.parse(JSON.stringify(checked)), valid);
      const frozen = (value: unknown): boolean =>
        typeof value !== "object" ||
        value === null ||
        (Object.isFrozen(value) && Object.values(value).every(frozen));
      assert.isTrue(frozen(checked));
      // Bounded by the addressed items: one keyed read per receipt, no scan, no accounting.
      assert.strictEqual(
        probe.seen.filter((sql) => sql.includes("FROM factory_intake_receipt WHERE receipt_id"))
          .length,
        receiptItems,
      );
      assert.isFalse(probe.seen.some((sql) => sql.includes("factory_accounting")));
      assert.isFalse(
        probe.seen.some((sql) => /FROM factory_intake_receipt\s+WHERE instance_id/.test(sql)),
      );

      const input = f.report();
      const kept = readOnly(f.db, () => checkWith(f, input));
      put(input, ["run", "toolCalls", 0, "name"], "changed");
      put(input, ["interrupted", 0, "nativeSubmissionId"], 1);
      assert.deepStrictEqual(kept, valid);

      for (const row of rows) {
        const report = f.report();
        const replaced = row.edit?.(report, f);
        const subject = replaced === undefined ? report : replaced;
        const result = readOnly(
          f.db,
          () => {
            const answer = checkWith(f, subject, row.reporter?.(f) ?? f.second);
            // A refusal leaves the caller's transaction usable for the next check.
            if (row.damage === undefined)
              assert.deepStrictEqual(checkWith(f, f.report()), valid, row.name);
            return answer;
          },
          row.damage && (() => row.damage!(f.db, f)),
        );
        const wanted = typeof row.expected === "function" ? row.expected(valid) : row.expected;
        assert.deepStrictEqual(result, wanted, row.name);
      }

      // A stale reporter is answered from the control rows alone.
      const stale = recording(f.db);
      assert.deepStrictEqual(
        readOnly(f.db, () => checkWith(f, f.report(), f.first)),
        {
          outcome: "stale",
        },
      );
      stale.restore();
      assert.isFalse(
        stale.seen.some((sql) => /factory_intake_(receipt|delivery)\b/.test(sql)),
        stale.seen.join("\n"),
      );

      // The refusal names the contradiction it saw instead of reconciling it.
      const same = f.report();
      reissue(same, "interrupted", 3, f.receipts.r, { deliveryId: "delivery-r-earlier" });
      const matched = readOnly(f.db, () => checkWith(f, same));
      assert.deepStrictEqual(
        matched.outcome === "checked" && matched.interrupted[3],
        receiptVerdict(
          f.receipts.r,
          15,
          23,
          {
            state: "refused-admitted",
            claimant: 1,
            settler: 1,
            refusal: "conflict",
            refusedDelivery: "matches",
          },
          "delivery-r-earlier",
        ),
      );

      // No recorded tool call: nothing recorded, and the same verdicts.
      const quiet = f.report();
      put(quiet, ["run", "toolCalls"], []);
      put(quiet, ["effects"], "none-recorded");
      assert.deepStrictEqual(
        readOnly(f.db, () => checkWith(f, quiet)),
        { ...valid, run: { ...valid.run, toolCalls: [] }, effects: "none-recorded" },
      );

      // Keyless inputs alone carry no logical target.
      const keyless = f.report();
      put(keyless, ["interrupted"], [keyless.interrupted[2]!]);
      put(keyless, ["queued"], [keyless.queued[2]!]);
      assert.deepStrictEqual(
        readOnly(f.db, () => checkWith(f, keyless)),
        {
          ...valid,
          run: { ...valid.run, inputs: [13], queued: [19] },
          target: null,
          interrupted: [valid.interrupted[2]!],
          queued: [valid.queued[2]!],
        },
      );

      put(keyless, interruptedAt(0, "type"), "continue");
      put(keyless, ["queued"], []);
      assert.deepStrictEqual(
        readOnly(f.db, () => checkWith(f, keyless)),
        {
          ...valid,
          run: { ...valid.run, inputs: [13], queued: [] },
          target: null,
          interrupted: [
            {
              kind: "unattributed",
              nativeSubmissionId: 13,
              type: "continue",
              status: "unanswered",
            },
          ],
          queued: [],
        },
      );

      // The caller's own expectations and file facts decide the scope.
      const file = { identity: fileIdentity(f.dbPath), storeIncarnation: f.storeIncarnation };
      const request = {
        db: f.db,
        path: f.dbPath,
        file,
        instanceId: INSTANCE,
        storageId: STORAGE,
        reporter: f.second,
        report: f.report(),
      };
      assert.deepStrictEqual(
        readOnly(f.db, () => [
          checkRunEvidence({ ...request, storageId: "storage-2" }),
          checkRunEvidence({ ...request, file: { ...file, identity: "1:2" } }),
          checkRunEvidence({ ...request, file: { ...file, storeIncarnation: "incarnation-2" } }),
          checkRunEvidence({ ...request, instanceId: "instance-2" }),
          checkRunEvidence(request),
        ]),
        [
          unproven("scope"),
          { outcome: "refused", reason: "file" },
          { outcome: "refused", reason: "file" },
          { outcome: "stale" },
          valid,
        ],
      );
      assert.deepStrictEqual(file, {
        identity: fileIdentity(f.dbPath),
        storeIncarnation: f.storeIncarnation,
      });
      assert.throws(() => checkRunEvidence(request), "caller's transaction");

      // Owner 2's complete comparison of this history cannot record readiness: the catalog
      // admitted U without a claim and R under T3's conflict, and H without a claim when held.
      const { b1, b2, r, u, c, c2, h } = f.receipts;
      const catalog = [
        factOf(b1, 11),
        factOf(b2, 12),
        factOf(r, 15),
        factOf(u, 16),
        factOf(c, 14),
        factOf(c2, 18),
        ...(h === undefined ? [] : [factOf(h, 17)]),
      ];
      const contradiction = (
        receipt: Receipt,
        reason: FactoryIntakeStore.FactoryCustodyContradiction["reason"],
      ) => ({
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        reason,
      });
      assert.deepStrictEqual(yield* f.ready(f.second, catalog), {
        outcome: "contradicted",
        contradictions: [
          contradiction(r, "refused-delivery"),
          contradiction(u, "missing-claim"),
          ...(h === undefined ? [] : [contradiction(h, "missing-claim")]),
        ],
      });
      const lateReply = {
        operation: "deliver",
        receiptId: c.receiptId,
        result: { outcome: "refused", reason: "invalid-target" },
      } as const;
      assert.deepStrictEqual(yield* f.intake.settle(c, f.second, lateReply), {
        outcome: "unready",
      });
      legacyReady(f.dbPath, f.second);
      const settled = yield* f.intake.settle(c, f.second, lateReply);
      assert.strictEqual(settled.outcome, "settled");
      const late = readOnly(f.db, () => checkRunEvidence(request));
      assert.deepStrictEqual(
        late.outcome === "checked" && late.queued[0],
        receiptVerdict(c, 14, null, {
          state: "refused-admitted",
          claimant: 1,
          settler: 2,
          refusal: "invalid-target",
          refusedDelivery: "unnamed",
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps every admitted receipt as unclaimed after a restore lost its claims", () =>
  Effect.gen(function* () {
    const f = yield* history("open");
    const restored = yield* FactoryIntakeStore.open(f.restoredPath);
    const second = yield* f.adopt(restored, "epoch-2", 1);
    const db = yield* f.connect(f.restoredPath);
    const result = readOnly(db, () =>
      checkRunEvidence({
        db,
        path: f.restoredPath,
        file: { identity: fileIdentity(f.restoredPath), storeIncarnation: f.storeIncarnation },
        instanceId: INSTANCE,
        storageId: STORAGE,
        reporter: second,
        report: f.report(),
      }),
    );
    assert.deepStrictEqual(result, expected(f, "open", true));
    // Same incarnation and owner, but this connection reads the older copy.
    assert.deepStrictEqual(
      readOnly(db, () => checkWith({ ...f, db }, f.report())),
      {
        outcome: "refused",
        reason: "file",
      },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
