// @effect-diagnostics nodeBuiltinImport:off -- real SQLite files in a disposable directory stand in for the daemon's private state.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "vite-plus/test";

import {
  FactoryNativeRefusal,
  openFactoryCatalog,
  readFactoryCatalogMark,
  recordFactoryObservation,
  type FactoryCatalogOwner,
  type FactoryDefinitionCommand,
  type FactoryDeliveryGate,
  type FactoryHoldControl,
  type FactoryLookupGrant,
  type FactoryNativeCheck,
  type FactoryNativeRequest,
  type FactoryNativeWriter,
  type FactoryReceiptClaim,
  type FactorySavedInput,
} from "./FactoryCatalog.ts";
import {
  bodyDigestOf,
  controlProof,
  DELIVERY_PROOF_SCOPE,
  fingerprintOf,
  nativeDigestOf,
  nativeRequestKeyOf,
  outcomeOf,
  parseTarget,
  reservationDigestOf,
  V2_SCHEMA,
  type ControlContinuity,
  type ControlMark,
} from "./FactoryControlProof.ts";

const instanceId = "instance-1";
const EPOCH_1 = 1;
const EPOCH_2 = 2;
const INCARNATION = "intake-incarnation-1";
const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

// Verbatim receipts from the real F1 `FactoryIntakeStore` (notes/factory-master/f4a2/f1-receipt-proof.sh).
const REAL_F1_MAIN: FactorySavedInput = {
  environmentId: "env-1",
  sourceNamespace: "source-1",
  requestId: "request-1",
  instanceId: "instance-1",
  factoryId: "factory-a",
  revisionId: "rev-a1",
  targetReservation: "main",
  delivery: "followUp",
  attachments: [
    {
      stagedId: "blob-1",
      sha256: "4e388ab32b10dc8dbc7e28144f552830adc74787c1e2c0824032078a79f227fb",
      byteSize: 5,
    },
  ],
  actor: { kind: "person", id: "person-1" },
  body: "Run the nightly triage\n",
  receiptId: "aa53e344-019e-4a74-a5e4-ee9b4397460e",
  sequence: 1,
  fingerprint: "7706d20f5feeaf4736d40a9f50daf88a90d1db53649105fdc567369e57d94413",
  releaseEligible: true,
  heldByGeneration: null,
};
const REAL_F1_HELD_SIDE: FactorySavedInput = {
  ...REAL_F1_MAIN,
  requestId: "occurrence-1",
  targetReservation: "side:nightly-1",
  actor: { kind: "schedule", id: "schedule-1" },
  receiptId: "1e37fad3-5f55-423d-9ee0-bd74cde02845",
  sequence: 3,
  fingerprint: "37229495c652ec02b590456bb5299454e27f27c75628329ec0befb9c1b6be182",
  releaseEligible: false,
  heldByGeneration: 1,
};
// Literals from the independent calculation in notes/factory-master/f2b3cj2a0/vectors.py.
const UNICODE_SIDE: FactorySavedInput = {
  ...REAL_F1_MAIN,
  requestId: "request-unicode",
  targetReservation: "side:abc_D-1.foo:night",
  body: 'Line 1\r\n\t"🍀\\é e\u0301\n',
  attachments: [
    { stagedId: "č1", sha256: "f".repeat(64), byteSize: 90 },
    { stagedId: "id2", sha256: "5".repeat(64), byteSize: 3 },
  ],
  actor: { kind: "schedule", id: "id/ž-🦉" },
  receiptId: "receipt-unicode",
  sequence: 17,
  fingerprint: "c590681767fa6e3ba2212251738035866217f6e43e0d3fa7d5810a85b54797a0",
  releaseEligible: false,
};
/** The native delivery proof digest, written out on its own; the literal vectors in its test pin it. */
const deliveryDigest = (
  ...fields: [
    instanceId: string,
    factoryId: string,
    revisionId: string,
    role: "main" | "side",
    reservationId: string,
    conversationId: string,
    deliveryId: string,
    receiptId: string,
    sequence: number,
    fingerprint: string,
    delivery: "followUp" | "steer",
  ]
) => sha(JSON.stringify(["t3-factory-delivery-v2", ...fields]));

type Fault = "after-conversation" | "lookup" | "after-admit" | "unprovable";
type Point = "enter" | "between";

/**
 * An isolated stand-in for the single async native writer: its own SQLite file, numeric native IDs, a logical
 * conversation binding committed on its own, a nonunique request index and one serialized turn at a time.
 */
