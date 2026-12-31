// @effect-diagnostics nodeBuiltinImport:off -- real file-backed Pi storage and catalog files in a disposable directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  Harness,
  type ConversationId,
  type JsonObject,
  type Storage,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it } from "vite-plus/test";

import { offlineRuntime } from "../testkit/nativeFixture.ts";
import {
  FactoryNativeRefusal,
  openFactoryCatalog,
  type FactoryCatalogOwner,
  type FactoryDeliveryGate,
  type FactoryNativeCheck,
  type FactoryNativeRequest,
  type FactoryNativeTarget,
  type FactorySavedInput,
} from "./FactoryCatalog.ts";
import { createFactoryPiWriter } from "./FactoryPiWriter.ts";

const instanceId = "instance-1";
const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
type Script = Parameters<typeof offlineRuntime>[0];
type Scan = { readonly pageSize: number; readonly maxPages: number };

/** Real Pi Durable 1.6 storage on a file, a fake model, a clock that only moves when a test moves it. */
async function makeWorld(script: Script = []) {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "f4a3-"));
  const runtime = await offlineRuntime(script, { enabled: true, baseDelayMs: 1000 });
  const { context } = runtime;
  let now = 1;
  let native: { readonly storage: Storage; readonly harness: Harness } | undefined;
  const catalogs: Array<{ close(): void }> = [];
  const closeNative = async () => {
    await native?.harness.close(context);
    native = undefined;
  };
  const openNative = async (scan: Scan = { pageSize: 1, maxPages: 256 }) => {
    await closeNative();
    const storage = await openNodeSqliteStorage(NodePath.join(temp.path, "native.sqlite"));
    const harness = await Harness.open(
      storage,
      { ...runtime.options, now: () => now, setTimer: () => () => {} },
      context,
    );
    native = { storage, harness };
    const writer = createFactoryPiWriter({
      storageId: "storage-1",
      harness,
      storage,
      context,
      agent: { model: runtime.model },
      scan,
    });
    const root = await harness.root(context);
    const scheduling = async () => (await harness.inspect(context)).scheduling;
    /** Every submission of one conversation, page by page, filtered by request key prefix. */
    // Catalog deliveries carry plain numbers; the Pi read API takes its branded ID.
    const keyed = async (id: number, prefix: string) => {
      const conversationId = id as ConversationId;
      const rows: SubmissionRecord[] = [];
      let cursor;
      do {
        const page = await storage.scanSubmissions({ conversationId }, 1, cursor, context);
        rows.push(...page.items.filter((row) => row.requestId?.startsWith(prefix)));
        cursor = page.next;
      } while (cursor !== undefined);
      return rows;
    };
    const conversations = async () =>
      (await storage.scanConversations({}, 100, undefined, context)).items.map((c) => c.id);
    return { storage, harness, writer, root, scheduling, keyed, conversations };
  };
  const catalog = (
    writer: ReturnType<typeof createFactoryPiWriter>,
    owner: FactoryCatalogOwner = { epoch: 1, holdsLease: () => true },
  ) => {
    const handle = openFactoryCatalog({
      path: NodePath.join(temp.path, "catalog.sqlite"),
      instanceId,
      owner,
      writer,
    });
    catalogs.push(handle);
    return handle;
  };
  const raw = () => new NodeSqlite.DatabaseSync(NodePath.join(temp.path, "catalog.sqlite"));
  return {
    runtime,
    context,
    openNative,
    closeNative,
    catalog,
    raw,
    setNow: (value: number) => {
      now = value;
    },
    [Symbol.asyncDispose]: async () => {
      for (const handle of catalogs) handle.close();
      await closeNative();
      temp.remove();
    },
  };
}
type Native = Awaited<ReturnType<Awaited<ReturnType<typeof makeWorld>>["openNative"]>>;

const define = (catalog: ReturnType<Awaited<ReturnType<typeof makeWorld>>["catalog"]>) => {
  for (const factoryId of ["factory-a", "factory-b"]) {
    const revisionId = `rev-${factoryId.slice(-1)}1`;
    catalog.define({
      commandId: `define-${revisionId}`,
      factoryId,
      revisionId,
      previousRevisionId: null,
      projectId: "project-1",
      workspaceRef: `workspace:${factoryId}`,
      definitionDigest: sha(revisionId),
    });
  }
};

