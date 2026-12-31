// @effect-diagnostics nodeBuiltinImport:off -- real SQLite files in a disposable directory stand in for the daemon's private state.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "vite-plus/test";

import {
  openFactoryCatalog,
  type FactoryCatalogOwner,
  type FactoryDefinitionCommand,
  type FactoryDeliveryGate,
  type FactoryNativeSubmission,
  type FactoryNativeTarget,
  type FactoryNativeWriteTx,
  type FactoryNativeWriter,
  type FactorySavedInput,
} from "./FactoryCatalog.ts";

const instanceId = "instance-1";
const EPOCH_1 = "11111111-1111-4111-8111-111111111111";
const EPOCH_2 = "22222222-2222-4222-8222-222222222222";
const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

type Fault = "after-conversation" | "lookup" | "after-admit";

/** An isolated stand-in for the single native writer, with its own SQLite file and nonunique request index. */
class FakeNativeWriter implements FactoryNativeWriter {
  readonly db: NodeSqlite.DatabaseSync;
  fault: Fault | null = null;
  barrier: { entered: () => void; release: Promise<void> } | null = null;
  readonly storageId: string;
  constructor(path: string, storageId = "storage-1") {
    this.storageId = storageId;
    this.db = new NodeSqlite.DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversation (id TEXT PRIMARY KEY, target_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS submission (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL,
        request_id TEXT NOT NULL, digest TEXT NOT NULL, identity_json TEXT NOT NULL, body TEXT NOT NULL,
        status TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS submission_request ON submission (conversation_id, request_id);
    `);
  }
  async write<A>(target: FactoryNativeTarget, body: (tx: FactoryNativeWriteTx) => A): Promise<A> {
    const barrier = this.barrier;
    if (barrier !== null) {
      barrier.entered();
      await barrier.release;
    }
    const fault = this.fault;
    this.fault = null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT target_json FROM conversation WHERE id = ?")
        .get(target.conversationId);
      if (row === undefined) {
        this.db
          .prepare("INSERT INTO conversation VALUES (?, ?)")
          .run(target.conversationId, JSON.stringify(target));
      }
      if (fault === "after-conversation") {
        this.db.exec("COMMIT");
        throw new Error("native writer died after creating the conversation");
      }
      const conversation =
        row === undefined ? target : (JSON.parse(String(row.target_json)) as FactoryNativeTarget);
      const toSubmission = (r: Record<string, NodeSqlite.SQLOutputValue>) =>
        ({
          submissionId: String(r.id),
          conversationId: String(r.conversation_id),
          requestId: String(r.request_id),
          digest: String(r.digest),
          identity: JSON.parse(String(r.identity_json)),
        }) as FactoryNativeSubmission;
      const tx: FactoryNativeWriteTx = {
        conversation,
        byRequest: (requestId) => {
          if (fault === "lookup") throw new Error("native writer died during lookup");
          return this.db
            .prepare("SELECT * FROM submission WHERE conversation_id = ? AND request_id = ?")
            .all(target.conversationId, requestId)
            .map(toSubmission);
        },
        admit: (input) =>
          toSubmission(
            this.db
              .prepare("INSERT INTO submission VALUES (?, ?, ?, ?, ?, ?, 'queued') RETURNING *")
              .get(
                NodeCrypto.randomUUID(),
                target.conversationId,
                input.requestId,
                input.digest,
                JSON.stringify(input.identity),
                input.body,
              )!,
          ),
      };
      const result = body(tx);
      this.db.exec("COMMIT");
      if (fault === "after-admit") throw new Error("native writer died before replying");
      return result;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  seed(
    conversation: FactoryNativeTarget,
    submission?: Omit<FactoryNativeSubmission, "submissionId">,
  ) {
    this.db
      .prepare("INSERT OR IGNORE INTO conversation VALUES (?, ?)")
      .run(conversation.conversationId, JSON.stringify(conversation));
    if (submission === undefined) return;
    this.db
      .prepare("INSERT INTO submission VALUES (?, ?, ?, ?, ?, 'foreign', 'queued')")
      .run(
        NodeCrypto.randomUUID(),
        submission.conversationId,
        submission.requestId,
        submission.digest,
        JSON.stringify(submission.identity),
      );
  }
  counts() {
    const count = (sql: string) => Number(this.db.prepare(sql).get()!.n);
    return {
      conversations: count("SELECT count(*) n FROM conversation"),
      submissions: count("SELECT count(*) n FROM submission"),
    };
  }
  submissions(conversationId: string) {
    return this.db
      .prepare("SELECT body, request_id FROM submission WHERE conversation_id = ? ORDER BY rowid")
      .all(conversationId)
      .map((row) => ({ body: String(row.body), requestId: String(row.request_id) }));
  }
  [Symbol.dispose]() {
    if (this.db.isOpen) this.db.close();
  }
}

function makeWorld() {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "f4a-"));
  const catalogPath = NodePath.join(temp.path, "catalog.sqlite");
  const nativePath = NodePath.join(temp.path, "native.sqlite");
  const handles: Array<{ close(): void }> = [];
  const track = <A extends { close(): void }>(handle: A) => (handles.push(handle), handle);
  const native = (storageId?: string) => {
    const writer = new FakeNativeWriter(nativePath, storageId);
    track({ close: () => writer[Symbol.dispose]() });
    return writer;
  };
  const open = (owner: FactoryCatalogOwner = lease(EPOCH_1), writer = native()) =>
    track(openFactoryCatalog({ path: catalogPath, instanceId, owner, writer }));
  const raw = () => new NodeSqlite.DatabaseSync(catalogPath);
  const dispose = () => {
    for (const handle of handles.toReversed()) handle.close();
    temp.remove();
  };
  return { temp, catalogPath, open, native, raw, [Symbol.dispose]: dispose };
}

const lease = (epoch: string, holds = true): FactoryCatalogOwner => ({
  epoch,
  holdsLease: () => holds,
});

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

const input = (overrides: Partial<FactorySavedInput> = {}): FactorySavedInput => {
  const base = {
    environmentId: "env-1",
    sourceNamespace: "source-1",
    requestId: "request-1",
    instanceId,
    factoryId: "factory-a",
    revisionId: "rev-a1",
    targetReservation: "main",
    delivery: "followUp" as const,
    body: "Run the nightly triage\n",
    attachments: [{ stagedId: "blob-1", sha256: sha("bytes"), byteSize: 5 }],
    actor: { kind: "person" as const, id: "person-1" },
    ...overrides,
  };
  return {
    receiptId: `receipt-${base.requestId}`,
    sequence: SEQUENCES[base.requestId] ?? 99,
    fingerprint: sha(JSON.stringify(base)),
    releaseEligible: base.actor.kind === "person",
    heldByGeneration: null,
    ...base,
    ...overrides,
  };
};

const gate = (factoryId = "factory-a", overrides: Partial<FactoryDeliveryGate> = {}) => ({
  grant: { instanceId, factoryId, operation: "deliver" as const },
  holdGeneration: null,
  workspace: "ready" as const,
  ...overrides,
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

it("keeps definition revisions immutable and replays handled commands after reopen", () => {
  using world = makeWorld();
  const first = withFactory(world);
  const saved = first.catalog.define(definition("factory-a", "rev-a2", "rev-a1"));
  expect(saved.outcome).toBe("saved");
  const stale = first.catalog.define({ ...definition("factory-a", "rev-a3", "rev-a1") });
  expect(stale).toEqual({ outcome: "stale-revision", currentRevisionId: "rev-a2" });
  first.catalog.close();
  first.writer[Symbol.dispose]();

  using writer = world.native();
  const catalog = world.open(lease(EPOCH_1), writer);
  expect(catalog.define(definition("factory-a", "rev-a2", "rev-a1"))).toEqual({
    ...saved,
    outcome: "replayed",
  });
  expect(catalog.define(definition("factory-a", "rev-a3", "rev-a1"))).toEqual(stale);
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
  const lost = first.catalog.deliver(input(), gate());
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
  const result = await catalog.deliver(input(), gate());
  const again = await catalog.deliver(input(), gate());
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
    receiptId: "receipt-request-1",
    sequence: 1,
    revisionId: "rev-a1",
    projectId: "project-1",
    workspaceRef: "workspace:factory-a",
    role: "main",
    placement: "queued",
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
  expect(writer.submissions(result.delivery.conversationId)).toEqual([
    { body: "Run the nightly triage\n", requestId: result.delivery.nativeRequestId },
  ]);
  expect(deliveryRows(world)).toEqual([{ state: "accepted" }]);
  catalog.close();
});

it("returns one outcome for concurrent duplicates and conflicts on changed delivery after restart", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const second = world.open(lease(EPOCH_1), writer);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let waiting = 0;
  writer.barrier = {
    entered: () => ++waiting === 2 && entered.resolve(),
    release: release.promise,
  };
  const both = Promise.all([catalog.deliver(input(), gate()), second.deliver(input(), gate())]);
  await entered.promise;
  writer.barrier = null;
  release.resolve();
  const [a, b] = await both;
  expect([a.outcome, b.outcome].toSorted()).toEqual(["accepted", "replayed"]);
  expect({ ...a, outcome: "same" }).toEqual({ ...b, outcome: "same" });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
  second.close();
  catalog.close();

  const lost = world.open(lease(EPOCH_1), writer);
  lost.define(definition("factory-a", "rev-a2", "rev-a1"));
  writer.fault = "after-conversation";
  await expect(lost.deliver(input({ requestId: "request-2" }), gate())).rejects.toThrow();
  lost.close();

  const reopened = world.open(lease(EPOCH_1), writer);
  if (a.outcome !== "accepted" && a.outcome !== "replayed") throw new Error("not placed");
  const reserved = reopened.inspect().deliveries.find((d) => d.requestId === "request-2")!;
  for (const changed of [
    { body: "changed" },
    { targetReservation: "side:nightly" },
    { revisionId: "rev-a2" },
    { delivery: "steer" as const },
    { attachments: [] },
    { receiptId: "receipt-other" },
  ]) {
    expect(await reopened.deliver(input(changed), gate())).toEqual({
      outcome: "conflict",
      deliveryId: a.delivery.deliveryId,
    });
    expect(await reopened.deliver(input({ requestId: "request-2", ...changed }), gate())).toEqual({
      outcome: "conflict",
      deliveryId: reserved.deliveryId,
    });
  }
  for (const reused of [{ receiptId: "receipt-request-1" }, { sequence: 1 }]) {
    expect(await reopened.deliver(input({ requestId: "request-3", ...reused }), gate())).toEqual({
      outcome: "conflict",
      deliveryId: a.delivery.deliveryId,
    });
  }
  // A newer head revision never retargets the reserved delivery or its conversation.
  const recovered = await reopened.deliver(input({ requestId: "request-2" }), gate());
  expect(recovered).toMatchObject({
    outcome: "accepted",
    delivery: { revisionId: "rev-a1", conversationId: a.delivery.conversationId },
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 2 });
  reopened.close();
});

it("defers the catalog commit when a newer epoch adopts during native work, then recovers once", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  writer.barrier = { entered: entered.resolve, release: release.promise };
  const pending = catalog.deliver(input(), gate());
  await entered.promise;
  writer.barrier = null;
  const adopted = world.open(lease(EPOCH_2), writer);
  release.resolve();
  expect(await pending).toEqual({ outcome: "deferred", reason: "stale-owner" });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
  const [reserved] = adopted.inspect().deliveries;
  expect(reserved).toMatchObject({ state: "reserved", nativeSubmissionId: null });
  expect(await adopted.deliver(input(), gate())).toMatchObject({
    outcome: "accepted",
    delivery: { deliveryId: reserved!.deliveryId, conversationId: reserved!.conversationId },
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 1 });
});

it("keeps two factories on one worker and a schedule-first side reservation apart from main", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world, "factory-a", "factory-b");
  const deliver = (factoryId: string, requestId: string, targetReservation: string) =>
    catalog.deliver(
      input({ factoryId, revisionId: `rev-${factoryId.slice(-1)}1`, requestId, targetReservation }),
      gate(factoryId),
    );
  const side = await deliver("factory-a", "occurrence-1", "side:nightly-1");
  expect(catalog.inspect().conversations).toEqual([
    expect.objectContaining({ factoryId: "factory-a", role: "side", reservationId: "nightly-1" }),
  ]);
  const main = await deliver("factory-a", "person-1", "main");
  const sideAgain = await deliver("factory-a", "occurrence-2", "side:nightly-1");
  const otherMain = await deliver("factory-b", "person-2", "main");
  const otherSide = await deliver("factory-b", "occurrence-3", "side:nightly-1");
  const placed = [side, main, sideAgain, otherMain, otherSide].map((result) => {
    if (result.outcome !== "accepted") throw new Error(result.outcome);
    return result.delivery;
  });
  expect(placed.map((d) => [d.factoryId, d.role, d.reservationId])).toEqual([
    ["factory-a", "side", "nightly-1"],
    ["factory-a", "main", "main"],
    ["factory-a", "side", "nightly-1"],
    ["factory-b", "main", "main"],
    ["factory-b", "side", "nightly-1"],
  ]);
  expect(placed[2]!.conversationId).toBe(placed[0]!.conversationId);
  expect(new Set(placed.map((d) => d.conversationId)).size).toBe(4);
  expect(new Set(placed.map((d) => d.nativeRequestId)).size).toBe(5);
  expect(writer.counts()).toEqual({ conversations: 4, submissions: 5 });
  // The grant of one factory never delivers to the other.
  expect(
    await catalog.deliver(
      input({ factoryId: "factory-b", revisionId: "rev-b1", requestId: "request-3" }),
      gate("factory-a"),
    ),
  ).toEqual({ outcome: "deferred", reason: "missing-grant" });
  catalog.close();
});

it("defers without new work while stopped, ungranted, stale, waiting on a dependency or pending a revision", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const saved = input();
  const copy = structuredClone(saved);
  const cases: Array<[FactoryDeliveryGate, string]> = [
    [gate("factory-a", { holdGeneration: 1 }), "stopped"],
    [gate("factory-a", { grant: null }), "missing-grant"],
    [
      gate("factory-a", {
        grant: { instanceId: "other", factoryId: "factory-a", operation: "deliver" },
      }),
      "missing-grant",
    ],
    [gate("factory-a", { workspace: "missing" }), "workspace-missing"],
  ];
  for (const [blocked, reason] of cases) {
    expect(await catalog.deliver(saved, blocked)).toEqual({ outcome: "deferred", reason });
  }
  expect(await catalog.deliver(input({ revisionId: "rev-pending" }), gate())).toEqual({
    outcome: "deferred",
    reason: "revision-pending",
  });
  const unleased = world.open(lease(EPOCH_1, false), writer);
  expect(await unleased.deliver(saved, gate())).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  const adopted = world.open(lease(EPOCH_2), writer);
  expect(await catalog.deliver(saved, gate())).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  expect(catalog.define(definition("factory-a", "rev-a2", "rev-a1"))).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  expect(deliveryRows(world)).toEqual([]);
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  expect(saved).toEqual(copy);

  // A Stop after the reservation keeps its IDs; the accepted outcome stays readable under a later Stop.
  writer.fault = "after-conversation";
  await expect(adopted.deliver(saved, gate())).rejects.toThrow();
  const [reserved] = adopted.inspect().deliveries;
  expect(await adopted.deliver(saved, gate("factory-a", { holdGeneration: 1 }))).toEqual({
    outcome: "deferred",
    reason: "stopped",
  });
  expect(writer.counts()).toEqual({ conversations: 1, submissions: 0 });
  const resumed = await adopted.deliver(saved, gate());
  expect(resumed).toMatchObject({
    outcome: "accepted",
    delivery: { deliveryId: reserved!.deliveryId },
  });
  expect(await adopted.deliver(saved, gate("factory-a", { holdGeneration: 2 }))).toEqual({
    ...resumed,
    outcome: "replayed",
  });
  expect(adopted.inspect()).toMatchObject({ instanceId, epoch: EPOCH_2, adoption: 2 });
  for (const handle of [unleased, adopted, catalog]) handle.close();
});

it("refuses an ambiguous native lookup and a wrong native target without accepting", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  const reserve = async (requestId: string, targetReservation = "main") => {
    writer.fault = "after-conversation";
    await expect(
      catalog.deliver(input({ requestId, targetReservation }), gate()),
    ).rejects.toThrow();
    return catalog.inspect().deliveries.find((d) => d.requestId === requestId)!;
  };
  const first = await reserve("request-1");
  // The same native request ID in another conversation is out of scope and ignored.
  writer.seed(
    { ...writerTarget(first), conversationId: "elsewhere" },
    {
      conversationId: "elsewhere",
      requestId: first.nativeRequestId,
      digest: "f".repeat(64),
      identity: { instanceId, factoryId: "factory-a", deliveryId: "other", receiptId: "other" },
    },
  );
  expect((await catalog.deliver(input({ requestId: "request-1" }), gate())).outcome).toBe(
    "accepted",
  );

  const second = await reserve("request-2");
  writer.seed(writerTarget(second), {
    conversationId: second.conversationId,
    requestId: second.nativeRequestId,
    digest: "f".repeat(64),
    identity: { instanceId, factoryId: "factory-a", deliveryId: second.deliveryId, receiptId: "x" },
  });
  expect(await catalog.deliver(input({ requestId: "request-2" }), gate())).toEqual({
    outcome: "refused",
    reason: "ambiguous",
    deliveryId: second.deliveryId,
  });

  const third = await reserve("request-3", "side:nightly");
  writer.db
    .prepare("UPDATE conversation SET target_json = ? WHERE id = ?")
    .run(JSON.stringify({ ...writerTarget(third), role: "main" }), third.conversationId);
  expect(
    await catalog.deliver(
      input({ requestId: "request-3", targetReservation: "side:nightly" }),
      gate(),
    ),
  ).toEqual({ outcome: "refused", reason: "wrong-target", deliveryId: third.deliveryId });

  using otherStorage = world.native("storage-2");
  const moved = world.open(lease(EPOCH_1), otherStorage);
  expect(await moved.deliver(input({ requestId: "request-2" }), gate())).toEqual({
    outcome: "refused",
    reason: "wrong-target",
    deliveryId: second.deliveryId,
  });
  expect(await catalog.deliver(input({ targetReservation: "nowhere" }), gate())).toEqual({
    outcome: "refused",
    reason: "invalid-target",
  });
  expect(writer.counts()).toEqual({ conversations: 3, submissions: 3 });
  expect(deliveryRows(world)).toEqual([
    { state: "accepted" },
    { state: "reserved" },
    { state: "reserved" },
  ]);
  moved.close();
  catalog.close();

  function writerTarget(d: { conversationId: string }): FactoryNativeTarget {
    const conversation = catalog
      .inspect()
      .conversations.find((c) => c.conversationId === d.conversationId)!;
    return {
      storageId: conversation.storageId,
      conversationId: conversation.conversationId,
      instanceId,
      factoryId: conversation.factoryId,
      role: conversation.role,
      reservationId: conversation.reservationId,
    };
  }
});

it("verifies the file, version and instance before mutating", async () => {
  using world = makeWorld();
  const { catalog, writer } = withFactory(world);
  catalog.close();
  expect(() =>
    openFactoryCatalog({
      path: world.catalogPath,
      instanceId: "instance-2",
      owner: lease(EPOCH_1),
      writer,
    }),
  ).toThrow(expect.objectContaining({ code: "wrong-instance" }));

  const unrelated = NodePath.join(world.temp.path, "unrelated.sqlite");
  const raw = new NodeSqlite.DatabaseSync(unrelated);
  raw.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
  raw.close();
  const before = NodeFS.readFileSync(unrelated);
  expect(() =>
    openFactoryCatalog({ path: unrelated, instanceId, owner: lease(EPOCH_1), writer }),
  ).toThrow(expect.objectContaining({ code: "not-a-catalog" }));
  expect(NodeFS.readFileSync(unrelated)).toEqual(before);

  const link = NodePath.join(world.temp.path, "link.sqlite");
  NodeFS.symlinkSync(world.catalogPath, link);
  expect(() =>
    openFactoryCatalog({ path: link, instanceId, owner: lease(EPOCH_1), writer }),
  ).toThrow(expect.objectContaining({ code: "unsafe-path" }));

  const version = world.raw();
  version.exec("PRAGMA user_version = 2");
  version.close();
  expect(() => world.open(lease(EPOCH_1), writer)).toThrow(
    expect.objectContaining({ code: "not-a-catalog" }),
  );
  const restore = world.raw();
  restore.exec("PRAGMA user_version = 1");
  restore.close();

  const open = world.open(lease(EPOCH_1), writer);
  NodeFS.renameSync(world.catalogPath, NodePath.join(world.temp.path, "moved.sqlite"));
  NodeFS.copyFileSync(NodePath.join(world.temp.path, "moved.sqlite"), world.catalogPath);
  await expect(open.deliver(input(), gate())).rejects.toThrow(
    expect.objectContaining({ code: "file-replaced" }),
  );
  expect(() => open.define(definition("factory-a", "rev-a2", "rev-a1"))).toThrow(
    expect.objectContaining({ code: "file-replaced" }),
  );
  expect(writer.counts()).toEqual({ conversations: 0, submissions: 0 });
  open.close();
  writer[Symbol.dispose]();
});