class FakeNativeWriter implements FactoryNativeWriter {
  readonly db: NodeSqlite.DatabaseSync;
  readonly storageId: string;
  fault: Fault | null = null;
  pause: ((point: Point) => Promise<void> | void) | null = null;
  corrupt: ((record: Record<string, unknown>) => unknown) | null = null;
  aliasConversation: number | undefined;
  /** Runs after an admission commit, before the writer replies. */
  replied: (() => void) | null = null;
  commits = 0;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(path: string, storageId = "storage-1") {
    this.storageId = storageId;
    this.db = new NodeSqlite.DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversation (id INTEGER PRIMARY KEY, logical_id TEXT NOT NULL UNIQUE,
        target_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS submission (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL,
        request_key TEXT NOT NULL, proof_json TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS submission_request ON submission (conversation_id, request_key);
    `);
  }
  deliver(request: FactoryNativeRequest, check: FactoryNativeCheck): Promise<unknown> {
    const run = this.#queue.then(() => this.#run(request, check, false));
    this.#queue = run.catch(() => undefined);
    return run;
  }
  lookup(request: FactoryNativeRequest, check: FactoryNativeCheck): Promise<unknown> {
    const run = this.#queue.then(() => this.#run(request, check, true));
    this.#queue = run.catch(() => undefined);
    return run;
  }
  #commit<A>(body: () => A): A {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  async #run(request: FactoryNativeRequest, check: FactoryNativeCheck, read: boolean) {
    await this.pause?.("enter");
    // Like the real writer: refused from the request alone, before any native read.
    if (!read && request.delivery !== "followUp") {
      throw new FactoryNativeRefusal({ reason: "unsupported" });
    }
    check.guard();
    const fault = read ? null : this.fault;
    if (!read) this.fault = null;
    const { target, requestKey } = request.proof;
    const SELECT = "SELECT * FROM conversation WHERE logical_id = ?";
    let row = this.db.prepare(SELECT).get(target.conversationId);
    if (row === undefined && read) return undefined;
    if (row === undefined) {
      row = this.#commit(() => {
        check.guard();
        return this.db
          .prepare("INSERT INTO conversation (logical_id, target_json) VALUES (?, ?) RETURNING *")
          .get(target.conversationId, JSON.stringify(target))!;
      });
    }
    if (fault === "after-conversation") throw new Error("native writer died after binding");
    const binding = {
      nativeConversationId: this.aliasConversation ?? row.id,
      target: JSON.parse(String(row.target_json)),
    };
    check.guard(binding);
    if (fault === "lookup") throw new Error("native writer died during lookup");
    const id = Number(binding.nativeConversationId);
    const rows = this.db
      .prepare(
        "SELECT * FROM submission WHERE conversation_id = ? AND request_key = ? ORDER BY id LIMIT 2",
      )
      .all(id, requestKey);
    await this.pause?.("between");
    // Two rows are enough to see that a key is not unique; neither one is then trusted.
    if (rows.length > 1) throw new FactoryNativeRefusal({ reason: "ambiguous" });
    if (rows.length === 1) {
      // A recovery scan budget too small to prove the key unique.
      if (fault === "unprovable") throw new FactoryNativeRefusal({ reason: "ambiguous" });
      const record = check.prove(recordOf(rows[0]!));
      return read ? { record, inputStatus: rows[0]!.status } : record;
    }
    if (read) return undefined;
    const placed = this.#commit(() => {
      check.guard(binding);
      const inserted = this.db
        .prepare(
          "INSERT INTO submission (conversation_id, request_key, proof_json, body, status) VALUES (?, ?, ?, ?, 'queued') RETURNING *",
        )
        .get(id, requestKey, JSON.stringify(request.proof), request.body)!;
      const record = recordOf(inserted);
      return check.prove(this.corrupt === null ? record : this.corrupt(record));
    });
    this.commits++;
    this.replied?.();
    if (fault === "after-admit") throw new Error("native writer died before replying");
    return placed;
  }
  /** Read-only: every binding and admission, like the real writer's survey of a quiescent store. */
  survey(): Promise<unknown> {
    const rows = (sql: string) => this.db.prepare(sql).all();
    return Promise.resolve({
      bindings: rows("SELECT * FROM conversation ORDER BY id").map((row) => ({
        nativeConversationId: row.id,
        target: JSON.parse(String(row.target_json)),
      })),
      admissions: rows("SELECT * FROM submission ORDER BY id").map((row) => ({
        nativeConversationId: row.conversation_id,
        nativeSubmissionId: row.id,
        claim: JSON.parse(String(row.proof_json)),
      })),
      reads: 0,
    });
  }
  counts() {
    const count = (sql: string) => Number(this.db.prepare(sql).get()!.n);
    return {
      conversations: count("SELECT count(*) n FROM conversation"),
      submissions: count("SELECT count(*) n FROM submission"),
    };
  }
  submissions(nativeConversationId: number) {
    return this.db
      .prepare("SELECT id, body, request_key FROM submission WHERE conversation_id = ? ORDER BY id")
      .all(nativeConversationId)
      .map((row) => ({ id: Number(row.id), body: String(row.body), requestKey: row.request_key }));
  }
  [Symbol.dispose]() {
    if (this.db.isOpen) this.db.close();
  }
}

const recordOf = (row: Record<string, NodeSqlite.SQLOutputValue>) => ({
  nativeConversationId: row.conversation_id,
  nativeSubmissionId: row.id,
  requestKey: row.request_key,
  proof: JSON.parse(String(row.proof_json)),
});

function makeWorld() {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "f4a2-"));
  const catalogPath = NodePath.join(temp.path, "catalog.sqlite");
  const nativePath = NodePath.join(temp.path, "native.sqlite");
  const handles: Array<{ close(): void }> = [];
  const track = <A extends { close(): void }>(handle: A) => (handles.push(handle), handle);
  const native = (storageId?: string) => {
    const writer = new FakeNativeWriter(nativePath, storageId);
    track({ close: () => writer[Symbol.dispose]() });
    return writer;
  };
  // Synthetic new-instance authority: only the world's first successful record may create its catalog.
  let fresh = true;
  // T3 stand-in: the owner that first delivered a receipt claimed it, and every later delivery presents that claim.
  const claims = new Map<string, FactoryReceiptClaim>();
  const peek = (owner: FactoryCatalogOwner = lease(EPOCH_1)) =>
    readFactoryCatalogMark({
      path: catalogPath,
      instanceId,
      intakeIncarnation: owner.intakeIncarnation,
      holdsLease: owner.holdsLease,
    });
  /** The leased process records what it observed before it asks T3 to adopt it. */
  const record = (owner: FactoryCatalogOwner, observation: ControlContinuity, create = fresh) => {
    const mark = recordFactoryObservation({
      path: catalogPath,
      instanceId,
      intakeIncarnation: owner.intakeIncarnation,
      holdsLease: owner.holdsLease,
      create,
      observation,
    });
    fresh = false;
    return mark;
  };
  const open = (
    owner: FactoryCatalogOwner = lease(EPOCH_1),
    writer: FactoryNativeWriter = native(),
    observed?: Adoption,
    recorded = true,
  ) => {
    const { pre, post } = observed ?? adoptionOf(peek(owner), owner);
    if (recorded) record(owner, pre);
    const handle = track(
      openFactoryCatalog({ path: catalogPath, instanceId, owner, writer, pre, post }),
    );
    const claimOf = (saved: FactorySavedInput) => {
      const key = JSON.stringify([saved.receiptId, saved.sequence]);
      if (!claims.has(key)) claims.set(key, claimBy(owner, saved));
      return claims.get(key)!;
    };
    const deliver = (saved: FactorySavedInput, through: Gate) =>
      handle.deliver(
        saved,
        "claim" in through
          ? (through as FactoryDeliveryGate)
          : { ...through, claim: claimOf(saved) },
      );
    return { ...handle, deliver };
  };
  const raw = () => new NodeSqlite.DatabaseSync(catalogPath);
  const dispose = () => {
    for (const handle of handles.toReversed()) handle.close();
    temp.remove();
  };
  return { temp, catalogPath, open, record, peek, native, raw, [Symbol.dispose]: dispose };
}
type Catalog = ReturnType<ReturnType<typeof makeWorld>["open"]>;

/** The fields of T3's successful claim this gate reads, with one of the extra fields T3 also returns. */
const claimBy = (owner: FactoryCatalogOwner, saved: FactorySavedInput): FactoryReceiptClaim =>
  ({
    outcome: "claimed",
    claimOwner: {
      storeIncarnation: owner.intakeIncarnation,
      instanceId,
      epoch: owner.leaseEpoch,
      ordinal: owner.epoch,
    },
    disposition: {
      receiptId: saved.receiptId,
      sequence: saved.sequence,
      state: "claimed",
      refusal: null,
    },
  }) as FactoryReceiptClaim;

/** T3 adopts each lease once, at its next ordinal, in one intake incarnation. */
const lease = (
  epoch: number,
  holds: boolean | (() => boolean) = true,
  leaseEpoch = `lease-${epoch}`,
  intakeIncarnation = INCARNATION,
): FactoryCatalogOwner => ({
  epoch,
  leaseEpoch,
  intakeIncarnation,
  holdsLease: typeof holds === "function" ? holds : () => holds,
});

const continuous = (
  checked: ControlMark | null,
  latest: ControlMark,
  claimed = false,
): Extract<ControlContinuity, { outcome: "continuous" }> => ({
  outcome: "continuous",
  checked,
  latest,
  generation: 0,
  releasedGeneration: 0,
  claimed,
});

/** A T3 observation in the owner's scope. The digest is an opaque label: only T3's reader computes real ones. */
const markOf = (
  owner: FactoryCatalogOwner,
  sequence: number,
  ownerOrdinal = owner.epoch,
  ownerEpoch: string | null = owner.leaseEpoch,
  tag = "",
): ControlMark => ({
  storeIncarnation: owner.intakeIncarnation,
  instanceId,
  sequence,
  ownerOrdinal,
  ownerEpoch,
  digest: sha(JSON.stringify([owner.intakeIncarnation, sequence, ownerOrdinal, ownerEpoch, tag])),
});

/**
 * T3 stand-in for owner cases: observes the stored mark, adopts `owner` as the next row after any failed boots, and
 * observes again from the first observation. An owner T3 would never adopt gets a forged second observation.
 */
const adoptionOf = (stored: ControlMark | null, owner: FactoryCatalogOwner) => {
  const next = owner.epoch - 1;
  const from = stored ?? markOf(owner, 0, 0, null);
  const booted =
    from.ownerOrdinal < next
      ? markOf(owner, from.sequence + next - from.ownerOrdinal, next, `failed-${next}`)
      : from;
  const named = booted.ownerOrdinal === owner.epoch && booted.ownerEpoch === owner.leaseEpoch;
  const latest = named ? booted : markOf(owner, booted.sequence + 1);
  return { pre: continuous(stored, booted), post: continuous(booted, latest) };
};
type Adoption = { readonly pre: ControlContinuity; readonly post: ControlContinuity };
const FIRST = adoptionOf(null, lease(EPOCH_1));

const definition = (
  factoryId: string,
  revisionId: string,
  previousRevisionId: string | null = null,
): FactoryDefinitionCommand => ({
  commandId: `define-${revisionId}`,
  factoryId,
  revisionId,
  previousRevisionId,
  projectId: "project-1",
  workspaceRef: `workspace:${factoryId}`,
  definitionDigest: sha(`${factoryId}:${revisionId}`),
});

// F1 numbers receipts per instance; each fixture request keeps one sequence.
const SEQUENCES: Record<string, number> = {
  "request-1": 1,
  "request-2": 2,
  "request-3": 3,
  "occurrence-1": 4,
  "person-1": 5,
  "occurrence-2": 6,
  "person-2": 7,
  "occurrence-3": 8,
};

/** `FactoryIntakeStore.fingerprintOf`; the real receipts above pin it. */
const f1Fingerprint = (e: Omit<FactorySavedInput, "receiptId" | "sequence" | "fingerprint">) =>
  sha(
    JSON.stringify([
      e.instanceId,
      e.factoryId,
      e.revisionId,
      e.targetReservation,
      e.delivery,
      e.actor.kind,
      e.actor.id,
      e.body,
      e.attachments.map((ref) => [ref.stagedId, ref.sha256, ref.byteSize]),
    ]),
  );

/** A changed receipt as F1 would have saved it, with its own valid fingerprint. */
const resaved = (saved: FactorySavedInput): FactorySavedInput => ({
  ...saved,
  fingerprint: f1Fingerprint(saved),
  releaseEligible: saved.actor.kind === "person",
});

const input = (overrides: Partial<FactorySavedInput> = {}): FactorySavedInput => {
  const requestId = overrides.requestId ?? "request-1";
  return resaved({
    environmentId: "env-1",
    sourceNamespace: "source-1",
    requestId,
    instanceId,
    factoryId: "factory-a",
    revisionId: "rev-a1",
    targetReservation: "main",
    delivery: "followUp",
    body: "Run the nightly triage\n",
    attachments: [{ stagedId: "blob-1", sha256: sha("bytes"), byteSize: 5 }],
    actor: { kind: "person", id: "person-1" },
    receiptId: `receipt-${requestId}`,
    sequence: SEQUENCES[requestId] ?? 99,
    fingerprint: "",
    releaseEligible: true,
    heldByGeneration: null,
    ...overrides,
  });
};

/** T3's v2 control after a Resume released `generation`, or while `generation` holds after `releasedGeneration`. */
const released = (generation: number): FactoryHoldControl => ({
  instanceId,
  generation,
  releasedGeneration: generation,
  holdGeneration: null,
});
const held = (generation: number, releasedGeneration = 0): FactoryHoldControl => ({
  instanceId,
  generation,
  releasedGeneration,
  holdGeneration: generation,
});

/** Without `claim`, the world presents the receipt's original claim. */
type Gate = Omit<FactoryDeliveryGate, "claim"> & { readonly claim?: FactoryDeliveryGate["claim"] };
const gate = (factoryId = "factory-a", overrides: Partial<FactoryDeliveryGate> = {}): Gate => ({
  grant: { instanceId, factoryId, operation: "deliver" },
  control: released(0),
  workspace: "ready",
  recheck: () => null,
  ...overrides,
});

const scheduled = (reservationId: string, factoryId = "factory-a") =>
  gate(factoryId, {
    grant: { instanceId, factoryId, operation: "deliver", scheduleReservation: reservationId },
  });

function withFactory(world: ReturnType<typeof makeWorld>, ...names: string[]) {
  const factories = names.length === 0 ? ["factory-a"] : names;
  const writer = world.native();
  const catalog = world.open(lease(EPOCH_1), writer);
  for (const factory of factories) {
    expect(catalog.define(definition(factory, `rev-${factory.slice(-1)}1`)).outcome).toBe("saved");
  }
  return { catalog, writer };
}

const deliveryRows = (world: ReturnType<typeof makeWorld>) => {
  const db = world.raw();
  try {
    return db.prepare("SELECT state FROM factory_delivery ORDER BY rowid").all();
  } finally {
    db.close();
  }
};

/** Delivers with a native fault, so the reservation (and possibly native state) survives unacknowledged. */
async function interrupt(
  catalog: Catalog,
  writer: FakeNativeWriter,
  saved: FactorySavedInput,
  fault: Fault = "after-conversation",
  through = gate(),
) {
  writer.fault = fault;
  await expect(catalog.deliver(saved, through)).rejects.toThrow();
  return catalog.inspect().deliveries.find((d) => d.requestId === saved.requestId)!;
}

it("keeps definition revisions immutable, bound to one project, and replays handled commands after reopen", () => {
  using world = makeWorld();
  const first = withFactory(world);
  const saved = first.catalog.define(definition("factory-a", "rev-a2", "rev-a1"));
  expect(saved.outcome).toBe("saved");
  const stale = first.catalog.define({ ...definition("factory-a", "rev-a3", "rev-a1") });
  expect(stale).toEqual({ outcome: "stale-revision", currentRevisionId: "rev-a2" });
  const rebind = { ...definition("factory-a", "rev-a3", "rev-a2"), commandId: "rebind" };
  for (const change of [{ projectId: "project-2" }, { workspaceRef: "workspace:other" }]) {
    expect(
      first.catalog.define({ ...rebind, ...change, commandId: Object.keys(change)[0]! }),
    ).toEqual({ outcome: "refused", reason: "rebind" });
  }
  first.catalog.close();
  first.writer[Symbol.dispose]();

  using writer = world.native();
  const catalog = world.open(lease(EPOCH_1), writer);
  expect(catalog.define(definition("factory-a", "rev-a2", "rev-a1"))).toEqual({
    ...saved,
    outcome: "replayed",
  });
  expect(catalog.define(definition("factory-a", "rev-a3", "rev-a1"))).toEqual(stale);
  expect(catalog.define({ ...rebind, projectId: "project-2", commandId: "projectId" })).toEqual({
    outcome: "refused",
    reason: "rebind",
  });
  expect(
    catalog.define({ ...definition("factory-a", "rev-a2", "rev-a1"), projectId: "project-2" }),
  ).toEqual({ outcome: "conflict", commandId: "define-rev-a2" });
  expect(
    catalog.define({ ...definition("factory-a", "rev-a1", "rev-a2"), commandId: "other" }),
  ).toEqual({ outcome: "conflict", commandId: "define-rev-a1" });
  expect(catalog.inspect().revisions).toEqual([
    expect.objectContaining({ revisionId: "rev-a1", number: 1, projectId: "project-1" }),
    expect.objectContaining({ revisionId: "rev-a2", number: 2, previousRevisionId: "rev-a1" }),
  ]);
  catalog.close();
});

it.each([
  { crash: "reserve" },
  { crash: "native create" },
  { crash: "lookup" },
  { crash: "native accept" },
  { crash: "catalog commit" },
  { crash: "lost reply" },
] as const)("recovers one native submission after a crash at $crash", async ({ crash }) => {
  using world = makeWorld();
  const first = withFactory(world);
  const db = world.raw();
  if (crash === "reserve") {
    db.exec(
      "CREATE TRIGGER fault BEFORE INSERT ON factory_delivery BEGIN SELECT RAISE(ABORT, 'crash'); END",
    );
  }
  if (crash === "catalog commit") {
    db.exec(
      "CREATE TRIGGER fault BEFORE UPDATE ON factory_delivery BEGIN SELECT RAISE(ABORT, 'crash'); END",
    );
  }
  first.writer.fault =
    crash === "native create"
      ? "after-conversation"
      : crash === "lookup"
        ? "lookup"
        : crash === "native accept"
          ? "after-admit"
          : null;
  const lost = first.catalog.deliver(REAL_F1_MAIN, gate());
  if (crash === "lost reply") {
    expect((await lost).outcome).toBe("accepted");
  } else {
    await expect(lost).rejects.toThrow();
  }
  const reserved = first.catalog.inspect().deliveries;
  db.exec("DROP TRIGGER IF EXISTS fault");
  db.close();
  first.catalog.close();
  first.writer[Symbol.dispose]();

  using writer = world.native();
  const catalog = world.open(lease(EPOCH_1), writer);
  const result = await catalog.deliver(REAL_F1_MAIN, gate());
  const again = await catalog.deliver(REAL_F1_MAIN, gate());
  expect(result.outcome).toBe(crash === "lost reply" ? "replayed" : "accepted");
  expect(again).toEqual({ ...result, outcome: "replayed" });
  if (result.outcome !== "accepted" && result.outcome !== "replayed") throw new Error("not placed");
  if (reserved.length === 1) {
    expect(result.delivery).toMatchObject({
      deliveryId: reserved[0]!.deliveryId,
      conversationId: reserved[0]!.conversationId,
      nativeRequestId: reserved[0]!.nativeRequestId,
    });
  }
  expect(result.delivery).toMatchObject({
    receiptId: REAL_F1_MAIN.receiptId,
    sequence: 1,
    revisionId: "rev-a1",
    projectId: "project-1",
    workspaceRef: "workspace:factory-a",
    role: "main",
    storageId: "storage-1",
  });
  // The logical UUID stays distinct from the native numeric IDs bound to it.
  expect(result.delivery.conversationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
  expect(writer.submissions(result.delivery.nativeConversationId)).toEqual([
    {
      id: result.delivery.nativeSubmissionId,
      body: REAL_F1_MAIN.body,
      requestKey: result.delivery.nativeRequestId,
    },
  ]);
  expect(catalog.inspect().conversations).toEqual([
    expect.objectContaining({ nativeConversationId: result.delivery.nativeConversationId }),
  ]);
  expect(deliveryRows(world)).toEqual([{ state: "accepted" }]);
  catalog.close();
});

it("serializes competing deliveries without holding the catalog during native I/O, then conflicts on changes", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const second = world.open(lease(EPOCH_1), writer);
  const between = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const entered: Point[] = [];
  let catalogFree = false;
  writer.pause = async (point) => {
    entered.push(point);
    if (point !== "between" || entered.filter((p) => p === "between").length > 1) return;
    const probe = new NodeSqlite.DatabaseSync(world.catalogPath, { timeout: 0 });
    probe.exec("BEGIN IMMEDIATE; ROLLBACK");
    probe.close();
    catalogFree = true;
    between.resolve();
    await release.promise;
  };
  const both = Promise.all([
    catalog.deliver(REAL_F1_MAIN, gate()),
    second.deliver(REAL_F1_MAIN, gate()),
  ]);
  await between.promise;
  // The second commit waits in the writer's queue while the first sits between lookup and submit.
  expect(entered).toEqual(["enter", "between"]);
  release.resolve();
  const [a, b] = await both;
  writer.pause = null;
  expect(catalogFree).toBe(true);
  expect(entered).toEqual(["enter", "between", "enter", "between"]);
  expect([a.outcome, b.outcome].toSorted()).toEqual(["accepted", "replayed"]);
  expect({ ...a, outcome: "same" }).toEqual({ ...b, outcome: "same" });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
  second.close();
  catalog.close();

  const lost = world.open(lease(EPOCH_1), writer);
  lost.define(definition("factory-a", "rev-a2", "rev-a1"));
  const reserved = await interrupt(lost, writer, input({ requestId: "request-2" }));
  lost.close();

  const reopened = world.open(lease(EPOCH_1), writer);
  if (a.outcome !== "accepted" && a.outcome !== "replayed") throw new Error("not placed");
  for (const changed of [
    { body: "changed" },
    { targetReservation: "side:nightly" },
    { revisionId: "rev-a2" },
    { delivery: "steer" as const },
    { attachments: [] },
    { actor: { kind: "agent" as const, id: "agent-1" } },
    { receiptId: "receipt-other" },
    { heldByGeneration: 2 },
  ]) {
    expect(await reopened.deliver(resaved({ ...REAL_F1_MAIN, ...changed }), gate())).toEqual({
      outcome: "conflict",
      deliveryId: a.delivery.deliveryId,
    });
    expect(await reopened.deliver(input({ requestId: "request-2", ...changed }), gate())).toEqual({
      outcome: "conflict",
      deliveryId: reserved.deliveryId,
    });
  }
  // Receipt or sequence reuse conflicts first, even while held, and never writes native work.
  for (const reused of [{ receiptId: REAL_F1_MAIN.receiptId }, { sequence: 1 }]) {
    for (const through of [gate(), gate("factory-a", { control: held(1) })]) {
      expect(await reopened.deliver(input({ requestId: "request-3", ...reused }), through)).toEqual(
        { outcome: "conflict", deliveryId: a.delivery.deliveryId },
      );
    }
  }
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
  // A newer head revision never retargets the reserved delivery or its conversation.
  const recovered = await reopened.deliver(input({ requestId: "request-2" }), gate());
  expect(recovered).toMatchObject({
    outcome: "accepted",
    delivery: { revisionId: "rev-a1", conversationId: a.delivery.conversationId },
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 2 });

  // Two callers of one reserved key, in both reply orders: a refusal may be overtaken by an admission of the same
  // key, so it waits and the acknowledgement is the only final answer.
  const duplicate = world.open(lease(EPOCH_1), writer);
  for (const [index, refusedFirst] of [true, false].entries()) {
    const saved = input({ requestId: `race-${index}`, sequence: 40 + index });
    let turns = 0;
    writer.pause = (point) => {
      if (point !== "enter" || ++turns !== 2) return;
      writer.corrupt = null;
      if (!refusedFirst) writer.fault = "unprovable";
    };
    // First turn rolls its admission back, or second turn cannot prove the first one's admission.
    if (refusedFirst) writer.corrupt = (record) => ({ ...record, nativeSubmissionId: 0 });
    const replies = await Promise.all([
      reopened.deliver(saved, gate()),
      duplicate.deliver(saved, gate()),
    ]);
    writer.pause = null;
    const row = reopened.inspect().deliveries.find((d) => d.requestId === saved.requestId)!;
    const { deliveryId, nativeRequestId } = row;
    const accepted = {
      outcome: "accepted",
      delivery: expect.objectContaining({ deliveryId, nativeRequestId }),
    };
    const waits = { outcome: "deferred", reason: "recovery-pending" };
    expect(replies).toEqual(refusedFirst ? [waits, accepted] : [accepted, waits]);
    expect(writer.counts()).toEqual({ conversations: 1, submissions: 3 + index });
  }
  duplicate.close();
  reopened.close();
});

it("fences a superseded epoch for good, defers its acknowledgement and leaves its claims to recovery", async () => {
  using world = makeWorld();
  const stale = { outcome: "deferred", reason: "stale-owner" };
  const { catalog, writer } = withFactory(world);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  writer.pause = async (point) => {
    if (point !== "enter") return;
    entered.resolve();
    await release.promise;
  };
  const pending = catalog.deliver(REAL_F1_MAIN, gate());
  await entered.promise;
  const queued = catalog.deliver(input({ requestId: "request-2" }), gate());
  writer.pause = null;
  const adopted = world.open(lease(EPOCH_2), writer);
  release.resolve();
  expect(await pending).toEqual({ outcome: "deferred", reason: "stale-owner" });
  expect(await queued).toEqual({ outcome: "deferred", reason: "stale-owner" });
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  const [reserved] = adopted.inspect().deliveries;
  expect(reserved).toMatchObject({ state: "reserved", nativeSubmissionId: null });
  // The retired owner's claim never reaches the writer under the new owner; only new work it claims does.
  const untouched = adopted.inspect();
  expect(await adopted.deliver(REAL_F1_MAIN, gate())).toEqual({
    outcome: "deferred",
    reason: "recovery-pending",
  });
  expect(adopted.inspect()).toEqual(untouched);
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  expect(await adopted.deliver(input({ requestId: "request-3" }), gate())).toMatchObject({
    outcome: "accepted",
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });

  expect.soft(() => catalog.inspect()).toThrow(expect.objectContaining({ code: "stale-owner" }));
  // The retired epoch cannot adopt again (no ABA), and its old handle stays fenced.
  expect(() => world.open(lease(EPOCH_1), writer)).toThrow(
    expect.objectContaining({ code: "stale-owner" }),
  );
  expect(catalog.define(definition("factory-a", "rev-a2", "rev-a1"))).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  expect.soft(adopted.inspect()).toMatchObject({
    instanceId,
    epoch: EPOCH_2,
    leaseEpoch: "lease-2",
    intakeIncarnation: INCARNATION,
  });
  adopted.close();
  let held = true;
  const current = world.open(
    lease(EPOCH_2, () => held),
    writer,
  );
  expect(current.inspect().epoch).toBe(EPOCH_2);
  writer.pause = (point) => {
    if (point === "enter") held = false;
  };
  expect(await current.deliver(input({ requestId: "request-2" }), gate())).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });

  expect.soft(() => current.inspect()).toThrow(expect.objectContaining({ code: "stale-owner" }));
  // A handle keeps the identity it opened with, whatever its owner object says later.
  const mutable: { -readonly [K in keyof FactoryCatalogOwner]: FactoryCatalogOwner[K] } = lease(3);
  const third = world.open(mutable, writer);
  Object.assign(mutable, { epoch: 4, leaseEpoch: "lease-4" });
  const fourth = world.open(lease(4), writer);
  expect.soft(third.define(definition("factory-a", "rev-a2", "rev-a1"))).toEqual(stale);
  expect.soft(await third.lookupReceipt(REAL_F1_MAIN, reader(REAL_F1_MAIN))).toEqual(stale);

  // T3 adopts each lease once, at its next ordinal, in one intake. Any other owner is refused before any write.
  const meta = fourth.inspect();
  const owners: Array<[FactoryCatalogOwner, string]> = [
    [lease(4, true, "lease-other"), "owner-reused"],
    [lease(5, true, "lease-4"), "owner-reused"],
    [lease(5, true, "lease-5", "intake-incarnation-2"), "stale-incarnation"],
    [lease(4, true, "lease-4", "intake-incarnation-2"), "stale-incarnation"],
    [lease(3, true, "lease-4"), "stale-owner"],
  ];
  for (const [owner, code] of owners) {
    expect.soft(() => world.open(owner, writer)).toThrow(expect.objectContaining({ code }));
  }
  expect.soft(fourth.inspect()).toEqual(meta);
  expect.soft(fourth.define(definition("factory-a", "rev-a2", "rev-a1")).outcome).toBe("saved");

  // Rewritten owner metadata fences the live handle for mutations and passive reads alike.
  const forged = world.raw();
  const changeLease = "UPDATE factory_catalog_meta SET owner_lease = 'lease-forged'";
  expect.soft(() => forged.exec(changeLease)).toThrow(/CHECK constraint/);
  forged.exec(`PRAGMA ignore_check_constraints = ON; ${changeLease}`);
  forged.close();
  expect(fourth.define(definition("factory-a", "rev-a3", "rev-a2"))).toEqual(stale);
  expect(await fourth.lookupReceipt(REAL_F1_MAIN, reader(REAL_F1_MAIN))).toEqual(stale);
  expect.soft(() => fourth.inspect()).toThrow(expect.objectContaining({ code: "stale-owner" }));
  // An installed lease that the recorded owner at the same ordinal contradicts is no catalog.
  expect(() => world.open(lease(4), writer)).toThrow(
    expect.objectContaining({ code: "not-a-catalog" }),
  );
  const missing = world.raw();
  missing.exec("DELETE FROM factory_catalog_meta");
  missing.close();
  expect.soft(() => fourth.inspect()).toThrow(expect.objectContaining({ code: "stale-owner" }));
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
});

const catalogFiles = (world: ReturnType<typeof makeWorld>) =>
  NodeFS.readdirSync(world.temp.path).filter((name) => name.startsWith("catalog"));
const files = (world: ReturnType<typeof makeWorld>) =>
  ["", "-wal"].map(
    (suffix) =>
      NodeFS.existsSync(world.catalogPath + suffix) &&
      NodeFS.readFileSync(world.catalogPath + suffix),
  );

it("adopts an existing catalog only from its recorded first observation and keeps that record through every refusal", () => {
  using world = makeWorld();
  using writer = world.native();
  const [first, second, third] = [lease(EPOCH_1), lease(EPOCH_2), lease(3)];
  const created = adoptionOf(null, first);
  const catalog = world.open(first, writer, created);
  const stored = created.post.latest;
  // After the stored mark T3 sequenced one or two Stops under the first owner.
  const held = markOf(second, 2, EPOCH_1, "lease-1", "stop-1");
  const held2 = markOf(second, 3, EPOCH_1, "lease-1", "stop-2");
  const adopted = markOf(second, 3);
  const altered = { ...stored, digest: sha("other") };
  const refusals: Array<
    [string, FactoryCatalogOwner, ControlContinuity, ControlContinuity, boolean?]
  > = [
    [
      "control-rewound",
      second,
      { outcome: "regressed", checked: stored },
      continuous(held, adopted),
    ],
    [
      "control-unproven",
      second,
      { outcome: "forked", checked: { ...stored, instanceId: "another" } },
      continuous(held, adopted),
    ],
    ["control-forked", second, { outcome: "forked", checked: stored }, continuous(held, adopted)],
    ["control-forked", second, continuous(stored, held), { outcome: "forked", checked: held }],
    [
      "control-unproven",
      second,
      { outcome: "exhausted", checked: stored },
      continuous(held, adopted),
    ],
    // Not the stored mark: an altered one, or none.
    ["control-unproven", second, continuous(altered, held), continuous(held, adopted)],
    ["control-unproven", second, continuous(null, held), continuous(held, adopted)],
    // The second check began at the stored mark, not at the first observation, so a lost Stop would pass it.
    ["control-unproven", second, continuous(stored, held), continuous(stored, adopted)],
    // The first observation already named the new owner: it was not taken before the adoption.
    ["control-unproven", second, continuous(stored, adopted), continuous(adopted, adopted)],
    // Only this lease as the next adoption, with no rewritten or regressed position, in this scope.
    [
      "control-unproven",
      second,
      continuous(stored, held),
      continuous(held, markOf(second, 3, EPOCH_2, "lease-other")),
    ],
    ["control-unproven", third, continuous(stored, held), continuous(held, markOf(third, 3))],
    [
      "control-unproven",
      second,
      continuous(stored, markOf(second, 2, EPOCH_1, "lease-x")),
      continuous(markOf(second, 2, EPOCH_1, "lease-x"), adopted),
    ],
    ["control-unproven", second, continuous(stored, held2), continuous(held2, markOf(second, 2))],
    [
      "control-unproven",
      second,
      continuous(stored, altered),
      continuous(altered, markOf(second, 2)),
    ],
    [
      "control-unproven",
      second,
      continuous(stored, held),
      continuous(held, { ...adopted, instanceId: "instance-2" }),
    ],
    [
      "control-unproven",
      second,
      continuous(stored, held),
      continuous(held, { ...adopted, storeIncarnation: "intake-incarnation-2" }),
    ],
    [
      "control-unproven",
      second,
      continuous(stored, held),
      continuous(held, { ...adopted, digest: "not-a-digest" }),
    ],
    [
      "control-unproven",
      second,
      continuous(stored, held),
      continuous(held, { ...adopted, sequence: 1 }),
    ],
    // Continuous from the stored mark, but never recorded before the adoption.
    ["control-unproven", second, continuous(stored, held), continuous(held, adopted), false],
    // The recorded mark, reached by no history.
    [
      "control-unproven",
      second,
      continuous(altered, stored),
      continuous(stored, markOf(second, 2)),
      false,
    ],
    [
      "control-unproven",
      second,
      continuous(null, stored),
      continuous(stored, markOf(second, 2)),
      false,
    ],
  ];
  // Each row first records its first observation, as the daemon must, in a catalog of its own.
  for (const [code, owner, pre, post, recorded = true] of refusals) {
    using row = makeWorld();
    const rowWriter = row.native();
    row.open(first, rowWriter, created).close();
    let refusal: unknown = null;
    try {
      if (recorded) row.record(owner, pre);
    } catch (cause) {
      refusal = cause;
    }
    const mark = row.peek();
    const before = files(row);
    expect
      .soft(() => {
        if (refusal !== null) throw refusal;
        row.open(owner, rowWriter, { pre, post }, false);
      })
      .toThrow(expect.objectContaining({ code }));
    // A refused open never lowers or erases the committed record.
    expect.soft(files(row)).toEqual(before);
    expect.soft(row.peek()).toEqual(mark);
  }

  // A record that does not continue the stored mark is refused and writes nothing.
  using data = world.raw();
  const version = () => data.prepare("PRAGMA data_version").get()!.data_version;
  const other = lease(EPOCH_2, true, "lease-2", "intake-incarnation-2");
  const records: Array<[string, ControlContinuity, FactoryCatalogOwner?]> = [
    ["control-rewound", { outcome: "regressed", checked: stored }],
    ["control-forked", { outcome: "forked", checked: stored }],
    ["control-unproven", { outcome: "forked", checked: { ...stored, instanceId: "another" } }],
    ["control-unproven", { outcome: "exhausted", checked: stored }],
    ["control-unproven", continuous(altered, held)],
    ["control-unproven", continuous(null, held)],
    ["control-unproven", continuous(stored, markOf(second, 0, 0, null))],
    ["control-unproven", continuous(stored, { ...held, instanceId: "instance-2" })],
    ["control-unproven", continuous(stored, held), other],
    [
      "stale-incarnation",
      continuous(markOf(other, 1, 1, "lease-1"), markOf(other, 2, 1, "lease-1")),
      other,
    ],
    ["stale-owner", continuous(stored, held), lease(EPOCH_2, false)],
  ];
  const before = files(world);
  const unrecorded = version();
  for (const [code, observation, owner = second] of records) {
    expect.soft(() => world.record(owner, observation)).toThrow(expect.objectContaining({ code }));
  }
  expect(files(world)).toEqual(before);
  expect(version()).toBe(unrecorded);
  expect(world.peek()).toEqual(stored);
  expect(catalog.define(definition("factory-a", "rev-a1")).outcome).toBe("saved");

  // B records the Stop it saw without touching the owner, whose older mark no longer advances.
  const owned = catalog.inspect();
  expect(world.record(second, continuous(stored, held))).toEqual(held);
  expect(world.peek()).toEqual(held);
  expect(catalog.inspect()).toEqual(owned);
  expect(() => catalog.advance(continuous(stored, held2))).toThrow(
    expect.objectContaining({ code: "control-unproven" }),
  );
  // After an exit the next boot records the same observation again without updating a row.
  const guard =
    "CREATE TRIGGER no_rewrite BEFORE UPDATE ON factory_catalog_meta BEGIN SELECT RAISE(ABORT, 'rewrite'); END";
  data.exec(guard);
  expect(world.record(third, continuous(held, held))).toEqual(held);
  data.exec("DROP TRIGGER no_rewrite");

  // T3 adopted B, whose boot failed; C records that owner, which fences A's handle and installs nobody.
  const booted = markOf(third, 3, EPOCH_2, "lease-2");
  expect(world.record(third, continuous(held, booted))).toEqual(booted);
  expect(catalog.define(definition("factory-a", "rev-a2", "rev-a1"))).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  for (const touch of [
    () => catalog.advance(continuous(booted, booted)),
    () => catalog.inspect(),
  ]) {
    expect.soft(touch).toThrow(expect.objectContaining({ code: "stale-owner" }));
  }
  // B's lease, named only by T3's history, has no catalog to reopen.
  expect(() =>
    world.open(second, writer, {
      pre: continuous(booted, booted),
      post: continuous(booted, booted),
    }),
  ).toThrow(expect.objectContaining({ code: "control-unproven" }));
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });

  // A failed boot may advance the recorded owner past the installed one, but cannot reuse either lease.
  const next = lease(4);
  const advanced = markOf(third, 4);
  for (const checked of [
    markOf(first, 0, 0, null),
    markOf(first, 1, 1, "wrong-lease"),
    markOf(second, 2, 2, next.leaseEpoch),
  ]) {
    using row = makeWorld();
    row.open(first, writer, created).close();
    row.record(next, continuous(stored, advanced));
    const pre = continuous(checked, advanced);
    const post = continuous(advanced, markOf(next, 5));
    expect
      .soft(() => row.open(next, writer, { pre, post }, false))
      .toThrow(expect.objectContaining({ code: "control-unproven" }));
    expect.soft(row.peek()).toEqual(advanced);
  }
  const recordedAt = version();
  expect
    .soft(() => world.record(third, continuous(booted, markOf(third, 4, 3, first.leaseEpoch))))
    .toThrow(expect.objectContaining({ code: "control-unproven" }));
  expect.soft(version()).toBe(recordedAt);
  expect(world.peek()).toEqual(booted);

  // The next lease is adopted with the owner and mark together.
  const taken = markOf(third, 4);
  const current = world.open(third, writer, {
    pre: continuous(booted, booted),
    post: continuous(booted, taken),
  });
  expect(world.peek(third)).toEqual(taken);
  expect(current.inspect()).toMatchObject({ epoch: 3, leaseEpoch: "lease-3" });
  // The same owner records and reopens at its own mark without a write.
  const at = version();
  data.exec(guard);
  world.open(third, writer, { pre: continuous(taken, taken), post: continuous(taken, taken) });
  data.exec("DROP TRIGGER no_rewrite");
  expect(version()).toBe(at);

  const reused = markOf(third, 5, 4, third.leaseEpoch);
  expect(() =>
    world.open(lease(5), writer, {
      pre: continuous(taken, reused),
      post: continuous(reused, markOf(lease(5), 6)),
    }),
  ).toThrow(expect.objectContaining({ code: "control-unproven" }));
  const skipped = markOf(lease(5), 5);
  expect(() =>
    world.open(lease(6), writer, {
      pre: continuous(taken, skipped),
      post: continuous(skipped, markOf(lease(6), 6)),
    }),
  ).toThrow(expect.objectContaining({ code: "control-unproven" }));
  expect(version()).toBe(at);

  // The same owner reopens after a later Stop, recorded first, and keeps its row.
  const later = markOf(third, 5, 3, "lease-3", "stop-3");
  world.open(third, writer, { pre: continuous(taken, later), post: continuous(later, later) });
  expect(world.peek(third)).toEqual(later);
  expect(current.inspect()).toMatchObject({ epoch: 3, leaseEpoch: "lease-3" });

  // A record committed before its lease dropped stays, and its caller learns the lease is gone.
  let calls = 0;
  const stop = markOf(third, 6, 3, "lease-3", "stop-4");
  expect(() =>
    world.record(
      lease(4, () => ++calls === 1),
      continuous(later, stop),
    ),
  ).toThrow(expect.objectContaining({ code: "stale-owner" }));
  expect(calls).toBe(2);
  expect(world.peek(third)).toEqual(stop);
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
});

it("creates a catalog only by recording unowned, unclaimed history under new-instance authority", () => {
  using world = makeWorld();
  using writer = world.native();
  const owner = lease(3);
  // A held Stop and some receipts came before any adoption.
  const history = markOf(owner, 5, 0, null, "stop-1");
  const booted = markOf(owner, 7, EPOCH_2, "lease-2");
  const reused = markOf(owner, 7, EPOCH_2, owner.leaseEpoch);
  const attempts: Array<[string, ControlContinuity, boolean?]> = [
    ["catalog-missing", continuous(null, history), false],
    ["catalog-missing", continuous(null, history, true)],
    // A stored mark says a catalog existed here, owned or not.
    ["catalog-missing", continuous(markOf(owner, 2, 1, "lease-1"), booted)],
    ["catalog-missing", continuous(markOf(owner, 4, 0, null), history)],
    // Adopted history, even after boots that failed before any record.
    ["catalog-missing", continuous(null, booted)],
    ["catalog-missing", continuous(null, reused)],
    // Positions no history has: an owner without its epoch, and an ordinal beyond its sequence.
    ["control-unproven", continuous(null, markOf(owner, 6, 2, null))],
    ["control-unproven", continuous(null, markOf(owner, 1, 2))],
    ["control-unproven", { outcome: "exhausted", checked: null }],
  ];
  for (const [code, observation, authority = true] of attempts) {
    expect
      .soft(() => world.record(owner, observation, authority))
      .toThrow(expect.objectContaining({ code }));
    expect.soft(catalogFiles(world)).toEqual([]);
  }
  // No open creates a catalog, whatever authority its caller claims.
  const legacy = { create: true };
  for (const authority of [{}, legacy]) {
    expect
      .soft(() =>
        openFactoryCatalog({
          path: world.catalogPath,
          instanceId,
          owner: lease(EPOCH_1),
          writer,
          ...authority,
          pre: continuous(null, history),
          post: continuous(history, markOf(lease(EPOCH_1), 6)),
        }),
      )
      .toThrow(expect.objectContaining({ code: "catalog-missing" }));
    expect.soft(catalogFiles(world)).toEqual([]);
  }

  expect(world.record(owner, continuous(null, history))).toEqual(history);
  expect(world.peek()).toEqual(history);
  // Two boots failed after their records, once T3 had adopted their leases.
  const failed = markOf(owner, 6, EPOCH_1, "lease-1");
  expect(world.record(owner, continuous(history, failed))).toEqual(failed);
  expect(world.record(owner, continuous(failed, booted))).toEqual(booted);
  // An unowned catalog never takes a claim, recorded or opened.
  const adopted = markOf(owner, 8);
  expect(() => world.record(owner, continuous(booted, booted, true))).toThrow(
    expect.objectContaining({ code: "catalog-missing" }),
  );
  for (const [pre, post] of [
    [continuous(booted, booted, true), continuous(booted, adopted)],
    [continuous(booted, booted), continuous(booted, adopted, true)],
  ] as const) {
    expect
      .soft(() => world.open(owner, writer, { pre, post }, false))
      .toThrow(expect.objectContaining({ code: "catalog-missing" }));
  }
  expect(world.peek()).toEqual(booted);
  const catalog = world.open(owner, writer, {
    pre: continuous(booted, booted),
    post: continuous(booted, adopted),
  });
  expect(world.peek(owner)).toEqual(adopted);
  expect(catalog.inspect()).toMatchObject({ epoch: 3, leaseEpoch: "lease-3" });
  // A repeated create request finds the file and cannot start again from the first history.
  expect(() => world.record(owner, continuous(null, history), true)).toThrow(
    expect.objectContaining({ code: "control-unproven" }),
  );
  expect(world.peek(owner)).toEqual(adopted);
});

it("advances its own mark only from the stored mark and never behind a superseding owner", () => {
  using world = makeWorld();
  using writer = world.native();
  let held = true;
  const owner = lease(EPOCH_1, () => held);
  const created = adoptionOf(null, owner);
  const catalog = world.open(owner, writer, created);
  const stored = created.post.latest;
  const stop = markOf(owner, 2, EPOCH_1, "lease-1", "stop-1");
  const release = markOf(owner, 5, EPOCH_1, "lease-1", "release-1");
  const later = markOf(owner, 6, EPOCH_1, "lease-1", "later");
  using data = world.raw();
  const version = () => data.prepare("PRAGMA data_version").get()!.data_version;
  expect(catalog.advance(continuous(stored, stop))).toEqual({ outcome: "advanced", mark: stop });
  expect(world.peek()).toEqual(stop);
  const at = version();
  expect(catalog.advance(continuous(stop, stop))).toEqual({ outcome: "unchanged", mark: stop });
  const refusals: Array<[string, ControlContinuity]> = [
    // An earlier observation, as when another read raced this one; its owner ordinal still matches.
    ["control-unproven", continuous(stored, release)],
    ["control-unproven", continuous(null, release)],
    [
      "control-unproven",
      continuous({ ...stop, instanceId: "instance-2" }, { ...release, instanceId: "instance-2" }),
    ],
    [
      "control-unproven",
      continuous(stop, { ...release, storeIncarnation: "intake-incarnation-2" }),
    ],
    ["control-unproven", continuous(stop, stored)],
    ["control-unproven", continuous(stop, { ...stop, digest: sha("other") })],
    ["control-unproven", { outcome: "regressed" } as ControlContinuity],
    ["control-unproven", { outcome: "regressed", checked: { ...stop, ownerOrdinal: 3 } }],
    ["control-rewound", { outcome: "regressed", checked: stop }],
    ["control-forked", { outcome: "forked", checked: stop }],
    ["control-unproven", { outcome: "exhausted", checked: stop }],
    // T3 adopted a successor after this owner's mark.
    ["stale-owner", continuous(stop, markOf(lease(EPOCH_2), 6))],
  ];
  for (const [code, observation] of refusals) {
    expect.soft(() => catalog.advance(observation)).toThrow(expect.objectContaining({ code }));
  }
  expect(version()).toBe(at);
  expect(catalog.advance(continuous(stop, release))).toEqual({
    outcome: "advanced",
    mark: release,
  });
  held = false;
  expect(() => catalog.advance(continuous(release, later))).toThrow(
    expect.objectContaining({ code: "stale-owner" }),
  );
  held = true;
  const next = adoptionOf(release, lease(EPOCH_2));
  world.open(lease(EPOCH_2), writer, next);
  expect(() => catalog.advance(continuous(release, later))).toThrow(
    expect.objectContaining({ code: "stale-owner" }),
  );
  expect(world.peek()).toEqual(next.post.latest);
});

it("reads the stored mark passively under the lease and tells a missing catalog from an unsafe or replaced one", () => {
  using world = makeWorld();
  using writer = world.native();
  const losing = () => {
    let calls = 0;
    return () => ++calls === 1;
  };
  expect(world.peek()).toBeNull();
  for (const holds of [false, losing()]) {
    expect
      .soft(() => world.peek(lease(EPOCH_1, holds)))
      .toThrow(expect.objectContaining({ code: "stale-owner" }));
  }
  NodeFS.writeFileSync(world.catalogPath + "-wal", "orphaned", { mode: 0o600 });
  expect(() => world.peek()).toThrow(expect.objectContaining({ code: "not-a-catalog" }));
  NodeFS.rmSync(world.catalogPath + "-wal");
  expect(catalogFiles(world)).toEqual([]);

  // A recorded new instance has no owner yet, and its mark is the history it observed.
  expect(world.record(lease(EPOCH_1), FIRST.pre)).toEqual(FIRST.pre.latest);
  expect(world.peek()).toEqual(FIRST.pre.latest);
  const catalog = world.open(lease(EPOCH_1), writer);
  expect(world.peek()).toEqual(FIRST.post.latest);
  expect(
    readFactoryCatalogMark({
      path: world.catalogPath,
      instanceId,
      intakeIncarnation: INCARNATION,
      holdsLease() {
        return this.path === world.catalogPath;
      },
    }),
  ).toEqual(FIRST.post.latest);
  expect(() =>
    readFactoryCatalogMark({
      path: world.catalogPath,
      instanceId: "instance-2",
      intakeIncarnation: INCARNATION,
      holdsLease: () => true,
    }),
  ).toThrow(expect.objectContaining({ code: "wrong-instance" }));
  expect(() => world.peek(lease(EPOCH_1, true, "lease-1", "intake-incarnation-2"))).toThrow(
    expect.objectContaining({ code: "stale-incarnation" }),
  );
  catalog.close();
  const older = NodeFS.readFileSync(world.catalogPath);
  expect(() => world.peek(lease(EPOCH_1, losing()))).toThrow(
    expect.objectContaining({ code: "stale-owner" }),
  );
  expect(NodeFS.readFileSync(world.catalogPath).equals(older)).toBe(true);

  // A catalog restored over the path after the read is another file, and its earlier mark refuses the adoption.
  world.open(lease(EPOCH_2), writer).close();
  const newer = world.peek();
  for (const name of NodeFS.readdirSync(world.temp.path)) {
    if (name.startsWith("catalog.sqlite")) NodeFS.rmSync(NodePath.join(world.temp.path, name));
  }
  NodeFS.writeFileSync(world.catalogPath, older, { mode: 0o600 });
  expect(() => world.open(lease(3), writer, adoptionOf(newer, lease(3)))).toThrow(
    expect.objectContaining({ code: "control-unproven" }),
  );
  expect(NodeFS.readFileSync(world.catalogPath).equals(older)).toBe(true);
  expect(world.peek()).toEqual(FIRST.post.latest);
});

/** Real owner and Stop rows of a v2 control file, observed by T3's own reader in fresh transactions. */
function realControl() {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(V2_SCHEMA);
  db.prepare("INSERT INTO factory_intake_meta VALUES (1, ?)").run(INCARNATION);
  db.prepare("INSERT INTO factory_intake_instance VALUES (?, 0, 0, 0, 0, NULL)").run(instanceId);
  const next = (column: string) =>
    Number(
      db
        .prepare(`UPDATE factory_intake_instance SET ${column} = ${column} + 1 RETURNING ${column}`)
        .get()![column],
    );
  return {
    adopt: (epoch: string) => {
      const sequence = next("last_sequence");
      const ordinal = db
        .prepare(
          "UPDATE factory_intake_instance SET owner_ordinal = owner_ordinal + 1, owner_epoch = ? RETURNING owner_ordinal",
        )
        .get(epoch)?.owner_ordinal;
      db.prepare("INSERT INTO factory_intake_owner VALUES (?, ?, ?, ?)").run(
        instanceId,
        Number(ordinal),
        epoch,
        sequence,
      );
    },
    stop: (stopId: string) => {
      const sequence = next("last_sequence");
      db.prepare("INSERT INTO factory_intake_stop VALUES (?, ?, ?, ?, 'person', 'person-1')").run(
        instanceId,
        stopId,
        next("last_generation"),
        sequence,
      );
    },
    /** An in-place restore of the control file to just before its latest Stop. */
    unstop: (stopId: string) => {
      db.prepare("DELETE FROM factory_intake_stop WHERE stop_id = ?").run(stopId);
      db.exec(
        "UPDATE factory_intake_instance SET last_sequence = last_sequence - 1, last_generation = last_generation - 1",
      );
    },
    observe: (prior: ControlMark | null) => {
      db.exec("BEGIN");
      try {
        return controlProof(db, INCARNATION).continuityOf(instanceId, prior, 100);
      } finally {
        db.exec("ROLLBACK");
      }
    },
    [Symbol.dispose]: () => db.close(),
  };
}
const latestOf = (observation: ControlContinuity) => {
  if (observation.outcome !== "continuous")
    throw new Error(`Not continuous: ${observation.outcome}`);
  return observation.latest;
};

it("records each real first observation before adoption, so a Stop lost after it blocks every later boot", () => {
  using world = makeWorld();
  using writer = world.native();
  using control = realControl();
  const boot = (owner: FactoryCatalogOwner, restore = () => {}) => {
    const pre = control.observe(world.peek(owner));
    world.record(owner, pre);
    restore();
    control.adopt(owner.leaseEpoch);
    return { pre, post: control.observe(latestOf(pre)) };
  };
  const catalog = world.open(lease(EPOCH_1), writer, boot(lease(EPOCH_1)), false);
  expect(world.peek()).toMatchObject({ sequence: 1, ownerOrdinal: 1, ownerEpoch: "lease-1" });
  control.stop("stop-1");
  expect(catalog.advance(control.observe(world.peek()))).toMatchObject({
    outcome: "advanced",
    mark: { sequence: 2, ownerOrdinal: 1 },
  });
  // The next boot records a second Stop that an in-place restore drops before T3 adopts the next lease.
  control.stop("stop-2");
  const stored = world.peek();
  const lost = boot(lease(EPOCH_2), () => control.unstop("stop-2"));
  expect(lost.post.outcome).toBe("forked");
  const recorded = world.peek();
  expect.soft(recorded).toEqual(latestOf(lost.pre));
  expect.soft(recorded).toMatchObject({ sequence: 3, ownerOrdinal: 1, ownerEpoch: "lease-1" });
  const before = files(world);
  expect(() => world.open(lease(EPOCH_2), writer, lost, false)).toThrow(
    expect.objectContaining({ code: "control-forked" }),
  );
  // From the earlier mark the restored history is continuous, but that mark no longer proves anything.
  const late = control.observe(stored);
  expect(late.outcome).toBe("continuous");
  expect(() =>
    world.open(lease(EPOCH_2), writer, { pre: late, post: control.observe(latestOf(late)) }),
  ).toThrow(expect.objectContaining({ code: "control-unproven" }));
  // Every later boot, with the same lease or a new one, starts from the record and stops before adoption,
  // where a boot from the older mark would adopt and open.
  expect
    .soft(() => world.record(lease(EPOCH_2), control.observe(world.peek())))
    .toThrow(expect.objectContaining({ code: "control-forked" }));
  expect(() => world.open(lease(3), writer, boot(lease(3)), false)).toThrow(
    expect.objectContaining({ code: "control-forked" }),
  );
  expect(files(world)).toEqual(before);
  expect(world.peek()).toEqual(recorded);
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });

  // A new instance that records a Stop and exits: the restored history cannot be recreated from empty.
  using fresh = makeWorld();
  using again = realControl();
  again.stop("stop-1");
  const first = again.observe(null);
  expect(fresh.record(lease(EPOCH_1), first)).toEqual(latestOf(first));
  again.unstop("stop-1");
  expect(() => fresh.record(lease(EPOCH_1), again.observe(fresh.peek()))).toThrow(
    expect.objectContaining({ code: "control-rewound" }),
  );
  expect(() => fresh.record(lease(EPOCH_1), again.observe(null), true)).toThrow(
    expect.objectContaining({ code: "control-unproven" }),
  );
  again.adopt("lease-1");
  const post = again.observe(latestOf(again.observe(null)));
  expect(() =>
    fresh.open(lease(EPOCH_1), fresh.native(), { pre: again.observe(null), post }, false),
  ).toThrow(expect.objectContaining({ code: "control-unproven" }));
  expect(fresh.peek()).toEqual(latestOf(first));
});

it("keeps two factories on one worker and lets only scheduler provenance allocate a fresh side", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world, "factory-a", "factory-b");
  const deliver = (
    factoryId: string,
    requestId: string,
    targetReservation: string,
    through = gate(factoryId),
    sequence?: number,
  ) =>
    catalog.deliver(
      input({
        factoryId,
        revisionId: `rev-${factoryId.slice(-1)}1`,
        requestId,
        targetReservation,
        actor: requestId.startsWith("occurrence")
          ? { kind: "schedule", id: "schedule-1" }
          : { kind: "person", id: "person-1" },
        ...(sequence === undefined ? {} : { sequence }),
      }),
      through,
    );
  // Saved before the side's opening occurrence (sequence 4); each keeps its claim across every phase below.
  const early = [
    input({ actor: { kind: "agent", id: "agent-1" }, targetReservation: "side:nightly-1" }),
    input({
      requestId: "steer-1",
      sequence: 3,
      delivery: "steer",
      targetReservation: "side:nightly-1",
    }),
  ];
  const invalidTarget = { outcome: "refused", reason: "invalid-target" };
  let asked = 0;
  writer.pause = (point) => {
    if (point === "enter") asked++;
  };
  /** The answer before the side existed, with no catalog row, native write or writer call. */
  const withoutWrites = async (attempts: ReadonlyArray<() => Promise<unknown>>) => {
    const before = { catalog: catalog.inspect(), native: writer.counts(), commits: writer.commits };
    const calls = asked;
    const results = [];
    for (const attempt of attempts) results.push(await attempt());
    expect({
      catalog: catalog.inspect(),
      native: writer.counts(),
      commits: writer.commits,
    }).toEqual(before);
    expect(asked).toBe(calls);
    return results;
  };
  // An occurrence without the grant naming its reservation waits; no one else can allocate a side at all.
  for (const through of [gate(), scheduled("other")]) {
    expect(await deliver("factory-a", "occurrence-1", "side:nightly-1", through)).toEqual({
      outcome: "deferred",
      reason: "missing-grant",
    });
  }
  for (const through of [gate(), scheduled("nightly-1")]) {
    for (const saved of early) {
      expect(await catalog.deliver(saved, through)).toEqual(invalidTarget);
    }
    expect(await deliver("factory-a", "person-1", "side:nightly-1", through)).toEqual({
      outcome: "refused",
      reason: "invalid-target",
    });
  }
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  expect(deliveryRows(world)).toEqual([]);
  const allocation = scheduled("nightly-1");
  const pending = await deliver("factory-a", "occurrence-1", "side:nightly-1", {
    ...allocation,
    recheck: () => "stopped",
  });
  expect(pending).toEqual({ outcome: "deferred", reason: "stopped" });
  const reserved = catalog.inspect();
  for (const kind of ["person", "agent", "schedule"] as const) {
    const other = input({
      requestId: "waiting-" + kind,
      sequence: 20 + ["person", "agent", "schedule"].indexOf(kind),
      actor: { kind, id: "another" },
      targetReservation: "side:nightly-1",
    });
    for (const through of [gate(), allocation]) {
      const expected =
        kind === "schedule" && through.grant?.scheduleReservation === undefined
          ? "missing-grant"
          : "side-pending";
      expect
        .soft(await catalog.deliver(other, through))
        .toEqual({ outcome: "deferred", reason: expected });
    }
  }
  expect.soft(await deliver("factory-a", "occurrence-1", "side:nightly-1", gate())).toEqual({
    outcome: "deferred",
    reason: "missing-grant",
  });
  // Reserved but unbound, a receipt saved before the opener keeps its earlier answer instead of waiting.
  const earlier = (through: Gate) => [
    ...early.map((saved) => () => catalog.deliver(saved, through)),
    () => deliver("factory-a", "request-2", "side:nightly-1", through),
  ];
  for (const through of [gate(), allocation]) {
    expect(await withoutWrites(earlier(through))).toEqual([
      invalidTarget,
      invalidTarget,
      invalidTarget,
    ]);
  }
  expect(catalog.inspect()).toEqual(reserved);
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  const side = await deliver("factory-a", "occurrence-1", "side:nightly-1", allocation);
  expect(catalog.inspect().conversations).toEqual([
    expect.objectContaining({ factoryId: "factory-a", role: "side", reservationId: "nightly-1" }),
  ]);
  if (side.outcome !== "accepted") throw new Error(side.outcome);
  // A binding aliased to another conversation admits nothing, and the reserved delivery waits under its ID.
  writer.aliasConversation = side.delivery.nativeConversationId;
  expect(await deliver("factory-a", "person-1", "main")).toEqual({
    outcome: "deferred",
    reason: "recovery-pending",
  });
  expect(writer.counts()).toEqual({ conversations: 2, submissions: 1 });
  const aliased = catalog.inspect().deliveries.find((d) => d.requestId === "person-1")!;
  writer.aliasConversation = undefined;
  const main = await deliver("factory-a", "person-1", "main");
  expect(main).toMatchObject({ delivery: { deliveryId: aliased.deliveryId } });
  const sideAgain = await deliver("factory-a", "occurrence-2", "side:nightly-1");
  // Bound, the same early receipts and retained claims still get their earlier answer. A Stop or a missing
  // workspace still only waits.
  for (const [through, reason] of [
    [{ control: held(1) }, "stopped"],
    [{ workspace: "missing" }, "workspace-missing"],
  ] as const) {
    expect(
      await deliver("factory-a", "request-2", "side:nightly-1", gate("factory-a", through)),
    ).toEqual({ outcome: "deferred", reason });
  }
  for (const through of [gate(), allocation]) {
    expect(await withoutWrites(earlier(through))).toEqual([
      invalidTarget,
      invalidTarget,
      invalidTarget,
    ]);
  }
  // A person may follow up on a side once an occurrence has bound it, with a receipt saved after the opener.
  const personOnSide = await deliver("factory-a", "person-3", "side:nightly-1", gate(), 12);
  const otherMain = await deliver("factory-b", "person-2", "main");
  const otherSide = await deliver(
    "factory-b",
    "occurrence-3",
    "side:nightly-1",
    scheduled("nightly-1", "factory-b"),
  );
  const placed = [side, main, sideAgain, otherMain, otherSide, personOnSide].map((result) => {
    if (result.outcome !== "accepted") throw new Error(result.outcome);
    return result.delivery;
  });
  expect(placed.map((d) => [d.factoryId, d.role, d.reservationId])).toEqual([
    ["factory-a", "side", "nightly-1"],
    ["factory-a", "main", "main"],
    ["factory-a", "side", "nightly-1"],
    ["factory-b", "main", "main"],
    ["factory-b", "side", "nightly-1"],
    ["factory-a", "side", "nightly-1"],
  ]);
  for (const again of [placed[2]!, placed[5]!]) {
    expect(again.conversationId).toBe(placed[0]!.conversationId);
    expect(again.nativeConversationId).toBe(placed[0]!.nativeConversationId);
  }
  expect(new Set(placed.map((d) => d.conversationId)).size).toBe(4);
  expect(new Set(placed.map((d) => d.nativeConversationId)).size).toBe(4);
  expect(new Set(placed.map((d) => d.nativeRequestId)).size).toBe(6);
  expect(writer.counts()).toEqual({ conversations: 4, submissions: 6 });
  // A receipt saved after the opener but before a more recent join still joins: this is no general order rule.
  expect(await deliver("factory-a", "person-4", "side:nightly-1", gate(), 10)).toMatchObject({
    outcome: "accepted",
    delivery: { conversationId: placed[0]!.conversationId },
  });

  // A side named main is its own conversation in each factory, opened by its own occurrence.
  const mainSide = scheduled("main");
  expect(
    await deliver(
      "factory-a",
      "occurrence-main",
      "side:main",
      { ...mainSide, recheck: () => "stopped" },
      40,
    ),
  ).toEqual({ outcome: "deferred", reason: "stopped" });
  // An older occurrence with the same grant never joins the side its successor opened, reserved or bound.
  const beforeMainSide = (through: Gate) => [
    () => deliver("factory-a", "person-main", "side:main", through, 30),
    () => deliver("factory-a", "occurrence-old", "side:main", through, 35),
  ];
  const missingGrant = { outcome: "deferred", reason: "missing-grant" };
  for (const through of [gate(), mainSide]) {
    expect(await withoutWrites(beforeMainSide(through))).toEqual([invalidTarget, missingGrant]);
  }
  expect(await deliver("factory-a", "occurrence-main", "side:main", mainSide, 40)).toMatchObject({
    outcome: "accepted",
  });
  for (const through of [gate(), mainSide]) {
    expect(await withoutWrites(beforeMainSide(through))).toEqual([invalidTarget, missingGrant]);
  }
  // Factory main keeps taking receipts saved before the side named main opened.
  expect(await deliver("factory-a", "person-main-32", "main", gate(), 32)).toMatchObject({
    outcome: "accepted",
    delivery: { conversationId: placed[1]!.conversationId },
  });
  // The other factory's side main opens later; its earlier receipt is refused despite factory-a's opener.
  const otherMainSide = scheduled("main", "factory-b");
  expect(
    await deliver("factory-b", "occurrence-main-b", "side:main", otherMainSide, 50),
  ).toMatchObject({ outcome: "accepted" });
  expect(
    await withoutWrites([
      () => deliver("factory-b", "person-main-b", "side:main", gate("factory-b"), 45),
    ]),
  ).toEqual([invalidTarget]);
  const joins = [
    await deliver("factory-a", "person-main-46", "side:main", gate(), 46),
    await deliver("factory-b", "person-main-55", "side:main", gate("factory-b"), 55),
  ].map((result) => {
    if (result.outcome !== "accepted") throw new Error(result.outcome);
    return result.delivery;
  });
  const sides = catalog.inspect().conversations.filter((c) => c.reservationId === "main");
  expect(sides.map((c) => [c.factoryId, c.role])).toEqual([
    ["factory-a", "main"],
    ["factory-b", "main"],
    ["factory-a", "side"],
    ["factory-b", "side"],
  ]);
  expect(joins.map((d) => d.conversationId)).toEqual([
    sides[2]!.conversationId,
    sides[3]!.conversationId,
  ]);
  expect(writer.counts()).toEqual({ conversations: 6, submissions: 12 });
  // The grant of one factory never delivers to the other.
  expect(
    await catalog.deliver(
      input({ factoryId: "factory-b", revisionId: "rev-b1", requestId: "request-3" }),
      gate("factory-a"),
    ),
  ).toEqual({ outcome: "deferred", reason: "missing-grant" });
  catalog.close();
});

/** Missing, malformed or foreign claims, and claims by any other owner than `owner` or an earlier one. */
const unclaimed = (saved: FactorySavedInput, owner = lease(EPOCH_1)) => {
  const { claimOwner, disposition } = claimBy(owner, saved);
  const malformed = (value: unknown) => value as FactoryReceiptClaim;
  return [
    null,
    malformed(undefined),
    malformed({}),
    malformed("claimed"),
    malformed({ claimOwner }),
    malformed({ disposition }),
    ...[
      { instanceId: "instance-2" },
      { storeIncarnation: "intake-incarnation-2" },
      // A future owner, and this owner's ordinal under another lease.
      { ordinal: 9, epoch: "lease-9" },
      { epoch: "lease-other" },
      { ordinal: 0 },
      { ordinal: 1.5 },
      { ordinal: "1" },
      { epoch: undefined },
    ].map((change) => malformed({ disposition, claimOwner: { ...claimOwner, ...change } })),
    ...[
      { receiptId: "receipt-other" },
      { sequence: saved.sequence + 1 },
      { state: "saved" },
      { state: "acknowledged" },
      { state: "refused" },
      { state: undefined },
    ].map((change) => malformed({ claimOwner, disposition: { ...disposition, ...change } })),
  ];
};

it("defers without new work while stopped, held, ungranted, stale, waiting on a dependency or pending a revision", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const saved = input();
  const copy = structuredClone(saved);
  const cases: Array<[FactorySavedInput, Gate, string]> = [
    [saved, gate("factory-a", { control: held(1) }), "stopped"],
    // A hold stamp the current control has not released still defers, though that control holds nothing.
    [REAL_F1_HELD_SIDE, scheduled("nightly-1"), "stopped"],
    [saved, gate("factory-a", { grant: null }), "missing-grant"],
    [
      saved,
      gate("factory-a", {
        grant: { instanceId: "other", factoryId: "factory-a", operation: "deliver" },
      }),
      "missing-grant",
    ],
    [saved, gate("factory-a", { workspace: "missing" }), "workspace-missing"],
    [input({ revisionId: "rev-pending" }), gate(), "revision-pending"],
    [saved, gate("factory-a", { grant: null, claim: null }), "missing-grant"],
    // Only this adopted owner's own claim of exactly this receipt opens delivery; anything else waits for recovery.
    ...unclaimed(saved).map((claim): [FactorySavedInput, Gate, string] => [
      saved,
      gate("factory-a", { claim }),
      "recovery-pending",
    ]),
  ];
  for (const [receipt, blocked, reason] of cases) {
    expect(await catalog.deliver(receipt, blocked)).toEqual({ outcome: "deferred", reason });
  }
  expect(deliveryRows(world)).toEqual([]);
  // A lease lost after the reservation stops before the native writer and before any acknowledgement.
  using lossy = world.native();
  let calls = 0;
  // Two checks each for the passive read and the record, one for the open and one before the reservation.
  const dropping = world.open(
    lease(EPOCH_1, () => ++calls <= 6),
    lossy,
  );
  expect(await dropping.deliver(saved, gate())).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  expect(lossy.commits).toBe(0);
  expect(deliveryRows(world)).toEqual([{ state: "reserved" }]);
  const adopted = world.open(lease(EPOCH_2), writer);
  expect(await catalog.deliver(saved, gate())).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  expect(catalog.define(definition("factory-a", "rev-a2", "rev-a1"))).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  expect(saved).toEqual(copy);

  // The earlier owner's reservation keeps its IDs: deferred while held, and recovery only once released.
  const untouched = adopted.inspect();
  expect(await adopted.deliver(saved, gate("factory-a", { control: held(1) }))).toEqual({
    outcome: "deferred",
    reason: "stopped",
  });
  expect(await adopted.deliver(saved, gate())).toEqual({
    outcome: "deferred",
    reason: "recovery-pending",
  });
  expect(adopted.inspect()).toEqual(untouched);
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  // Work the adopted owner claims is accepted, and the outcome stays readable under a later Stop.
  const fresh = input({ requestId: "request-2" });
  const resumed = await adopted.deliver(fresh, gate());
  expect(resumed).toMatchObject({ outcome: "accepted" });
  expect(await adopted.deliver(fresh, gate("factory-a", { control: held(2, 1) }))).toEqual({
    ...resumed,
    outcome: "replayed",
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
  for (const handle of [dropping, adopted, catalog]) handle.close();
});

it("admits a receipt stamped during earlier Stops only when T3's current control releases its stamp", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const person = input({ heldByGeneration: 1 });
  const occurrence = input({
    requestId: "occurrence-1",
    actor: { kind: "schedule", id: "schedule-1" },
    heldByGeneration: 1,
  });
  const fresh = input({ requestId: "request-2" });
  const newest = input({ requestId: "request-3", heldByGeneration: 3 });
  const malformed = (control: unknown) => control as FactoryHoldControl;
  const through = (control: FactoryHoldControl | null) => gate("factory-a", { control });
  // Held, older than the stamp, foreign, missing, contradictory or not a safe integer: nothing is reserved.
  const blocked: Array<[FactorySavedInput, FactoryHoldControl | null]> = [
    ...[person, occurrence].flatMap((saved) =>
      [
        held(1),
        released(0),
        held(3),
        held(3, 1),
        { ...released(1), instanceId: "instance-2" },
        null,
        malformed(undefined),
        malformed({ ...released(1), holdGeneration: 0 }),
        malformed({ ...released(1), holdGeneration: 1 }),
        released(NaN),
        released(Infinity),
        malformed({ ...released(2), releasedGeneration: 1 }),
        malformed({ ...released(1), releasedGeneration: 2 }),
        malformed({ ...released(1), holdGeneration: undefined }),
        malformed({ ...released(1), generation: "1" }),
        released(1.5),
        released(2 ** 53),
      ].map((control): [FactorySavedInput, FactoryHoldControl | null] => [saved, control]),
    ),
    [fresh, released(-1)],
    [fresh, held(1)],
    [newest, released(2)],
  ];
  for (const [saved, control] of blocked) {
    expect(await catalog.deliver(saved, through(control))).toEqual({
      outcome: "deferred",
      reason: "stopped",
    });
  }
  expect(deliveryRows(world)).toEqual([]);
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });

  // Generation 0 admits an unstamped receipt.
  expect(await catalog.deliver(fresh, through(released(0)))).toMatchObject({ outcome: "accepted" });
  // A Stop committed after the snapshot wins at the native step and keeps the reservation.
  expect(
    await catalog.deliver(
      person,
      gate("factory-a", { control: released(1), recheck: () => "stopped" }),
    ),
  ).toEqual({ outcome: "deferred", reason: "stopped" });
  const reserved = catalog.inspect().deliveries.find((d) => d.requestId === person.requestId)!;
  expect(reserved.state).toBe("reserved");
  // Admitted after Resume, with the reply lost; a later Stop gates the reserved row even across reopen.
  await interrupt(catalog, writer, person, "after-admit", through(released(1)));
  catalog.close();
  const reopened = world.open(lease(EPOCH_1), writer);
  expect(await reopened.deliver(person, through(held(2, 1)))).toEqual({
    outcome: "deferred",
    reason: "stopped",
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 2 });
  const recovered = await reopened.deliver(person, through(released(2)));
  expect(recovered).toMatchObject({
    outcome: "accepted",
    delivery: { deliveryId: reserved.deliveryId, nativeRequestId: reserved.nativeRequestId },
  });
  // An accepted receipt replays under a new hold; the stamp and fingerprint never change.
  expect(await reopened.deliver(person, through(held(3, 2)))).toEqual({
    ...recovered,
    outcome: "replayed",
  });
  expect(
    await reopened.deliver({ ...person, heldByGeneration: null }, through(released(3))),
  ).toMatchObject({ outcome: "conflict" });
  // A later release covers every earlier stamp, for queued human and scheduled input alike.
  for (const saved of [
    occurrence,
    newest,
    input({ requestId: "person-2", heldByGeneration: 1, actor: { kind: "agent", id: "agent-1" } }),
    input({ requestId: "occurrence-2" }),
  ]) {
    expect(await reopened.deliver(saved, through(released(3)))).toMatchObject({
      outcome: "accepted",
    });
  }
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 6 });
  reopened.close();
});

/** Read authority for exactly one receipt. F8a issues it; this fixture only scopes it. */
const reader =
  (saved: FactorySavedInput, overrides: Partial<FactoryLookupGrant> = {}) =>
  (): FactoryLookupGrant => ({
    instanceId,
    factoryId: saved.factoryId,
    receiptId: saved.receiptId,
    operation: "lookupReceipt",
    ...overrides,
  });

it("looks up a held reservation whose reply was lost, read-only and only for a reader of that exact receipt", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const occurrence = input({
    requestId: "occurrence-1",
    targetReservation: "side:nightly-1",
    actor: { kind: "schedule", id: "schedule-1" },
  });
  const follow = input({ requestId: "person-1", targetReservation: "side:nightly-1" });
  const absent = (deliveryId: string | null = null) => ({ outcome: "absent", deliveryId });
  const denied = { outcome: "deferred", reason: "missing-grant" };
  // Nothing reserved, an unallocated side included: explicit absence, and asking reserves nothing.
  for (const saved of [input(), occurrence, follow]) {
    expect(await catalog.lookupReceipt(saved, () => null)).toEqual(denied);
    expect(await catalog.lookupReceipt(saved, reader(saved))).toEqual(absent());
  }
  expect(deliveryRows(world)).toEqual([]);
  // A pending side: the occurrence is reserved with no native write, and its follow-up is not reserved at all.
  expect(
    await catalog.deliver(occurrence, { ...scheduled("nightly-1"), recheck: () => "stopped" }),
  ).toEqual({ outcome: "deferred", reason: "stopped" });
  const [pending] = catalog.inspect().deliveries;
  expect(await catalog.lookupReceipt(occurrence, reader(occurrence))).toEqual(
    absent(pending!.deliveryId),
  );
  for (const other of [
    input({ sequence: occurrence.sequence }),
    input({ requestId: occurrence.requestId, receiptId: "probe" }),
    input({ factoryId: "factory-b", requestId: occurrence.requestId }),
  ]) {
    expect.soft(await catalog.lookupReceipt(other, reader(other))).toEqual({ outcome: "conflict" });
  }
  // A reservation whose request digest is not this receipt's proves nothing, not even an absence.
  const db = world.raw();
  const digest = String(
    db.prepare("SELECT native_digest FROM factory_delivery").get()!.native_digest,
  );
  db.prepare("UPDATE factory_delivery SET native_digest = ?").run(sha("other"));
  expect(await catalog.lookupReceipt(occurrence, reader(occurrence))).toEqual({
    outcome: "refused",
    reason: "ambiguous",
    deliveryId: pending!.deliveryId,
  });
  db.prepare("UPDATE factory_delivery SET native_digest = ?").run(digest);
  db.exec("UPDATE factory_conversation SET reservation_id = 'different-side'");
  expect.soft(await catalog.lookupReceipt(occurrence, reader(occurrence))).toMatchObject({
    outcome: "refused",
    reason: "ambiguous",
  });
  db.exec("UPDATE factory_conversation SET reservation_id = 'nightly-1'");
  db.close();
  expect(await catalog.deliver(follow, gate())).toEqual({
    outcome: "deferred",
    reason: "side-pending",
  });
  expect(await catalog.lookupReceipt(follow, reader(follow))).toEqual(absent());

  // The native commit lands, its reply is lost, and a Stop holds the instance across a clean reopen.
  await interrupt(catalog, writer, occurrence, "after-admit", scheduled("nightly-1"));
  catalog.close();
  // The same owner reopens without rewriting its owner row.
  const guard = world.raw();
  guard.exec(
    "CREATE TRIGGER no_rewrite BEFORE UPDATE ON factory_catalog_meta BEGIN SELECT RAISE(ABORT, 'rewrite'); END",
  );
  let holds = true;
  const reopened = world.open(
    lease(EPOCH_1, () => holds),
    writer,
  );
  guard.exec("DROP TRIGGER no_rewrite");
  guard.close();
  expect(
    await reopened.deliver(occurrence, { ...scheduled("nightly-1"), control: held(1) }),
  ).toEqual({ outcome: "deferred", reason: "stopped" });
  const before = { catalog: reopened.inspect(), native: writer.counts(), commits: writer.commits };
  const found = await reopened.lookupReceipt(occurrence, reader(occurrence));
  if (found.outcome !== "found") throw new Error(found.outcome);
  expect(await reopened.deliver(follow, gate())).toEqual({
    outcome: "deferred",
    reason: "side-pending",
  });
  expect.soft(found).toEqual({
    outcome: "found",
    inputStatus: "queued",
    state: "reserved",
    delivery: expect.objectContaining({
      deliveryId: pending!.deliveryId,
      receiptId: occurrence.receiptId,
      role: "side",
      reservationId: "nightly-1",
      nativeRequestId: pending!.nativeRequestId,
      nativeConversationId: 1,
      nativeSubmissionId: 1,
    }),
  });
  // Only a reader of this exact instance, factory and receipt learns anything.
  for (const scope of [
    () => null,
    reader(occurrence, { receiptId: follow.receiptId }),
    reader(occurrence, { factoryId: "factory-b" }),
    reader(occurrence, { instanceId: "instance-2" }),
    reader(occurrence, { operation: "deliver" as "lookupReceipt" }),
  ]) {
    expect(await reopened.lookupReceipt(occurrence, scope)).toEqual(denied);
  }
  // The saved receipt must still prove its own fields and its key.
  expect(
    await reopened.lookupReceipt(resaved({ ...occurrence, body: "Changed\n" }), reader(occurrence)),
  ).toEqual({ outcome: "conflict", deliveryId: pending!.deliveryId });
  expect(
    await reopened.lookupReceipt({ ...occurrence, releaseEligible: true }, reader(occurrence)),
  ).toEqual({ outcome: "refused", reason: "invalid-receipt" });
  // Authority revoked, the lease lost or a newer owner adopted while the read waits: nothing is disclosed.
  let granted = true;
  writer.pause = (point) => {
    if (point === "between") granted = false;
  };
  expect(
    await reopened.lookupReceipt(occurrence, () => (granted ? reader(occurrence)() : null)),
  ).toEqual(denied);
  const stale = { outcome: "deferred", reason: "stale-owner" };
  writer.pause = (point) => {
    if (point === "between") holds = false;
  };
  expect(await reopened.lookupReceipt(occurrence, reader(occurrence))).toEqual(stale);
  holds = true;
  let adopted: Catalog | undefined;
  writer.pause = (point) => {
    if (point === "between") adopted = world.open(lease(EPOCH_2), writer);
  };
  expect(await reopened.lookupReceipt(occurrence, reader(occurrence))).toEqual(stale);
  writer.pause = null;
  for (const saved of [occurrence, follow]) {
    expect(await reopened.lookupReceipt(saved, reader(saved))).toEqual(stale);
  }
  expect(writer.counts()).toEqual(before.native);
  expect(writer.commits).toBe(before.commits);
  expect
    .soft(adopted!.inspect())
    .toEqual({ ...before.catalog, epoch: EPOCH_2, leaseEpoch: "lease-2" });

  // Released, the next owner adopts the proven admission of the earlier claim with no native write. The earlier
  // claim of a follow-up with no reservation only waits. A follow-up the next owner claims joins that side only
  // when it was saved after the occurrence that opened it.
  const earlier = input({ requestId: "request-3", targetReservation: "side:nightly-1" });
  const refuseEarlier = async () => {
    const beforeEarlier = { catalog: adopted!.inspect(), commits: writer.commits };
    let asked = 0;
    writer.pause = (point) => {
      if (point === "enter") asked++;
    };
    for (const through of [gate(), gate(), scheduled("nightly-1")]) {
      expect(await adopted!.deliver(earlier, through)).toEqual({
        outcome: "refused",
        reason: "invalid-target",
      });
    }
    writer.pause = null;
    expect({ catalog: adopted!.inspect(), commits: writer.commits, asked }).toEqual({
      ...beforeEarlier,
      asked: 0,
    });
    expect(writer.counts()).toEqual(before.native);
  };
  await refuseEarlier();
  expect(await adopted!.deliver(occurrence, scheduled("nightly-1"))).toEqual({
    outcome: "accepted",
    delivery: found.delivery,
  });
  expect(writer.commits).toBe(before.commits);
  expect(await adopted!.lookupReceipt(occurrence, reader(occurrence))).toEqual({
    ...found,
    state: "accepted",
  });
  expect(await adopted!.deliver(follow, gate())).toEqual({
    outcome: "deferred",
    reason: "recovery-pending",
  });
  expect(writer.counts()).toEqual(before.native);
  await refuseEarlier();
  const joined = input({ requestId: "joined", sequence: 9, targetReservation: "side:nightly-1" });
  expect(await adopted!.deliver(joined, gate())).toMatchObject({
    outcome: "accepted",
    delivery: { nativeConversationId: 1 },
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 2 });

  // An acknowledgement the native store holds under other IDs, or not at all, is contradictory.
  const ambiguous = { outcome: "refused", reason: "ambiguous", deliveryId: pending!.deliveryId };
  const tampered = world.raw();
  tampered.prepare("UPDATE factory_delivery SET native_submission_id = 9 WHERE rowid = 1").run();
  expect(await adopted!.lookupReceipt(occurrence, reader(occurrence))).toEqual(ambiguous);
  tampered.prepare("UPDATE factory_delivery SET native_submission_id = 1 WHERE rowid = 1").run();
  tampered.close();
  writer.db.exec("UPDATE submission SET status = 'unknown' WHERE id = 1");
  expect.soft(await adopted!.lookupReceipt(occurrence, reader(occurrence))).toEqual(ambiguous);
  writer.db.exec("DELETE FROM submission WHERE id = 1");
  expect(await adopted!.lookupReceipt(occurrence, reader(occurrence))).toEqual(ambiguous);

  const next = input({ requestId: "person-2", targetReservation: "side:nightly-1" });
  const reservedNext = await interrupt(adopted!, writer, next, "after-conversation");
  expect(await adopted!.lookupReceipt(next, reader(next))).toEqual(absent(reservedNext.deliveryId));
  writer.pause = (point) => {
    if (point === "between") granted = false;
  };
  granted = true;
  expect(await adopted!.lookupReceipt(next, () => (granted ? reader(next)() : null))).toEqual(
    denied,
  );
  writer.pause = null;
  writer.db.exec("DELETE FROM conversation");
  expect(await adopted!.lookupReceipt(next, reader(next))).toEqual({
    outcome: "refused",
    reason: "ambiguous",
    deliveryId: reservedNext.deliveryId,
  });
});

it("never reserves or submits an earlier owner's claim and recovers only its exact native admission", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const side = (requestId: string) =>
    input({
      requestId,
      targetReservation: `side:${requestId}`,
      actor: { kind: "schedule", id: "schedule-1" },
    });
  const [cut, lost, accepted, unsent, occurrence, rolledBack] = [
    input(),
    input({ requestId: "request-2" }),
    input({ requestId: "request-3" }),
    input({ requestId: "person-1" }),
    side("occurrence-1"),
    side("occurrence-2"),
  ];
  const stopped = { outcome: "deferred", reason: "stopped" };
  const pending = { outcome: "deferred", reason: "recovery-pending" };
  // Owner 1 claims all six: two reserved with no native input, one admitted with its reply lost, one accepted and
  // two never reserved, one of them an occurrence whose side the catalog no longer has.
  expect(await catalog.deliver(cut, gate("factory-a", { recheck: () => "stopped" }))).toEqual(
    stopped,
  );
  await interrupt(catalog, writer, lost, "after-admit");
  const done = await catalog.deliver(accepted, gate());
  if (done.outcome !== "accepted") throw new Error(done.outcome);
  for (const saved of [unsent, rolledBack]) {
    expect(await catalog.deliver(saved, gate("factory-a", { control: held(1) }))).toEqual(stopped);
  }
  expect(
    await catalog.deliver(occurrence, {
      ...scheduled("occurrence-1"),
      recheck: () => "stopped",
    }),
  ).toEqual(stopped);
  const reserved = catalog.inspect().deliveries.find((d) => d.requestId === lost.requestId)!;

  let holds = true;
  const adopted = world.open(
    lease(EPOCH_2, () => holds),
    writer,
  );
  const before = { catalog: adopted.inspect(), native: writer.counts(), commits: writer.commits };
  const unchanged = () => {
    expect(adopted.inspect()).toEqual(before.catalog);
    expect(writer.counts()).toEqual(before.native);
    expect(writer.commits).toBe(before.commits);
  };
  for (const saved of [cut, unsent, rolledBack]) {
    expect
      .soft(await adopted.deliver(saved, scheduled(saved.targetReservation.slice(5))))
      .toEqual(pending);
  }
  // The scheduled owner's unbound side stays protected; with its grant the absent native input only waits.
  expect(await adopted.deliver(occurrence, gate())).toEqual({
    outcome: "deferred",
    reason: "missing-grant",
  });
  expect(await adopted.deliver(occurrence, scheduled("occurrence-1"))).toEqual(pending);
  // While held, even a provable or accepted earlier delivery keeps its row; a passive lookup still reads it.
  for (const saved of [cut, lost, accepted]) {
    expect(await adopted.deliver(saved, gate("factory-a", { control: held(1) }))).toEqual(stopped);
  }
  expect(await adopted.lookupReceipt(lost, reader(lost))).toMatchObject({
    outcome: "found",
    state: "reserved",
    delivery: { deliveryId: reserved.deliveryId },
  });
  // Missing, malformed or foreign facts, an owner-2 claim under lease 1, or ordinal 1 under lease 2: nothing.
  for (const claim of [
    ...unclaimed(lost, lease(EPOCH_2)),
    claimBy(lease(EPOCH_2, true, "lease-1"), lost),
    claimBy(lease(EPOCH_1, true, "lease-2"), lost),
  ]) {
    expect.soft(await adopted.deliver(lost, gate("factory-a", { claim }))).toEqual(pending);
  }
  // The earlier claim of a changed receipt still conflicts with its reservation.
  expect(await adopted.deliver(resaved({ ...lost, body: "changed" }), gate())).toEqual({
    outcome: "conflict",
    deliveryId: reserved.deliveryId,
  });
  unchanged();

  // A Stop, a revoked grant, a lost lease or a changed row while the native read waits: no acknowledgement.
  const db = world.raw();
  const races: Array<[(gate: Gate) => Gate, () => void, unknown]> = [
    [
      (g) => g,
      () =>
        db.prepare("UPDATE factory_delivery SET native_digest = ? WHERE rowid = 2").run(sha("x")),
      pending,
    ],
    [(g) => g, () => (holds = false), { outcome: "deferred", reason: "stale-owner" }],
  ];
  let late = false;
  for (const reason of ["stopped", "missing-grant"] as const) {
    races.push([
      (g) => ({ ...g, recheck: () => (late ? reason : null) }),
      () => (late = true),
      { outcome: "deferred", reason },
    ]);
  }
  const digest = String(
    db.prepare("SELECT native_digest FROM factory_delivery WHERE rowid = 2").get()!.native_digest,
  );
  for (const point of ["enter", "between"] as const) {
    for (const [through, step, expected] of races) {
      late = false;
      let reached = false;
      writer.pause = (at) => {
        if (at === point) {
          reached = true;
          step();
        }
      };
      expect.soft(await adopted.deliver(lost, through(gate()))).toEqual(expected);
      expect.soft(reached, point).toBe(true);
      writer.pause = null;
      holds = true;
      db.prepare("UPDATE factory_delivery SET native_digest = ? WHERE rowid = 2").run(digest);
      unchanged();
    }
  }
  // Native evidence that no longer proves the admission, or none at all, is unverifiable, never a refusal.
  const proof = String(
    writer.db
      .prepare("SELECT proof_json FROM submission WHERE request_key = ?")
      .get(reserved.nativeRequestId)!.proof_json,
  );
  writer.db
    .prepare(
      "UPDATE submission SET proof_json = json_set(proof_json, '$.receiptId', 'other') WHERE request_key = ?",
    )
    .run(reserved.nativeRequestId);
  expect(await adopted.deliver(lost, gate())).toEqual(pending);
  writer.db
    .prepare("UPDATE submission SET proof_json = ? WHERE request_key = ?")
    .run(proof, reserved.nativeRequestId);
  unchanged();

  // A newer owner adopted during the read retires this handle; it adopts the exact admission with the original IDs.
  let newer: Catalog | undefined;
  writer.pause = (at) => {
    if (at === "between") newer = world.open(lease(3), writer);
  };
  expect(await adopted.deliver(lost, gate())).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  writer.pause = null;
  db.exec(
    "CREATE TRIGGER no_rewrite BEFORE UPDATE ON factory_delivery WHEN OLD.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'rewrite'); END",
  );
  const [recovered, replay] = await Promise.all([
    newer!.deliver(lost, gate()),
    newer!.deliver(lost, gate()),
  ]);
  expect(recovered).toEqual({
    outcome: "accepted",
    delivery: expect.objectContaining({
      deliveryId: reserved.deliveryId,
      conversationId: reserved.conversationId,
      nativeRequestId: reserved.nativeRequestId,
      nativeConversationId: done.delivery.nativeConversationId,
    }),
  });
  expect(replay).toEqual({ ...recovered, outcome: "replayed" });
  const version = () => db.prepare("PRAGMA data_version").get()!.data_version;
  const beforeReplay = version();
  expect(await newer!.deliver(lost, gate())).toEqual({ ...recovered, outcome: "replayed" });
  // An accepted earlier delivery replays only while its native admission still proves it.
  expect(await newer!.deliver(accepted, gate())).toEqual({ ...done, outcome: "replayed" });
  expect(version()).toBe(beforeReplay);
  db.exec("DROP TRIGGER no_rewrite");
  const bind = db.prepare(
    "UPDATE factory_conversation SET native_conversation_id = ? WHERE conversation_id = ?",
  );
  writer.pause = (at) => {
    if (at === "between") bind.run(null, done.delivery.conversationId);
  };
  expect.soft(await newer!.deliver(accepted, gate())).toEqual(pending);
  writer.pause = null;
  bind.run(done.delivery.nativeConversationId, done.delivery.conversationId);
  const changeState = db.prepare(
    "UPDATE factory_delivery SET state = ?, native_conversation_id = ?, native_submission_id = ? WHERE delivery_id = ?",
  );
  writer.pause = (at) => {
    if (at === "between") changeState.run("reserved", null, null, done.delivery.deliveryId);
  };
  expect.soft(await newer!.deliver(accepted, gate())).toEqual(pending);
  writer.pause = null;
  changeState.run(
    "accepted",
    done.delivery.nativeConversationId,
    done.delivery.nativeSubmissionId,
    done.delivery.deliveryId,
  );
  const rewind = writer.db.prepare("UPDATE submission SET request_key = ? WHERE id = ?");
  rewind.run("rewound", done.delivery.nativeSubmissionId);
  expect(await newer!.deliver(accepted, gate())).toEqual(pending);
  rewind.run(done.delivery.nativeRequestId, done.delivery.nativeSubmissionId);
  expect(writer.commits).toBe(before.commits);
  expect(writer.counts()).toEqual(before.native);
  expect(deliveryRows(world)).toEqual([
    { state: "reserved" },
    { state: "accepted" },
    { state: "accepted" },
    { state: "reserved" },
  ]);

  // The current owner's own claim, decoded once, still delivers new work exactly once.
  const fresh = input({ requestId: "person-2" });
  const owned = claimBy(lease(3), fresh);
  let reads = 0;
  const shifting = {
    disposition: owned.disposition,
    get claimOwner() {
      return ++reads === 1 ? owned.claimOwner : { ...owned.claimOwner, instanceId: "instance-2" };
    },
  };
  expect(await newer!.deliver(fresh, gate("factory-a", { claim: shifting }))).toMatchObject({
    outcome: "accepted",
  });
  expect(reads).toBe(1);
  expect(writer.commits).toBe(before.commits + 1);
  db.close();
});

it("rechecks the supplied Stop guard on the writer turn and again between binding and admission", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  let stopped = false;
  const live = gate("factory-a", { recheck: () => (stopped ? "stopped" : null) });
  // A Stop committed while the turn waits in the writer queue binds nothing.
  writer.pause = (point) => {
    if (point === "enter") stopped = true;
  };
  expect(await catalog.deliver(REAL_F1_MAIN, live)).toEqual({
    outcome: "deferred",
    reason: "stopped",
  });
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  // A Stop after the binding commit keeps that binding and admits nothing.
  stopped = false;
  writer.pause = (point) => {
    if (point === "between") stopped = true;
  };
  expect(await catalog.deliver(REAL_F1_MAIN, live)).toEqual({
    outcome: "deferred",
    reason: "stopped",
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 0 });
  expect(deliveryRows(world)).toEqual([{ state: "reserved" }]);
  // A grant revoked between binding and admission defers the same way.
  stopped = false;
  let revoked = false;
  const granted = gate("factory-a", { recheck: () => (revoked ? "missing-grant" : null) });
  writer.pause = (point) => {
    if (point === "between") revoked = true;
  };
  expect(await catalog.deliver(REAL_F1_MAIN, granted)).toEqual({
    outcome: "deferred",
    reason: "missing-grant",
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 0 });
  writer.pause = null;
  expect(await catalog.deliver(REAL_F1_MAIN, live)).toMatchObject({ outcome: "accepted" });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
  catalog.close();
});

it("reads the live mapping and the opened file in every writer step, never a snapshot from before the turn", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  writer.db.exec("INSERT INTO conversation (logical_id, target_json) VALUES ('competing', '{}')");
  // Both receipts reserve the unbound logical conversation; the second turn waits until the first is mapped.
  const mapped = Promise.withResolvers<void>();
  let turns = 0;
  let admissions = 0;
  writer.pause = async (point) => {
    if (point !== "enter" || ++turns !== 2) return;
    await mapped.promise;
    writer.aliasConversation = 1;
    writer.corrupt = (record) => {
      admissions++;
      return record;
    };
  };
  const pending = [
    catalog.deliver(input(), gate()),
    catalog.deliver(input({ requestId: "request-2" }), gate()),
  ];
  const first = await pending[0]!;
  expect(first).toMatchObject({ outcome: "accepted", delivery: { nativeConversationId: 2 } });
  mapped.resolve();
  expect(await pending[1]).toEqual({ outcome: "deferred", reason: "recovery-pending" });
  // Refused before the admission commit even starts, not by its rollback, and kept reserved.
  expect(admissions).toBe(0);
  expect(writer.counts()).toEqual({ conversations: 2, submissions: 1 });
  expect(deliveryRows(world)).toEqual([{ state: "accepted" }, { state: "reserved" }]);

  // A catalog file replaced while the native commit is open rolls that commit back.
  writer.pause = null;
  writer.aliasConversation = undefined;
  writer.corrupt = (record) => {
    NodeFS.renameSync(world.catalogPath, NodePath.join(world.temp.path, "moved.sqlite"));
    NodeFS.copyFileSync(NodePath.join(world.temp.path, "moved.sqlite"), world.catalogPath);
    NodeFS.chmodSync(world.catalogPath, 0o600);
    return record;
  };
  await expect(catalog.deliver(input({ requestId: "request-2" }), gate())).rejects.toThrow(
    expect.objectContaining({ code: "file-replaced" }),
  );
  expect(writer.counts()).toEqual({ conversations: 2, submissions: 1 });
  catalog.close();
});

it("refuses a receipt whose saved F1 fields no longer prove it, and any noncanonical target", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  for (const changed of [
    input({ actor: { kind: "person", id: "" } }),
    input({ attachments: [{ stagedId: "blob-1", sha256: "A".repeat(64), byteSize: 6 }] }),
    { ...REAL_F1_MAIN, body: "changed before transfer" },
    { ...REAL_F1_MAIN, actor: { kind: "agent" as const, id: "person-1" } },
    { ...REAL_F1_MAIN, attachments: [] },
    { ...REAL_F1_MAIN, revisionId: "rev-a2" },
    { ...REAL_F1_MAIN, releaseEligible: false },
    { ...input({ actor: { kind: "schedule", id: "schedule-1" } }), releaseEligible: true },
  ]) {
    expect(await catalog.deliver(changed, gate())).toEqual({
      outcome: "refused",
      reason: "invalid-receipt",
    });
  }
  for (const heldByGeneration of [0, -1, 1.5]) {
    expect(await catalog.deliver({ ...REAL_F1_MAIN, heldByGeneration }, gate())).toEqual({
      outcome: "refused",
      reason: "invalid-receipt",
    });
  }
  const longest = "a".repeat(128);
  for (const targetReservation of [
    "conversation:main",
    "nowhere",
    "side:",
    "side:   ",
    "Main",
    "side:-not-valid",
    `side:${longest}a`,
  ]) {
    expect(await catalog.deliver(input({ targetReservation }), gate())).toEqual({
      outcome: "refused",
      reason: "invalid-target",
    });
  }
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  expect(deliveryRows(world)).toEqual([]);
  const main = await catalog.deliver(REAL_F1_MAIN, gate());
  const side = await catalog.deliver(UNICODE_SIDE, scheduled("abc_D-1.foo:night"));
  const edge = await catalog.deliver(
    input({
      requestId: "request-128",
      sequence: 18,
      targetReservation: `side:${longest}`,
      actor: { kind: "schedule", id: "schedule-1" },
    }),
    scheduled(longest),
  );
  if (main.outcome !== "accepted" || side.outcome !== "accepted" || edge.outcome !== "accepted")
    throw new Error("not placed");
  expect(edge.delivery).toMatchObject({ role: "side", reservationId: longest });

  // Each stored identity against independent literals: F1 and reservation fingerprints, proof and request key.
  expect(f1Fingerprint(UNICODE_SIDE)).toBe(UNICODE_SIDE.fingerprint);
  const { deliveryId, conversationId, nativeRequestId } = side.delivery;
  expect(nativeRequestId).toBe(`t3f:${deliveryId}`);
  expect(main.delivery.nativeRequestId).toBe(`t3f:${main.delivery.deliveryId}`);
  const digest = deliveryDigest(
    instanceId,
    "factory-a",
    "rev-a1",
    "side",
    "abc_D-1.foo:night",
    conversationId,
    deliveryId,
    "receipt-unicode",
    17,
    UNICODE_SIDE.fingerprint,
    "followUp",
  );
  const stored = world.raw();
  try {
    expect(
      stored
        .prepare(
          "SELECT fingerprint, native_digest, native_request_id FROM factory_delivery ORDER BY rowid LIMIT 2",
        )
        .all(),
    ).toEqual([
      {
        fingerprint: "5aca2b3f3e101e40f74581db2fc25a93794f5e129c817563507281a45ba23266",
        native_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        native_request_id: main.delivery.nativeRequestId,
      },
      {
        fingerprint: "e6eef839b3aa9c5fa604fe25c72e36ea6ae4ba3fd9b2db7fe3a59d91f2973dd2",
        native_digest: digest,
        native_request_id: nativeRequestId,
      },
    ]);
  } finally {
    stored.close();
  }
  // The proof bytes the native ledger keeps, in their stored field order.
  expect(
    writer.db
      .prepare("SELECT proof_json FROM submission WHERE request_key = ?")
      .get(nativeRequestId)!.proof_json,
  ).toBe(
    JSON.stringify({
      scope: "t3-factory-delivery-v2",
      target: {
        storageId: "storage-1",
        instanceId,
        factoryId: "factory-a",
        role: "side",
        reservationId: "abc_D-1.foo:night",
        conversationId,
      },
      revisionId: "rev-a1",
      deliveryId,
      receiptId: "receipt-unicode",
      requestKey: `t3f:${deliveryId}`,
      digest,
    }),
  );
  expect(
    deliveryDigest(
      instanceId,
      "factory-a",
      "rev-a1",
      "side",
      "abc_D-1.foo:night",
      "conv-5",
      "delivery-7",
      "receipt-unicode",
      17,
      UNICODE_SIDE.fingerprint,
      "followUp",
    ),
  ).toBe("8af3949b9a9ccd63a3f519f59299bb1f6b138f727a47474efbeffc6231a5c313");
  // The shared encoders against the same literals.
  expect(DELIVERY_PROOF_SCOPE).toBe("t3-factory-delivery-v2");
  expect(nativeRequestKeyOf("delivery-7")).toBe("t3f:delivery-7");
  expect(fingerprintOf(REAL_F1_MAIN)).toBe(REAL_F1_MAIN.fingerprint);
  expect(fingerprintOf(UNICODE_SIDE)).toBe(UNICODE_SIDE.fingerprint);
  // Reservation digests from notes/factory-master/f2b3cj2a1proof/vectors.log; a hold is not null.
  expect(
    [
      REAL_F1_MAIN,
      UNICODE_SIDE,
      REAL_F1_HELD_SIDE,
      { ...REAL_F1_HELD_SIDE, heldByGeneration: null },
    ].map(reservationDigestOf),
  ).toEqual([
    "5aca2b3f3e101e40f74581db2fc25a93794f5e129c817563507281a45ba23266",
    "e6eef839b3aa9c5fa604fe25c72e36ea6ae4ba3fd9b2db7fe3a59d91f2973dd2",
    "535feaa43ce4a141753481eba7479e0bbdae5657ae795fdd64dd977fdacd47ee",
    "103e4cd6646710512f65eaf614e6064a671e5d3b2621ff6886152d373d2441bc",
  ]);
  expect(bodyDigestOf(UNICODE_SIDE.body)).toBe(
    "f5ba99c47fa0f1cd61e594e4eaa4a1a5a82abc8ef2d15087fdd69d981bd45b76",
  );
  expect(
    nativeDigestOf({
      instanceId,
      factoryId: "factory-a",
      revisionId: "rev-a1",
      role: "side",
      reservationId: "abc_D-1.foo:night",
      conversationId: "conv-5",
      deliveryId: "delivery-7",
      receiptId: "receipt-unicode",
      sequence: 17,
      fingerprint: UNICODE_SIDE.fingerprint,
      delivery: "followUp",
    }),
  ).toBe("8af3949b9a9ccd63a3f519f59299bb1f6b138f727a47474efbeffc6231a5c313");
  for (const [reservation, parsed] of [
    ["main", { role: "main", reservationId: "main" }],
    ["side:main", { role: "side", reservationId: "main" }],
    [`side:${longest}`, { role: "side", reservationId: longest }],
    [`side:${longest}a`, null],
    ["side:-not-valid", null],
    ["side:", null],
    ["conversation:main", null],
    ["Main", null],
  ] as const) {
    expect(parseTarget(reservation)).toEqual(parsed);
  }
  // notes/factory-master/f2b3cj2a0/master-vectors.log, at instance i, factory f and revision r1.
  const refs = [
    { stagedId: "č1", sha256: "f".repeat(64), byteSize: 90 },
    { stagedId: "id2", sha256: "5".repeat(64), byteSize: 3 },
  ];
  for (const [target, kind, delivery, attachments, fingerprint, proof] of [
    [
      "main",
      "person",
      "followUp",
      [],
      "1798ce6321e456634a778b06169c307ae2fef28461c66619dfc0b84151173c05",
      "4004dca58f026502ebcd041ae96b1bd7815dfab9d247db080cbb0b0dc118b8c6",
    ],
    [
      "main",
      "agent",
      "followUp",
      [],
      "817b2733384b3c87b0c42916f6bc98a4bcabe68fdfeb17b54def4da87152ae64",
      "6da4b4f418bf8b95d83e003fad2e48ae800abc16f574ea1b4bf334044600f332",
    ],
    [
      "side:abc_D-1.foo:night",
      "schedule",
      "followUp",
      [],
      "a74658071be5e86977de9be51867a5f9f664bd4aaedaacb89e77d197bf21ae31",
      "7d75ea9765e487a56e0f3d3cb484ac6932529ec8e61699f897785b08a4cb5743",
    ],
    [
      `side:${longest}`,
      "schedule",
      "followUp",
      [],
      "7c00e63fd0f4f00ddbbe35fabd304f304a3dad6be757c772ef1d506b118cc00d",
      "99eccb9779951be3aff125ec7ab5241962409cc2bd6d6aeb525eb55fba48f6d9",
    ],
    [
      "main",
      "person",
      "steer",
      [],
      "a7bf010014f5c0b749445043bc9b0949a265e54dfab37f911e4a48589008b015",
      "203901001862adf743cfa23396712c8dffe0056eae2f4c6324dde4c2345745d1",
    ],
    [
      "main",
      "person",
      "followUp",
      refs,
      "ff6c694ff64d2f3c6993f7393945c02b68f89ffb0f6e1d3ca5e8fe713db9f1d1",
      "e0835ed51fac4a73ffe0d83ad9fdae8963010af21d417f96aae11a63bd55869c",
    ],
  ] as const) {
    const envelope = {
      ...UNICODE_SIDE,
      instanceId: "i",
      factoryId: "f",
      revisionId: "r1",
      targetReservation: target,
      delivery,
      actor: { kind, id: "id/ž-🦉" },
      attachments,
    };
    expect(f1Fingerprint(envelope)).toBe(fingerprint);
    expect(fingerprintOf(envelope)).toBe(fingerprint);
    const [role, reservationId] = target === "main" ? ["main", "main"] : ["side", target.slice(5)];
    expect(
      nativeDigestOf({
        instanceId: "i",
        factoryId: "f",
        revisionId: "r1",
        role: role as "main" | "side",
        reservationId,
        conversationId: "conv-5",
        deliveryId: "delivery-7",
        receiptId: "receipt-3",
        sequence: 17,
        fingerprint,
        delivery,
      }),
    ).toBe(proof);
    expect(
      deliveryDigest(
        "i",
        "f",
        "r1",
        role as "main" | "side",
        reservationId,
        "conv-5",
        "delivery-7",
        "receipt-3",
        17,
        fingerprint,
        delivery,
      ),
    ).toBe(proof);
  }

  // T3's outcome validation reads the same target grammar and request key; main never aliases side:main.
  const acknowledged = (receipt: FactorySavedInput, delivery: object) => () =>
    outcomeOf(receipt, { kind: "acknowledged", delivery });
  for (const [receipt, delivery] of [
    [REAL_F1_MAIN, main.delivery],
    [UNICODE_SIDE, side.delivery],
    [
      { ...REAL_F1_MAIN, targetReservation: "side:main" },
      { ...main.delivery, role: "side" },
    ],
  ] as const) {
    expect(acknowledged(receipt, delivery)()).toEqual({ kind: "acknowledged", delivery });
  }
  for (const [receipt, delivery] of [
    [REAL_F1_MAIN, { ...main.delivery, role: "side" }],
    [REAL_F1_MAIN, { ...main.delivery, reservationId: "nightly-1" }],
    [{ ...REAL_F1_MAIN, targetReservation: "side:main" }, main.delivery],
    [UNICODE_SIDE, { ...side.delivery, role: "main" }],
    [UNICODE_SIDE, { ...side.delivery, reservationId: "abc_D-1.foo:day" }],
    [UNICODE_SIDE, { ...side.delivery, nativeRequestId: "t3f:other" }],
    [
      { ...UNICODE_SIDE, targetReservation: `side:${longest}a` },
      { ...side.delivery, reservationId: `${longest}a` },
    ],
  ] as const) {
    expect(acknowledged(receipt, delivery)).toThrow(
      "Delivery evidence for another Factory receipt",
    );
  }
  catalog.close();
});

// Whitespace only, as `trim` reads it: T3 records no delivery that names such an identity.
const BLANK = " \t\u00a0\n";

/** Rows in the exact shape `define` and `deliver` wrote before the catalog checked destination identities. */
const legacyRows = (world: ReturnType<typeof makeWorld>) => ({
  definition(command: FactoryDefinitionCommand) {
    const { commandId, factoryId, revisionId, previousRevisionId } = command;
    const { projectId, workspaceRef, definitionDigest } = command;
    const revision = {
      revisionId,
      factoryId,
      number: 1,
      previousRevisionId,
      projectId,
      workspaceRef,
      definitionDigest,
    };
    using db = world.raw();
    db.prepare("INSERT INTO factory_revision VALUES (?, ?, 1, ?, ?, ?, ?, ?)").run(
      revisionId,
      factoryId,
      previousRevisionId,
      projectId,
      workspaceRef,
      definitionDigest,
      commandId,
    );
    db.prepare("INSERT INTO factory_command VALUES (?, ?, ?)").run(
      commandId,
      sha(JSON.stringify(command)),
      JSON.stringify({ outcome: "saved", revision }),
    );
  },
  /** A main reservation cut before native input. */
  reservation(saved: FactorySavedInput) {
    const conversationId = NodeCrypto.randomUUID();
    const deliveryId = NodeCrypto.randomUUID();
    const { receiptId, sequence, fingerprint } = saved;
    const digest = deliveryDigest(
      instanceId,
      saved.factoryId,
      saved.revisionId,
      "main",
      "main",
      conversationId,
      deliveryId,
      receiptId,
      sequence,
      fingerprint,
      saved.delivery,
    );
    using db = world.raw();
    db.prepare(
      "INSERT INTO factory_conversation VALUES (?, ?, 'main', 'main', 'storage-1', NULL)",
    ).run(conversationId, saved.factoryId);
    db.prepare(
      "INSERT INTO factory_delivery VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, NULL)",
    ).run(
      deliveryId,
      saved.environmentId,
      saved.sourceNamespace,
      saved.requestId,
      receiptId,
      sequence,
      sha(
        JSON.stringify([
          receiptId,
          sequence,
          fingerprint,
          saved.releaseEligible,
          saved.heldByGeneration,
        ]),
      ),
      digest,
      saved.revisionId,
      conversationId,
      nativeRequestKeyOf(deliveryId),
    );
    const request: FactoryNativeRequest = {
      proof: {
        scope: DELIVERY_PROOF_SCOPE,
        target: {
          storageId: "storage-1",
          instanceId,
          factoryId: saved.factoryId,
          role: "main",
          reservationId: "main",
          conversationId,
        },
        revisionId: saved.revisionId,
        deliveryId,
        receiptId,
        requestKey: nativeRequestKeyOf(deliveryId),
        digest,
      },
      delivery: saved.delivery,
      body: saved.body,
      attachments: saved.attachments,
    };
    return { conversationId, deliveryId, request };
  },
});

it.each(["factoryId", "revisionId", "projectId", "workspaceRef"] as const)(
  "admits, finds and reports no delivery that T3 cannot acknowledge for a blank %s, new or saved earlier",
  async (field) => {
    using world = makeWorld();
    const writer = world.native();
    const first = world.open(lease(EPOCH_1), writer);
    const identities = (factoryId: string, change: (id: string) => string) => {
      const ids = {
        factoryId,
        revisionId: `rev-${factoryId}`,
        projectId: "project-1",
        workspaceRef: `workspace:${factoryId}`,
      };
      return { ...ids, [field]: change(ids[field]) };
    };
    type Identities = ReturnType<typeof identities>;
    const commandOf = (ids: Identities): FactoryDefinitionCommand => ({
      commandId: `define-${ids.factoryId}`,
      factoryId: ids.factoryId,
      revisionId: ids.revisionId,
      previousRevisionId: null,
      projectId: ids.projectId,
      workspaceRef: ids.workspaceRef,
      definitionDigest: sha(ids.factoryId),
    });
    const padded = identities("factory-a", (id) => ` \t${id}\u00a0`);
    const blank = identities("factory-b", () => BLANK);
    const control = input({ factoryId: padded.factoryId, revisionId: padded.revisionId });
    const saved = input({
      requestId: "request-2",
      factoryId: blank.factoryId,
      revisionId: blank.revisionId,
    });
    const by = (epoch: number, receipt: FactorySavedInput, ids: Identities = blank) =>
      gate(ids.factoryId, { claim: claimBy(lease(epoch), receipt) });
    const pending = { outcome: "deferred", reason: "recovery-pending" };
    const mismatch = { outcome: "refused", reason: "mismatch" };

    // A blank identity is never saved; padding around a nonblank one is kept byte for byte, through T3's check.
    expect(() => first.define(commandOf(blank))).toThrow("Blank Factory identity");
    expect(first.define(commandOf(padded))).toEqual({
      outcome: "saved",
      revision: expect.objectContaining(padded),
    });
    expect(first.inspect().revisions).toEqual([expect.objectContaining(padded)]);
    const accepted = await first.deliver(control, by(EPOCH_1, control, padded));
    if (accepted.outcome !== "accepted") throw new Error(accepted.outcome);
    expect(accepted.delivery).toMatchObject(padded);
    const acknowledged = { kind: "acknowledged", delivery: accepted.delivery };
    expect(outcomeOf(control, acknowledged)).toEqual(acknowledged);

    // Owner 2 inherits owner 1's claims and makes its own.
    const catalog = world.open(lease(EPOCH_2), writer);
    const replayed = { ...accepted, outcome: "replayed" };
    expect(await catalog.deliver(control, by(EPOCH_1, control, padded))).toEqual(replayed);
    expect(await catalog.deliver(control, by(EPOCH_2, control, padded))).toEqual(replayed);
    expect(await catalog.lookupReceipt(control, reader(control))).toEqual({
      outcome: "found",
      state: "accepted",
      inputStatus: "queued",
      delivery: accepted.delivery,
    });
    expect(await catalog.compareForCustody({ limit: 4 })).toMatchObject({
      outcome: "compared",
      facts: [{ state: "accepted", admitted: true, delivery: padded }],
    });

    // A definition saved before this check: its replay is refused as well, and it reserves nothing.
    const legacy = legacyRows(world);
    legacy.definition(commandOf(blank));
    expect(() => catalog.define(commandOf(blank))).toThrow("Blank Factory identity");
    const snapshot = () => ({
      catalog: catalog.inspect(),
      native: writer.counts(),
      commits: writer.commits,
    });
    let kept = snapshot();
    expect(await catalog.deliver(saved, { ...by(EPOCH_2, saved), control: held(1) })).toEqual({
      outcome: "deferred",
      reason: "stopped",
    });
    expect(await first.deliver(saved, by(EPOCH_1, saved))).toEqual({
      outcome: "deferred",
      reason: "stale-owner",
    });
    // With no reservation nothing can have started: a final refusal that T3 can record.
    const refusal =
      field === "factoryId" || field === "revisionId" ? "invalid-receipt" : "invalid-target";
    expect(await catalog.deliver(saved, by(EPOCH_2, saved))).toEqual({
      outcome: "refused",
      reason: refusal,
    });
    const refused = { kind: "refused", reason: refusal, deliveryId: null };
    expect(outcomeOf(saved, refused)).toEqual(refused);
    expect(await catalog.deliver(saved, by(EPOCH_1, saved))).toEqual(pending);
    expect(await catalog.lookupReceipt(saved, reader(saved))).toEqual({
      outcome: "absent",
      deliveryId: null,
    });
    expect(snapshot()).toEqual(kept);

    // An earlier reservation may already be admitted: under either claim it waits, with no read, write or find.
    const blocked = async () => {
      for (const epoch of [EPOCH_1, EPOCH_2]) {
        expect.soft(await catalog.deliver(saved, by(epoch, saved))).toEqual(pending);
      }
      expect.soft(await catalog.lookupReceipt(saved, reader(saved))).toEqual(pending);
      expect.soft(await catalog.compareForCustody({ limit: 4 })).toEqual(mismatch);
      expect(snapshot()).toEqual(kept);
    };
    const reserved = legacy.reservation(saved);
    kept = snapshot();
    await blocked();
    const matched = { waiting: [], bindings: 2, admissions: 2, lostReplies: 0, reads: 0 };
    expect(await catalog.compareNative({ limit: 4 })).toEqual({
      ...matched,
      outcome: "wait",
      waiting: [reserved.deliveryId],
      bindings: 1,
      admissions: 1,
    });
    // The earlier writer admitted it and lost the reply.
    const placed = (await writer.deliver(reserved.request, {
      guard: () => undefined,
      prove: (record) => record,
    })) as { nativeConversationId: number; nativeSubmissionId: number };
    kept = snapshot();
    await blocked();
    expect(await catalog.compareNative({ limit: 4 })).toEqual({
      ...matched,
      outcome: "matched",
      lostReplies: 1,
    });
    // The earlier owner acknowledged it.
    {
      using db = world.raw();
      db.prepare(
        "UPDATE factory_conversation SET native_conversation_id = ? WHERE conversation_id = ?",
      ).run(placed.nativeConversationId, reserved.conversationId);
      db.prepare(
        "UPDATE factory_delivery SET state = 'accepted', native_conversation_id = ?, native_submission_id = ? WHERE delivery_id = ?",
      ).run(placed.nativeConversationId, placed.nativeSubmissionId, reserved.deliveryId);
    }
    kept = snapshot();
    await blocked();
    expect(await catalog.compareNative({ limit: 4 })).toEqual({ ...matched, outcome: "matched" });
    expect(await catalog.deliver(control, by(EPOCH_2, control, padded))).toEqual(replayed);
    catalog.close();
  },
);

type Corrupt = (record: Record<string, unknown>) => unknown;
const withProof =
  (change: (proof: Record<string, unknown>) => object): Corrupt =>
  (record) => ({
    ...record,
    proof: change(record.proof as Record<string, unknown>),
  });
it.each<{ output: string; corrupt: Corrupt }>([
  { output: "absent", corrupt: () => undefined },
  { output: "empty", corrupt: () => ({}) },
  {
    output: "a string ID",
    corrupt: (r) => ({ ...r, nativeSubmissionId: String(r.nativeSubmissionId) }),
  },
  { output: "a zero ID", corrupt: (r) => ({ ...r, nativeSubmissionId: 0 }) },
  { output: "another conversation", corrupt: (r) => ({ ...r, nativeConversationId: 99 }) },
  { output: "another key", corrupt: (r) => ({ ...r, requestKey: "t3f:other" }) },
  { output: "another delivery", corrupt: withProof((p) => ({ ...p, deliveryId: "other" })) },
  { output: "another digest", corrupt: withProof((p) => ({ ...p, digest: "0".repeat(64) })) },
  {
    output: "another role",
    corrupt: withProof((p) => ({ ...p, target: { ...(p.target as object), role: "side" } })),
  },
])(
  "keeps the binding but rolls back a fresh admission whose output is $output, waits, then admits once",
  async ({ corrupt }) => {
    using world = makeWorld();
    const { catalog, writer } = withFactory(world);
    writer.corrupt = corrupt;
    expect(await catalog.deliver(REAL_F1_MAIN, gate())).toEqual({
      outcome: "deferred",
      reason: "recovery-pending",
    });
    // Binding commits on its own; only the admission and its proof roll back.
    expect(writer.counts()).toEqual({ conversations: 1, submissions: 0 });
    expect(deliveryRows(world)).toEqual([{ state: "reserved" }]);
    const [reserved] = catalog.inspect().deliveries;
    writer.corrupt = null;
    expect(await catalog.deliver(REAL_F1_MAIN, gate())).toMatchObject({
      outcome: "accepted",
      delivery: { deliveryId: reserved!.deliveryId, nativeRequestId: reserved!.nativeRequestId },
    });
    expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
    catalog.close();
  },
);

it("waits on ambiguous, malformed or contradictory native evidence and wrong targets once reserved, without new native work", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const waits = { outcome: "deferred", reason: "recovery-pending" };
  const first = await interrupt(catalog, writer, input());
  const mainNative = Number(
    writer.db.prepare("SELECT id FROM conversation WHERE logical_id = ?").get(first.conversationId)!
      .id,
  );
  // The same request key in another native conversation is out of scope and ignored.
  writer.db.exec("INSERT INTO conversation (logical_id, target_json) VALUES ('elsewhere', '{}')");
  writer.db
    .prepare(
      "INSERT INTO submission (conversation_id, request_key, proof_json, body, status) SELECT id, ?, '{}', 'foreign', 'queued' FROM conversation WHERE logical_id = 'elsewhere'",
    )
    .run(first.nativeRequestId);
  expect(await catalog.deliver(input(), gate())).toMatchObject({ outcome: "accepted" });

  const reused = input({ requestId: "request-2" });
  const firstNativeId = writer.submissions(mainNative)[0]!.id;
  writer.corrupt = (record) => ({ ...record, nativeSubmissionId: firstNativeId });
  expect(await catalog.deliver(reused, gate())).toEqual(waits);
  writer.corrupt = null;
  expect(deliveryRows(world).map((row) => row.state)).toEqual(["accepted", "reserved"]);

  // Valid evidence committed with a lost reply, then made unprovable: never acknowledged, never resubmitted.
  const tamper: Array<[string, string]> = [
    [
      "foreign proof",
      `UPDATE submission SET proof_json = '{"scope":"foreign"}' WHERE request_key = ?`,
    ],
    ["missing proof", `UPDATE submission SET proof_json = 'null' WHERE request_key = ?`],
    [
      "another receipt",
      `UPDATE submission SET proof_json = json_set(proof_json, '$.receiptId', 'other') WHERE request_key = ?`,
    ],
    [
      "another pair",
      `UPDATE submission SET proof_json = json_set(proof_json, '$.target.conversationId', 'other') WHERE request_key = ?`,
    ],
    [
      "duplicate key",
      `INSERT INTO submission (conversation_id, request_key, proof_json, body, status)
         SELECT conversation_id, request_key, proof_json, body, status FROM submission WHERE request_key = ?`,
    ],
  ];
  for (const [index, [, sql]] of tamper.entries()) {
    const saved = input({ requestId: `recover-${index}`, sequence: 10 + index });
    const reserved = await interrupt(catalog, writer, saved, "after-admit");
    writer.db.prepare(sql).run(reserved.nativeRequestId);
    const before = writer.counts();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await catalog.deliver(saved, gate())).toEqual(waits);
    }
    expect(writer.counts()).toEqual(before);
    // The passive read still reports the contradiction; T3 never settles a lookup.
    expect(await catalog.lookupReceipt(saved, reader(saved))).toEqual({
      outcome: "refused",
      reason: "ambiguous",
      deliveryId: reserved.deliveryId,
    });
  }
  expect(writer.submissions(mainNative)).toHaveLength(1 + tamper.length + 1);

  // A lost reply, then a replay whose scan cannot prove that admission: it waits, and never submits again.
  const lost = input({ requestId: "lost-reply", sequence: 20 });
  const lostRow = await interrupt(catalog, writer, lost, "after-admit");
  const admitted = { counts: writer.counts(), commits: writer.commits };
  writer.fault = "unprovable";
  expect(await catalog.deliver(lost, gate())).toEqual(waits);
  expect({ counts: writer.counts(), commits: writer.commits }).toEqual(admitted);
  expect(await catalog.deliver(lost, gate())).toMatchObject({
    outcome: "accepted",
    delivery: { deliveryId: lostRow.deliveryId, nativeRequestId: lostRow.nativeRequestId },
  });
  expect({ counts: writer.counts(), commits: writer.commits }).toEqual(admitted);

  // The writer committed and returned, then the catalog cannot confirm the placement: the admission exists, so
  // the delivery waits, and the next turn recovers that same admission read-only.
  type Raw = NodeSqlite.DatabaseSync;
  const SET =
    "UPDATE factory_delivery SET state = ?, native_conversation_id = ?, native_submission_id = ?";
  const contradictions: Array<{
    tamper: (db: Raw, own: string, newest: number) => void;
    restore: (db: Raw, own: string) => void;
  }> = [
    // Another acknowledged delivery names the new submission: the proof after the writer returned refuses.
    {
      tamper: (db, _own, newest) =>
        db
          .prepare(`${SET} WHERE delivery_id = ?`)
          .run("accepted", mainNative, newest, first.deliveryId),
      restore: (db) =>
        db
          .prepare(`${SET} WHERE delivery_id = ?`)
          .run("accepted", mainNative, firstNativeId, first.deliveryId),
    },
    // The reserved row is already acknowledged elsewhere: the accept commit refuses.
    {
      tamper: (db, own) =>
        db.prepare(`${SET} WHERE delivery_id = ?`).run("accepted", mainNative, 9999, own),
      restore: (db, own) =>
        db.prepare(`${SET} WHERE delivery_id = ?`).run("reserved", null, null, own),
    },
  ];
  for (const [index, { tamper, restore }] of contradictions.entries()) {
    const saved = input({ requestId: `contradicted-${index}`, sequence: 21 + index });
    const db = world.raw();
    const own = () =>
      String(
        db
          .prepare("SELECT delivery_id FROM factory_delivery WHERE request_id = ?")
          .get(saved.requestId)!.delivery_id,
      );
    let newest = 0;
    writer.replied = () => {
      newest = Number(writer.db.prepare("SELECT max(id) id FROM submission").get()!.id);
      tamper(db, own(), newest);
    };
    const before = writer.counts();
    expect(await catalog.deliver(saved, gate())).toEqual(waits);
    writer.replied = null;
    const placed = { ...before, submissions: before.submissions + 1 };
    expect(writer.counts()).toEqual(placed);
    restore(db, own());
    expect(await catalog.deliver(saved, gate())).toMatchObject({
      outcome: "accepted",
      delivery: { deliveryId: own(), nativeSubmissionId: newest },
    });
    db.close();
    expect(writer.counts()).toEqual(placed);
  }

  const sideInput = input({
    requestId: "occurrence-1",
    targetReservation: "side:nightly",
    actor: { kind: "schedule", id: "schedule-1" },
  });
  const side = await interrupt(
    catalog,
    writer,
    sideInput,
    "after-conversation",
    scheduled("nightly"),
  );
  writer.db
    .prepare(
      "UPDATE conversation SET target_json = json_set(target_json, '$.role', 'main') WHERE logical_id = ?",
    )
    .run(side.conversationId);
  expect(await catalog.deliver(sideInput, gate())).toEqual({
    outcome: "deferred",
    reason: "missing-grant",
  });
  const sideBefore = writer.counts();
  expect(await catalog.deliver(sideInput, scheduled("nightly"))).toEqual(waits);
  expect(writer.counts()).toEqual(sideBefore);
  // A fresh reservation on a logical conversation rebound to another native number waits too.
  writer.db
    .prepare("UPDATE conversation SET logical_id = 'retired' WHERE logical_id = ?")
    .run(first.conversationId);
  writer.db
    .prepare(
      "INSERT INTO conversation (logical_id, target_json) SELECT ?, target_json FROM conversation WHERE logical_id = 'retired'",
    )
    .run(first.conversationId);
  const reboundBefore = writer.counts();
  expect(
    await catalog.deliver(input({ requestId: "rebound", sequence: 30, body: "again" }), gate()),
  ).toEqual(waits);
  expect(writer.counts()).toEqual(reboundBefore);

  // An unsupported request is refused from the request alone, before any native read: final when reserved and
  // when repeated.
  const steer = input({ requestId: "steer", sequence: 31, delivery: "steer" });
  const steerBefore = { counts: writer.counts(), commits: writer.commits };
  const unsupported = [await catalog.deliver(steer, gate()), await catalog.deliver(steer, gate())];
  const steerRow = catalog.inspect().deliveries.find((d) => d.requestId === "steer")!;
  const refused = { outcome: "refused", reason: "unsupported", deliveryId: steerRow.deliveryId };
  expect(unsupported).toEqual([refused, refused]);
  expect({ counts: writer.counts(), commits: writer.commits }).toEqual(steerBefore);

  // Another storage neither recovers a reserved delivery, which may be admitted in its own storage, nor reserves a
  // new one.
  using otherStorage = world.native("storage-2");
  const moved = world.open(lease(EPOCH_1), otherStorage);
  const rowsBefore = deliveryRows(world);
  expect(await moved.deliver(input({ requestId: "recover-0", sequence: 10 }), gate())).toEqual(
    waits,
  );
  expect(await moved.deliver(input({ requestId: "person-1" }), gate())).toEqual({
    outcome: "refused",
    reason: "wrong-target",
  });
  expect(deliveryRows(world)).toEqual(rowsBefore);
  expect(otherStorage.commits).toBe(0);
  moved.close();
  catalog.close();
});

it("requires the lease before creating, adopting or touching a private catalog file", () => {
  using world = makeWorld();
  using writer = world.native();
  expect(() => world.open(lease(EPOCH_1, false), writer)).toThrow(
    expect.objectContaining({ code: "stale-owner" }),
  );
  const recordAt = (path: string, extra: object = { create: true }) =>
    recordFactoryObservation({
      path,
      instanceId,
      intakeIncarnation: INCARNATION,
      holdsLease: () => true,
      observation: FIRST.pre,
      ...extra,
    });
  for (const extra of [
    { create: false, holdsLease: () => false },
    { create: true, holdsLease: () => false },
  ]) {
    expect
      .soft(() => recordAt(world.catalogPath, extra))
      .toThrow(expect.objectContaining({ code: "stale-owner" }));
  }
  for (const [path, extra] of [
    ["catalog.sqlite", {}],
    [world.catalogPath, { instanceId: "" }],
    [world.catalogPath, { intakeIncarnation: "intake incarnation" }],
    [world.catalogPath, { holdsLease: undefined }],
  ] as const) {
    expect
      .soft(() => recordAt(path, { create: true, ...extra }))
      .toThrow("Invalid Factory catalog options");
  }
  for (const bad of [
    { path: "catalog.sqlite", epoch: 1 },
    { path: ":memory:", epoch: 1 },
    { path: world.catalogPath, epoch: 0 },
    { path: world.catalogPath, epoch: 1.5 },
  ]) {
    expect(() =>
      openFactoryCatalog({
        path: bad.path,
        instanceId,
        owner: lease(bad.epoch),
        writer,
        ...FIRST,
      }),
    ).toThrow();
  }
  // Every owner fact is strict, even with new-instance authority.
  for (const owner of [
    lease(2 ** 53),
    { ...lease(1), holdsLease: undefined as unknown as () => boolean },
    lease(EPOCH_1, true, ""),
    lease(EPOCH_1, true, " lease-1"),
    lease(EPOCH_1, true, "lease\n1"),
    lease(EPOCH_1, true, "lease-\uD800"),
    lease(EPOCH_1, true, "lease-1", ""),
    lease(EPOCH_1, true, "lease-1", "intake incarnation"),
    { ...lease(EPOCH_1), leaseEpoch: 1 as unknown as string },
    { ...lease(EPOCH_1), intakeIncarnation: undefined as unknown as string },
  ]) {
    expect
      .soft(() =>
        openFactoryCatalog({
          path: world.catalogPath,
          instanceId,
          owner,
          writer,
          ...FIRST,
        }),
      )
      .toThrow("Invalid Factory catalog options");
  }
  // Without new-instance authority a missing catalog is refused, and nothing is created.
  for (const authority of [{}, { create: false }]) {
    expect
      .soft(() => recordAt(world.catalogPath, authority))
      .toThrow(expect.objectContaining({ code: "catalog-missing" }));
  }
  expect(NodeFS.readdirSync(world.temp.path).filter((name) => name.startsWith("catalog"))).toEqual(
    [],
  );
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const path = NodePath.join(world.temp.path, "lost" + suffix + ".sqlite");
    const bytes = Buffer.from("orphaned");
    NodeFS.writeFileSync(path + suffix, bytes, { mode: 0o600 });
    expect.soft(() => recordAt(path)).toThrow(expect.objectContaining({ code: "not-a-catalog" }));
    expect.soft(NodeFS.existsSync(path)).toBe(false);
    expect
      .soft(NodeFS.existsSync(path + suffix) && NodeFS.readFileSync(path + suffix))
      .toEqual(bytes);
  }
  world.open(lease(EPOCH_1), writer).close();
  expect(NodeFS.statSync(world.catalogPath).mode & 0o777).toBe(0o600);

  // The lease callback never runs while this connection holds a SQLite lock.
  const locked: boolean[] = [];
  const probe: FactoryCatalogOwner = {
    ...lease(EPOCH_2),
    holdsLease: () => {
      const other = new NodeSqlite.DatabaseSync(world.catalogPath, { timeout: 0 });
      try {
        other.exec("BEGIN IMMEDIATE; ROLLBACK");
        locked.push(false);
      } catch {
        locked.push(true);
      } finally {
        other.close();
      }
      return true;
    },
  };
  const handle = world.open(probe, writer);
  handle.define(definition("factory-a", "rev-a1"));
  handle.close();
  // Two each for the passive read and the record, one for the open and one for the definition.
  expect(locked).toEqual([false, false, false, false, false, false]);
});

it("verifies the file, its sidecars, version and instance before reading or mutating", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  catalog.close();
  expect(() =>
    openFactoryCatalog({
      path: world.catalogPath,
      instanceId: "instance-2",
      owner: lease(EPOCH_1),
      writer,
      ...JSON.parse(JSON.stringify(FIRST).replaceAll(`"${instanceId}"`, '"instance-2"')),
    }),
  ).toThrow(expect.objectContaining({ code: "wrong-instance" }));

  const child = NodePath.join(world.temp.path, "child");
  NodeFS.mkdirSync(child, { mode: 0o700 });
  const indirect = NodePath.join(world.temp.path, "indirect");
  NodeFS.symlinkSync(child, indirect);
  expect(() =>
    openFactoryCatalog({
      path: indirect + "/../new.sqlite",
      instanceId,
      owner: lease(EPOCH_1),
      writer,
      ...FIRST,
    }),
  ).toThrow(expect.objectContaining({ code: "unsafe-path" }));
  expect(NodeFS.existsSync(NodePath.join(world.temp.path, "new.sqlite"))).toBe(false);

  const unrelated = NodePath.join(world.temp.path, "unrelated.sqlite");
  const raw = new NodeSqlite.DatabaseSync(unrelated);
  raw.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
  raw.close();
  NodeFS.chmodSync(unrelated, 0o600);
  const before = NodeFS.readFileSync(unrelated);
  expect(() =>
    openFactoryCatalog({
      path: unrelated,
      instanceId,
      owner: lease(EPOCH_1),
      writer,
      ...FIRST,
    }),
  ).toThrow(expect.objectContaining({ code: "not-a-catalog" }));
  expect(NodeFS.readFileSync(unrelated)).toEqual(before);

  const source = new NodeSqlite.DatabaseSync(unrelated);
  source.exec("PRAGMA journal_mode = WAL; INSERT INTO unrelated VALUES (1)");
  const foreign = NodePath.join(world.temp.path, "foreign.sqlite");
  const main = NodeFS.readFileSync(unrelated);
  const wal = NodeFS.readFileSync(unrelated + "-wal");
  source.close();
  NodeFS.writeFileSync(foreign, main, { mode: 0o600 });
  NodeFS.writeFileSync(foreign + "-wal", wal, { mode: 0o600 });
  expect(() =>
    openFactoryCatalog({ path: foreign, instanceId, owner: lease(1), writer, ...FIRST }),
  ).toThrow(expect.objectContaining({ code: "not-a-catalog" }));
  expect.soft(NodeFS.readFileSync(foreign).equals(main)).toBe(true);
  expect
    .soft(NodeFS.existsSync(foreign + "-wal") && NodeFS.readFileSync(foreign + "-wal").equals(wal))
    .toBe(true);

  // The latest owner may exist only in the WAL. A rejected open must leave it there.
  const copy = NodePath.join(world.temp.path, "source.sqlite");
  NodeFS.copyFileSync(world.catalogPath, copy);
  const adopted = adoptionOf(world.peek(), lease(EPOCH_2));
  const newer = openFactoryCatalog({
    path: copy,
    instanceId,
    owner: lease(EPOCH_2),
    writer,
    ...adopted,
  });
  const crash = NodePath.join(world.temp.path, "crash.sqlite");
  const priorMain = NodeFS.readFileSync(copy);
  const priorWal = NodeFS.readFileSync(copy + "-wal");
  newer.close();
  NodeFS.writeFileSync(crash, priorMain, { mode: 0o600 });
  NodeFS.writeFileSync(crash + "-wal", priorWal, { mode: 0o600 });
  const reopen = (owner: FactoryCatalogOwner) =>
    openFactoryCatalog({
      path: crash,
      instanceId,
      owner,
      writer,
      ...adoptionOf(adopted.post.latest, owner),
    });
  expect(() => reopen(lease(EPOCH_2, true, "other"))).toThrow(
    expect.objectContaining({ code: "owner-reused" }),
  );
  expect(() =>
    recordFactoryObservation({
      path: crash,
      instanceId,
      intakeIncarnation: INCARNATION,
      holdsLease: () => true,
      observation: FIRST.pre,
    }),
  ).toThrow(expect.objectContaining({ code: "control-unproven" }));
  expect.soft(NodeFS.readFileSync(crash).equals(priorMain)).toBe(true);
  expect
    .soft(NodeFS.existsSync(crash + "-wal") && NodeFS.readFileSync(crash + "-wal").equals(priorWal))
    .toBe(true);
  using recovered = reopen(lease(EPOCH_2));
  expect(recovered.inspect().epoch).toBe(EPOCH_2);

  // Existing empty, blank SQLite or short foreign files are never initialized, even with new-instance authority.
  const existing = NodePath.join(world.temp.path, "existing.sqlite");
  NodeFS.writeFileSync(existing, "", { mode: 0o600 });
  const blank = new NodeSqlite.DatabaseSync(existing);
  blank.exec("BEGIN IMMEDIATE; COMMIT");
  blank.close();
  for (const bytes of [
    Buffer.alloc(0),
    NodeFS.readFileSync(existing),
    Buffer.from("not sqlite"),
    before.subarray(0, 100),
  ]) {
    NodeFS.writeFileSync(existing, bytes, { mode: 0o600 });
    for (const attempt of [
      () => openFactoryCatalog({ path: existing, instanceId, owner: lease(1), writer, ...FIRST }),
      ...[false, true].map(
        (create) => () =>
          recordFactoryObservation({
            path: existing,
            instanceId,
            intakeIncarnation: INCARNATION,
            holdsLease: () => true,
            create,
            observation: FIRST.pre,
          }),
      ),
    ]) {
      expect.soft(attempt).toThrow(expect.objectContaining({ code: "not-a-catalog" }));
      expect.soft(NodeFS.readFileSync(existing)).toEqual(bytes);
    }
    NodeFS.rmSync(existing);
  }
  // The unshipped v2 shape is not a catalog, whatever its version says.
  const legacy = new NodeSqlite.DatabaseSync(existing);
  legacy.exec(`
    CREATE TABLE factory_catalog_meta (singleton INTEGER PRIMARY KEY, instance_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL);
    CREATE TABLE factory_revision (id); CREATE TABLE factory_command (id);
    CREATE TABLE factory_conversation (id); CREATE TABLE factory_delivery (id);
    INSERT INTO factory_catalog_meta VALUES (1, '${instanceId}', 1);
    PRAGMA application_id = ${0x54334643};`);
  NodeFS.chmodSync(existing, 0o600);
  for (const version of [2, 3, 4, 5]) {
    legacy.exec(`PRAGMA user_version = ${version}`);
    expect
      .soft(() =>
        openFactoryCatalog({ path: existing, instanceId, owner: lease(1), writer, ...FIRST }),
      )
      .toThrow(expect.objectContaining({ code: "not-a-catalog" }));
  }
  legacy.close();

  const link = NodePath.join(world.temp.path, "link.sqlite");
  NodeFS.symlinkSync(world.catalogPath, link);
  expect(() =>
    openFactoryCatalog({
      path: link,
      instanceId,
      owner: lease(EPOCH_1),
      writer,
      ...FIRST,
    }),
  ).toThrow(expect.objectContaining({ code: "unsafe-path" }));

  const alias = NodePath.join(world.temp.path, "alias.sqlite");
  const sidecar = `${world.catalogPath}-wal`;
  const unsafe: Array<[() => void, () => void]> = [
    [
      () => NodeFS.chmodSync(world.catalogPath, 0o700),
      () => NodeFS.chmodSync(world.catalogPath, 0o600),
    ],
    [() => NodeFS.linkSync(world.catalogPath, alias), () => NodeFS.rmSync(alias)],
    [
      () => NodeFS.chmodSync(world.catalogPath, 0o640),
      () => NodeFS.chmodSync(world.catalogPath, 0o600),
    ],
    [
      () => {
        NodeFS.rmSync(sidecar, { force: true });
        NodeFS.symlinkSync(unrelated, sidecar);
      },
      () => NodeFS.rmSync(sidecar),
    ],
  ];
  for (const [make, undo] of unsafe) {
    make();
    expect(() => world.open(lease(EPOCH_1), writer)).toThrow(
      expect.objectContaining({ code: "unsafe-path" }),
    );
    undo();
  }

  // Malformed owner metadata or another version is refused before adoption.
  const forge = (sql: string) => {
    const db = world.raw();
    db.exec(sql);
    db.close();
  };
  const mark = world.peek();
  const unchecked = "PRAGMA ignore_check_constraints = ON; UPDATE factory_catalog_meta SET";
  for (const [sql, undo] of [
    ["PRAGMA user_version = 4", "PRAGMA user_version = 5"],
    [
      "PRAGMA ignore_check_constraints = ON; INSERT INTO factory_catalog_meta SELECT 2, instance_id, owner_epoch, owner_lease, intake_incarnation, mark_sequence, mark_owner_ordinal, mark_owner_epoch, mark_digest FROM factory_catalog_meta",
      "DELETE FROM factory_catalog_meta WHERE singleton = 2",
    ],
    // Marks and owners no history produced, each breaking one rule: an installed owner ahead of the observed one,
    // an observed owner ahead of the sequence, one ordinal with two leases and one lease at two ordinals.
    [
      `${unchecked} owner_epoch = 2, owner_lease = 'lease-2'`,
      `${unchecked} owner_epoch = 1, owner_lease = 'lease-1'`,
    ],
    [
      `${unchecked} mark_owner_ordinal = 2, mark_owner_epoch = 'lease-2'`,
      `${unchecked} mark_owner_ordinal = 1, mark_owner_epoch = 'lease-1'`,
    ],
    [`${unchecked} mark_owner_epoch = 'lease-x'`, `${unchecked} mark_owner_epoch = 'lease-1'`],
    [
      `${unchecked} mark_owner_ordinal = 2, mark_sequence = 2`,
      `${unchecked} mark_owner_ordinal = 1, mark_sequence = 1`,
    ],
    // An owner without its lease, no owner with one, and an observed owner without its lease.
    [
      `${unchecked} owner_lease = NULL, mark_owner_ordinal = 2, mark_owner_epoch = 'lease-2', mark_sequence = 2`,
      `${unchecked} owner_lease = 'lease-1', mark_owner_ordinal = 1, mark_owner_epoch = 'lease-1', mark_sequence = 1`,
    ],
    [
      `${unchecked} owner_epoch = 0, owner_lease = 'lease-z'`,
      `${unchecked} owner_epoch = 1, owner_lease = 'lease-1'`,
    ],
    [
      `${unchecked} mark_owner_ordinal = 2, mark_owner_epoch = NULL, mark_sequence = 2`,
      `${unchecked} mark_owner_ordinal = 1, mark_owner_epoch = 'lease-1', mark_sequence = 1`,
    ],
    [
      "UPDATE factory_catalog_meta SET mark_digest = upper(mark_digest)",
      "UPDATE factory_catalog_meta SET mark_digest = lower(mark_digest)",
    ],
    [`${unchecked} owner_lease = ''`, "UPDATE factory_catalog_meta SET owner_lease = 'lease-1'"],
    [
      "UPDATE factory_catalog_meta SET intake_incarnation = ' '",
      `UPDATE factory_catalog_meta SET intake_incarnation = '${INCARNATION}'`,
    ],
  ]) {
    forge(sql!);
    for (const read of [() => world.open(lease(EPOCH_1), writer), () => world.peek()]) {
      expect.soft(read).toThrow(expect.objectContaining({ code: "not-a-catalog" }));
    }
    forge(undo!);
  }
  expect(world.peek()).toEqual(mark);
  // The unshipped v4 owner row, under its own version and a forged v5 one.
  const v4 = NodePath.join(world.temp.path, "v4.sqlite");
  NodeFS.copyFileSync(world.catalogPath, v4);
  const shrunk = new NodeSqlite.DatabaseSync(v4);
  shrunk.exec(`
    CREATE TABLE v4_meta AS SELECT singleton, instance_id, owner_epoch, owner_lease, intake_incarnation,
      mark_sequence, mark_digest FROM factory_catalog_meta;
    DROP TABLE factory_catalog_meta;
    ALTER TABLE v4_meta RENAME TO factory_catalog_meta;`);
  shrunk.close();
  for (const version of [4, 5]) {
    const forged = new NodeSqlite.DatabaseSync(v4);
    forged.exec(`PRAGMA user_version = ${version}`);
    forged.close();
    const v4Bytes = NodeFS.readFileSync(v4);
    for (const read of [
      () =>
        openFactoryCatalog({
          path: v4,
          instanceId,
          owner: lease(EPOCH_1),
          writer,
          ...adoptionOf(mark, lease(EPOCH_1)),
        }),
      () =>
        readFactoryCatalogMark({
          path: v4,
          instanceId,
          intakeIncarnation: INCARNATION,
          holdsLease: () => true,
        }),
      () =>
        recordFactoryObservation({
          path: v4,
          instanceId,
          intakeIncarnation: INCARNATION,
          holdsLease: () => true,
          observation: adoptionOf(mark, lease(EPOCH_2)).pre,
        }),
    ]) {
      expect.soft(read).toThrow(expect.objectContaining({ code: "not-a-catalog" }));
    }
    expect.soft(NodeFS.readFileSync(v4).equals(v4Bytes)).toBe(true);
  }

  const open = world.open(lease(EPOCH_1), writer);
  NodeFS.renameSync(world.catalogPath, NodePath.join(world.temp.path, "moved.sqlite"));
  NodeFS.copyFileSync(NodePath.join(world.temp.path, "moved.sqlite"), world.catalogPath);
  NodeFS.chmodSync(world.catalogPath, 0o600);
  await expect(open.deliver(REAL_F1_MAIN, gate())).rejects.toThrow(
    expect.objectContaining({ code: "file-replaced" }),
  );
  expect(() => open.define(definition("factory-a", "rev-a2", "rev-a1"))).toThrow(
    expect.objectContaining({ code: "file-replaced" }),
  );
  expect(() => open.inspect()).toThrow(expect.objectContaining({ code: "file-replaced" }));
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  open.close();

  // A lost catalog is never recreated by an ordinary open, so surviving native storage cannot be admitted twice.
  for (const name of NodeFS.readdirSync(world.temp.path)) {
    if (name.startsWith("catalog.sqlite")) NodeFS.rmSync(NodePath.join(world.temp.path, name));
  }
  expect
    .soft(() => world.open(lease(EPOCH_2), writer))
    .toThrow(expect.objectContaining({ code: "catalog-missing" }));
  expect(NodeFS.existsSync(world.catalogPath)).toBe(false);
  writer[Symbol.dispose]();
});