let sequence = 0;
/** A synthetic receipt as F1 saves it, with its own valid fingerprint. */
function receipt(requestId: string, overrides: Partial<FactorySavedInput> = {}): FactorySavedInput {
  const base = {
    environmentId: "env-1",
    sourceNamespace: "source-1",
    requestId,
    instanceId,
    factoryId: "factory-a",
    revisionId: "rev-a1",
    targetReservation: "main",
    delivery: "followUp" as const,
    body: `Synthetic text ${requestId}`,
    attachments: [],
    actor: { kind: "person" as const, id: "person-1" },
    ...overrides,
  };
  return {
    ...base,
    receiptId: `receipt-${requestId}`,
    sequence: ++sequence,
    fingerprint: sha(
      JSON.stringify([
        base.instanceId,
        base.factoryId,
        base.revisionId,
        base.targetReservation,
        base.delivery,
        base.actor.kind,
        base.actor.id,
        base.body,
        base.attachments.map((ref) => [ref.stagedId, ref.sha256, ref.byteSize]),
      ]),
    ),
    releaseEligible: base.actor.kind === "person",
    heldByGeneration: null,
  };
}

const gate = (
  overrides: Partial<FactoryDeliveryGate> = {},
  factoryId = "factory-a",
): FactoryDeliveryGate => ({
  grant: { instanceId, factoryId, operation: "deliver" },
  holdGeneration: null,
  workspace: "ready",
  recheck: () => null,
  ...overrides,
});

const target = (conversationId: string): FactoryNativeTarget => ({
  storageId: "storage-1",
  instanceId,
  factoryId: "factory-a",
  role: "main",
  reservationId: "main",
  conversationId,
});
const request = (deliveryId: string, conversationId = "logical-main"): FactoryNativeRequest => ({
  proof: {
    scope: "t3-factory-delivery-v2",
    target: target(conversationId),
    revisionId: "rev-a1",
    deliveryId,
    receiptId: `receipt-${deliveryId}`,
    requestKey: `t3f:${deliveryId}`,
    digest: sha(deliveryId),
  },
  delivery: "followUp",
  body: `Synthetic text ${deliveryId}`,
  attachments: [],
});

/** The catalog's side of the contract, reduced to target and proof equality, with hooks for each step. */
function check(
  expected: FactoryNativeRequest,
  hooks: { guard?: (bound: boolean) => void; prove?: () => void } = {},
): FactoryNativeCheck & { readonly steps: string[] } {
  const steps: string[] = [];
  let boundId: unknown;
  return {
    steps,
    guard(binding) {
      steps.push(binding === undefined ? "guard" : "guard-bound");
      hooks.guard?.(binding !== undefined);
      if (binding === undefined) return;
      const bound = binding as { nativeConversationId: unknown; target: unknown };
      if (JSON.stringify(bound.target) !== JSON.stringify(expected.proof.target)) {
        throw new FactoryNativeRefusal({ reason: "wrong-target" });
      }
      boundId = bound.nativeConversationId;
    },
    prove(record) {
      steps.push("prove");
      hooks.prove?.();
      const value = record as Record<string, unknown>;
      if (
        value.nativeConversationId !== boundId ||
        value.requestKey !== expected.proof.requestKey ||
        JSON.stringify(value.proof) !== JSON.stringify(expected.proof)
      ) {
        throw new FactoryNativeRefusal({ reason: "ambiguous" });
      }
      return value as { nativeConversationId: number; nativeSubmissionId: number };
    },
  };
}

const refusal = (reason: string) =>
  expect.objectContaining({ _tag: "FactoryNativeRefusal", reason });

/** Resolves once a failed model call leaves the run sleeping in a retry that this process never wakes. */
function retrySleeping(harness: Harness) {
  const sleeping = Promise.withResolvers<void>();
  const observation = harness.observeCommits({
    advance({ changes }) {
      for (const change of changes) {
        if (
          change.type === "task" &&
          change.value.state.status === "sleeping" &&
          (change.value.state.checkpoint as { phase?: string }).phase === "retry"
        ) {
          sleeping.resolve();
        }
      }
    },
    end() {},
  });
  return sleeping.promise.finally(() => observation.detach());
}

const retryable = (): Script[number] => (_context, helpers) => ({
  ...helpers.reply("transient"),
  stopReason: "error",
  errorMessage: "overloaded",
});

async function bindings(native: Native) {
  return native.keyed(native.root.id, "t3f:bind:");
}

it("binds in a commit of its own, verifies the binding after reopen and then admits once", async () => {
  await using world = await makeWorld(["answer 1"]);
  let native = await world.openNative();
  let held = true;
  let rechecks = 0;
  // The catalog checks the lease, then the supplied guard; the third guard follows the binding commit.
  const losing = gate({
    recheck: () => {
      if (++rechecks === 3) held = false;
      return null;
    },
  });
  let catalog = world.catalog(native.writer, { epoch: 1, holdsLease: () => held });
  define(catalog);
  const saved = receipt("request-1");
  expect(await catalog.deliver(saved, losing)).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  const [binding] = await bindings(native);
  expect(binding).toMatchObject({ type: "write", status: "done" });
  const conversations = await native.conversations();
  expect(conversations).toHaveLength(2);
  const created = conversations.find((id) => id !== native.root.id)!;
  expect(await native.keyed(created, "t3f:")).toEqual([]);
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(0);

  catalog.close();
  native = await world.openNative();
  catalog = world.catalog(native.writer);
  const accepted = await catalog.deliver(saved, gate());
  expect(accepted).toMatchObject({
    outcome: "accepted",
    delivery: { nativeConversationId: created },
  });
  expect(await native.conversations()).toEqual(conversations);
  expect(await bindings(native)).toEqual([binding]);
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(1);
  expect(await catalog.deliver(saved, gate())).toEqual({
    ...accepted,
    outcome: "replayed",
  });
  expect(await native.keyed(created, "t3f:")).toHaveLength(1);
});

it("rolls back a refused binding with its conversation, and a refused admission with its proof", async () => {
  await using world = await makeWorld(["answer 1", "answer 2"]);
  const native = await world.openNative();
  const catalog = world.catalog(native.writer);
  define(catalog);
  let rechecks = 0;
  // A Stop observed inside the creating commit rolls back the conversation and its binding.
  const held = gate({ recheck: () => (++rechecks === 2 ? "stopped" : null) });
  const saved = receipt("request-1");
  expect(await catalog.deliver(saved, held)).toEqual({ outcome: "deferred", reason: "stopped" });
  expect(await native.conversations()).toEqual([native.root.id]);
  expect(await bindings(native)).toEqual([]);
  expect(await native.scheduling()).toBe("paused");

  const direct = request("delivery-1");
  await expect(
    native.writer.deliver(
      direct,
      check(direct, {
        prove: () => {
          throw new Error("unproven output");
        },
      }),
    ),
  ).rejects.toThrow("unproven output");
  const [binding] = await bindings(native);
  const conversation = (await native.conversations()).find((id) => id !== native.root.id)!;
  expect(binding).toBeDefined();
  expect(await native.keyed(conversation, "t3f:")).toEqual([]);
  expect(await native.keyed(native.root.id, "t3f:proof:")).toEqual([]);
  expect(world.runtime.calls()).toBe(0);

  const admitted = check(direct);
  const record = await native.writer.deliver(direct, admitted);
  expect(admitted.steps).toEqual(["guard", "guard-bound", "guard-bound", "prove"]);
  expect(record).toMatchObject({
    nativeConversationId: conversation,
    requestKey: "t3f:delivery-1",
  });
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(1);
  expect(await native.keyed(conversation, "t3f:")).toHaveLength(1);
  expect(await native.keyed(native.root.id, "t3f:proof:")).toHaveLength(1);
  expect(await catalog.deliver(saved, gate())).toMatchObject({ outcome: "accepted" });
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(2);
});

it("recovers an admission whose acknowledgement was lost from a paused Harness without waking its due retry", async () => {
  await using world = await makeWorld([retryable(), "answer after retry"]);
  let native = await world.openNative();
  let catalog = world.catalog(native.writer);
  define(catalog);
  const db = world.raw();
  db.exec(
    "CREATE TRIGGER fault BEFORE UPDATE ON factory_delivery BEGIN SELECT RAISE(ABORT, 'crash'); END",
  );
  const saved = receipt("request-1");
  const sleeping = retrySleeping(native.harness);
  await expect(catalog.deliver(saved, gate())).rejects.toThrow("crash");
  await sleeping;
  expect(world.runtime.calls()).toBe(1);
  db.exec("DROP TRIGGER fault");
  db.close();
  catalog.close();

  world.setNow(10 ** 9);
  native = await world.openNative();
  expect(await native.scheduling()).toBe("paused");
  expect(native.harness.wake()).toMatchObject({ active: true });
  catalog = world.catalog(native.writer);
  const recovered = await catalog.deliver(saved, gate());
  if (recovered.outcome !== "accepted") throw new Error(recovered.outcome);
  const [input] = await native.keyed(recovered.delivery.nativeConversationId, "t3f:");
  expect(input).toMatchObject({ id: recovered.delivery.nativeSubmissionId, type: "input" });
  expect(await native.scheduling()).toBe("paused");
  expect(native.harness.wake()).toMatchObject({ active: true });
  expect(world.runtime.calls()).toBe(1);

  // The pending retry was live: only an explicit resume runs it, once.
  native.harness.resume();
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(2);
  expect(await native.keyed(recovered.delivery.nativeConversationId, "t3f:")).toEqual([
    expect.objectContaining({ id: input!.id, status: "done" }),
  ]);
});

it("replays an exact admission read-only and parks changed content, target or identity without submitting", async () => {
  await using world = await makeWorld(["answer 1"]);
  let native = await world.openNative();
  const original = request("delivery-1");
  const record = await native.writer.deliver(original, check(original));
  await native.harness.waitForIdle(world.context);
  native = await world.openNative();

  const replay = check(original);
  expect(await native.writer.deliver(original, replay)).toEqual(record);
  // A hit never reaches the admission guard.
  expect(replay.steps).toEqual(["guard", "guard-bound", "prove"]);
  const changed: Array<[FactoryNativeRequest, string]> = [
    [{ ...original, body: "Synthetic changed text" }, "ambiguous"],
    [{ ...original, proof: { ...original.proof, digest: sha("other") } }, "ambiguous"],
    [
      {
        ...original,
        proof: { ...original.proof, target: { ...target("logical-main"), role: "side" } },
      },
      "wrong-target",
    ],
  ];
  for (const [altered, reason] of changed) {
    await expect(native.writer.deliver(altered, check(altered))).rejects.toThrow(refusal(reason));
  }
  for (const unsupported of [
    { ...original, delivery: "steer" as const },
    { ...original, attachments: [{ stagedId: "blob-1", sha256: sha("bytes"), byteSize: 5 }] },
  ]) {
    const refused = check(unsupported);
    await expect(native.writer.deliver(unsupported, refused)).rejects.toThrow(
      refusal("unsupported"),
    );
    expect(refused.steps).toEqual([]);
  }
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(1);
  const conversation = (record as { nativeConversationId: ConversationId }).nativeConversationId;
  expect(await native.keyed(conversation, "t3f:")).toHaveLength(1);
});

it("fails closed on duplicate keys and conflicting mappings found on separate pages, and on an incomplete scan", async () => {
  await using world = await makeWorld(["answer 1", "answer 2", "answer 3"]);
  let native = await world.openNative();
  const deliver = (r: FactoryNativeRequest) => native.writer.deliver(r, check(r));
  const first = request("delivery-1");
  const second = request("delivery-2");
  const third = request("delivery-3");
  let conversation: ConversationId | undefined;
  for (const r of [first, second, third]) {
    // One run per receipt keeps the model call count exact.
    conversation = ((await deliver(r)) as { nativeConversationId: ConversationId })
      .nativeConversationId;
    await native.harness.waitForIdle(world.context);
  }
  const duplicate = async (
    conversationId: ConversationId,
    requestId: string,
    remap?: (data: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const [row] = (await native.keyed(conversationId, requestId)).filter(
      (r) => r.requestId === requestId,
    );
    await native.harness.commit(async (tx) => {
      if (row!.type !== "write") {
        await tx.createSubmission({
          type: "input",
          status: "unanswered",
          reason: "tamper",
          conversationId,
          requestId,
        });
        return;
      }
      const entry = await tx.entry(row!.entry!);
      const data = entry!.data as Record<string, unknown>;
      const copy = await tx.appendEntry(conversationId, {
        kind: entry!.kind,
        data: (remap === undefined ? data : remap(data)) as JsonObject,
      });
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId,
        requestId,
        entry: copy.id,
      });
    }, world.context);
  };
  if (conversation === undefined) throw new Error("no conversation");
  // Indexed lookup returns one row; the second sits on a later page.
  await duplicate(conversation, first.proof.requestKey);
  await duplicate(native.root.id, `t3f:proof:${conversation}:${second.proof.requestKey}`);
  native = await world.openNative();
  for (const r of [first, second]) {
    await expect(deliver(r)).rejects.toThrow(refusal("ambiguous"));
  }
  expect(await deliver(third)).toMatchObject({ nativeSubmissionId: expect.any(Number) });

  // Half of an admission is missing evidence, never a reason to submit again.
  const [inputOnly, proofOnly] = [request("delivery-8"), request("delivery-9")];
  await native.harness.commit(async (tx) => {
    await tx.createSubmission({
      type: "input",
      status: "unanswered",
      reason: "tamper",
      conversationId: conversation,
      requestId: inputOnly.proof.requestKey,
    });
    const entry = await tx.appendEntry(native.root.id, { kind: "t3.factory.proof", data: {} });
    await tx.createSubmission({
      type: "write",
      status: "done",
      conversationId: native.root.id,
      requestId: `t3f:proof:${conversation}:${proofOnly.proof.requestKey}`,
      entry: entry.id,
    });
  }, world.context);
  for (const r of [inputOnly, proofOnly]) {
    await expect(deliver(r)).rejects.toThrow(refusal("ambiguous"));
  }
  expect(await native.keyed(conversation, "t3f:delivery-9")).toEqual([]);

  // An incomplete page budget is not evidence of uniqueness.
  native = await world.openNative({ pageSize: 1, maxPages: 2 });
  await expect(deliver(third)).rejects.toThrow(refusal("ambiguous"));

  // A conflicting second mapping for the same logical conversation blocks even a fresh request.
  native = await world.openNative();
  await duplicate(native.root.id, "t3f:bind:logical-main", (data) => ({
    ...data,
    nativeConversationId: native.root.id,
  }));
  native = await world.openNative();
  await expect(deliver(request("delivery-4"))).rejects.toThrow(refusal("ambiguous"));
  expect(await native.keyed(conversation, "t3f:delivery-4")).toEqual([]);
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(3);
});

it("keeps factories and roles apart, side first, and queues a busy second receipt behind an idle first", async () => {
  const release = Promise.withResolvers<void>();
  await using world = await makeWorld([
    "side answer",
    async () => {
      await release.promise;
      return "first main answer";
    },
    "second main answer",
    "factory-b answer",
  ]);
  const native = await world.openNative();
  const catalog = world.catalog(native.writer);
  define(catalog);
  const side = await catalog.deliver(
    receipt("occurrence-1", {
      targetReservation: "side:nightly-1",
      actor: { kind: "schedule", id: "schedule-1" },
    }),
    gate({
      grant: {
        instanceId,
        factoryId: "factory-a",
        operation: "deliver",
        scheduleReservation: "nightly-1",
      },
    }),
  );
  await native.harness.waitForIdle(world.context);
  const [first, second] = await Promise.all([
    catalog.deliver(receipt("request-1"), gate()),
    catalog.deliver(receipt("request-2"), gate()),
  ]);
  const placed = [side, first, second].map((result) => {
    if (result.outcome !== "accepted") throw new Error(result.outcome);
    return result.delivery;
  });
  const status = async (index: number) =>
    (await native.keyed(placed[index]!.nativeConversationId, placed[index]!.nativeRequestId))[0]
      ?.status;
  expect(await status(1)).toBe("placed");
  expect(await status(2)).toBe("queued");
  release.resolve();
  await native.harness.waitForIdle(world.context);
  const other = await catalog.deliver(
    receipt("request-3", { factoryId: "factory-b", revisionId: "rev-b1" }),
    gate({}, "factory-b"),
  );
  if (other.outcome !== "accepted") throw new Error(other.outcome);
  placed.push(other.delivery);
  await native.harness.waitForIdle(world.context);

  expect(placed.map((d) => [d.factoryId, d.role, d.reservationId])).toEqual([
    ["factory-a", "side", "nightly-1"],
    ["factory-a", "main", "main"],
    ["factory-a", "main", "main"],
    ["factory-b", "main", "main"],
  ]);
  expect(new Set(placed.map((d) => d.nativeConversationId)).size).toBe(3);
  expect(placed[1]!.nativeConversationId).toBe(placed[2]!.nativeConversationId);
  expect(await bindings(native)).toHaveLength(3);
  for (const index of placed.keys()) expect(await status(index)).toBe("done");
  expect(world.runtime.calls()).toBe(4);
});

it("defers a receipt queued behind a turn that lost ownership; the next owner recovers one and admits the other", async () => {
  await using world = await makeWorld(["answer 1", "answer 2"]);
  const native = await world.openNative();
  let held = true;
  let rechecks = 0;
  // The fourth guard is the first receipt's admission: its lease check passed, so it commits natively.
  const losing = gate({
    recheck: () => {
      if (++rechecks === 4) held = false;
      return null;
    },
  });
  const catalog = world.catalog(native.writer, { epoch: 1, holdsLease: () => held });
  define(catalog);
  const a = receipt("request-1");
  const b = receipt("request-2");
  const stale = { outcome: "deferred", reason: "stale-owner" };
  expect(await Promise.all([catalog.deliver(a, losing), catalog.deliver(b, losing)])).toEqual([
    stale,
    stale,
  ]);
  expect(rechecks).toBe(4);
  expect(await bindings(native)).toHaveLength(1);

  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(1);

  const next = world.catalog(native.writer, { epoch: 2, holdsLease: () => true });
  const placed = [];
  for (const saved of [a, b]) {
    const result = await next.deliver(saved, gate());
    if (result.outcome !== "accepted") throw new Error(result.outcome);
    placed.push(result.delivery);
  }
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(2);
  expect(placed[0]!.nativeConversationId).toBe(placed[1]!.nativeConversationId);
  for (const delivery of placed) {
    expect(
      await native.keyed(delivery.nativeConversationId, delivery.nativeRequestId),
    ).toHaveLength(1);
  }
});

it("refuses attachments and steer before any native work and keeps the receipt reserved", async () => {
  await using world = await makeWorld();
  const native = await world.openNative();
  const catalog = world.catalog(native.writer);
  define(catalog);
  const attached = receipt("request-1", {
    attachments: [{ stagedId: "blob-1", sha256: sha("bytes"), byteSize: 5 }],
  });
  const steer = receipt("request-2", { delivery: "steer" });
  for (const saved of [attached, steer, attached]) {
    expect(await catalog.deliver(saved, gate())).toMatchObject({
      outcome: "refused",
      reason: "unsupported",
    });
  }
  expect(catalog.inspect().deliveries.map((d) => d.state)).toEqual(["reserved", "reserved"]);
  expect(await native.conversations()).toEqual([native.root.id]);
  expect(await native.scheduling()).toBe("paused");
});

it("keeps a queued receipt queued when the busy conversation is aborted", async () => {
  const release = Promise.withResolvers<void>();
  await using world = await makeWorld([
    async () => {
      await release.promise;
      return "first answer";
    },
    "second answer",
  ]);
  const native = await world.openNative();
  const [first, second] = [request("delivery-1"), request("delivery-2")];
  const placed = (await native.writer.deliver(first, check(first))) as {
    nativeConversationId: ConversationId;
  };
  await native.writer.deliver(second, check(second));
  const conversation = (await native.harness.conversation(
    placed.nativeConversationId,
    world.context,
  ))!;
  const aborted = conversation.abort(world.context);
  release.resolve();
  await aborted;
  const status = async (r: FactoryNativeRequest) =>
    (await native.keyed(conversation.id, r.proof.requestKey))[0]?.status;
  expect(await status(second)).toBe("queued");
  await native.harness.waitForIdle(world.context);
  expect(await status(second)).toBe("queued");
  // The kept input is answered by the next run, as the pin documents for `onAbort: "keep"`.
  const third = request("delivery-3");
  await native.writer.deliver(third, check(third));
  await native.harness.waitForIdle(world.context);
  expect(await status(second)).toBe("done");
});
