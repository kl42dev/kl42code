// @effect-diagnostics nodeBuiltinImport:off -- real file-backed Pi storage and catalog files in a disposable directory.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  defineEntry,
  Harness,
  InboxDoc,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type DocumentId,
  type HarnessOptions,
  type JsonObject,
  type Storage,
  type SubmissionCreate,
  type SubmissionId,
  type Tx,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it, vi } from "vite-plus/test";

import { offlineRuntime } from "../testkit/nativeFixture.ts";
import {
  FactoryNativeRefusal,
  openFactoryCatalog,
  readFactoryCatalogMark,
  recordFactoryObservation,
  type FactoryCatalogDeliveryFact,
  type FactoryCatalogOwner,
  type FactoryDelivery,
  type FactoryDeliveryGate,
  type FactoryNativeCheck,
  type FactoryNativeRequest,
  type FactoryNativeTarget,
  type FactoryNativeWriter,
  type FactoryReceiptClaim,
  type FactorySavedInput,
} from "./FactoryCatalog.ts";
import {
  controlProof,
  decodeCore,
  encodeCore,
  keyOf,
  bodyDigestOf,
  nativeDigestOf,
  nativeRequestKeyOf,
  type ControlContinuity,
  type ControlMark,
} from "./FactoryControlProof.ts";
import { nativeReader, takeIssuedSurvey } from "./FactoryNativeReader.ts";
import { createFactoryPiWriter, type FactoryNativeSurvey } from "./FactoryPiWriter.ts";
import { BINDING_PREFIX } from "./FactoryPlacedInputs.ts";
import {
  advanceAfterFailure,
  exclusionRequestId,
  recoverInterrupted,
  releaseQueued,
  type InterruptedRun,
  type ReleaseWriter,
} from "./NativeRelease.ts";
import {
  openFencedHarness,
  openFencedSqliteStorage,
  openPlacementControl,
  scopeOf,
  seedPlacedInputs,
  surveyWindow,
  type PlacementControl,
  type PlacementLease,
} from "./PlacementFence.ts";
import {
  bindingOf,
  controlRows,
  HISTORY_LIMIT,
  t3,
  t3RunEvidence,
} from "./placementScenarios.fixture.ts";

const instanceId = "instance-1";
const sha = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
type Script = Parameters<typeof offlineRuntime>[0];
type Scan = { readonly pageSize: number; readonly maxPages: number };

/** T3's current history of this instance, read as the daemon reads it; every observation must be continuous. */
function observe(intake: string, storeIncarnation: string, prior: ControlMark | null) {
  using db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
  db.exec("BEGIN");
  const seen = controlProof(db, storeIncarnation).continuityOf(instanceId, prior, HISTORY_LIMIT);
  if (seen.outcome !== "continuous") throw new Error(`Unobservable fixture: ${seen.outcome}`);
  return seen;
}

/**
 * Real Pi Durable 1.6 storage on a file, opened fenced and paired under a real v2 T3 intake whose owner `lease-n` the
 * catalog observed before adoption; a fake model and a clock that only moves when a test moves it. `inputs` is the
 * fence's input mode for every store the world opens.
 */
async function makeWorld(
  script: Script = [],
  settings: Partial<NonNullable<HarnessOptions["settings"]>> = {},
  inputs?: "any" | "receipts",
) {
  const temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "f4a3-"));
  const runtime = await offlineRuntime(script, { enabled: true, baseDelayMs: 1000 });
  const { context } = runtime;
  let now = 1;
  let native: { readonly storage: Storage; readonly harness: Harness } | undefined;
  const catalogs: Array<{ close(): void }> = [];
  const controls: PlacementControl[] = [];
  const closeNative = async () => {
    await native?.harness.close(context);
    native = undefined;
  };
  const intake = NodePath.join(temp.path, "intake.sqlite");
  const catalogPath = NodePath.join(temp.path, "catalog.sqlite");
  await t3(intake, "accept", "seed", instanceId);
  const storeIncarnation = bindingOf(intake, instanceId).storeIncarnation;
  /** One process lease per owner, shared by its catalog and its placement control. */
  const leases = new Map<number, () => boolean>();
  const owners = new Map<
    number,
    {
      control: PlacementControl;
      pre: ControlContinuity;
      fresh: boolean;
      lease: PlacementLease;
      observed: ControlMark;
      generation: number;
      /** This owner's controls of other storages, which its one record never covers. */
      others: Map<string, PlacementControl>;
    }
  >();
  let owner = 0;
  /**
   * A new process records T3's history in the catalog, T3 adopts `lease-n`, and the placement control opens from that
   * recorded mark at `generation`. Its catalog and native handles are opened by `catalog` and `openNative`. Without
   * `ready` the owner records no comparison here: a successor of delivered work records its own with `recordReadiness`.
   */
  const adopt = async (ordinal = owner + 1, { ready = true, generation = 0 } = {}) => {
    const scope = { path: catalogPath, instanceId, intakeIncarnation: storeIncarnation };
    const stored = readFactoryCatalogMark({ ...scope, holdsLease: () => true });
    const pre = observe(intake, storeIncarnation, stored);
    recordFactoryObservation({
      ...scope,
      holdsLease: () => true,
      create: stored === null,
      observation: pre,
    });
    const adopted = await t3(intake, "adopt", `lease-${ordinal}`, instanceId);
    if (adopted.outcome === "failed") throw new Error("T3 refused the fixture adoption");
    // The owner's own comparison of storage-1 through T3; no stand-in claim makes a T3 delivery row.
    const recorded = ready ? (await t3(intake, "ready", "storage-1", instanceId)).outcome : "ready";
    if (recorded !== "ready") throw new Error(`T3 refused the fixture readiness: ${recorded}`);
    const lease = {
      check: () =>
        (leases.get(ordinal) ?? (() => true))() ? ("held" as const) : ("lost" as const),
    };
    const observed = pre.latest;
    const control = openPlacementControl({
      ...bindingOf(intake, instanceId, generation, lease, "storage-1"),
      observed,
    });
    if (control.opened.latest.ownerOrdinal !== ordinal || control.ownerEpoch !== `lease-${ordinal}`)
      throw new Error("Unexpected fixture owner");
    controls.push(control);
    owners.set(ordinal, {
      control,
      pre,
      fresh: true,
      lease,
      observed,
      generation,
      others: new Map(),
    });
    owner = ordinal;
  };
  /** The current owner's control of `storageId`; placement on any store but storage-1 refuses `wrong-store`. */
  const controlOf = (storageId: string) => {
    const adopted = owners.get(owner)!;
    if (storageId === "storage-1") return adopted.control;
    let control = adopted.others.get(storageId);
    if (control === undefined) {
      control = openPlacementControl({
        ...bindingOf(intake, instanceId, adopted.generation, adopted.lease, storageId),
        observed: adopted.observed,
      });
      controls.push(control);
      adopted.others.set(storageId, control);
    }
    return control;
  };
  await adopt(1);
  /** Opens the native store of the current owner without touching its reserved root. */
  const openBare = async (scan: Scan = { pageSize: 1, maxPages: 256 }, storageId = "storage-1") => {
    await closeNative();
    const control = controlOf(storageId);
    const storage = await openFencedSqliteStorage(
      NodePath.join(temp.path, "native.sqlite"),
      control,
      storageId,
      inputs,
    );
    const harness = await openFencedHarness(
      storage,
      {
        ...runtime.options,
        settings: { ...runtime.options.settings, ...settings },
        now: () => now,
        setTimer: () => () => {},
      },
      context,
    );
    native = { storage, harness };
    const writer = createFactoryPiWriter({
      storeIncarnation,
      instanceId,
      storageId,
      harness,
      storage,
      context,
      agent: { model: runtime.model },
      scan,
    });
    return { storage, harness, writer, control };
  };
  const openNative = async (scan?: Scan, storageId?: string) => {
    const { storage, harness, writer, control } = await openBare(scan, storageId);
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
    /** The native and ledger conversations a binding row names. */
    const mapping = async (row: SubmissionRecord) => {
      const entry = await harness.commit((tx) => tx.entry(row.entry!), context);
      return entry!.data as {
        nativeConversationId: ConversationId;
        ledgerConversationId: ConversationId;
      };
    };
    return {
      storage,
      harness,
      writer,
      control,
      root,
      scheduling,
      keyed,
      conversations,
      mapping,
    };
  };
  // T3 stand-in: the owner that first delivered a receipt claimed it, and every later delivery presents that claim.
  const claims = new Map<string, FactoryReceiptClaim>();
  /** The catalog of owner `epoch`, under the lease its placement control checks too. */
  const catalog = (writer: FactoryNativeWriter, epoch = owner, holds = () => true) => {
    const adopted = owners.get(epoch);
    if (adopted === undefined) throw new Error(`Owner ${epoch} was never adopted`);
    leases.set(epoch, holds);
    const self: FactoryCatalogOwner = {
      epoch,
      leaseEpoch: `lease-${epoch}`,
      intakeIncarnation: storeIncarnation,
      holdsLease: holds,
    };
    const scope = { path: catalogPath, instanceId, intakeIncarnation: storeIncarnation };
    let { pre, post }: { pre: ControlContinuity; post: ControlContinuity } = {
      pre: adopted.pre,
      // The placement handle's own observation installs the owner it was opened for.
      post: adopted.control.opened,
    };
    if (adopted.fresh) adopted.fresh = false;
    else {
      // The same owner reattaches: no adoption between its two observations.
      pre = observe(
        intake,
        storeIncarnation,
        readFactoryCatalogMark({ ...scope, holdsLease: holds }),
      );
      recordFactoryObservation({ ...scope, holdsLease: holds, observation: pre });
      post = observe(intake, storeIncarnation, pre.latest);
    }
    const handle = openFactoryCatalog({
      path: catalogPath,
      instanceId,
      owner: self,
      writer,
      pre,
      post,
    });
    catalogs.push(handle);
    const claimOf = (saved: FactorySavedInput) => {
      if (!claims.has(saved.receiptId)) claims.set(saved.receiptId, claimBy(self, saved));
      return claims.get(saved.receiptId)!;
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
  const pairs: Harness[] = [];
  /** Another fenced store with its own Harness beside the world's native one, closed with the world. */
  const openPair = async (name: string, storageId: string, control = controlOf(storageId)) => {
    const storage = await openFencedSqliteStorage(
      NodePath.join(temp.path, name),
      control,
      storageId,
      inputs,
    );
    const harness = await openFencedHarness(
      storage,
      { ...runtime.options, now: () => now, setTimer: () => () => {} },
      context,
    );
    pairs.push(harness);
    return { storage, harness };
  };
  /**
   * The placement control of another instance, or of the same one in another T3 file, whose owner is `lease-1` and
   * recorded its comparison of `storageId`.
   */
  const otherControl = async (path: string, id: string, storageId = "storage-1") => {
    await t3(path, "accept", "seed", id);
    await t3(path, "adopt", "lease-1", id);
    await t3(path, "ready", storageId, id);
    const control = openPlacementControl(bindingOf(path, id, 0, undefined, storageId));
    controls.push(control);
    return control;
  };
  /** Writes outside every fence, as damaged storage could hold; the native store stays closed around it. */
  const damage = async <A>(change: (harness: Harness) => Promise<A>) => {
    await closeNative();
    const storage = await openNodeSqliteStorage(NodePath.join(temp.path, "native.sqlite"));
    const harness = await Harness.open(storage, { ...runtime.options, now: () => now }, context);
    try {
      return await change(harness);
    } finally {
      await harness.close(context);
    }
  };
  return {
    runtime,
    context,
    intake,
    storeIncarnation,
    adopt,
    owner: () => owner,
    damage,
    openPair,
    otherControl,
    openBare,
    openNative,
    closeNative,
    catalog,
    raw,
    path: (name: string) => NodePath.join(temp.path, name),
    setNow: (value: number) => {
      now = value;
    },
    [Symbol.asyncDispose]: async () => {
      for (const handle of catalogs) handle.close();
      await closeNative();
      for (const harness of pairs) await harness.close(context);
      for (const control of controls) control.close();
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

/** The fields of T3's successful claim this gate reads. */
const claimBy = (owner: FactoryCatalogOwner, saved: FactorySavedInput): FactoryReceiptClaim => ({
  claimOwner: {
    storeIncarnation: owner.intakeIncarnation,
    instanceId,
    epoch: owner.leaseEpoch,
    ordinal: owner.epoch,
  },
  disposition: { receiptId: saved.receiptId, sequence: saved.sequence, state: "claimed" },
});

/** Without `claim`, the world presents the receipt's original claim. */
type Gate = Omit<FactoryDeliveryGate, "claim"> & { readonly claim?: FactoryDeliveryGate["claim"] };
const gate = (overrides: Partial<FactoryDeliveryGate> = {}, factoryId = "factory-a"): Gate => ({
  grant: { instanceId, factoryId, operation: "deliver" },
  control: { instanceId, generation: 0, releasedGeneration: 0, holdGeneration: null },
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

/** Read authority for exactly one receipt. F8a issues it; this fixture only scopes it. */
const reader = (saved: FactorySavedInput) => () => ({
  instanceId,
  factoryId: saved.factoryId,
  receiptId: saved.receiptId,
  operation: "lookupReceipt" as const,
});

/** Counts committed native changes, so a read that commits none is shown to be read-only. */
function changes(harness: Harness) {
  let count = 0;
  const observation = harness.observeCommits({
    advance(commit) {
      count += commit.changes.length;
    },
    end() {},
  });
  return { count: () => count, [Symbol.dispose]: () => observation.detach() };
}

/**
 * Spies on every method of the actual objects, so a pair that must stay paired is observed in place. Only outermost
 * calls count: a method one of them calls internally, while it is still pending, is not a call by the code under test.
 */
function spyMethods(objects: Readonly<Record<string, object>>) {
  const used = new Set<string>();
  const spies: Array<{ mockRestore(): void }> = [];
  let pending = 0;
  for (const [label, object] of Object.entries(objects)) {
    const target = object as Record<string, (...args: unknown[]) => unknown>;
    const names = new Set<string>();
    for (let level = object; level !== Object.prototype; level = Object.getPrototypeOf(level))
      for (const name of Object.getOwnPropertyNames(level))
        if (
          name !== "constructor" &&
          typeof Object.getOwnPropertyDescriptor(level, name)?.value === "function"
        )
          names.add(name);
    for (const name of names) {
      const method = target[name]!;
      const spy = vi.spyOn(target, name).mockImplementation(function (this: unknown, ...args) {
        if (pending === 0) used.add(`${label}.${name}`);
        pending++;
        let result: unknown;
        try {
          result = method.apply(this, args);
        } catch (error) {
          pending--;
          throw error;
        }
        if (!(result instanceof Promise)) {
          pending--;
          return result;
        }
        return result.finally(() => pending--);
      });
      spies.push(spy);
    }
  }
  return {
    used: () => [...used].toSorted(),
    [Symbol.dispose]: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

const refusal = (reason: string) =>
  expect.objectContaining({ _tag: "FactoryNativeRefusal", reason });
/** A paused store waits for whole-store recovery; that is never a permanent refusal. */
const recoveryPending = expect.objectContaining({
  _tag: "FactoryNativeDeferral",
  reason: "recovery-pending",
});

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

/** The synthetic request IDs of the user messages one model request carried, in order. */
const sentUsers = (context: {
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
}) =>
  context.messages.flatMap((message) =>
    message.role === "user"
      ? [/Synthetic text ([\w-]+)/.exec(JSON.stringify(message.content))![1]!]
      : [],
  );

/** One offline tool that may change something, counting each execution. */
function installTool(world: { runtime: Awaited<ReturnType<typeof offlineRuntime>> }) {
  const runs = { count: 0 };
  world.runtime.options.registry.install({
    name: "fixture",
    tools: [
      {
        name: "offline",
        description: "Offline only",
        parameters: { type: "object", properties: {} },
        replay: "unsafe",
        async execute() {
          runs.count++;
          return { output: [{ type: "text", text: "synthetic result" }] };
        },
      },
    ],
  });
  return runs;
}

/** The release writer of this store's owner, bound to the control its storage was opened fenced with. */
const releaseWriter = (native: Native): ReleaseWriter => ({
  harness: native.harness,
  storage: native.storage,
  control: native.control,
  instanceId,
  generation: 0,
  epoch: native.control.ownerEpoch,
});
/** A person's release under the open, never-stopped instance, for the owner `lease-1` unless another is named. */
const permit = (interrupted: InterruptedRun, epoch = "lease-1") => ({
  storageId: interrupted.storageId,
  permissionId: `permission-${interrupted.taskId}`,
  actor: { kind: "person" as const, id: "person-1" },
  instanceId,
  epoch,
  authority: { kind: "open" as const, generation: 0 },
  interrupted,
});

/** A write that claims an entry before it was appended; only a tampered store holds one. */
const queuedWrite = (conversationId: ConversationId, requestId: string, entry: number) =>
  ({
    type: "write",
    status: "queued",
    conversationId,
    requestId,
    entry,
  }) as unknown as SubmissionCreate;

async function bindings(native: Native) {
  return native.keyed(native.root.id, "t3f:bind:");
}

const attribute = (native: Native, nativeConversationId: number, inputIds: readonly number[]) =>
  native.writer.attribute({ storageId: "storage-1", nativeConversationId, inputIds });
/** The catalog proof the writer recorded, without its fixed scope. */
const claimOf = ({ proof: { scope: _, ...claim } }: FactoryNativeRequest) => claim;

/** The custody fact a delivery implies; both digests are recomputed here, never read back from the catalog. */
const factOf = (
  saved: FactorySavedInput,
  d: FactoryDelivery,
  state: "reserved" | "accepted",
  admitted: boolean,
): FactoryCatalogDeliveryFact => ({
  sequence: saved.sequence,
  receiptId: saved.receiptId,
  deliveryId: d.deliveryId,
  environmentId: saved.environmentId,
  sourceNamespace: saved.sourceNamespace,
  requestId: saved.requestId,
  reservationDigest: sha(
    JSON.stringify([
      saved.receiptId,
      saved.sequence,
      saved.fingerprint,
      saved.releaseEligible,
      saved.heldByGeneration,
    ]),
  ),
  nativeDigest: sha(
    JSON.stringify([
      "t3-factory-delivery-v2",
      instanceId,
      d.factoryId,
      d.revisionId,
      d.role,
      d.reservationId,
      d.conversationId,
      d.deliveryId,
      saved.receiptId,
      saved.sequence,
      saved.fingerprint,
      saved.delivery,
    ]),
  ),
  state,
  admitted,
  delivery: {
    factoryId: d.factoryId,
    revisionId: d.revisionId,
    projectId: d.projectId,
    workspaceRef: d.workspaceRef,
    role: d.role,
    reservationId: d.reservationId,
    conversationId: d.conversationId,
    storageId: d.storageId,
    nativeRequestId: d.nativeRequestId,
    nativeConversationId: state === "accepted" ? d.nativeConversationId : null,
    nativeSubmissionId: state === "accepted" ? d.nativeSubmissionId : null,
  },
});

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
  let catalog = world.catalog(native.writer, 1, () => held);
  define(catalog);
  const saved = receipt("request-1");
  expect(await catalog.deliver(saved, losing)).toEqual({
    outcome: "deferred",
    reason: "stale-owner",
  });
  const [binding] = await bindings(native);
  expect(binding).toMatchObject({ type: "write", status: "done" });
  const { nativeConversationId: created, ledgerConversationId: ledger } = await native.mapping(
    binding!,
  );
  const conversations = await native.conversations();
  expect(conversations).toEqual([native.root.id, created, ledger]);
  expect(await native.keyed(created, "t3f:")).toEqual([]);
  expect(await native.keyed(ledger, "t3f:")).toEqual([]);
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(0);

  catalog.close();
  native = await world.openNative();
  catalog = world.catalog(native.writer);
  // Only the binding exists: an explicit absence, and the read creates and starts nothing.
  const [reservation] = catalog.inspect().deliveries;
  expect(await catalog.lookupReceipt(saved, reader(saved))).toEqual({
    outcome: "absent",
    deliveryId: reservation!.deliveryId,
  });
  expect(await native.conversations()).toEqual(conversations);
  let checks = 0;
  // With the root and binding already present, the third check is inside admission.
  const lateStop = gate({
    control: { instanceId, generation: 1, releasedGeneration: 1, holdGeneration: null },
    recheck: () => (++checks === 3 ? "stopped" : null),
  });
  expect(await catalog.deliver(saved, lateStop)).toEqual({
    outcome: "deferred",
    reason: "stopped",
  });
  expect(await native.keyed(created, "t3f:")).toEqual([]);
  expect(await native.keyed(ledger, "t3f:")).toEqual([]);
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(0);
  const accepted = await catalog.deliver(
    saved,
    gate({ control: { instanceId, generation: 2, releasedGeneration: 2, holdGeneration: null } }),
  );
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
  expect(await catalog.lookupReceipt(saved, reader(saved))).toEqual({
    ...accepted,
    outcome: "found",
    inputStatus: "done",
    state: "accepted",
  });
  // The proof lives in the binding's ledger; the root keeps only the binding.
  expect(await native.keyed(created, "t3f:")).toHaveLength(1);
  expect(await native.keyed(ledger, "t3f:proof:")).toHaveLength(1);
  expect(await native.keyed(native.root.id, "t3f:")).toEqual([binding]);
});

it("rolls back a refused binding with its conversation, and a refused admission with its proof", async () => {
  await using world = await makeWorld(["answer 1", "answer 2"]);
  // A Stop inside the commit that would create the reserved root leaves a new store empty.
  const bare = await world.openBare();
  const early = request("delivery-0");
  // With no root a read finds nothing and creates nothing.
  expect(await bare.writer.lookup(early, check(early))).toBeUndefined();
  let guards = 0;
  const stopRoot = check(early, {
    guard: () => {
      if (++guards === 2) throw new Error("stopped");
    },
  });
  await expect(bare.writer.deliver(early, stopRoot)).rejects.toThrow("stopped");
  expect(stopRoot.steps).toEqual(["guard", "guard"]);
  expect((await bare.storage.scanConversations({}, 10, undefined, world.context)).items).toEqual(
    [],
  );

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
  const pending = structuredClone(direct);
  await expect(
    native.writer.deliver(
      pending,
      check(direct, {
        guard: () => {
          Reflect.set(pending.proof.target, "instanceId", "other-instance");
        },
        prove: () => {
          throw new Error("unproven output");
        },
      }),
    ),
  ).rejects.toThrow("unproven output");
  const [binding] = await bindings(native);
  const { nativeConversationId: conversation, ledgerConversationId: ledger } = await native.mapping(
    binding!,
  );
  expect(await native.keyed(conversation, "t3f:")).toEqual([]);
  expect(await native.keyed(ledger, "t3f:")).toEqual([]);
  expect(await native.keyed(native.root.id, "t3f:")).toEqual([binding]);
  expect(world.runtime.calls()).toBe(0);

  const admitted = check(direct);
  // A read queued behind the admitting turn sees its commit, never a half-done turn.
  const [record, read] = await Promise.all([
    native.writer.deliver(direct, admitted),
    native.writer.lookup(direct, check(direct)),
  ]);
  expect(read).toMatchObject({ record });
  expect(admitted.steps).toEqual(["guard", "guard-bound", "guard-bound", "prove"]);
  expect(record).toMatchObject({
    nativeConversationId: conversation,
    requestKey: "t3f:delivery-1",
  });
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(1);
  expect(await native.keyed(conversation, "t3f:")).toHaveLength(1);
  expect(await native.keyed(ledger, "t3f:proof:")).toHaveLength(1);
  expect(await native.keyed(native.root.id, "t3f:")).toEqual([binding]);
  expect(await catalog.deliver(saved, gate())).toMatchObject({ outcome: "accepted" });
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(2);
});

it("recovers lost acknowledgements read-only on a paused store and defers fresh input until whole-store recovery", async () => {
  await using world = await makeWorld(["answer a1", retryable(), "fresh answer", "side answer"]);
  let native = await world.openNative();
  let catalog = world.catalog(native.writer);
  define(catalog);
  const db = world.raw();
  db.exec(
    "CREATE TRIGGER fault BEFORE UPDATE ON factory_delivery BEGIN SELECT RAISE(ABORT, 'crash'); END",
  );
  // Every acknowledgement is lost after its native commit: a completed input on A, a retrying run on B and an
  // input queued behind it.
  const onB = { factoryId: "factory-b", revisionId: "rev-b1" };
  const [a1, b1, b2] = [
    receipt("request-a1"),
    receipt("request-b1", onB),
    receipt("request-b2", onB),
  ];
  await expect(catalog.deliver(a1, gate())).rejects.toThrow("crash");
  await native.harness.waitForIdle(world.context);
  const sleeping = retrySleeping(native.harness);
  await expect(catalog.deliver(b1, gate({}, "factory-b"))).rejects.toThrow("crash");
  await sleeping;
  await expect(catalog.deliver(b2, gate({}, "factory-b"))).rejects.toThrow("crash");
  expect(world.runtime.calls()).toBe(2);
  db.exec("DROP TRIGGER fault");
  db.close();
  catalog.close();

  world.setNow(10 ** 9);
  native = await world.openNative();
  expect(await native.scheduling()).toBe("paused");
  expect(native.harness.wake()).toMatchObject({ active: true });
  catalog = world.catalog(native.writer);
  // Held, every lost reply is still established read-only: no write, no wake of the due retry, no model call.
  const looked: FactoryDelivery[] = [];
  {
    using reads = changes(native.harness);
    for (const [saved, factoryId, status] of [
      [a1, "factory-a", "done"],
      [b1, "factory-b", "placed"],
      [b2, "factory-b", "queued"],
    ] as const) {
      const control = { instanceId, generation: 1, releasedGeneration: 0, holdGeneration: 1 };
      expect(await catalog.deliver(saved, gate({ control }, factoryId))).toEqual({
        outcome: "deferred",
        reason: "stopped",
      });
      const found = await catalog.lookupReceipt(saved, reader(saved));
      if (found.outcome !== "found" || found.state !== "reserved") throw new Error(found.outcome);
      expect.soft(found.inputStatus).toBe(status);
      looked.push(found.delivery);
    }
    // From native IDs alone the same receipts read back, and no catalog row is consulted or changed.
    const snapshot = catalog.inspect();
    const [onA, onB1, onB2] = looked as [FactoryDelivery, FactoryDelivery, FactoryDelivery];
    expect([
      ...(await attribute(native, onA.nativeConversationId, [onA.nativeSubmissionId])),
      ...(await attribute(native, onB1.nativeConversationId, [
        onB1.nativeSubmissionId,
        onB2.nativeSubmissionId,
      ])),
    ]).toEqual(
      (
        [
          [onA, "done", true],
          [onB1, "placed", true],
          [onB2, "queued", false],
        ] as const
      ).map(([delivery, inputStatus, bodyChecked]) =>
        expect.objectContaining({
          kind: "receipt",
          nativeSubmissionId: delivery.nativeSubmissionId,
          inputStatus,
          bodyChecked,
          claim: expect.objectContaining({
            deliveryId: delivery.deliveryId,
            receiptId: delivery.receiptId,
            requestKey: delivery.nativeRequestId,
          }),
        }),
      ),
    );
    expect(catalog.inspect()).toEqual(snapshot);
    expect(reads.count()).toBe(0);
  }
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(2);
  const recovered: FactoryDelivery[] = [];
  for (const [saved, through] of [
    [a1, gate()],
    [b2, gate({}, "factory-b")],
  ] as const) {
    const result = await catalog.deliver(saved, through);
    if (result.outcome !== "accepted") throw new Error(result.outcome);
    recovered.push(result.delivery);
  }
  expect(recovered).toEqual([looked[0], looked[2]]);
  const status = async (index: number) =>
    (
      await native.keyed(recovered[index]!.nativeConversationId, recovered[index]!.nativeRequestId)
    )[0]?.status;
  expect([await status(0), await status(1)]).toEqual(["done", "queued"]);

  // Fresh input would resume the whole Harness, so it waits for recovery, even when its proof would roll back.
  const priorConversations = await native.conversations();
  const priorBindings = await bindings(native);
  const missing = request("delivery-unbound", "logical-new");
  await expect(native.writer.deliver(missing, check(missing))).rejects.toThrow(recoveryPending);
  expect.soft(await native.conversations()).toEqual(priorConversations);
  expect.soft(await bindings(native)).toEqual(priorBindings);

  // A bound main and an unbound scheduled side both wait with their reservations, across a reopen too.
  const a2 = receipt("request-a2");
  const side = receipt("occurrence-1", {
    targetReservation: "side:nightly-1",
    actor: { kind: "schedule", id: "schedule-1" },
  });
  const sideGate = gate({
    grant: {
      instanceId,
      factoryId: "factory-a",
      operation: "deliver",
      scheduleReservation: "nightly-1",
    },
  });
  const waiting = { outcome: "deferred", reason: "recovery-pending" };
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await catalog.deliver(a2, gate())).toEqual(waiting);
    expect(await catalog.deliver(side, sideGate)).toEqual(waiting);
    catalog.close();
    native = await world.openNative();
    catalog = world.catalog(native.writer);
  }
  const reserved = catalog.inspect().deliveries.slice(-2);
  expect(reserved.map((d) => [d.requestId, d.state])).toEqual([
    ["request-a2", "reserved"],
    ["occurrence-1", "reserved"],
  ]);
  expect(await catalog.lookupReceipt(side, reader(side))).toEqual({
    outcome: "absent",
    deliveryId: reserved[1]!.deliveryId,
  });
  expect(await catalog.deliver(side, gate())).toEqual({
    outcome: "deferred",
    reason: "missing-grant",
  });
  const follow = receipt("follow", { targetReservation: side.targetReservation });
  expect(await catalog.deliver(follow, gate())).toEqual({
    outcome: "deferred",
    reason: "side-pending",
  });
  expect(await catalog.lookupReceipt(follow, reader(follow))).toEqual({
    outcome: "absent",
    deliveryId: null,
  });
  expect(
    await catalog.deliver(
      receipt("request-media", {
        attachments: [{ stagedId: "blob-1", sha256: sha("bytes"), byteSize: 5 }],
      }),
      gate(),
    ),
  ).toMatchObject({ outcome: "refused", reason: "unsupported" });
  // Steer stays a permanent refusal, never a wait.
  expect(
    await catalog.deliver(receipt("request-steer", { delivery: "steer" }), gate()),
  ).toMatchObject({ outcome: "refused", reason: "unsupported" });
  expect(await native.conversations()).toEqual(priorConversations);
  expect(await bindings(native)).toEqual(priorBindings);
  const logical = catalog.inspect().conversations.find((c) => c.factoryId === "factory-a")!;
  const direct = request("delivery-direct", logical.conversationId);
  const unproven = check(direct, {
    prove: () => {
      throw new Error("unproven output");
    },
  });
  await expect(native.writer.deliver(direct, unproven)).rejects.toThrow(recoveryPending);
  expect(unproven.steps).toEqual(["guard", "guard-bound"]);
  expect(await native.keyed(recovered[0]!.nativeConversationId, "t3f:")).toHaveLength(1);
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(2);

  // Whole-store recovery settles every live task before anything may wake; the queued input stays queued.
  const { tasks } = await native.harness.inspect(world.context);
  expect(tasks.length).toBeGreaterThan(0);
  for (const { record } of tasks) await native.harness.abortTask(record.id, world.context);
  for (const { record } of tasks) await native.harness.waitForTask(record.id, world.context);
  expect(world.runtime.calls()).toBe(2);
  // B's aborted run is interrupted and T3 never recorded it, so both still wait.
  expect(await catalog.deliver(a2, gate())).toEqual(waiting);
  expect(await catalog.deliver(side, sideGate)).toEqual(waiting);
  expect(world.runtime.calls()).toBe(2);
  // The side's binding commits before admission; its input waits.
  expect(await bindings(native)).toHaveLength(priorBindings.length + 1);
  expect(await status(1)).toBe("queued");

  // A paused store can have a live task before it has a bookkeeping root.
  await using other = await makeWorld([retryable()]);
  const { harness } = await other.openBare();
  const worker = await harness.createConversation(
    { ownership: { kind: "ownerless" }, agent: { model: other.runtime.model } },
    other.context,
  );
  const pending = retrySleeping(harness);
  await worker.commit(
    (tx) => worker.submit(tx, { type: "input", requestId: "pending", content: "pending" }),
    other.context,
  );
  await pending;
  const paused = await other.openBare();
  expect(await paused.writer.lookup(missing, check(missing))).toBeUndefined();
  await expect(paused.writer.deliver(missing, check(missing))).rejects.toThrow(recoveryPending);
  const remaining = await paused.storage.scanConversations({}, 10, undefined, other.context);
  expect(remaining.items.map((row) => row.id)).toEqual([worker.id]);
});

it("replays an exact admission read-only and parks changed content, target or identity without submitting", async () => {
  await using world = await makeWorld(["answer 1"]);
  let native = await world.openNative();
  const original = request("delivery-1");
  let first = true;
  const record = await native.writer.deliver(
    {
      ...original,
      get body() {
        if (!first) return "Changed after submission";
        first = false;
        return original.body;
      },
    },
    check(original),
  );
  await native.harness.waitForIdle(world.context);
  native = await world.openNative();

  const lookup = structuredClone(original);
  const found = native.writer.lookup(lookup, check(original));
  Reflect.set(lookup.proof.target, "instanceId", "other-instance");
  await expect.soft(found).resolves.toEqual({ record, inputStatus: "done" });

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
    await expect(native.writer.lookup(altered, check(altered))).rejects.toThrow(refusal(reason));
    await expect(native.writer.deliver(altered, check(altered))).rejects.toThrow(refusal(reason));
  }
  // Another storage is refused before any step, even for a logical conversation not bound yet.
  const unbound = request("delivery-2", "logical-other");
  const foreignStore = {
    ...unbound,
    proof: { ...unbound.proof, target: { ...unbound.proof.target, storageId: "storage-2" } },
  };
  // A request for another instance of the same storage ID is refused the same way.
  const foreignInstance = {
    ...unbound,
    proof: { ...unbound.proof, target: { ...unbound.proof.target, instanceId: "instance-2" } },
  };
  for (const foreign of [foreignStore, foreignInstance]) {
    await expect
      .soft(native.writer.lookup(foreign, check(foreign)))
      .rejects.toThrow(refusal("wrong-target"));
  }
  for (const [early, reason] of [
    [{ ...original, delivery: "steer" as const }, "unsupported"],
    [
      { ...original, attachments: [{ stagedId: "blob-1", sha256: sha("bytes"), byteSize: 5 }] },
      "unsupported",
    ],
    [foreignStore, "wrong-target"],
    [foreignInstance, "wrong-target"],
  ] as const) {
    const refused = check(early);
    await expect(native.writer.deliver(early, refused)).rejects.toThrow(refusal(reason));
    expect(refused.steps).toEqual([]);
  }
  expect(await native.conversations()).toHaveLength(3);
  // A writer takes the actual pair and the store its installation names; anything else refuses before any call.
  const expected = { storeIncarnation: world.storeIncarnation, instanceId, storageId: "storage-1" };
  const other = await world.openPair("other.sqlite", "storage-2");
  using elsewhere = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "f4a4-other-"));
  const raw = await openNodeSqliteStorage(NodePath.join(elsewhere.path, "native.sqlite"));
  const rawHarness = await Harness.open(raw, world.runtime.options, world.context);
  try {
    const route =
      (harness: Harness, storage: Storage, change: Partial<typeof expected> = {}) =>
      () =>
        createFactoryPiWriter({
          ...expected,
          ...change,
          harness,
          storage,
          context: world.context,
          agent: { model: world.runtime.model },
          scan: { pageSize: 1, maxPages: 256 },
        });
    using calls = spyMethods({
      harness: native.harness,
      storage: native.storage,
      otherHarness: other.harness,
      otherStorage: other.storage,
      rawHarness,
      raw,
    });
    for (const [make, reason] of [
      [route(rawHarness, raw), "unsupported"],
      [route(rawHarness, native.storage), "unsupported"],
      [route(native.harness, raw), "unsupported"],
      // Crossed: each Harness belongs to the other storage.
      [route(native.harness, other.storage), "wrong-target"],
      [route(other.harness, native.storage), "wrong-target"],
      // A valid pair of another store, and this pair under another expected store, intake or instance.
      [route(other.harness, other.storage), "wrong-target"],
      [route(native.harness, native.storage, { storageId: "storage-2" }), "wrong-target"],
      [route(native.harness, native.storage, { storeIncarnation: "intake-other" }), "wrong-target"],
      [route(native.harness, native.storage, { instanceId: "instance-2" }), "wrong-target"],
    ] as const)
      expect.soft(make).toThrow(refusal(reason));
    expect.soft(calls.used()).toEqual([]);
  } finally {
    await rawHarness.close(world.context);
  }
  // The other store's own writer refuses this store's request and proves nothing from the same numeric IDs.
  const beside = createFactoryPiWriter({
    ...expected,
    storageId: "storage-2",
    harness: other.harness,
    storage: other.storage,
    context: world.context,
    agent: { model: world.runtime.model },
    scan: { pageSize: 1, maxPages: 256 },
  });
  for (const method of ["lookup", "deliver"] as const) {
    const refused = check(original);
    await expect.soft(beside[method](original, refused)).rejects.toThrow(refusal("wrong-target"));
    expect.soft(refused.steps).toEqual([]);
  }
  const ids = record as { nativeConversationId: number; nativeSubmissionId: number };
  await expect(
    beside.attribute({
      storageId: "storage-2",
      nativeConversationId: ids.nativeConversationId,
      inputIds: [ids.nativeSubmissionId],
    }),
  ).rejects.toThrow(refusal("ambiguous"));
  expect((await other.storage.scanConversations({}, 10, undefined, world.context)).items).toEqual(
    [],
  );
  for (const invalid of [
    { storageId: "" },
    { storageId: " " },
    { instanceId: " " },
    { storeIncarnation: " " },
    { storageId: "\ud800" },
    { instanceId: "" },
    { storeIncarnation: "\ud800" },
    { scan: { pageSize: 0, maxPages: 1 } },
    { scan: null as never },
    { scan: undefined as never },
  ]) {
    expect
      .soft(() =>
        createFactoryPiWriter({
          ...expected,
          harness: native.harness,
          storage: native.storage,
          context: world.context,
          agent: { model: world.runtime.model },
          scan: { pageSize: 1, maxPages: 1 },
          ...invalid,
        }),
      )
      .toThrow("Invalid Factory writer options");
  }
  expect.soft(() => createFactoryPiWriter(null as never)).toThrow("Invalid Factory writer options");
  // Attribution calls only Storage reads: no Harness method, no commit, no wake. A bad query reads nothing.
  using calls = spyMethods({ harness: native.harness, storage: native.storage });
  const watched = native.writer;
  const { nativeConversationId, nativeSubmissionId } = record as {
    nativeConversationId: number;
    nativeSubmissionId: number;
  };
  for (const [conversationId, inputIds] of [
    [nativeConversationId, []],
    [nativeConversationId, [0]],
    [nativeConversationId, [1.5]],
    [nativeConversationId, new Array<number>(1)],
    [nativeConversationId, [nativeSubmissionId, nativeSubmissionId]],
    [nativeConversationId, Array.from({ length: 257 }, (_, index) => index + 1)],
    [0, [nativeSubmissionId]],
  ] as const) {
    await expect(
      watched.attribute({ storageId: "storage-1", nativeConversationId: conversationId, inputIds }),
    ).rejects.toThrow("Invalid Factory attribution query");
  }
  await expect(
    watched.attribute({
      storageId: "storage-2",
      nativeConversationId,
      inputIds: [nativeSubmissionId],
    }),
  ).rejects.toThrow(refusal("wrong-target"));
  expect(calls.used()).toEqual([]);
  const requested = [nativeSubmissionId];
  const evidence = watched.attribute({
    storageId: "storage-1",
    nativeConversationId,
    inputIds: requested,
  });
  requested.length = 0;
  expect(await evidence).toEqual([
    {
      kind: "receipt",
      nativeSubmissionId,
      inputStatus: "done",
      entryId: expect.any(Number),
      bodyChecked: true,
      bodySha256: sha(original.body),
      claim: claimOf(original),
    },
  ]);
  expect(calls.used()).toEqual([
    "storage.entry",
    "storage.scanSubmissions",
    "storage.submission",
    "storage.submissionByRequest",
  ]);
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(1);
  // A binding this store holds for another instance under the same storage ID is never read as its own.
  const foreignBound = await native.harness.commit(async (tx) => {
    const bound = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const book = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const entry = await tx.appendEntry(native.root.id, {
      kind: "t3.factory.binding",
      data: {
        version: 2,
        nativeConversationId: bound.id,
        ledgerConversationId: book.id,
        target: { ...target("logical-foreign"), instanceId: "instance-2" },
      },
    });
    await tx.createSubmission({
      type: "write",
      status: "done",
      conversationId: native.root.id,
      requestId: "t3f:bind:logical-foreign",
      entry: entry.id,
    });
    const input = await tx.createSubmission({
      type: "input",
      status: "unanswered",
      reason: "tamper",
      conversationId: bound.id,
    });
    return { conversationId: bound.id, inputId: input.id };
  }, world.context);
  await expect
    .soft(attribute(native, foreignBound.conversationId, [foreignBound.inputId]))
    .rejects.toThrow(refusal("wrong-target"));
  await expect
    .soft(native.writer.survey({ storageId: "storage-1" }))
    .rejects.toThrow(refusal("wrong-target"));
  // The same file opened fenced under another storage identity: its bindings name the original store.
  const renamed = await world.openNative(undefined, "storage-2");
  await expect(
    renamed.writer.attribute({
      storageId: "storage-2",
      nativeConversationId,
      inputIds: [nativeSubmissionId],
    }),
  ).rejects.toThrow(refusal("wrong-target"));
  native = await world.openNative();
  const conversation = nativeConversationId as ConversationId;
  expect(await native.keyed(conversation, "t3f:")).toHaveLength(1);
  const { ledgerConversationId: ledger } = await native.mapping((await bindings(native))[0]!);
  for (const id of [ledger, native.root.id]) {
    const stray = await native.harness.commit(
      (tx) =>
        tx.createSubmission({
          type: "continue",
          conversationId: id,
          status: "unanswered",
          reason: "tamper",
        }),
      world.context,
    );
    await expect.soft(attribute(native, id, [stray.id])).rejects.toThrow(refusal("ambiguous"));
  }
});

/** Conversations and submissions in one closed or open native file, read beside whatever Harness holds it. */
function nativeRows(path: string) {
  using db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  const count = (table: string) =>
    Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
  return { conversations: count("conversations"), submissions: count("submissions") };
}

it.each([
  { route: "aa", late: false },
  { route: "aa", late: true },
  { route: "ab", late: false },
  { route: "ba", late: false },
  { route: "bb", late: false },
  { route: "intake", late: false },
  { route: "intake", late: true },
  { route: "instance", late: false },
  { route: "instance", late: true },
] as const)(
  "routes a catalog delivery only through the expected pair and store, under a real late Stop too ($route, late $late)",
  async ({ route, late }) => {
    await using world = await makeWorld(["answer 1"]);
    // The installation expects storage-1 of this instance in this T3 file: pair a. Pair b is another valid pair.
    const a = await world.openNative();
    const b =
      route === "intake" || route === "instance"
        ? // Same storage ID, owner ordinal and epoch text, but another T3 file or another instance of this one.
          await world.openPair(
            "b.sqlite",
            "storage-1",
            route === "intake"
              ? await world.otherControl(world.path("other-intake.sqlite"), instanceId)
              : await world.otherControl(world.intake, "instance-2"),
          )
        : await world.openPair("b.sqlite", "b");
    const [harness, storage] =
      route.length === 2
        ? [(route[0] === "a" ? a : b).harness, (route[1] === "a" ? a : b).storage]
        : [b.harness, b.storage];
    let native: ReturnType<typeof createFactoryPiWriter> | undefined;
    const catalog = world.catalog({
      storageId: "storage-1",
      lookup: (request, check) => native!.lookup(request, check),
      async deliver(request, check) {
        // T3 commits a Stop of the intended instance after the catalog's checks, before native work.
        if (late)
          expect(await t3(world.intake, "stop", "stop-late", instanceId)).toMatchObject({
            stop: { generation: 1 },
          });
        return native!.deliver(request, check);
      },
    });
    define(catalog);
    const files = [world.path("native.sqlite"), world.path("b.sqlite")];
    const rows = () => files.map(nativeRows);
    const before = { rows: rows(), catalog: catalog.inspect() };
    using commitsA = changes(a.harness);
    using commitsB = changes(b.harness);
    const build = () =>
      createFactoryPiWriter({
        storeIncarnation: world.storeIncarnation,
        instanceId,
        storageId: "storage-1",
        harness,
        storage,
        context: world.context,
        agent: { model: world.runtime.model },
        scan: { pageSize: 1, maxPages: 256 },
      });
    const deliver = () => catalog.deliver(receipt("request-1"), gate());
    if (route !== "aa") {
      let refused: unknown;
      try {
        native = build();
      } catch (error) {
        refused = error;
      }
      // Whatever a writer built over this pair would do stays visible: it must never get that far.
      if (native !== undefined) await deliver().catch(() => undefined);
      await harness.waitForIdle(world.context).catch(() => undefined);
      expect({
        refused,
        commits: [commitsA.count(), commitsB.count()],
        calls: world.runtime.calls(),
        rows: rows(),
        catalogChanged: JSON.stringify(catalog.inspect()) !== JSON.stringify(before.catalog),
      }).toEqual({
        refused: refusal("wrong-target"),
        commits: [0, 0],
        calls: 0,
        rows: before.rows,
        catalogChanged: false,
      });
      return;
    }
    native = build();
    if (!late) {
      expect(await deliver()).toMatchObject({ outcome: "accepted" });
      await a.harness.waitForIdle(world.context);
      expect(world.runtime.calls()).toBe(1);
      expect(rows()).toEqual([{ conversations: 3, submissions: 3 }, before.rows[1]]);
    } else {
      // The fence holds the intended store at its native commit: no input, no model call.
      await expect(deliver()).rejects.toMatchObject({ _tag: "PlacementRefusal", reason: "held" });
      expect(world.runtime.calls()).toBe(0);
      expect(rows()).toEqual(before.rows);
    }
    expect(commitsB.count()).toBe(0);
  },
);

it("fails closed on duplicate keys and conflicting mappings found on separate pages, and on an incomplete scan", async () => {
  await using world = await makeWorld(["answer 1", "answer 2", "answer 3"]);
  let native = await world.openNative();
  const deliver = (r: FactoryNativeRequest) => native.writer.deliver(r, check(r));
  const lookup = (r: FactoryNativeRequest) => native.writer.lookup(r, check(r));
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
  const { ledgerConversationId: ledger } = await native.mapping((await bindings(native))[0]!);
  // Indexed lookup returns one row; the second sits on a later page.
  await duplicate(conversation, first.proof.requestKey);
  await duplicate(ledger, `t3f:proof:${second.proof.requestKey}`);
  native = await world.openNative();
  // A failed read leaves nothing that changes a later delivery.
  for (const r of [first, second]) {
    await expect(lookup(r)).rejects.toThrow(refusal("ambiguous"));
    await expect(deliver(r)).rejects.toThrow(refusal("ambiguous"));
  }
  const recovered = await deliver(third);
  expect(recovered).toMatchObject({ nativeSubmissionId: expect.any(Number) });
  expect(await lookup(third)).toEqual({ record: recovered, inputStatus: "done" });

  // The reverse read from native IDs fails closed on the same duplicates, and one bad ID refuses the whole list.
  const transcript: ConversationId = conversation;
  const reverse = (...ids: number[]) => attribute(native, transcript, ids);
  const idOf = async (r: FactoryNativeRequest) =>
    (await native.keyed(transcript, r.proof.requestKey))[0]!.id;
  const thirdId = (recovered as { nativeSubmissionId: number }).nativeSubmissionId;
  expect(await reverse(thirdId)).toEqual([
    expect.objectContaining({ kind: "receipt", inputStatus: "done", claim: claimOf(third) }),
  ]);
  for (const ids of [[await idOf(first)], [await idOf(second)], [thirdId, await idOf(first)]]) {
    await expect(reverse(...ids)).rejects.toThrow(refusal("ambiguous"));
  }
  // A self-consistent forged admission is only its proof's claim: receipt and digest come back as recorded.
  // Any disagreement with the native input, its binding or its placed text refuses.
  type Saved = {
    version: number;
    nativeConversationId: number;
    nativeSubmissionId: number;
    requestKey: string;
    bodySha256: string;
    proof: FactoryNativeRequest["proof"];
  };
  const forge = (
    id: string,
    remap: (data: Saved) => unknown,
    placed = `Synthetic text ${id}`,
    book = ledger,
    state: "done" | "queued" | "placed" | "unanswered" = "unanswered",
  ) =>
    native.harness.commit(async (tx) => {
      const honest = request(id);
      const key = honest.proof.requestKey;
      const message = await tx.appendEntry(transcript, {
        kind: "pi.user",
        model: [{ role: "user", content: placed, timestamp: 0 }],
      });
      const input = await tx.createSubmission({
        type: "input",
        status: state,
        reason: "tamper",
        ...(state === "unanswered" || state === "queued" ? { entry: message.id } : {}),
        conversationId: transcript,
        requestId: key,
      } as SubmissionCreate);
      const data = remap({
        version: 1,
        nativeConversationId: transcript,
        nativeSubmissionId: input.id,
        requestKey: key,
        bodySha256: sha(honest.body),
        proof: honest.proof,
      });
      const entry = await tx.appendEntry(book, {
        kind: "t3.factory.proof",
        data: data as JsonObject,
      });
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: ledger,
        requestId: `t3f:proof:${key}`,
        entry: entry.id,
      });
      return input.id;
    }, world.context);
  const elsewhere = await forge("forged-0", (data) => ({
    ...data,
    proof: { ...data.proof, receiptId: "receipt-elsewhere" },
  }));
  expect(await reverse(elsewhere)).toEqual([
    {
      kind: "receipt",
      nativeSubmissionId: elsewhere,
      inputStatus: "unanswered",
      entryId: expect.any(Number),
      bodyChecked: true,
      bodySha256: sha(request("forged-0").body),
      claim: { ...claimOf(request("forged-0")), receiptId: "receipt-elsewhere" },
    },
  ]);
  const unsafe: Array<[(data: Saved) => unknown, (string | undefined)?, ConversationId?]> = [
    [(data) => ({ ...data, nativeSubmissionId: data.nativeSubmissionId + 1 })],
    [(data) => ({ ...data, nativeConversationId: ledger })],
    [(data) => ({ ...data, requestKey: "t3f:elsewhere" })],
    [(data) => ({ ...data, bodySha256: sha("other") })],
    [(data) => ({ ...data, proof: { ...data.proof, requestKey: "t3f:elsewhere" } })],
    [(data) => ({ ...data, proof: { ...data.proof, target: target("logical-other") } })],
    [(data) => ({ ...data, proof: { ...data.proof, deliveryId: 7 } })],
    [(data) => ({ ...data, proof: { ...data.proof, deliveryId: "another-delivery" } })],
    [(data) => ({ ...data, proof: { ...data.proof, scope: "unrelated" } })],
    [(data) => ({ ...data, proof: { ...data.proof, revisionId: "" } })],
    [(data) => ({ ...data, proof: { ...data.proof, receiptId: "\uD800" } })],
    [(data) => data, "Synthetic changed text"],
    [(data) => data, undefined, transcript],
  ];
  for (const [index, [remap, placed, book]] of unsafe.entries()) {
    await expect
      .soft(reverse(await forge(`forged-${index + 1}`, remap, placed, book)))
      .rejects.toThrow(refusal("ambiguous"));
  }
  for (const status of ["done", "placed", "queued"] as const) {
    const bad = await forge("state-" + status, (data) => data, undefined, ledger, status);
    await expect.soft(reverse(bad)).rejects.toThrow(refusal("ambiguous"));
  }
  // Native work that never claimed a Factory key stays distinct from a broken Factory proof.
  const [keyless, note, resumed, claimedWrite] = await native.harness.commit(async (tx) => {
    const entry = () => tx.appendEntry(transcript, { kind: "note", data: {} });
    const rows = [
      await tx.createSubmission({
        type: "input",
        status: "unanswered",
        reason: "tamper",
        conversationId: transcript,
      }),
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: transcript,
        requestId: "ordinary",
        entry: (await entry()).id,
      }),
      await tx.createSubmission({
        type: "continue",
        status: "unanswered",
        reason: "tamper",
        conversationId: transcript,
      }),
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: transcript,
        requestId: "t3f:written",
        entry: (await entry()).id,
      }),
    ];
    return rows.map((row) => row.id);
  }, world.context);
  expect(await reverse(thirdId, keyless!, note!, resumed!)).toEqual([
    expect.objectContaining({ kind: "receipt", nativeSubmissionId: thirdId }),
    { kind: "unattributed", nativeSubmissionId: keyless, type: "input", status: "unanswered" },
    { kind: "unattributed", nativeSubmissionId: note, type: "write", status: "done" },
    { kind: "unattributed", nativeSubmissionId: resumed, type: "continue", status: "unanswered" },
  ]);
  // The same file opened fenced under another storage identity: its bindings name the original store.
  const renamed = await world.openNative({ pageSize: 2, maxPages: 256 }, "storage-2");
  await expect
    .soft(
      renamed.writer.attribute({
        storageId: "storage-2",
        nativeConversationId: transcript,
        inputIds: [keyless!, resumed!],
      }),
    )
    .rejects.toThrow(refusal("wrong-target"));
  native = await world.openNative();
  await expect(reverse(claimedWrite!)).rejects.toThrow(refusal("ambiguous"));
  // An ID of another conversation, or of nothing, never names an input here; a ledger is never a transcript.
  const [proofRow] = await native.keyed(ledger, `t3f:proof:${third.proof.requestKey}`);
  await expect(reverse(proofRow!.id)).rejects.toThrow(refusal("wrong-target"));
  await expect(reverse(10 ** 9)).rejects.toThrow(refusal("ambiguous"));
  await expect(attribute(native, ledger, [proofRow!.id])).rejects.toThrow(refusal("ambiguous"));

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
    const entry = await tx.appendEntry(ledger, { kind: "t3.factory.proof", data: {} });
    await tx.createSubmission({
      type: "write",
      status: "done",
      conversationId: ledger,
      requestId: `t3f:proof:${proofOnly.proof.requestKey}`,
      entry: entry.id,
    });
  }, world.context);
  await expect(reverse(await idOf(inputOnly))).rejects.toThrow(refusal("ambiguous"));
  // A proof that is not a completed write is not evidence, even when its entry matches.
  const queuedProof = request("delivery-7");
  await native.harness.commit(async (tx) => {
    const input = await tx.createSubmission({
      type: "input",
      status: "unanswered",
      reason: "tamper",
      conversationId: conversation,
      requestId: queuedProof.proof.requestKey,
    });
    const entry = await tx.appendEntry(ledger, {
      kind: "t3.factory.proof",
      data: {
        version: 1,
        nativeConversationId: conversation,
        nativeSubmissionId: input.id,
        requestKey: queuedProof.proof.requestKey,
        bodySha256: sha(queuedProof.body),
        proof: queuedProof.proof,
      },
    });
    await tx.createSubmission(
      queuedWrite(ledger, `t3f:proof:${queuedProof.proof.requestKey}`, entry.id),
    );
  }, world.context);
  for (const r of [inputOnly, proofOnly, queuedProof]) {
    await expect(lookup(r)).rejects.toThrow(refusal("ambiguous"));
    await expect(deliver(r)).rejects.toThrow(refusal("ambiguous"));
  }
  await expect(reverse(await idOf(queuedProof))).rejects.toThrow(refusal("ambiguous"));
  expect(await native.keyed(conversation, "t3f:delivery-9")).toEqual([]);

  // An incomplete page budget is not evidence of uniqueness.
  native = await world.openNative({ pageSize: 1, maxPages: 2 });
  await expect(lookup(third)).rejects.toThrow(refusal("ambiguous"));
  await expect(deliver(third)).rejects.toThrow(refusal("ambiguous"));

  // A conflicting second mapping for the same logical conversation blocks even a fresh request.
  native = await world.openNative();
  await duplicate(native.root.id, "t3f:bind:logical-main", (data) => ({
    ...data,
    nativeConversationId: native.root.id,
  }));
  native = await world.openNative();
  await expect(lookup(request("delivery-4"))).rejects.toThrow(refusal("ambiguous"));
  await expect(deliver(request("delivery-4"))).rejects.toThrow(refusal("ambiguous"));
  expect(await native.keyed(conversation, "t3f:delivery-4")).toEqual([]);
  expect(await native.scheduling()).toBe("paused");
  expect(world.runtime.calls()).toBe(3);
});

it("keeps proofs in each binding's ledger, so the root budget bounds bindings alone and never orphans a conversation", async () => {
  let prompt = "";
  await using world = await makeWorld([
    "a1",
    "a2",
    "a3",
    "b1",
    "b2",
    (context) => {
      prompt = JSON.stringify(context.messages);
      return "a4";
    },
    "b3",
  ]);
  // Two pages of one row each: room for exactly two bindings, or two admissions per conversation.
  const tiny = { pageSize: 1, maxPages: 2 };
  let native = await world.openNative(tiny);
  const deliver = async (r: FactoryNativeRequest) => {
    const record = await native.writer.deliver(r, check(r));
    await native.harness.waitForIdle(world.context);
    return record;
  };
  const onA = ["a-1", "a-2", "a-3"].map((id) => request(id, "logical-a"));
  const onB = ["b-1", "b-2"].map((id) => request(id, "logical-b"));
  for (const r of [...onA, ...onB]) await deliver(r);
  const rootRows = await native.keyed(native.root.id, "t3f:");
  expect(rootRows.map((row) => row.requestId)).toEqual([
    "t3f:bind:logical-a",
    "t3f:bind:logical-b",
  ]);
  const conversations = await native.conversations();
  expect(conversations).toHaveLength(5);
  // A third binding would not fit: refused before its conversation exists, before and after a restart.
  const third = request("c-1", "logical-c");
  // Either configuration fits two rows. Mixing the first page size with the second page count would admit four.
  let first = true;
  const changing = createFactoryPiWriter({
    storeIncarnation: world.storeIncarnation,
    instanceId,
    storageId: "storage-1",
    harness: native.harness,
    storage: native.storage,
    context: world.context,
    agent: { model: world.runtime.model },
    get scan() {
      if (!first) return tiny;
      first = false;
      return { pageSize: 2, maxPages: 1 };
    },
  });
  await expect(changing.deliver(third, check(third))).rejects.toThrow(refusal("ambiguous"));
  expect(await native.conversations()).toEqual(conversations);
  for (let round = 0; round < 2; round++) {
    await expect(native.writer.deliver(third, check(third))).rejects.toThrow(refusal("ambiguous"));
    expect(await native.conversations()).toEqual(conversations);
    native = await world.openNative(tiny);
  }
  // Both bindings verify within the budget again. B's two admissions recover at the exact boundary; A's longer
  // history parks only A's recovery, and fresh input on either still uses direct lookups.
  const recovered = await native.writer.deliver(onB[0]!, check(onB[0]!));
  await expect(native.writer.deliver(onA[0]!, check(onA[0]!))).rejects.toThrow(
    refusal("ambiguous"),
  );
  // Attribution shares the same budget: B fits exactly, A's history and a longer ID list do not.
  const onBRecord = recovered as { nativeConversationId: number; nativeSubmissionId: number };
  expect(
    await attribute(native, onBRecord.nativeConversationId, [onBRecord.nativeSubmissionId]),
  ).toEqual([expect.objectContaining({ kind: "receipt", claim: claimOf(onB[0]!) })]);
  const { nativeConversationId: onAId } = await native.mapping(rootRows[0]!);
  const [firstOnA] = await native.keyed(onAId, onA[0]!.proof.requestKey);
  await expect(attribute(native, onAId, [firstOnA!.id])).rejects.toThrow(refusal("ambiguous"));
  await expect(attribute(native, onAId, [1, 2, 3])).rejects.toThrow(
    "Invalid Factory attribution query",
  );
  for (const r of [request("a-4", "logical-a"), request("b-3", "logical-b")]) await deliver(r);
  expect(world.runtime.calls()).toBe(7);
  // Bookkeeping never reaches a model and never holds a body.
  expect(prompt).toContain("Synthetic text a-3");
  expect(prompt).not.toMatch(/t3f|t3\.factory/);
  const { nativeConversationId, ledgerConversationId } = await native.mapping(rootRows[1]!);
  expect(recovered).toMatchObject({ nativeConversationId });
  const rows = [...rootRows, ...(await native.keyed(ledgerConversationId, "t3f:"))];
  expect(rows).toHaveLength(5);
  for (const row of rows) {
    const entry = await native.harness.commit((tx) => tx.entry(row.entry!), world.context);
    expect(JSON.stringify(entry?.data)).not.toContain("Synthetic");
  }
});

it("refuses a root that holds anything but completed distinct bindings, such as an earlier layout's proof", async () => {
  const foreign: Array<
    (tx: Tx, root: ConversationId, mapped: Record<string, unknown>) => Promise<unknown>
  > = [
    async (tx, root, mapped) => {
      const entry = await tx.appendEntry(root, {
        kind: "t3.factory.binding",
        data: mapped as JsonObject,
      });
      return tx.createSubmission(queuedWrite(root, "t3f:bind:logical-queued", entry.id));
    },
    async (tx, root) => {
      const entry = await tx.appendEntry(root, { kind: "t3.factory.proof", data: {} });
      return tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: root,
        requestId: "t3f:proof:2:t3f:x",
        entry: entry.id,
      });
    },
    (tx, root) =>
      tx.createSubmission({
        type: "input",
        status: "unanswered",
        reason: "foreign",
        conversationId: root,
        requestId: "ordinary",
      }),
    ...["logical-main", "logical-other"].map(
      (logical) => async (tx: Tx, root: ConversationId, mapped: Record<string, unknown>) => {
        const data = {
          ...mapped,
          nativeConversationId: (await tx.createConversation({ ownership: { kind: "ownerless" } }))
            .id,
          ledgerConversationId: (await tx.createConversation({ ownership: { kind: "ownerless" } }))
            .id,
        } as JsonObject;
        const entry = await tx.appendEntry(root, { kind: "t3.factory.binding", data });
        return tx.createSubmission({
          type: "write",
          status: "done",
          conversationId: root,
          requestId: "t3f:bind:" + logical,
          entry: entry.id,
        });
      },
    ),
    // A ledger must never be its own transcript or any other binding's transcript.
    ...[false, true].map(
      (separate) => async (tx: Tx, root: ConversationId, mapped: Record<string, unknown>) => {
        const nativeConversationId = separate
          ? (await tx.createConversation({ ownership: { kind: "ownerless" } })).id
          : mapped.nativeConversationId;
        const data = {
          ...mapped,
          nativeConversationId,
          ledgerConversationId: mapped.nativeConversationId,
          target: { ...(mapped.target as object), conversationId: "logical-alias" },
        } as JsonObject;
        const entry = await tx.appendEntry(root, { kind: "t3.factory.binding", data });
        return tx.createSubmission({
          type: "write",
          status: "done",
          conversationId: root,
          requestId: "t3f:bind:logical-alias",
          entry: entry.id,
        });
      },
    ),
  ];
  for (const write of foreign) {
    await using world = await makeWorld(["answer 1"]);
    let native = await world.openNative();
    const first = request("delivery-1");
    await native.writer.deliver(first, check(first));
    await native.harness.waitForIdle(world.context);
    const mapped = await native.mapping((await bindings(native))[0]!);
    await native.harness.commit((tx) => write(tx, native.root.id, mapped), world.context);
    native = await world.openNative();
    const [admitted] = await native.keyed(mapped.nativeConversationId, first.proof.requestKey);
    await expect
      .soft(attribute(native, mapped.nativeConversationId, [admitted!.id]))
      .rejects.toThrow(refusal("ambiguous"));
    const mismatched = write === foreign[4];
    const next = request(
      "delivery-2",
      mismatched
        ? "logical-other"
        : foreign.slice(-2).includes(write)
          ? "logical-alias"
          : "logical-main",
    );
    await expect(native.writer.deliver(next, check(next))).rejects.toThrow(
      refusal(mismatched ? "wrong-target" : "ambiguous"),
    );
    expect(await native.keyed(mapped.nativeConversationId, "t3f:")).toHaveLength(1);
    expect(world.runtime.calls()).toBe(1);
  }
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
  // A concurrent duplicate of the first receipt recovers it read-only behind the second.
  const saved = receipt("request-1");
  const [first, second, again] = await Promise.all([
    catalog.deliver(saved, gate()),
    catalog.deliver(receipt("request-2"), gate()),
    catalog.deliver(saved, gate()),
  ]);
  expect([first.outcome, again.outcome].toSorted()).toEqual(["accepted", "replayed"]);
  expect({ ...again, outcome: "same" }).toEqual({ ...first, outcome: "same" });
  const placed = [side, first, second].map((result) => {
    if (result.outcome === "accepted" || result.outcome === "replayed") return result.delivery;
    throw new Error(result.outcome);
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

  // Three bindings, a side among them, agree with the catalog in both directions.
  const compare = () => catalog.compareNative({ limit: 10 });
  const matched = {
    outcome: "matched",
    waiting: [],
    bindings: 3,
    admissions: 4,
    lostReplies: 0,
    reads: expect.any(Number),
  };
  expect(await compare()).toEqual(matched);
  // Crossed in the catalog: each logical conversation names the other's native one.
  const db = world.raw();
  const set = db.prepare(
    "UPDATE factory_conversation SET native_conversation_id = ? WHERE conversation_id = ?",
  );
  const map = (...pairs: Array<[FactoryDelivery, FactoryDelivery]>) => {
    for (const [row] of pairs) set.run(null, row.conversationId);
    for (const [row, to] of pairs) set.run(to.nativeConversationId, row.conversationId);
  };
  const [sideDelivery, mainDelivery] = placed as [FactoryDelivery, FactoryDelivery];
  map([sideDelivery, mainDelivery], [mainDelivery, sideDelivery]);
  expect(await compare()).toEqual({ outcome: "refused", reason: "mismatch" });
  map([sideDelivery, sideDelivery], [mainDelivery, mainDelivery]);
  expect(await compare()).toEqual(matched);
  db.close();
  // Crossed natively: the side's admission copied into the main transcript and its ledger.
  const [sideOf, mainOf] = placed.map(
    async ({ nativeConversationId }) =>
      (await Promise.all((await bindings(native)).map(native.mapping))).find(
        (m) => m.nativeConversationId === nativeConversationId,
      )!.ledgerConversationId,
  );
  const sideKey = placed[0]!.nativeRequestId;
  const [proof] = await native.keyed(await sideOf!, `t3f:proof:${sideKey}`);
  const mainLedger = await mainOf!;
  await native.harness.commit(async (tx) => {
    const conversationId = placed[1]!.nativeConversationId as ConversationId;
    const entry = await tx.entry(proof!.entry!);
    const input = await tx.createSubmission({
      type: "input",
      status: "unanswered",
      reason: "tamper",
      conversationId,
      requestId: sideKey,
    });
    const copy = await tx.appendEntry(mainLedger, {
      kind: entry!.kind,
      data: {
        ...(entry!.data as JsonObject),
        nativeConversationId: conversationId,
        nativeSubmissionId: input.id,
      },
    });
    await tx.createSubmission({
      type: "write",
      status: "done",
      conversationId: mainLedger,
      requestId: proof!.requestId!,
      entry: copy.id,
    });
  }, world.context);
  expect(await compare()).toEqual({ outcome: "refused", reason: "unproven" });
  expect(world.runtime.calls()).toBe(4);
});

it("derives a sequence-ordered fact for every catalog delivery from the same passive native comparison", async () => {
  await using world = await makeWorld(["answer b", "answer a2", "answer side"]);
  const native = await world.openNative();
  const catalog = world.catalog(native.writer);
  define(catalog);
  const comparison = (waiting: string[], bindings: number, admissions: number) => ({
    outcome: waiting.length === 0 ? "matched" : "wait",
    waiting,
    bindings,
    admissions,
    lostReplies: 0,
    reads: expect.any(Number),
  });
  expect(await catalog.compareForCustody({ limit: 1 })).toEqual({
    outcome: "compared",
    comparison: comparison([], 0, 0),
    facts: [],
  });
  catalog.define({
    commandId: "define-rev-a2",
    factoryId: "factory-a",
    revisionId: "rev-a2",
    previousRevisionId: "rev-a1",
    projectId: "project-1",
    workspaceRef: "workspace:factory-a",
    definitionDigest: sha("rev-a2"),
  });
  // Saved in this sequence order, then reserved in reverse: two stopped before any native input.
  const side = receipt("occurrence-1", {
    targetReservation: "side:nightly-1",
    actor: { kind: "schedule", id: "schedule-1" },
  });
  const revised = receipt("request-1", { revisionId: "rev-a2" });
  const held = receipt("request-2");
  const other = receipt("request-3", { factoryId: "factory-b", revisionId: "rev-b1" });
  const stopped = receipt("request-4");
  const stop = gate({ recheck: () => "stopped" });
  const scheduled = gate({
    grant: {
      instanceId,
      factoryId: "factory-a",
      operation: "deliver",
      scheduleReservation: "nightly-1",
    },
  });
  const delivered = new Map<FactorySavedInput, FactoryDelivery>();
  for (const [saved, through] of [
    [stopped, stop],
    [other, gate({}, "factory-b")],
    [held, stop],
    [revised, gate()],
    [side, scheduled],
  ] as const) {
    const result = await catalog.deliver(saved, through);
    if (result.outcome === "accepted") delivered.set(saved, result.delivery);
    else expect(result).toEqual({ outcome: "deferred", reason: "stopped" });
  }
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(3);
  const ids = new Map(catalog.inspect().deliveries.map((d) => [d.receiptId, d.deliveryId]));
  const reservedAs = (saved: FactorySavedInput): FactoryDelivery => {
    const deliveryId = ids.get(saved.receiptId)!;
    return {
      ...delivered.get(revised)!,
      deliveryId,
      receiptId: saved.receiptId,
      sequence: saved.sequence,
      revisionId: saved.revisionId,
      nativeRequestId: `t3f:${deliveryId}`,
    };
  };
  const expected = {
    outcome: "compared",
    // Waiting keeps the catalog's reservation order; facts follow receipt sequence.
    comparison: comparison([ids.get(stopped.receiptId)!, ids.get(held.receiptId)!], 3, 3),
    facts: [
      factOf(side, delivered.get(side)!, "accepted", true),
      factOf(revised, delivered.get(revised)!, "accepted", true),
      factOf(held, reservedAs(held), "reserved", false),
      factOf(other, delivered.get(other)!, "accepted", true),
      factOf(stopped, reservedAs(stopped), "reserved", false),
    ],
  };

  using commits = changes(native.harness);
  const before = catalog.inspect();
  const scheduling = await native.scheduling();
  const result = await catalog.compareForCustody({ limit: 5 });
  expect(result).toEqual(expected);
  if (result.outcome !== "compared") throw new Error(result.outcome);
  expect(await catalog.compareNative({ limit: 5 })).toEqual(expected.comparison);
  // An accepted fact carries each of the acknowledgement's fourteen fields exactly once.
  for (const { deliveryId, receiptId, sequence, state, delivery } of result.facts) {
    if (state !== "accepted") continue;
    const acknowledged = [...delivered.values()].find((d) => d.deliveryId === deliveryId);
    expect({ deliveryId, receiptId, sequence, ...delivery }).toEqual(acknowledged);
  }
  // No body, actor, path, lease or intake incarnation leaves the catalog.
  const text = JSON.stringify(result);
  for (const secret of ["Synthetic text", "person-1", "schedule-1", world.path(""), "lease-1"]) {
    expect(text).not.toContain(secret);
  }
  expect(text).not.toContain("intake-incarnation-1");
  // Detached: changing one result changes neither the catalog nor the next result.
  Object.assign(result.facts[0]!.delivery, { projectId: "changed" });
  (result.facts as unknown[]).length = 0;
  (result.comparison.waiting as string[]).push("changed");
  expect(await catalog.compareForCustody({ limit: 5 })).toEqual(expected);
  // The exact bound answers; one row less exhausts both methods alike.
  for (const method of ["compareNative", "compareForCustody"] as const) {
    expect(await catalog[method]({ limit: 4 })).toEqual({
      outcome: "refused",
      reason: "exhausted",
    });
  }

  // A catalog row that the native comparison accepts but no reader could use yields no facts at all. A blank
  // destination in rev-a1 also keeps its accepted side delivery from a replay or a find, with no native read.
  const db = world.raw();
  const blank = " \t\u00a0";
  const tampered: Array<[string, string, string | number]> = [
    ["factory_delivery", "environment_id", ""],
    ["factory_delivery", "request_id", ""],
    ["factory_delivery", "sequence", 0],
    ["factory_delivery", "fingerprint", "not-a-digest"],
    ["factory_delivery", "native_digest", sha("x").toUpperCase()],
    ["factory_revision", "project_id", ""],
    ["factory_revision", "workspace_ref", ""],
    ["factory_revision", "project_id", blank],
    ["factory_revision", "workspace_ref", blank],
  ];
  for (const [table, column, value] of tampered) {
    const original = db.prepare(`SELECT ${column} AS v FROM ${table} WHERE rowid = 1`).get()!.v!;
    db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = 1`).run(value);
    expect.soft(await catalog.compareNative({ limit: 5 })).toEqual(expected.comparison);
    expect
      .soft(await catalog.compareForCustody({ limit: 5 }))
      .toEqual({ outcome: "refused", reason: "mismatch" });
    if (table === "factory_revision") {
      const pending = { outcome: "deferred", reason: "recovery-pending" };
      expect.soft(await catalog.deliver(side, scheduled)).toEqual(pending);
      expect.soft(await catalog.lookupReceipt(side, reader(side))).toEqual(pending);
    }
    db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = 1`).run(original);
  }
  db.close();
  expect(await catalog.compareForCustody({ limit: 5 })).toEqual(expected);
  expect(commits.count()).toBe(0);
  expect(catalog.inspect()).toEqual(before);
  expect(await native.scheduling()).toBe(scheduling);
  expect(world.runtime.calls()).toBe(3);

  // A catalog replaced during the native read refuses after the await, as `compareNative` does.
  await world.adopt(2);
  const copy = NodeFS.readFileSync(world.path("catalog.sqlite"));
  const replacing = world.catalog(
    {
      ...native.writer,
      survey: async (query: { readonly storageId: string }) => {
        const read = await native.writer.survey(query);
        NodeFS.renameSync(world.path("catalog.sqlite"), world.path("old.sqlite"));
        NodeFS.writeFileSync(world.path("catalog.sqlite"), copy, { mode: 0o600 });
        return read;
      },
    },
    2,
  );
  await expect(replacing.compareForCustody({ limit: 5 })).rejects.toMatchObject({
    code: "file-replaced",
  });
  expect(commits.count()).toBe(0);
});

it("rolls back admission on lease loss and leaves both receipts to recovery under the next owner", async () => {
  await using world = await makeWorld(["answer 1", "answer 2"]);
  let native = await world.openNative();
  let held = true;
  let rechecks = 0;
  // The lease drops between the final admission guard and the proof inside the native commit.
  const losing = gate({
    recheck: () => {
      if (++rechecks === 4) held = false;
      return null;
    },
  });
  const catalog = world.catalog(native.writer, 1, () => held);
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
  const { nativeConversationId, ledgerConversationId } = await native.mapping(
    (await bindings(native))[0]!,
  );
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(0);
  expect(await native.keyed(nativeConversationId, "t3f:")).toEqual([]);
  expect(await native.keyed(ledgerConversationId, "t3f:")).toEqual([]);

  // T3 adopts the next owner. Even with its lease back, the earlier owner's writer commits nothing through its
  // control; the next owner reopens the store under its own.
  await world.adopt(2);
  held = true;
  const late = request("delivery-late");
  await expect(native.writer.deliver(late, check(late))).rejects.toMatchObject({
    _tag: "PlacementRefusal",
    reason: "owner-changed",
  });
  held = false;
  native = await world.openNative();
  expect(await native.keyed(nativeConversationId, "t3f:")).toEqual([]);
  const next = world.catalog(native.writer, 2);
  // A binding with no admission is an interrupted bind; reservations without native input only wait.
  expect(await catalog.compareNative({ limit: 10 })).toEqual(stale);
  const waiting = next.inspect().deliveries.map((d) => d.deliveryId);
  expect(await next.compareNative({ limit: 10 })).toEqual({
    outcome: "wait",
    waiting,
    bindings: 1,
    admissions: 0,
    lostReplies: 0,
    reads: expect.any(Number),
  });
  expect(world.runtime.calls()).toBe(0);
  // Owner 1 claimed both: absent native input may already have run before a rewind, so neither is admitted again.
  const reserved = next.inspect();
  using commits = changes(native.harness);
  for (const saved of [a, b]) {
    expect(await next.deliver(saved, gate())).toEqual({
      outcome: "deferred",
      reason: "recovery-pending",
    });
  }
  expect(commits.count()).toBe(0);
  expect(next.inspect()).toEqual(reserved);
  // A receipt the next owner claims is admitted once.
  const c = receipt("request-3");
  const placed = await next.deliver(c, gate());
  if (placed.outcome !== "accepted") throw new Error(placed.outcome);
  await native.harness.waitForIdle(world.context);
  expect(world.runtime.calls()).toBe(1);
  expect(placed.delivery.nativeConversationId).toBe(nativeConversationId);
  expect(
    await native.keyed(placed.delivery.nativeConversationId, placed.delivery.nativeRequestId),
  ).toHaveLength(1);
  expect(await native.keyed(nativeConversationId, "t3f:")).toHaveLength(1);
  expect(await next.compareNative({ limit: 10 })).toMatchObject({
    outcome: "wait",
    waiting,
    admissions: 1,
  });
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
  expect(await catalog.compareNative({ limit: 10 })).toEqual({
    outcome: "wait",
    waiting: catalog.inspect().deliveries.map((d) => d.deliveryId),
    bindings: 0,
    admissions: 0,
    lostReplies: 0,
    reads: expect.any(Number),
  });
  expect(await native.conversations()).toEqual([native.root.id]);
  expect(await native.scheduling()).toBe("paused");
});

it("keeps a receipt queued behind an aborted or failed run and admits fresh input only after its release or advance", async () => {
  const release = Promise.withResolvers<void>();
  const failing = Promise.withResolvers<void>();
  const failingStarted = Promise.withResolvers<void>();
  const seen: string[][] = [];
  // How many calls a kept input takes depends on when its run starts, so later steps answer by content.
  const answer: Script[number] = async (context, helpers) => {
    const users = sentUsers(context);
    seen.push(users);
    const error = {
      ...helpers.reply("broken"),
      stopReason: "error",
      errorMessage: "invalid request",
    } as const;
    if (users.at(-1) === "delivery-7") return error;
    if (users.at(-1) === "delivery-9")
      return context.messages.at(-1)?.role === "toolResult"
        ? error
        : helpers.reply(helpers.call("offline", {}));
    if (users.at(-1) !== "delivery-4") return "answer";
    failingStarted.resolve();
    await failing.promise;
    return error;
  };
  await using world = await makeWorld([
    async () => {
      await release.promise;
      return "first answer";
    },
    ...Array.from({ length: 12 }, () => answer),
  ]);
  const tool = installTool(world);
  let native = await world.openNative();
  const deliveries = Array.from({ length: 10 }, (_, index) => request(`delivery-${index + 1}`));
  // The recorded run's inputs are real T3 receipts. T3 claims delivery-2 once delivery-1 is acknowledged.
  const first = await claimedRequest(world, "delivery-1");
  deliveries[0] = first.request;
  const deliver = (index: number) =>
    native.writer.deliver(deliveries[index]!, check(deliveries[index]!));
  const placed = (await deliver(0)) as { nativeConversationId: ConversationId };
  await acknowledgeDirect(world, first, placed);
  deliveries[1] = (await claimedRequest(world, "delivery-2")).request;
  const kept = await deliver(1);
  const conversation = (await native.harness.conversation(
    placed.nativeConversationId,
    world.context,
  ))!;
  const aborted = conversation.abort(world.context);
  release.resolve();
  await aborted;
  await native.harness.waitForIdle(world.context);
  const status = async (index: number) =>
    (await native.keyed(conversation.id, deliveries[index]!.proof.requestKey))[0]?.status;
  const inbox = async () =>
    (await native.harness.snapshot(InboxDoc, conversation.id, world.context))?.items?.map(
      (i) => i.id,
    );
  const failure = async () =>
    (await native.harness.snapshot(LiveDoc, conversation.id, world.context))!.runFailure!;
  expect([await status(0), await status(1)]).toEqual(["unanswered", "queued"]);
  const keptInbox = await inbox();
  // Scheduling runs again, yet fresh input would place the kept one over the interrupted range: it waits.
  expect(await native.scheduling()).toBe("running");
  await expect(deliver(2)).rejects.toThrow(recoveryPending);
  expect(await deliver(1)).toEqual(kept);
  expect([await status(1), await status(2), await inbox()]).toEqual([
    "queued",
    undefined,
    keptInbox,
  ]);
  expect(world.runtime.calls()).toBe(1);

  // A person releases the kept input after reopening; the next input follows it without the interrupted range.
  native = await world.openNative();
  const [interrupted] = (await native.writer.recoverInterrupted()).interrupted;
  const observed = { storageId: "storage-1", run: interrupted! };
  // Cut in a model request: the whole recovered range records no tool call.
  expect(await native.writer.attributeRun(observed)).toMatchObject({
    run: { toolCalls: [] },
    interrupted: [{ inputStatus: "unanswered", bodyChecked: true, claim: claimOf(deliveries[0]!) }],
    queued: [{ inputStatus: "queued", bodyChecked: false, claim: claimOf(deliveries[1]!) }],
    effects: "none-recorded",
  });
  expect(await recordRuns(world, native, "observation-1", interrupted!)).toBe("recorded");
  expect(
    await releaseQueued(releaseWriter(native), permit(interrupted!), world.context),
  ).toMatchObject({
    outcome: "released",
  });
  await native.harness.waitForIdle(world.context);
  await expect(native.writer.attributeRun(observed)).rejects.toThrow(refusal("ambiguous"));
  await deliver(2);
  await native.harness.waitForIdle(world.context);
  expect([await status(1), await status(2)]).toEqual(["done", "done"]);

  // An ordinary failed run keeps its queue too, under the Harness default `afterFailedRun: "keep"`.
  const stoppedRecord = await deliver(3);
  await failingStarted.promise;
  const keptRecord = await deliver(4);
  failing.resolve();
  await native.harness.waitForIdle(world.context);
  expect([await status(3), await status(4)]).toEqual(["unanswered", "queued"]);
  await expect(deliver(5)).rejects.toThrow(recoveryPending);
  // Reopened, the store waits for a deliberate resume, and a resume alone does not advance the failed run.
  native = await world.openNative();
  // The same evidence reads back for the interrupted and the queued input, with no write or wake.
  {
    using reads = changes(native.harness);
    expect(await native.writer.lookup(deliveries[3]!, check(deliveries[3]!))).toEqual({
      record: stoppedRecord,
      inputStatus: "unanswered",
    });
    expect(await native.writer.lookup(deliveries[4]!, check(deliveries[4]!))).toEqual({
      record: keptRecord,
      inputStatus: "queued",
    });
    expect(await native.writer.lookup(deliveries[5]!, check(deliveries[5]!))).toBeUndefined();
    const [stopped, kept] = [stoppedRecord, keptRecord].map(
      (record) => (record as { nativeSubmissionId: number }).nativeSubmissionId,
    );
    expect(await attribute(native, conversation.id, [stopped!, kept!])).toEqual([
      {
        kind: "receipt",
        nativeSubmissionId: stopped,
        inputStatus: "unanswered",
        entryId: expect.any(Number),
        bodyChecked: true,
        bodySha256: sha(deliveries[3]!.body),
        claim: claimOf(deliveries[3]!),
      },
      {
        kind: "receipt",
        nativeSubmissionId: kept,
        inputStatus: "queued",
        bodyChecked: false,
        bodySha256: sha(deliveries[4]!.body),
        claim: claimOf(deliveries[4]!),
      },
    ]);
    expect(reads.count()).toBe(0);
  }
  expect(await native.scheduling()).toBe("paused");
  await expect(deliver(5)).rejects.toThrow(recoveryPending);
  native.harness.resume();
  await expect(deliver(5)).rejects.toThrow(recoveryPending);
  const advanceFailed = async () =>
    advanceAfterFailure(
      releaseWriter(native),
      {
        ...scopeOf(native.storage)!,
        conversationId: conversation.id,
        taskId: (await failure()).taskId,
      },
      world.context,
    );
  expect(await advanceFailed()).toMatchObject({ outcome: "released" });
  await native.harness.waitForIdle(world.context);
  await deliver(5);
  await native.harness.waitForIdle(world.context);
  expect([await status(4), await status(5)]).toEqual(["done", "done"]);

  // An ordinary failure with nothing kept takes fresh input after its advance, so no empty failure is a dead end.
  await deliver(6);
  await native.harness.waitForIdle(world.context);
  await expect(deliver(7)).rejects.toThrow(recoveryPending);
  native = await world.openNative();
  const taskId = (await failure()).taskId;
  expect((await recoverInterrupted(native, world.context)).parked).toMatchObject([
    { conversationId: conversation.id, reason: "after-failure", queued: [], run: { taskId } },
  ]);
  expect(await advanceFailed()).toMatchObject({ outcome: "released" });
  native = await world.openNative();
  expect((await recoverInterrupted(native, world.context)).parked).toEqual([]);
  await deliver(7);
  await native.harness.waitForIdle(world.context);
  expect([await status(6), await status(7)]).toEqual(["unanswered", "done"]);

  // A failure after a tool round never advances implicitly.
  await deliver(8);
  await native.harness.waitForIdle(world.context);
  await expect(deliver(9)).rejects.toThrow(recoveryPending);
  expect(await advanceFailed()).toEqual({ outcome: "refused", reason: "not-eligible" });
  await expect(deliver(9)).rejects.toThrow(recoveryPending);
  expect([await status(8), await status(9), tool.count]).toEqual(["unanswered", undefined, 1]);
  expect(seen).toEqual([
    ["delivery-2"],
    ["delivery-2", "delivery-3"],
    ["delivery-2", "delivery-3", "delivery-4"],
    ["delivery-2", "delivery-3", "delivery-5"],
    ["delivery-2", "delivery-3", "delivery-5", "delivery-6"],
    ["delivery-2", "delivery-3", "delivery-5", "delivery-6", "delivery-7"],
    ["delivery-2", "delivery-3", "delivery-5", "delivery-6", "delivery-8"],
    ["delivery-2", "delivery-3", "delivery-5", "delivery-6", "delivery-8", "delivery-9"],
    ["delivery-2", "delivery-3", "delivery-5", "delivery-6", "delivery-8", "delivery-9"],
  ]);
});

it.each(["one-at-a-time", "all"] as const)(
  "defers fresh input to a conversation interrupted in a tool round until a person releases it after restart (%s)",
  async (followUpMode) => {
    const ready = Promise.withResolvers<void>();
    const seen: string[][] = [];
    let restarted = false;
    const step: Script[number] = async (context, helpers) => {
      const users = sentUsers(context);
      seen.push(users);
      if (users.at(-1) === "A") {
        await ready.promise;
        return "A done";
      }
      if (restarted) return "accepted";
      if (context.messages.at(-1)?.role !== "toolResult")
        return helpers.reply(helpers.call("offline", {}));
      // The second model request of the run fails into a retry this process never wakes, as if it died there.
      return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
    };
    await using world = await makeWorld(
      Array.from({ length: 12 }, () => step),
      { followUpMode },
    );
    const tool = installTool(world);
    let native = await world.openNative();
    let catalog = world.catalog(native.writer);
    define(catalog);
    // T3 claims one receipt of a target at a time: each at its first delivery, acknowledged once placed.
    const saved: Record<string, Awaited<ReturnType<typeof claimed>>> = {};
    const acknowledged = new Set<string>();
    let template: FactoryDelivery | undefined;
    const acknowledge = async (name: string, delivery: FactoryDelivery) => {
      const result = { outcome: "accepted", delivery };
      expect(await settle(world, saved[name]!.receipt, result)).toBe("settled");
      acknowledged.add(name);
    };
    const send = async (name: string) => {
      saved[name] ??= await claimed(world, name);
      const result = await catalog.deliver(saved[name].receipt, gate({ claim: saved[name].claim }));
      if ("delivery" in result && !acknowledged.has(name)) {
        template = result.delivery;
        await acknowledge(name, result.delivery);
      }
      return result;
    };
    const other = receipt("X", { factoryId: "factory-b", revisionId: "rev-b1" });
    const accepted = { outcome: "accepted" };
    expect(await send("A")).toMatchObject(accepted);
    expect(await send("B1")).toMatchObject(accepted);
    const db = world.raw();
    db.exec(
      "CREATE TRIGGER fault BEFORE UPDATE ON factory_delivery BEGIN SELECT RAISE(ABORT, 'crash'); END",
    );
    // B2's acknowledgement is lost after its native commit.
    await expect(send("B2")).rejects.toThrow("crash");
    db.exec("DROP TRIGGER fault");
    db.close();
    // T3 learns B2's delivery from its native commit, as a later lookup reports it.
    const lost = catalog.inspect().deliveries.find((d) => d.requestId === "B2")!;
    const [input] = await native.keyed(template!.nativeConversationId, lost.nativeRequestId);
    await acknowledge("B2", {
      ...template!,
      deliveryId: lost.deliveryId,
      receiptId: lost.receiptId,
      sequence: lost.sequence,
      nativeRequestId: lost.nativeRequestId,
      nativeSubmissionId: input!.id,
    });
    const sleeping = retrySleeping(native.harness);
    ready.resolve();
    await sleeping;
    expect(await send("C")).toMatchObject(accepted);
    expect(tool.count).toBe(1);
    catalog.close();

    restarted = true;
    native = await world.openNative();
    catalog = world.catalog(native.writer);
    const recovered = await native.writer.recoverInterrupted();
    expect(recovered.parked).toEqual([]);
    const [run] = recovered.interrupted;
    const deliveries = catalog.inspect().deliveries;
    const conversationId = run!.conversationId;
    const names = new Map<number, string>();
    for (const d of deliveries)
      for (const row of await native.keyed(conversationId, d.nativeRequestId))
        names.set(row.id, d.requestId);
    const named = (ids: readonly number[]) => ids.map((id) => names.get(id));
    expect([named(run!.inputs), named(run!.queued), run!.toolCalls.length]).toEqual(
      followUpMode === "all" ? [["B1", "B2"], ["C"], 1] : [["B1"], ["B2", "C"], 1],
    );
    const ledger = (
      await Promise.all((await bindings(native)).map((row) => native.mapping(row)))
    ).find((m) => m.nativeConversationId === conversationId)!.ledgerConversationId;
    const state = async () => ({
      inbox: (await native.harness.snapshot(InboxDoc, conversationId, world.context))?.items?.map(
        (i) => i.id,
      ),
      inputs: (await native.keyed(conversationId, "t3f:")).map((row) => [row.id, row.status]),
      proofs: (await native.keyed(ledger, "t3f:proof:")).length,
    });
    const before = await state();
    seen.length = 0;

    expect(await native.scheduling()).toBe("running");
    const waiting = { outcome: "deferred", reason: "recovery-pending" };
    expect(await send("D")).toEqual(waiting);
    // The lost acknowledgement recovers read-only; until T3 records the run, no conversation of the store takes fresh work.
    const b2 = deliveries.find((d) => d.requestId === "B2")!;
    expect(await send("B2")).toMatchObject({
      outcome: "accepted",
      delivery: { deliveryId: b2.deliveryId, nativeConversationId: conversationId },
    });
    expect(await catalog.deliver(other, gate({}, "factory-b"))).toEqual(waiting);
    expect(await send("D")).toEqual(waiting);
    expect(await state()).toEqual(before);
    expect([seen, tool.count]).toEqual([[], 1]);
    // A recovered lost reply leaves the observed run intact; its tool call stays possible.
    const observed = { storageId: "storage-1", run: run! };
    const record = await native.writer.attributeRun(observed);
    expect([
      [...record.interrupted, ...record.queued].map((item) => [
        item.nativeSubmissionId,
        item.kind === "receipt" && item.inputStatus,
      ]),
      record.run.toolCalls.map((call) => call.name),
      record.effects,
    ]).toEqual([
      [...run!.inputs, ...run!.queued].map((id, index) => [
        id,
        index < run!.inputs.length ? "unanswered" : "queued",
      ]),
      ["offline"],
      "possible",
    ]);
    expect(await recordReports(world, "observation-1", [record])).toBe("recorded");
    const reserved = catalog.inspect().deliveries.find((d) => d.requestId === "D")!;
    expect(reserved.state).toBe("reserved");
    // Once T3 recorded the run, an unrelated conversation takes fresh work; this one waits for a person.
    expect(await catalog.deliver(other, gate({}, "factory-b"))).toMatchObject(accepted);
    await native.harness.waitForIdle(world.context);
    expect(await send("D")).toEqual(waiting);
    expect([seen, tool.count]).toEqual([[["X"]], 1]);

    // Settling live work left scheduling running. A second recovery requires reopening paused.
    if (followUpMode === "all") {
      await expect(native.writer.recoverInterrupted()).rejects.toThrow("before scheduling wakes");
      await expect(native.writer.attributeRun(observed)).rejects.toThrow(refusal("ambiguous"));
    }
    seen.length = 0;
    const released = await releaseQueued(releaseWriter(native), permit(run!), world.context);
    expect(released).toMatchObject({ outcome: "released" });
    await native.harness.waitForIdle(world.context);
    await expect(native.writer.attributeRun(observed)).rejects.toThrow(refusal("ambiguous"));
    const fresh = await send("D");
    expect(fresh).toMatchObject({ ...accepted, delivery: { deliveryId: reserved.deliveryId } });
    await native.harness.waitForIdle(world.context);
    // Retries after the release replay without another call.
    expect(await send("D")).toEqual({ ...fresh, outcome: "replayed" });
    expect(await releaseQueued(releaseWriter(native), permit(run!), world.context)).toEqual({
      ...released,
      outcome: "replayed",
    });
    expect([seen, tool.count]).toEqual([
      followUpMode === "all"
        ? [
            ["A", "C"],
            ["A", "C", "D"],
          ]
        : [
            ["A", "B2"],
            ["A", "B2", "C"],
            ["A", "B2", "C", "D"],
          ],
      1,
    ]);
  },
);

it("admits fresh input after an empty-queue release across restart, never over a forged record", async () => {
  const seen: string[][] = [];
  const answer: Script[number] = (context, helpers) => {
    const users = sentUsers(context);
    if (users.at(-1) === "z1")
      return { ...helpers.reply("broken"), stopReason: "error", errorMessage: "invalid request" };
    if (users.at(-1) !== "x2")
      return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
    seen.push(users);
    return "answer";
  };
  await using world = await makeWorld(Array.from({ length: 4 }, () => answer));
  let native = await world.openNative();
  const sent = Object.fromEntries(
    ["x1", "y1", "z1", "x2", "y2", "z2"].map((id) => [id, request(id, `logical-${id[0]}`)]),
  );
  // The inputs of the runs T3 records are real T3 receipts; T3 claims y1 once x1's placement is acknowledged.
  const x1 = await claimedRequest(world, "x1", "logical-x");
  sent.x1 = x1.request;
  const deliver = (id: string) => native.writer.deliver(sent[id]!, check(sent[id]!));
  // z fails first: once x and y sleep in their retries the Harness is never idle again.
  const z = ((await deliver("z1")) as { nativeConversationId: ConversationId })
    .nativeConversationId;
  await native.harness.waitForIdle(world.context);
  for (const id of ["x1", "y1"]) {
    const sleeping = retrySleeping(native.harness);
    const placed = await deliver(id);
    if (id === "x1") {
      await acknowledgeDirect(world, x1, placed);
      sent.y1 = (await claimedRequest(world, "y1", "logical-y")).request;
    }
    await sleeping;
  }
  native = await world.openNative();
  const { interrupted } = await native.writer.recoverInterrupted();
  expect(interrupted.map((run) => [run.queued, run.toolCalls])).toEqual([
    [[], []],
    [[], []],
  ]);
  const [x, y] = interrupted;
  expect(await recordRuns(world, native, "observation-1", x!, y!)).toBe("recorded");
  expect(await releaseQueued(releaseWriter(native), permit(x!), world.context)).toMatchObject({
    outcome: "released",
  });
  // y's recorded run and z's visible failure leave the store accounted for, so x takes fresh input.
  const placed = await deliver("x2");
  await native.harness.waitForIdle(world.context);
  /** A record committed outside admission and the fence, as damaged storage could hold, omitting `[first, last]`. */
  const forge = async (
    harness: Harness,
    conversationId: ConversationId,
    request: string,
    kind: string,
    data: JsonObject,
  ) => {
    const target = (await harness.conversation(conversationId, world.context))!;
    await target.commit(async (tx: Tx) => {
      const last = (await tx.latestEntryId(conversationId))!;
      const range = { conversationId, minEntryId: data.first as never, maxEntryId: last };
      const { items } = await tx.scanEntries({ ...range, order: "ascending" }, 100);
      const edits = items.flatMap((entry) =>
        entry.model?.length && entry.kind !== "pi.system"
          ? [{ target: entry.id, action: "omit" as const }]
          : [],
      );
      const entry = await tx.appendEntry(conversationId, { kind, data: { ...data, last }, edits });
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId,
        requestId: request,
        entry: entry.id,
      });
    }, world.context);
  };
  const failed = (await native.harness.snapshot(LiveDoc, z, world.context))!.runFailure!;
  const { taskId, reason, first } = failed;
  // The fence admits a release only for its exact claim, so the forged records are written around it.
  await world.damage(async (harness) => {
    // y's exact release record, but without a person's permission.
    await forge(
      harness,
      y!.conversationId,
      exclusionRequestId("release", y!.taskId),
      "t3.factory.release",
      { ...JSON.parse(JSON.stringify(y)) },
    );
    // z's advance record under its key, but naming another task.
    await forge(
      harness,
      z,
      exclusionRequestId("after-failure", taskId),
      "t3.factory.after-failure",
      {
        conversationId: z,
        taskId: taskId + 1,
        reason,
        first: first!,
        queued: [],
      },
    );
  });

  native = await world.openNative();
  const after = await recoverInterrupted(native, world.context);
  expect([after.interrupted, after.parked.map((p) => [p.conversationId, p.reason])]).toEqual([
    [],
    [
      [z, "ambiguous-release"],
      [y!.conversationId, "ambiguous-release"],
    ],
  ]);
  for (const id of ["y2", "z2"]) await expect(deliver(id)).rejects.toThrow(recoveryPending);
  expect(await native.scheduling()).toBe("paused");
  expect(await deliver("x2")).toEqual(placed);
  for (const id of ["y2", "z2"]) await expect(deliver(id)).rejects.toThrow(recoveryPending);
  expect(seen).toEqual([["x2"]]);
  expect(world.runtime.calls()).toBe(4);
  expect(await native.keyed(y!.conversationId, "t3f:")).toHaveLength(1);
  expect(await native.keyed(z, "t3f:")).toHaveLength(1);
});

it.each(["exact", "attribution", "entry", "swapped"] as const)(
  "releases a mixed keyed and keyless run only for the attribution T3 recorded exactly (%s)",
  async (variant) => {
    const ready = Promise.withResolvers<void>();
    const seen: string[][] = [];
    let restarted = false;
    const step: Script[number] = async (context, helpers) => {
      const users = sentUsers(context);
      seen.push(users);
      if (users.at(-1) === "A") {
        await ready.promise;
        return "A done";
      }
      if (restarted) return "accepted";
      if (context.messages.at(-1)?.role !== "toolResult")
        return helpers.reply(helpers.call("offline", {}));
      // The run's second model request fails into a retry this process never wakes, as if it died there.
      return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
    };
    await using world = await makeWorld(
      Array.from({ length: 8 }, () => step),
      { followUpMode: "all" },
    );
    installTool(world);
    let native = await world.openNative();
    // B, the run's keyed input, is a real T3 receipt; A answers before the run and D comes after it.
    const sent = {
      A: request("A"),
      B: (await claimedRequest(world, "B")).request,
      D: request("D"),
    };
    const deliver = (name: keyof typeof sent) =>
      native.writer.deliver(sent[name], check(sent[name]));
    const placed = (await deliver("A")) as { nativeConversationId: ConversationId };
    await deliver("B");
    const conversation = (await native.harness.conversation(
      placed.nativeConversationId,
      world.context,
    ))!;
    // Input another caller placed beside B, under no T3 key.
    const keylessInput = {
      type: "input",
      requestId: "plain-K",
      content: "Synthetic text K",
      whenBusy: "followUp",
      onAbort: "keep",
    } as const;
    await conversation.commit((tx) => conversation.submit(tx, keylessInput), world.context);
    const sleeping = retrySleeping(native.harness);
    ready.resolve();
    await sleeping;

    restarted = true;
    native = await world.openNative();
    const [run] = (await native.writer.recoverInterrupted()).interrupted;
    const report = JSON.parse(
      JSON.stringify(await native.writer.attributeRun({ storageId: "storage-1", run: run! })),
    );
    expect([
      report.interrupted.map((input: { kind: string }) => input.kind),
      report.queued.map((input: { kind: string }) => input.kind),
      report.run.toolCalls.length,
    ]).toEqual([["receipt", "unattributed"], [], 1]);
    const [keyed, keyless] = report.interrupted;
    if (variant === "attribution")
      report.interrupted[0] = {
        kind: "unattributed",
        nativeSubmissionId: keyed.nativeSubmissionId,
        type: "input",
        status: "unanswered",
      };
    if (variant === "entry") {
      const calls = new Set(report.run.toolCalls.map((call: { entry: number }) => call.entry));
      const entries = Array.from({ length: run!.last - run!.first + 1 }, (_, n) => run!.first + n);
      const entryId = entries.find((entry) => entry !== keyed.entryId && !calls.has(entry));
      report.interrupted[0] = { ...keyed, entryId };
    }
    if (variant === "swapped") report.interrupted = [keyless, keyed];
    expect(await recordReports(world, "observation-1", [report])).toBe("recorded");
    seen.length = 0;
    const released = await releaseQueued(releaseWriter(native), permit(run!), world.context);
    const fresh = await deliver("D").then(
      () => "accepted",
      () => "deferred",
    );
    await native.harness.waitForIdle(world.context);
    expect({
      released: released.outcome === "refused" ? released.reason : released.outcome,
      fresh,
      seen,
    }).toEqual(
      variant === "exact"
        ? { released: "released", fresh: "accepted", seen: [["A", "D"]] }
        : { released: "run-mismatch", fresh: "deferred", seen: [] },
    );
  },
);

// The three substituted-receipt histories of `master-ready-claims`, a recorded revision or target the ledger never
// proved, a keyed input without a readable ledger proof, and the honest keyed and keyless-interrupted controls.
it.each([
  "exact",
  "fresh",
  "unreserved",
  "pending",
  "revision",
  "target",
  "factory",
  "missing-proof",
  "corrupt-proof",
  "keyless",
] as const)(
  "releases a keyed run only for the receipts its native ledger proves (%s)",
  async (variant) => {
    const ready = Promise.withResolvers<void>();
    const seen: string[][] = [];
    let restarted = false;
    const step: Script[number] = async (context, helpers) => {
      const users = sentUsers(context);
      seen.push(users);
      if (users.at(-1) === "A") {
        await ready.promise;
        return "A done";
      }
      if (restarted) return "accepted";
      if (context.messages.at(-1)?.role !== "toolResult")
        return helpers.reply(helpers.call("offline", {}));
      return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
    };
    await using world = await makeWorld(
      Array.from({ length: 8 }, () => step),
      { followUpMode: "all" },
    );
    const { context } = world;
    installTool(world);
    let native = await world.openNative();
    const unproven = variant === "missing-proof" || variant === "corrupt-proof";
    // In `factory` the conversation is bound, and B proved, under another factory than B's receipt names.
    const forged = (r: FactoryNativeRequest) =>
      variant === "factory"
        ? {
            ...r,
            proof: { ...r.proof, target: { ...r.proof.target, factoryId: "factory-forged" } },
          }
        : r;
    const sent = { A: forged(request("A")), D: forged(request("D")) };
    const deliver = async (r: FactoryNativeRequest) =>
      (await native.writer.deliver(r, check(r))) as {
        readonly nativeConversationId: ConversationId;
        readonly nativeSubmissionId: SubmissionId;
      };
    const { nativeConversationId: conversationId } = await deliver(sent.A);
    // B, the run's keyed input, is a real T3 receipt T3 acknowledges, freeing the target's next claim, except in
    // `target`, whose acknowledged delivery would contradict the rewritten report. In `revision` its ledger proof
    // names another revision than the receipt.
    const b = variant === "keyless" ? undefined : await claimedRequest(world, "B");
    let bId: SubmissionId | undefined;
    if (b !== undefined) {
      const { proof } = b.request;
      const placed = await deliver(
        variant === "revision"
          ? { ...b.request, proof: { ...proof, revisionId: "rev-forged" } }
          : forged(b.request),
      );
      if (variant !== "target") await acknowledgeDirect(world, b, placed);
      bId = placed.nativeSubmissionId;
    }
    const conversation = (await native.harness.conversation(conversationId, context))!;
    const input = (requestId: string, name: string) =>
      ({
        type: "input",
        requestId,
        content: `Synthetic text ${name}`,
        whenBusy: "followUp",
        onAbort: "keep",
      }) as const;
    await conversation.commit((tx) => conversation.submit(tx, input("plain-K", "K")), context);
    if (unproven) {
      const ledger = (
        await Promise.all((await bindings(native)).map((row) => native.mapping(row)))
      ).find((m) => m.nativeConversationId === conversationId)!.ledgerConversationId;
      const Proof = defineEntry<JsonObject>("t3.factory.proof");
      // Written beside the fence: a keyed input whose ledger holds no proof, or one whose claim is unreadable.
      await conversation.commit(async (tx) => {
        const id = await conversation.submit(tx, input("t3f:Z", "Z"));
        if (variant === "missing-proof") return;
        const entry = await tx.appendEntry(Proof, ledger, {
          data: {
            version: 1,
            nativeConversationId: conversationId,
            nativeSubmissionId: id,
            requestKey: "t3f:Z",
            bodySha256: bodyDigestOf("Synthetic text Z"),
            proof: { scope: "t3-factory-delivery-v2", requestKey: "t3f:Z" },
          },
        });
        await tx.createSubmission({
          type: "write",
          status: "done",
          conversationId: ledger,
          requestId: "t3f:proof:t3f:Z",
          entry: entry.id,
        });
      }, context);
    }
    const sleeping = retrySleeping(native.harness);
    ready.resolve();
    await sleeping;
    // C is claimed and placed natively behind the sleeping run; only in `pending` T3 never hears its reply.
    const c =
      unproven || variant === "target" || variant === "factory"
        ? undefined
        : await claimedRequest(world, "C");
    let cId: SubmissionId | undefined;
    if (c !== undefined) {
      const placed = await deliver(c.request);
      if (variant !== "pending") await acknowledgeDirect(world, c, placed);
      cId = placed.nativeSubmissionId;
    }
    // X is another receipt of the same target with B's text: saved only, or claimed in order after C.
    const sameText = { body: "Synthetic text B" };
    const x =
      variant === "fresh"
        ? ((await t3Call(world, "accept", { ...envelope("X"), ...sameText })) as unknown as {
            readonly receipt: FactorySavedInput;
          })
        : variant === "unreserved"
          ? await claimed(world, "X", sameText)
          : undefined;

    restarted = true;
    native = await world.openNative();
    const [run] = (await native.writer.recoverInterrupted()).interrupted;
    const { inputs: _, queued: __, ...evidence } = run!;
    const attributed = async (ids: ReadonlyArray<number>) =>
      (
        await native.writer.attribute({
          storageId: "storage-1",
          nativeConversationId: conversationId,
          inputIds: ids,
        })
      )[0]!;
    // The writer refuses to attribute an input without its proof, so that report is assembled per input.
    const report = JSON.parse(
      JSON.stringify(
        unproven
          ? {
              storageId: "storage-1",
              run: evidence,
              interrupted: await Promise.all(
                run!.inputs.map((id) =>
                  id === bId
                    ? attributed([id])
                    : {
                        kind: "unattributed",
                        nativeSubmissionId: id,
                        type: "input",
                        status: "unanswered",
                      },
                ),
              ),
              queued: [],
              effects: "possible",
            }
          : await native.writer.attributeRun({ storageId: "storage-1", run: run! }),
      ),
    );
    const kinds = (items: ReadonlyArray<{ readonly kind: string }>) => items.map((i) => i.kind);
    expect([kinds(report.interrupted), kinds(report.queued), run!.queued]).toEqual(
      variant === "keyless"
        ? [["unattributed"], ["receipt"], [cId]]
        : unproven
          ? [["receipt", "unattributed", "unattributed"], [], []]
          : variant === "target" || variant === "factory"
            ? [["receipt", "unattributed"], [], []]
            : [["receipt", "unattributed"], ["receipt"], [cId]],
    );
    type Item = {
      bodySha256: string;
      claim: {
        receiptId: string;
        revisionId: string;
        digest: string;
        deliveryId: string;
        target: { conversationId: string; factoryId: string };
      };
    };
    // The report presents `receipt` for `item`, with the digest and body check T3 recomputes for it.
    const present = (item: Item, receipt: FactorySavedInput) => {
      const { claim } = item;
      claim.receiptId = receipt.receiptId;
      claim.revisionId = receipt.revisionId;
      claim.digest = nativeDigestOf({
        instanceId,
        factoryId: receipt.factoryId,
        revisionId: receipt.revisionId,
        role: "main",
        reservationId: "main",
        conversationId: claim.target.conversationId,
        deliveryId: claim.deliveryId,
        receiptId: receipt.receiptId,
        sequence: receipt.sequence,
        fingerprint: receipt.fingerprint,
        delivery: receipt.delivery,
      });
      item.bodySha256 = bodyDigestOf(receipt.body);
    };
    const keyed = report.interrupted[0] as Item;
    if (x !== undefined) present(keyed, x.receipt);
    if (variant === "pending") {
      present(keyed, c!.receipt);
      report.queued = [];
    }
    if (variant === "revision") present(keyed, b!.receipt);
    if (variant === "factory") {
      keyed.claim.target.factoryId = "factory-a";
      present(keyed, b!.receipt);
    }
    if (variant === "target") {
      keyed.claim.target.conversationId = "logical-other";
      present(keyed, b!.receipt);
    }
    expect(await recordReports(world, "observation-1", [report])).toBe("recorded");
    const [stored] = storedRuns(world);
    const recorded = decodeCore(stored!.core_json as string)!;
    const recordedKeyed = recorded.interrupted.find((item) => item.kind === "receipt");
    expect(
      recordedKeyed && [recordedKeyed.receiptId, recordedKeyed.revisionId, recorded.target],
    ).toEqual(
      variant === "keyless"
        ? undefined
        : [
            { fresh: x, unreserved: x, pending: c }[variant as string]?.receipt.receiptId ??
              b!.receipt.receiptId,
            "rev-a1",
            target(variant === "target" ? "logical-other" : "logical-main"),
          ],
    );

    seen.length = 0;
    const calls = world.runtime.calls();
    const release = async () => {
      const found = await releaseQueued(releaseWriter(native), permit(run!), context);
      return found.outcome === "refused" ? found.reason : found.outcome;
    };
    const released = await release();
    const again = await release();
    const fresh = await attempt(() => deliver(sent.D));
    expect(await attempt(() => native.harness.waitForIdle(context))).toBe("ok");
    const started = [...seen];
    const modelCalls = world.runtime.calls() - calls;
    native = await world.openNative();
    const reopened = (await native.writer.recoverInterrupted()).interrupted;
    const refused = {
      again: released,
      fresh: "recovery-pending",
      started: [],
      modelCalls: 0,
      reopened: [[run!.taskId, run!.queued]],
    };
    expect({
      released,
      again,
      fresh,
      started,
      modelCalls,
      reopened: reopened.map((r) => [r.taskId, r.queued]),
    }).toEqual(
      variant === "exact" || variant === "keyless"
        ? {
            released: "released",
            again: "replayed",
            fresh: "ok",
            started: [
              ["A", "C"],
              ["A", "C", "D"],
            ],
            modelCalls: 2,
            reopened: [],
          }
        : {
            ...refused,
            released:
              variant === "missing-proof" || variant === "corrupt-proof"
                ? "missing-evidence"
                : "run-mismatch",
          },
    );
  },
);

it("attributes each grouped or one-at-a-time interrupted input to its own receipt from native IDs alone", async () => {
  const seen: Array<{ readonly b2: number; readonly deliveryId: string }> = [];
  const shapes: Array<{ readonly followUpMode: string; readonly shape: unknown }> = [];
  let foreign: InterruptedRun | undefined;
  for (const followUpMode of ["all", "one-at-a-time"] as const) {
    for (const personFirst of [false, true]) {
      for (const lost of [false, true]) {
        const ready = Promise.withResolvers<void>();
        const toolRan = Promise.withResolvers<void>();
        const blocked = Promise.withResolvers<string>();
        let tools = 0;
        // A waits; the next run calls one tool and is stopped in the model request after its result.
        const step: Script[number] = async ({ messages }, helpers) => {
          if (JSON.stringify(messages.at(-1)).includes("request-a")) {
            await ready.promise;
            return "a done";
          }
          if (messages.at(-1)?.role !== "toolResult") {
            return helpers.reply(helpers.call("offline", {}));
          }
          toolRan.resolve();
          return blocked.promise;
        };
        await using world = await makeWorld(Array(4).fill(step), { followUpMode });
        world.runtime.options.registry.install({
          name: "fixture",
          tools: [
            {
              name: "offline",
              description: "Offline only",
              parameters: { type: "object", properties: {} },
              // Neither replay policy nor an actual effect changes what the run records.
              replay: lost ? "safe" : "unsafe",
              async execute() {
                tools++;
                if (personFirst) NodeFS.writeFileSync(world.path("marker"), "changed");
                return { output: [{ type: "text", text: "synthetic result" }] };
              },
            },
          ],
        });
        let native = await world.openNative();
        let catalog = world.catalog(native.writer);
        define(catalog);
        const schedule = { actor: { kind: "schedule" as const, id: "schedule-1" } };
        const [a, b1, b2, c, d] = [
          receipt("request-a"),
          receipt("request-b1", personFirst ? {} : schedule),
          receipt("request-b2", personFirst ? schedule : {}),
          receipt("request-c", { body: "Synthetic text request-c\ufffd" }),
          receipt("request-d"),
        ];
        const first = await catalog.deliver(a, gate());
        if (first.outcome !== "accepted") throw new Error(first.outcome);
        const conversationId = first.delivery.nativeConversationId;
        expect(await catalog.deliver(b1, gate())).toMatchObject({ outcome: "accepted" });
        const db = world.raw();
        if (lost) {
          db.exec(
            "CREATE TRIGGER fault BEFORE UPDATE ON factory_delivery BEGIN SELECT RAISE(ABORT, 'crash'); END",
          );
          await expect(catalog.deliver(b2, gate())).rejects.toThrow("crash");
          db.exec("DROP TRIGGER fault");
        } else {
          expect(await catalog.deliver(b2, gate())).toMatchObject({ outcome: "accepted" });
        }
        db.close();
        ready.resolve();
        await toolRan.promise;
        expect(await catalog.deliver(c, gate())).toMatchObject({ outcome: "accepted" });
        // Stop aborts the run after its tool ran; kept follow-ups stay queued.
        const running = await native.harness.conversation(
          conversationId as ConversationId,
          world.context,
        );
        const aborted = running!.abort(world.context);
        blocked.resolve("late");
        await aborted;
        await native.harness.waitForIdle(world.context);
        expect([tools, world.runtime.calls()]).toEqual([1, 3]);
        expect(NodeFS.existsSync(world.path("marker"))).toBe(personFirst);
        catalog.close();

        const held = gate({
          control: { instanceId, generation: 1, releasedGeneration: 0, holdGeneration: 1 },
        });
        const rounds: unknown[] = [];
        let earlier: InterruptedRun | undefined;
        for (let round = 0; round < 2; round++) {
          native = await world.openNative();
          catalog = world.catalog(native.writer);
          using reads = changes(native.harness);
          const before = catalog.inspect();
          const recovered = await native.writer.recoverInterrupted();
          expect([recovered.interrupted.length, recovered.parked]).toEqual([1, []]);
          const run = recovered.interrupted[0]!;
          const inputs = (await native.keyed(conversationId, "t3f:")).map((row) => row.id);
          const attributed = await attribute(native, conversationId, inputs);
          expect(catalog.inspect()).toEqual(before);
          expect(JSON.stringify(attributed)).not.toMatch(/Synthetic|offline|synthetic result/);
          // Each input names its own delivery, whatever the catalog state; the status is the native one.
          const named = attributed.map((item) => {
            if (item.kind !== "receipt") throw new Error(item.kind);
            const row = before.deliveries.find((r) => r.deliveryId === item.claim.deliveryId)!;
            expect([row.receiptId, row.nativeRequestId]).toEqual([
              item.claim.receiptId,
              item.claim.requestKey,
            ]);
            return [row.requestId, item.inputStatus, item.bodyChecked];
          });
          const grouped = followUpMode === "all";
          expect(named).toEqual([
            ["request-a", "done", true],
            ["request-b1", "unanswered", true],
            ["request-b2", grouped ? "unanswered" : "queued", grouped],
            ["request-c", "queued", false],
          ]);
          // One record per run: interrupted and kept inputs apart, the shared tool call for the whole run.
          const record = await native.writer.attributeRun({ storageId: "storage-1", run });
          const split = grouped ? 3 : 2;
          expect([...run.inputs, ...run.queued]).toEqual(inputs.slice(1));
          expect(record).toEqual({
            storageId: "storage-1",
            run: {
              storeIncarnation: world.storeIncarnation,
              instanceId,
              storageId: "storage-1",
              conversationId,
              queueDigest: run.queueDigest,
              taskId: run.taskId,
              reason: run.reason,
              first: run.first,
              last: run.last,
              toolCalls: [{ entry: expect.any(Number), id: expect.any(String), name: "offline" }],
            },
            interrupted: attributed.slice(1, split),
            queued: attributed.slice(split),
            effects: "possible",
          });
          expect(JSON.stringify(record)).not.toMatch(/Synthetic|synthetic result|changed/);
          const attributeAs = (candidate: InterruptedRun, storageId = "storage-1") =>
            native.writer.attributeRun({ storageId, run: candidate });
          if (round === 0) {
            const receipts = (items: typeof record.interrupted) =>
              items.map((item) => item.kind === "receipt" && [item.claim.receiptId, item.entryId]);
            shapes.push({
              followUpMode,
              // Each world is its own T3 file; its exact incarnation is checked above.
              shape: [
                {
                  ...record.run,
                  storeIncarnation: "each-world",
                  toolCalls: record.run.toolCalls.map((call) => call.name),
                },
                receipts(record.interrupted),
                receipts(record.queued),
              ],
            });
            await expect(attributeAs(run, "storage-2")).rejects.toThrow(refusal("wrong-target"));
            // Only this writer's own observation counts: an equal copy, a dropped tool call or input, a moved position.
            for (const altered of [
              { ...run },
              { ...run, toolCalls: [] },
              { ...run, inputs: run.inputs.slice(0, 1) },
              { ...run, inputs: run.inputs.slice(1), queued: [run.inputs[0]!, ...run.queued] },
              { ...run, inputs: [...run.inputs, ...run.queued], queued: [] },
              { ...run, queued: [...run.queued, run.inputs[0]!] },
              { ...run, first: run.last },
            ])
              await expect(attributeAs(altered)).rejects.toThrow(refusal("ambiguous"));
            expect(() => (run.toolCalls as unknown[]).pop()).toThrow(TypeError);
            // Recovering again starts a new window on the same writer.
            const [again] = (await native.writer.recoverInterrupted()).interrupted;
            await expect(attributeAs(run)).rejects.toThrow(refusal("ambiguous"));
            expect(await attributeAs(again!)).toEqual(record);
            // The same numeric IDs observed in another store never attribute here.
            if (foreign !== undefined) {
              expect(foreign.inputs[0]).toBe(run.inputs[0]);
              await expect(attributeAs(foreign)).rejects.toThrow(refusal("ambiguous"));
            }
          } else {
            // A reopen is a new window: the previous writer's observation is not this one.
            await expect(attributeAs(earlier!)).rejects.toThrow(refusal("ambiguous"));
          }
          earlier = run;
          // Both directions agree with a lost B2 queued or unanswered; D, reserved without native input, waits.
          expect(await catalog.compareNative({ limit: 10 })).toEqual({
            outcome: round === 0 ? "matched" : "wait",
            waiting: round === 0 ? [] : [before.deliveries.at(-1)!.deliveryId],
            bindings: 1,
            admissions: 4,
            lostReplies: lost ? 1 : 0,
            reads: expect.any(Number),
          });
          // The held catalog still defers a lost B2 that the native read already names.
          expect(await catalog.lookupReceipt(b2, reader(b2))).toMatchObject({
            outcome: "found",
            state: lost ? "reserved" : "accepted",
            inputStatus: named[2]![1],
            delivery: { nativeSubmissionId: inputs[2] },
          });
          expect(await catalog.deliver(b2, held)).toMatchObject(
            lost ? { outcome: "deferred", reason: "stopped" } : { outcome: "replayed" },
          );
          if (round === 0) {
            // A fresh D waits with a reservation and no native row, so no native ID names it.
            expect(await catalog.deliver(d, gate())).toEqual({
              outcome: "deferred",
              reason: "recovery-pending",
            });
            expect((await native.keyed(conversationId, "t3f:")).map((row) => row.id)).toEqual(
              inputs,
            );
            const item = attributed[2]!;
            if (item.kind === "receipt")
              seen.push({ b2: inputs[2]!, deliveryId: item.claim.deliveryId });
          }
          expect(reads.count()).toBe(0);
          expect(await native.scheduling()).toBe("paused");
          rounds.push([attributed, record]);
          catalog.close();
        }
        expect(rounds[1]).toEqual(rounds[0]);
        expect([tools, world.runtime.calls()]).toEqual([1, 3]);
        foreign = earlier;
        // A held passive edit of a kept receipt's queued text, also across a closed reopen, fails every passive read
        // and so the catalog comparison, before any release. Only the writer's exact queue item reads as its proof.
        if (personFirst && !lost) {
          const id = conversationId as ConversationId;
          const ids = (await native.keyed(conversationId, "t3f:")).map((row) => row.id);
          const c = ids.at(-1)!;
          type Item = Record<string, unknown>;
          let values: unknown[] = [];
          const passive = async () => {
            catalog = world.catalog(native.writer);
            using commits = changes(native.harness);
            const { interrupted } = await native.writer.recoverInterrupted();
            const settled = await Promise.allSettled([
              attribute(native, conversationId, ids),
              native.writer.attributeRun({ storageId: "storage-1", run: interrupted[0]! }),
              native.writer.survey({ storageId: "storage-1" }),
            ]);
            const compared = await catalog.compareNative({ limit: 10 });
            catalog.close();
            expect(JSON.stringify(settled)).not.toMatch(/Synthetic|keyless/);
            expect([commits.count(), await native.scheduling(), world.runtime.calls()]).toEqual([
              0,
              "paused",
              3,
            ]);
            values = settled.map((s) => (s.status === "fulfilled" ? s.value : undefined));
            return [
              ...settled.map((s) =>
                s.status === "fulfilled" ? "read" : (s.reason as { reason: string }).reason,
              ),
              compared.outcome === "refused" ? compared.reason : compared.outcome,
            ];
          };
          const edit = (change: (items: Item[], tx: Tx) => void) =>
            native.harness.commit(async (tx) => {
              change((await tx.doc(InboxDoc, id)).items as unknown as Item[], tx);
            }, world.context);
          const kept = (items: Item[]) => items.find((item) => item.id === c)!;
          const sound = ["read", "read", "read", "wait"];
          const refused = ["ambiguous", "ambiguous", "ambiguous", "unproven"];
          expect(await passive()).toEqual(sound);
          const [, , surveyed] = values;
          const saved = structuredClone(
            (await native.harness.snapshot(InboxDoc, id, world.context))!.items,
          );
          expect(kept(saved as unknown as Item[])).toEqual({
            id: c,
            mode: "followUp",
            content: "Synthetic text request-c\ufffd",
            onAbort: "keep",
          });
          await edit((items) => {
            kept(items).content = "Synthetic text request-c edited";
          });
          native = await world.openNative();
          expect(await passive()).toEqual(refused);
          await edit((items) => {
            kept(items).content = "Synthetic text request-c\ufffd";
          });
          native = await world.openNative();
          expect(await passive()).toEqual(sound);
          expect(values).toEqual([...(rounds[0] as unknown[]), surveyed]);
          const variants: Array<[(items: Item[]) => void, string[]]> = [
            [(items) => void (kept(items).mode = "steer"), refused],
            [
              (items) =>
                void Object.assign(kept(items), {
                  mode: "write",
                  entry: { kind: "note", data: {} },
                }),
              refused,
            ],
            [(items) => void (kept(items).onAbort = "withdraw"), refused],
            [(items) => void (kept(items).extra = true), refused],
            [(items) => void (kept(items).content = []), refused],
            [(items) => void (kept(items).content = "Synthetic text request-c\ud800"), refused],
            [(items) => void (kept(items).entry = { kind: "pi.user", data: {} }), refused],
            [(items) => void (kept(items).currentRunOnly = earlier!.first), refused],
            [(items) => void delete kept(items).onAbort, refused],
            [(items) => void items.push({ ...kept(items) }), refused],
            // The run names what its queue held; the survey still refuses the whole store.
            [
              (items) => void items.splice(items.indexOf(kept(items)), 1),
              ["ambiguous", "read", ...refused.slice(2)],
            ],
            [(items) => void (kept(items).id = ids[1]), refused],
          ];
          if (followUpMode === "one-at-a-time")
            variants.push([
              (items) => void (items.find((item) => item.id === ids[2])!.content = "changed"),
              refused,
            ]);
          for (const [change, expected] of variants) {
            await edit(change);
            expect.soft(await passive()).toEqual(expected);
            await native.harness.commit(async (tx) => {
              (await tx.doc(InboxDoc, id)).items = structuredClone(saved);
            }, world.context);
          }
          expect(await passive()).toEqual(sound);
          // Damage the stored row only at the read boundary, after recovery has read a valid queue.
          const read = native.storage.document.bind(native.storage);
          for (const damage of [
            { record: { history: "rewindable" } },
            { record: { fork: "current" } },
            { record: { scope: null } },
            { record: { scope: { kind: "conversation", conversationId: id + 1 } } },
            { record: { retiredAt: 1 } },
            { value: null },
            { value: { items: {} } },
          ]) {
            using _corrupt = vi
              .spyOn(native.storage, "document")
              .mockImplementation(async (...args) => {
                const stored = await read(...args);
                if (stored?.record.kind === InboxDoc.definition.kind) {
                  if (damage.record) Object.assign(stored.record, damage.record);
                  else Object.assign(stored, damage);
                }
                return stored;
              });
            await expect
              .soft(native.writer.survey({ storageId: "storage-1" }))
              .rejects.toThrow(refusal("ambiguous"));
          }
          // Keyless work and a queued write beside it, then a withdrawn kept input, stay sound.
          await native.harness.commit(async (tx) => {
            const inbox = await tx.doc(InboxDoc, id);
            const input = await tx.createSubmission({
              type: "input",
              status: "queued",
              conversationId: id,
            });
            const write = await tx.createSubmission({
              type: "write",
              status: "queued",
              conversationId: id,
            });
            inbox.items.push(
              { id: input.id, mode: "followUp", content: "keyless" },
              { id: write.id, mode: "write", entry: { kind: "note", data: {} } },
            );
          }, world.context);
          expect(await passive()).toEqual(sound);
          const reads = () => (values[2] as FactoryNativeSurvey).reads;
          const withKept = reads();
          await edit((items, tx) => {
            items.splice(items.indexOf(kept(items)), 1);
            tx.settleSubmission(c as SubmissionId, { status: "unanswered", reason: "cancelled" });
          });
          expect(await passive()).toEqual(sound);
          // The queue costs two reads while a kept admission remains: B2 one at a time.
          expect(reads()).toBe(withKept - (followUpMode === "all" ? 2 : 0));
        }
        if (personFirst && lost && followUpMode === "one-at-a-time") {
          const id = earlier!.conversationId;
          const observe = async () => {
            const { interrupted } = await native.writer.recoverInterrupted();
            expect(interrupted).toHaveLength(1);
            return native.writer.attributeRun({ storageId: "storage-1", run: interrupted[0]! });
          };
          // Three legitimate inputs exceed this reader's two-row budget.
          native = await world.openNative({ pageSize: 1, maxPages: 2 });
          await expect.soft(observe()).rejects.toThrow(refusal("ambiguous"));
          native = await world.openNative();
          const [done, cut, kept] = await native.keyed(id, "t3f:");
          const original = (await native.harness.snapshot(LiveDoc, id, world.context))!.runFailure!;
          for (const change of [
            { inputs: [cut!.id, cut!.id] },
            { inputs: [cut!.id, kept!.id] },
            { inputs: [] },
            { inputs: [done!.id], first: done!.entry! },
            { first: earlier!.last },
          ]) {
            await native.harness.commit(async (tx) => {
              (await tx.doc(LiveDoc, id)).runFailure = { ...original, ...change };
            }, world.context);
            await expect.soft(observe()).rejects.toThrow(refusal("ambiguous"));
          }
          const resumed = await native.harness.commit(async (tx) => {
            const row = await tx.createSubmission({
              type: "continue",
              status: "unanswered",
              reason: "aborted",
              conversationId: id,
            });
            (await tx.doc(LiveDoc, id)).runFailure = { ...original, inputs: [row.id] };
            return row.id;
          }, world.context);
          expect((await observe()).interrupted).toEqual([
            {
              kind: "unattributed",
              nativeSubmissionId: resumed,
              type: "continue",
              status: "unanswered",
            },
          ]);
        }
        // Inside the window, a withdrawn kept input or any appended entry no longer matches the observation.
        if (!personFirst && !lost) {
          const id = conversationId as ConversationId;
          await native.harness.commit(async (tx) => {
            if (followUpMode === "all")
              tx.settleSubmission(earlier!.queued.at(-1)!, { status: "unanswered", reason: "t" });
            else await tx.appendEntry(id, { kind: "note", data: {} });
          }, world.context);
          await expect(
            native.writer.attributeRun({ storageId: "storage-1", run: earlier! }),
          ).rejects.toThrow(refusal("ambiguous"));
        }
      }
    }
  }
  // Within one queue mode, a tool with or without an effect, replayable or not, leaves the same record.
  for (const mode of ["all", "one-at-a-time"]) {
    const group = shapes.filter((item) => item.followUpMode === mode).map((item) => item.shape);
    expect(group).toHaveLength(4);
    for (const shape of group) expect(shape).toEqual(group[0]);
  }
  // In independent stores one numeric B2 names a different delivery each time, so no ID stands alone.
  expect(new Set(seen.map((item) => item.b2)).size).toBe(1);
  expect(new Set(seen.map((item) => item.deliveryId)).size).toBe(seen.length);
});

it("compares restored native and catalog files in both directions and never takes a missing input as unsent", async () => {
  await using world = await makeWorld(["answer w", "answer x"]);
  type Files = { readonly native?: Buffer; readonly catalog?: Buffer };
  const file = (name: keyof Files) => world.path(`${name}.sqlite`);
  // Only a closed file with no journal companion is a whole snapshot; a restore writes over the same inode.
  const closed = (name: keyof Files) => {
    expect(["-wal", "-shm", "-journal"].filter((s) => NodeFS.existsSync(file(name) + s))).toEqual(
      [],
    );
    return NodeFS.readFileSync(file(name));
  };
  const save = () => ({ native: closed("native"), catalog: closed("catalog") });
  const restore = (files: Files) => {
    for (const name of ["native", "catalog"] as const) {
      const bytes = files[name];
      if (bytes === undefined) continue;
      const { ino } = NodeFS.statSync(file(name));
      closed(name);
      NodeFS.writeFileSync(file(name), bytes);
      expect(NodeFS.statSync(file(name)).ino).toBe(ino);
    }
  };
  let epoch = 0;
  let native!: Native;
  let catalog!: ReturnType<typeof world.catalog>;
  // Each reopen is a new owner T3 adopts after the catalog observed it, unless the same owner reopens it.
  const open = async (
    scan?: Scan,
    writer?: (opened: Native) => FactoryNativeWriter,
    held = () => true,
    ordinal = ++epoch,
    storageId?: string,
  ) => {
    if (ordinal > world.owner()) await world.adopt(ordinal);
    native = await world.openNative(scan, storageId);
    catalog = world.catalog(writer?.(native) ?? native.writer, ordinal, held);
  };
  const close = async () => {
    catalog.close();
    await world.closeNative();
  };
  let calls = 0;
  let facts: readonly FactoryCatalogDeliveryFact[] | null = null;
  /**
   * One passive comparison: no native commit, wake, model call or catalog change. The custody variant gives the same
   * verdict and, only on success, one fact per catalog row in sequence order, admitted unless the verdict waits on it.
   */
  const compare = async (limit = 10) => {
    using reads = changes(native.harness);
    const before = catalog.inspect();
    const scheduling = await native.scheduling();
    const result = await catalog.compareNative({ limit });
    const custody = await catalog.compareForCustody({ limit });
    expect(reads.count()).toBe(0);
    expect(catalog.inspect()).toEqual(before);
    expect(await native.scheduling()).toBe(scheduling);
    expect(world.runtime.calls()).toBe(calls);
    facts = null;
    if (custody.outcome !== "compared") {
      expect(custody).toEqual(result);
      return result;
    }
    expect(custody.comparison).toEqual({ ...result, reads: expect.any(Number) });
    const { waiting } = custody.comparison;
    expect(
      custody.facts.map((fact) => [
        fact.deliveryId,
        fact.receiptId,
        fact.sequence,
        fact.environmentId,
        fact.sourceNamespace,
        fact.requestId,
        fact.delivery.revisionId,
        fact.delivery.conversationId,
        fact.delivery.nativeRequestId,
        fact.state,
        fact.delivery.nativeConversationId,
        fact.delivery.nativeSubmissionId,
        fact.admitted,
      ]),
    ).toEqual(
      before.deliveries
        .toSorted((a, b) => a.sequence - b.sequence)
        .map((row) => [
          row.deliveryId,
          row.receiptId,
          row.sequence,
          row.environmentId,
          row.sourceNamespace,
          row.requestId,
          row.revisionId,
          row.conversationId,
          row.nativeRequestId,
          row.state,
          row.nativeConversationId,
          row.nativeSubmissionId,
          !waiting.includes(row.deliveryId),
        ]),
    );
    facts = custody.facts;
    return result;
  };
  const counts = (admissions: number, lostReplies = 0, waiting: string[] = []) => ({
    outcome: waiting.length === 0 ? "matched" : "wait",
    waiting,
    bindings: 1,
    admissions,
    lostReplies,
    reads: expect.any(Number),
  });
  const refused = (reason: string) => ({ outcome: "refused", reason });
  /** A delivery that starts nothing: no native commit or wake, no model call, and a deferral changes no row. */
  const quiet = async (saved: FactorySavedInput, through = gate()) => {
    using commits = changes(native.harness);
    const before = catalog.inspect();
    const scheduling = await native.scheduling();
    const result = await catalog.deliver(saved, through);
    expect(commits.count()).toBe(0);
    expect(await native.scheduling()).toBe(scheduling);
    expect(world.runtime.calls()).toBe(calls);
    if (result.outcome === "deferred") expect(catalog.inspect()).toEqual(before);
    return result;
  };
  const pending = { outcome: "deferred", reason: "recovery-pending" };

  await open();
  define(catalog);
  expect(await compare()).toEqual({ ...counts(0), bindings: 0 });
  await close();
  const fresh = save();
  await open();
  const [w, x] = [receipt("request-w"), receipt("request-x")];
  const first = await catalog.deliver(w, gate());
  if (first.outcome !== "accepted") throw new Error(first.outcome);
  await native.harness.waitForIdle(world.context);
  calls = 1;
  expect(await compare()).toEqual(counts(1));
  await close();
  const afterW = save();

  // X reserved, cut before its native input: inconclusive.
  await open();
  expect(await catalog.deliver(x, gate({ recheck: () => "stopped" }))).toEqual({
    outcome: "deferred",
    reason: "stopped",
  });
  const reservedX = catalog.inspect().deliveries[1]!.deliveryId;
  const cutResult = await compare();
  // Three pages, three entries and both conversation records. A warm binding saves one entry read.
  expect.soft(cutResult).toEqual({ ...counts(1, 0, [reservedX]), reads: 8 });
  const cutFacts = facts;
  const scans = await Promise.all([
    native.writer.survey({ storageId: "storage-1" }),
    native.writer.survey({ storageId: "storage-1" }),
  ]);
  expect.soft(scans).toMatchObject([{ reads: 7 }, { reads: 7 }]);
  await close();
  const cut = save();

  // The same owner reopens: X admitted with its reply lost, still provable from the reserved row.
  await open(undefined, undefined, undefined, epoch);
  const db = world.raw();
  db.exec(
    "CREATE TRIGGER fault BEFORE UPDATE ON factory_delivery BEGIN SELECT RAISE(ABORT, 'crash'); END",
  );
  await expect(catalog.deliver(x, gate())).rejects.toThrow("crash");
  db.exec("DROP TRIGGER fault");
  db.close();
  await native.harness.waitForIdle(world.context);
  calls = 2;
  expect(await compare()).toEqual(counts(2, 1));
  const lostFacts = facts;
  const recovered = await catalog.lookupReceipt(x, reader(x));
  expect(recovered).toMatchObject({ outcome: "found", state: "reserved", inputStatus: "done" });
  if (recovered.outcome !== "found") throw new Error(recovered.outcome);
  // Lost reply and cut read alike except for the verified admission; a reserved row keeps null native IDs.
  const wFact = factOf(w, first.delivery, "accepted", true);
  expect(lostFacts).toEqual([wFact, factOf(x, recovered.delivery, "reserved", true)]);
  expect(cutFacts).toEqual([wFact, factOf(x, recovered.delivery, "reserved", false)]);
  await close();
  const lost = save();

  // A native-only rewind after the lost reply reads exactly like the cut before native input: both wait, and the
  // next owner never submits the earlier claim of X again.
  restore({ native: afterW.native });
  await open();
  expect(await compare()).toEqual(cutResult);
  expect(facts).toEqual(cutFacts);
  expect(await quiet(x)).toEqual(pending);
  await close();
  restore({ native: lost.native });
  await open();
  // Held, ungranted or with an unproven claim, the provable admission stays reserved; a passive read still sees it.
  expect(await quiet(x, gate({ control: { ...gate().control!, holdGeneration: 1 } }))).toEqual({
    outcome: "deferred",
    reason: "stopped",
  });
  expect(await quiet(x, gate({ grant: null }))).toEqual({
    outcome: "deferred",
    reason: "missing-grant",
  });
  const future = claimBy(
    {
      epoch: 9,
      leaseEpoch: "lease-9",
      intakeIncarnation: world.storeIncarnation,
      holdsLease: () => true,
    },
    x,
  );
  for (const claim of [null, future]) expect(await quiet(x, gate({ claim }))).toEqual(pending);
  const observed = await catalog.lookupReceipt(x, reader(x));
  expect(observed).toMatchObject({ outcome: "found", state: "reserved", inputStatus: "done" });
  if (observed.outcome !== "found") throw new Error(observed.outcome);
  expect(await quiet(x)).toEqual({ outcome: "accepted", delivery: observed.delivery });
  expect(observed.delivery.deliveryId).toBe(reservedX);
  expect(await compare()).toEqual(counts(2));
  expect(facts).toEqual([wFact, factOf(x, observed.delivery, "accepted", true)]);
  await close();
  const afterX = save();

  // Each later owner delivers the earlier claims of W and X: it replays or adopts only an exact native admission.
  type Recovery = "replayed" | "accepted" | "pending";
  const restores: Array<[Files, unknown, Recovery, Recovery]> = [
    // Untouched and post-X restores agree; a catalog from the lost reply proves it again.
    [{}, counts(2), "replayed", "replayed"],
    [{ catalog: afterX.catalog }, counts(2), "replayed", "replayed"],
    [{ catalog: lost.catalog }, counts(2, 1), "replayed", "accepted"],
    [{ catalog: cut.catalog }, counts(2, 1), "replayed", "accepted"],
    // The cut before X's native input and its twin after a native rewind; a pair restored to W or before it.
    [{ native: cut.native, catalog: cut.catalog }, cutResult, "replayed", "pending"],
    [{ native: afterW.native, catalog: cut.catalog }, cutResult, "replayed", "pending"],
    [{ native: afterW.native, catalog: afterW.catalog }, counts(1), "replayed", "pending"],
    // A stale populated catalog keeps W and its binding but forgets X; an empty one forgets the binding too.
    [{ catalog: afterW.catalog }, refused("native-only"), "replayed", "pending"],
    [{ catalog: fresh.catalog }, refused("native-only"), "pending", "pending"],
    // Stale native under an accepted X, and a store that lost the binding itself.
    [{ native: afterW.native }, refused("catalog-only"), "replayed", "pending"],
    [{ native: fresh.native }, refused("catalog-only"), "pending", "pending"],
    [
      { native: fresh.native, catalog: fresh.catalog },
      { ...counts(0), bindings: 0 },
      "pending",
      "pending",
    ],
  ];
  const ids = { w: first.delivery.deliveryId, x: reservedX };
  for (const [files, expected, ...recoveries] of restores) {
    restore(afterX);
    restore(files);
    await open();
    expect.soft(await compare()).toEqual(expected);
    for (const [name, recovery] of [
      ["w", recoveries[0]],
      ["x", recoveries[1]],
    ] as const) {
      expect
        .soft(await quiet(name === "w" ? w : x))
        .toMatchObject(
          recovery === "pending"
            ? pending
            : { outcome: recovery, delivery: { deliveryId: ids[name] } },
        );
    }
    await close();
  }

  // Tampered evidence on either side refuses; work that never claimed a Factory key is kept.
  const wConversation = first.delivery.nativeConversationId as ConversationId;
  const ledgerOf = async () =>
    (await native.mapping((await bindings(native))[0]!)).ledgerConversationId;
  const commit = (change: (tx: Tx) => Promise<unknown>) =>
    native.harness.commit(change, world.context);
  const input = (requestId?: string) => (tx: Tx) =>
    tx.createSubmission({
      type: "input",
      status: "unanswered",
      reason: "tamper",
      conversationId: wConversation,
      ...(requestId === undefined ? {} : { requestId }),
    });
  const sql = (statement: string) => () => {
    const raw = world.raw();
    raw.exec(statement);
    raw.close();
  };
  const orphanProof = (key: string) => async () => {
    const ledger = await ledgerOf();
    await commit(async (tx) => {
      const entry = await tx.appendEntry(ledger, { kind: "t3.factory.proof", data: {} });
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: ledger,
        requestId: `t3f:proof:${key}`,
        entry: entry.id,
      });
    });
  };
  const delivery = (set: string) => sql(`UPDATE factory_delivery SET ${set} WHERE rowid = 2`);
  const tampered: Array<[() => Promise<unknown> | void, unknown]> = [
    [() => commit(input()), counts(2)],
    [() => commit(input("t3f:orphan")), refused("unproven")],
    [() => commit(input(`t3f:${reservedX}`)), refused("unproven")],
    [orphanProof("t3f:orphan"), refused("unproven")],
    [
      async () => {
        await commit(input("t3f:orphan-input"));
        await orphanProof("t3f:orphan-proof")();
      },
      refused("unproven"),
    ],
    ...[
      "native_digest = lower(hex(randomblob(32)))",
      "native_submission_id = native_submission_id + 100",
      "native_conversation_id = native_conversation_id + 100",
      "receipt_id = 'receipt-other'",
      "revision_id = 'rev-b1'",
      "native_request_id = 't3f:other'",
    ].map((set): [() => void, unknown] => [delivery(set), refused("mismatch")]),
    [sql("UPDATE factory_conversation SET reservation_id = 'other'"), refused("mismatch")],
    [sql("UPDATE factory_conversation SET native_conversation_id = NULL"), refused("mismatch")],
    [sql("PRAGMA foreign_keys=OFF; DELETE FROM factory_revision"), refused("mismatch")],
    [
      sql(
        "PRAGMA ignore_check_constraints=ON; UPDATE factory_delivery SET state = 'unknown', native_conversation_id = NULL, native_submission_id = NULL",
      ),
      refused("mismatch"),
    ],
    [
      sql(
        "INSERT INTO factory_conversation VALUES ('logical-ghost', 'factory-a', 'side', 'ghost', 'storage-1', 999)",
      ),
      refused("catalog-only"),
    ],
    [sql("UPDATE factory_conversation SET storage_id = 'storage-2'"), refused("wrong-target")],
  ];
  for (const [change, expected] of tampered) {
    restore(afterX);
    await open();
    await change();
    expect.soft(await compare()).toEqual(expected);
    await close();
  }

  for (const change of [
    "delivery_id = '', native_request_id = 't3f:'",
    "native_request_id = 'other'",
    "native_submission_id = 100",
    "native_conversation_id = 100",
    "conversation_id = 'orphan'",
  ]) {
    restore(cut);
    await open();
    sql(
      `PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON; UPDATE factory_delivery SET ${change} WHERE rowid=2`,
    )();
    expect.soft(await compare()).toEqual(refused("mismatch"));
    await close();
  }

  restore(afterX);
  await open();
  const ledger = await ledgerOf();
  await close();
  for (const missing of [wConversation, ledger]) {
    restore(afterX);
    {
      using damaged = new NodeSqlite.DatabaseSync(file("native"));
      damaged.exec("PRAGMA foreign_keys = OFF");
      expect(damaged.prepare("DELETE FROM conversations WHERE id = ?").run(missing).changes).toBe(
        1,
      );
    }
    await open();
    expect.soft(await compare()).toEqual(refused("unproven"));
    await close();
  }

  // Every bound exhausts before it answers, and a writer of another storage never compares.
  restore(afterX);
  await open();
  expect(await compare(1)).toEqual(refused("exhausted"));
  await close();
  await open({ pageSize: 1, maxPages: 1 });
  expect(await compare()).toEqual(refused("unproven"));
  await close();
  // The same file opened fenced under another storage identity: its bindings name the original store.
  await open(undefined, undefined, undefined, undefined, "storage-2");
  expect(await compare()).toEqual(refused("wrong-target"));
  // A survey names only its own storage, and only bindings made for it.
  await expect(native.writer.survey({ storageId: "storage-1" })).rejects.toThrow(
    refusal("wrong-target"),
  );
  await expect(native.writer.survey({ storageId: "storage-2" })).rejects.toThrow(
    refusal("wrong-target"),
  );
  await close();

  // The survey is untrusted output: a forged one that contradicts the catalog refuses.
  const forged = (change: (survey: FactoryNativeSurvey) => unknown) => (opened: Native) => {
    type Query = { readonly storageId: string };
    const survey: (query: Query) => Promise<FactoryNativeSurvey> = opened.writer.survey;
    return { ...opened.writer, survey: async (query: Query) => change(await survey(query)) };
  };
  const forgeries: Array<[(survey: FactoryNativeSurvey) => unknown, unknown]> = [
    [(s) => s, counts(2, 1)],
    [(s) => ({ ...s, reads: -1 }), refused("unproven")],
    [
      (s) => ({
        ...s,
        admissions: s.admissions.map((a) => ({
          ...a,
          nativeSubmissionId: first.delivery.nativeSubmissionId,
        })),
      }),
      refused("mismatch"),
    ],
    [(s) => ({ ...s, bindings: [...s.bindings, ...s.bindings] }), refused("mismatch")],
    [(s) => ({ ...s, admissions: [...s.admissions, ...s.admissions] }), refused("mismatch")],
    [
      (s) => ({
        ...s,
        admissions: s.admissions.map((a) =>
          a.claim.deliveryId === reservedX
            ? { ...a, nativeConversationId: a.nativeConversationId + 100 }
            : a,
        ),
      }),
      refused("mismatch"),
    ],
    [
      (s) => ({
        ...s,
        admissions: s.admissions.map((a) => ({
          ...a,
          claim: { ...a.claim, target: { ...a.claim.target, reservationId: "other" } },
        })),
      }),
      refused("mismatch"),
    ],
    [
      (s) => ({
        ...s,
        bindings: s.bindings.map((b) => ({ ...b, target: { ...b.target, instanceId: "other" } })),
      }),
      refused("mismatch"),
    ],
    [
      (s) => ({ ...s, admissions: s.admissions.map((a) => ({ ...a, nativeSubmissionId: 0 })) }),
      refused("unproven"),
    ],
  ];
  for (const [change, expected] of forgeries) {
    // X's reply was lost, so only the binding check ties its admission to a conversation.
    restore({ native: afterX.native, catalog: lost.catalog });
    await open(undefined, forged(change));
    expect.soft(await compare()).toEqual(expected);
    await close();
  }
  restore(afterX);

  await open(
    undefined,
    forged((s) => {
      const binding = s.bindings[0]!;
      return {
        ...s,
        bindings: [
          ...s.bindings,
          {
            ...binding,
            target: {
              ...binding.target,
              role: "side",
              reservationId: "other",
              conversationId: "other",
            },
          },
        ],
      };
    }),
  );
  sql(
    "INSERT INTO factory_conversation VALUES ('other','factory-a','side','other','storage-1',NULL)",
  )();
  expect.soft(await compare()).toEqual(refused("mismatch"));
  await close();
  restore(afterX);

  // A catalog change or a lost lease across the native read fails closed.
  let held = true;
  const stale = { outcome: "deferred", reason: "stale-owner" };
  const races: Array<[() => void, unknown]> = [
    [sql("UPDATE factory_delivery SET request_id='changed' WHERE rowid=1"), refused("changed")],
    [
      sql(
        "UPDATE factory_catalog_meta SET owner_epoch=owner_epoch+1, mark_owner_ordinal=mark_owner_ordinal+1, mark_sequence=mark_sequence+1",
      ),
      stale,
    ],
    // A later owner recorded by the next boot, before it installed anything.
    [
      sql(
        "UPDATE factory_catalog_meta SET mark_owner_ordinal=mark_owner_ordinal+1, mark_owner_epoch='lease-next', mark_sequence=mark_sequence+1",
      ),
      stale,
    ],
    [() => (held = false), stale],
  ];
  for (const method of ["compareNative", "compareForCustody"] as const) {
    for (const refusal of [undefined, "ambiguous"] as const) {
      for (const [step, expected] of races) {
        restore(afterX);
        held = true;
        await open(
          undefined,
          forged((survey) => {
            step();
            if (refusal) throw new FactoryNativeRefusal({ reason: refusal });
            return survey;
          }),
          () => held,
        );
        expect.soft(await catalog[method]({ limit: 10 })).toEqual(expected);
        await close();
      }
    }
  }
  for (const reason of ["wrong-target", "unsupported", "ambiguous"] as const) {
    restore(afterX);
    await open(
      undefined,
      forged(() => {
        throw new FactoryNativeRefusal({ reason });
      }),
    );
    expect.soft(await compare()).toEqual(refused(reason === "ambiguous" ? "unproven" : reason));
    await close();
  }
  restore(afterX);
  await open(
    undefined,
    forged(() => {
      NodeFS.renameSync(file("catalog"), world.path("old.sqlite"));
      NodeFS.writeFileSync(file("catalog"), afterX.catalog, { mode: 0o600 });
      throw new FactoryNativeRefusal({ reason: "ambiguous" });
    }),
  );
  await expect
    .soft(catalog.compareNative({ limit: 10 }))
    .rejects.toMatchObject({ code: "file-replaced" });
  await close();
  expect(world.runtime.calls()).toBe(2);
});

type World = Awaited<ReturnType<typeof makeWorld>>;
type Admitted = { readonly receipt: FactorySavedInput; readonly delivery: FactoryDelivery };
const LIMITS = { maxReceipts: 32, maxBytes: 1 << 20 };
/** The exact envelope T3 saves for `name`; its body is the text the model later sees. */
const envelope = (name: string) => ({
  environmentId: "env-1",
  sourceNamespace: "source-1",
  requestId: name,
  instanceId,
  factoryId: "factory-a",
  revisionId: "rev-a1",
  targetReservation: "main",
  delivery: "followUp",
  body: `Synthetic text ${name}`,
  attachments: [],
  actor: { kind: "person", id: "person-1" },
});
/** The current owner as T3 adopted it. */
const ownerProof = (world: World) => ({
  storeIncarnation: world.storeIncarnation,
  instanceId,
  epoch: `lease-${world.owner()}`,
  ordinal: world.owner(),
});
/** T3 saves `name` and the current owner claims it, in one separate T3 process. */
async function claimed(
  world: World,
  name: string,
  change: Partial<ReturnType<typeof envelope>> = {},
) {
  const extra = JSON.stringify({
    envelope: { ...envelope(name), ...change },
    owner: ownerProof(world),
    limits: LIMITS,
  });
  const result = (await t3(world.intake, "claim", name, instanceId, extra)) as unknown as {
    readonly receipt: FactorySavedInput;
    readonly claim: FactoryReceiptClaim & { readonly outcome: string };
  };
  expect(result.claim.outcome).toBe("claimed");
  return result;
}
/** A direct writer request for `name`'s real T3 receipt, claimed by the current owner, as T3 run evidence verifies it. */
async function claimedRequest(world: World, name: string, conversationId = "logical-main") {
  const { receipt } = await claimed(world, name);
  const proof = {
    target: target(conversationId),
    revisionId: receipt.revisionId,
    deliveryId: name,
    receiptId: receipt.receiptId,
    requestKey: nativeRequestKeyOf(name),
    digest: nativeDigestOf({
      instanceId,
      factoryId: receipt.factoryId,
      revisionId: receipt.revisionId,
      role: "main",
      reservationId: "main",
      conversationId,
      deliveryId: name,
      receiptId: receipt.receiptId,
      sequence: receipt.sequence,
      fingerprint: receipt.fingerprint,
      delivery: receipt.delivery,
    }),
  };
  const request: FactoryNativeRequest = {
    proof: { scope: "t3-factory-delivery-v2", ...proof },
    delivery: "followUp",
    body: receipt.body,
    attachments: [],
  };
  return { request, receipt };
}
/** T3 acknowledges a direct delivery of `sent` at the native IDs its record names, freeing its target's next claim. */
async function acknowledgeDirect(
  world: World,
  sent: Awaited<ReturnType<typeof claimedRequest>>,
  record: unknown,
) {
  const { nativeConversationId, nativeSubmissionId } = record as {
    readonly nativeConversationId: number;
    readonly nativeSubmissionId: number;
  };
  const { proof } = sent.request;
  const delivery: FactoryDelivery = {
    deliveryId: proof.deliveryId,
    receiptId: proof.receiptId,
    sequence: sent.receipt.sequence,
    factoryId: proof.target.factoryId,
    revisionId: proof.revisionId,
    projectId: "project-1",
    workspaceRef: "workspace-1",
    role: proof.target.role,
    reservationId: proof.target.reservationId,
    conversationId: proof.target.conversationId,
    storageId: proof.target.storageId,
    nativeRequestId: proof.requestKey,
    nativeConversationId,
    nativeSubmissionId,
  };
  expect(await settle(world, sent.receipt, { outcome: "accepted", delivery })).toBe("settled");
}
/** The current owner records J1 `reports` of storage-1 as its open observation `id`, through T3's real API. */
const recordReports = async (world: World, id: string, reports: ReadonlyArray<unknown>) => {
  const report = [{ storageId: "storage-1", coverage: "complete", runs: reports }];
  const args = [instanceId, ownerProof(world), id, JSON.parse(JSON.stringify(report))];
  return (await t3Call(world, "recordInterrupted", ...args)).outcome;
};
/** The current owner records `runs` as this writer attributes them, as a release requires. */
async function recordRuns(world: World, native: Native, id: string, ...runs: InterruptedRun[]) {
  const reports = [];
  for (const run of runs)
    reports.push(await native.writer.attributeRun({ storageId: "storage-1", run }));
  return recordReports(world, id, reports);
}
/** T3 records a reply for `receipt` from the current owner, as any caller of its settle API could present it. */
const settle = async (world: World, receipt: FactorySavedInput, result: unknown) => {
  const reply = { operation: "deliver", receiptId: receipt.receiptId, result };
  const args = JSON.stringify([receipt, ownerProof(world), reply]);
  return (await t3(world.intake, "call", "settle", instanceId, args)).outcome;
};
/** The current owner's custody request for storage-1 from its own catalog's complete comparison. */
async function custodyRequest(
  world: World,
  catalog: Pick<ReturnType<World["catalog"]>, "compareForCustody">,
) {
  const compared = await catalog.compareForCustody({ limit: LIMITS.maxReceipts });
  if (compared.outcome !== "compared") throw new Error(`Uncompared fixture: ${compared.outcome}`);
  const owner = ownerProof(world);
  return { instanceId, storageId: "storage-1", owner, limits: LIMITS, facts: compared.facts };
}
/** Records that comparison as the current owner's readiness through T3's real API. */
const recordReadiness = async (world: World, catalog: ReturnType<World["catalog"]>) => {
  const request = await custodyRequest(world, catalog);
  const args = JSON.stringify([request]);
  return (await t3(world.intake, "call", "recordDeliveryReadiness", instanceId, args)).outcome;
};
/** Claims, admits through the catalog and, unless told otherwise, acknowledges `name` at T3. */
async function admit(
  world: World,
  catalog: ReturnType<World["catalog"]>,
  name: string,
  acknowledge = true,
): Promise<Admitted> {
  const { receipt, claim } = await claimed(world, name);
  const result = await catalog.deliver(receipt, gate({ claim }));
  expect(result).toMatchObject({ outcome: "accepted" });
  if (acknowledge) expect(await settle(world, receipt, result)).toBe("settled");
  return { receipt, delivery: (result as { delivery: FactoryDelivery }).delivery };
}
/** Every T3 delivery row, read without a lock of its own. */
function t3Deliveries(world: World) {
  using db = new NodeSqlite.DatabaseSync(world.intake, { readOnly: true });
  return db.prepare("SELECT * FROM factory_intake_delivery ORDER BY receipt_id").all();
}
/** Each native commit that placed an input, by submission ID, and the refusal the fence returned for it. */
function placements(storage: Storage) {
  const commits: Array<{ placed: number[]; refused: string | undefined }> = [];
  const commit = storage.commit.bind(storage);
  storage.commit = async (batches, receive, context) => {
    const placed = batches
      .flat()
      .flatMap((write) =>
        write.type === "submission" &&
        write.value.type === "input" &&
        write.value.status === "placed"
          ? [write.value.id]
          : [],
      );
    const result = await commit(batches, receive, context);
    const refused = (result as { refused?: { reason?: string } }).refused?.reason;
    if (placed.length > 0) commits.push({ placed, refused });
    return result;
  };
  return commits;
}
/** "ok", or the refusal reason a call failed with; a failed Session rejects with the refusal that failed it. */
const attempt = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return "ok";
  } catch (error) {
    const failed = error as { reason?: string; cause?: { reason?: string }; name?: string };
    return failed.reason ?? failed.cause?.reason ?? failed.name ?? "failed";
  }
};
const queueItems = async (native: Native, conversationId: number, context: World["context"]) =>
  (await native.harness.snapshot(InboxDoc, conversationId as ConversationId, context))?.items ?? [];
const statusesOf = (native: Native, inputs: readonly Admitted[], context: World["context"]) =>
  Promise.all(
    inputs.map(
      async ({ delivery }) =>
        (await native.storage.submission(delivery.nativeSubmissionId as SubmissionId, context))
          ?.status,
    ),
  );

type Reply =
  | "acknowledged"
  | "acknowledged-elsewhere"
  | "pending"
  | "refused"
  | "refused-during-B"
  | "refused-null"
  | "refused-other";
const QUEUE_ROWS: ReadonlyArray<{
  readonly mode: "all" | "one-at-a-time";
  readonly finish: "normal" | "failure";
  readonly reply: Reply;
  readonly inputs: "any" | "receipts";
}> = [
  ...(["all", "one-at-a-time"] as const).flatMap((mode) =>
    (["normal", "failure"] as const).flatMap((finish) =>
      (
        [
          "acknowledged",
          "pending",
          "refused",
          ...(mode === "one-at-a-time" ? (["refused-during-B"] as const) : []),
        ] as const
      ).map((reply) => ({ mode, finish, reply, inputs: "receipts" as const })),
    ),
  ),
  { mode: "all", finish: "normal", reply: "refused-null", inputs: "receipts" },
  { mode: "one-at-a-time", finish: "normal", reply: "refused-other", inputs: "receipts" },
  { mode: "one-at-a-time", finish: "failure", reply: "acknowledged-elsewhere", inputs: "receipts" },
  // The synthetic default mode keeps today's behaviour: a refused C still starts.
  { mode: "all", finish: "normal", reply: "refused", inputs: "any" },
  { mode: "one-at-a-time", finish: "normal", reply: "refused-during-B", inputs: "any" },
];

it.each(QUEUE_ROWS)(
  "starts queued Factory input only while T3 claims it or acknowledged that exact admission ($mode, $finish, $reply, $inputs)",
  async ({ mode, finish, reply, inputs }) => {
    const ready = Promise.withResolvers<void>();
    const seen: string[][] = [];
    let duringB: (() => Promise<void>) | undefined;
    const step: Script[number] = async (context, helpers) => {
      const users = sentUsers(context);
      seen.push(users);
      if (users.at(-1) === "A") {
        await ready.promise;
        if (finish === "failure")
          return {
            ...helpers.reply("A failed"),
            stopReason: "error",
            errorMessage: "invalid request",
          };
      }
      if (users.at(-1) === "B") await duringB?.();
      return `answer ${users.at(-1)}`;
    };
    await using world = await makeWorld(
      Array.from({ length: 6 }, () => step),
      { followUpMode: mode },
      inputs,
    );
    const { context } = world;
    let native = await world.openNative();
    const catalog = world.catalog(native.writer);
    define(catalog);
    // A is admitted idle, so its proof and its placement share one commit; B and C queue behind it.
    const A = await admit(world, catalog, "A");
    const B = await admit(world, catalog, "B");
    const C = await admit(world, catalog, "C", false);
    const conversationId = A.delivery.nativeConversationId;
    const names = new Map(
      [A, B, C].map(({ delivery }, i) => [delivery.nativeSubmissionId, "ABC"[i]]),
    );
    const refusal = { outcome: "refused", reason: "ambiguous", deliveryId: C.delivery.deliveryId };
    const replyC = {
      acknowledged: { outcome: "accepted", delivery: C.delivery },
      "acknowledged-elsewhere": {
        outcome: "accepted",
        delivery: { ...C.delivery, nativeSubmissionId: B.delivery.nativeSubmissionId },
      },
      pending: undefined,
      refused: refusal,
      "refused-during-B": refusal,
      "refused-null": { ...refusal, deliveryId: undefined },
      "refused-other": { ...refusal, deliveryId: "delivery-other" },
    }[reply];
    let t3Rows: unknown[] = [];
    const answerC = async () => {
      if (replyC !== undefined) expect(await settle(world, C.receipt, replyC)).toBe("settled");
      t3Rows = t3Deliveries(world);
    };
    if (reply === "refused-during-B") duringB = answerC;
    else await answerC();
    const kept = await queueItems(native, conversationId, context);
    expect(kept.map((item) => names.get(item.id))).toEqual(["B", "C"]);
    const commits = placements(native.storage);

    ready.resolve();
    const outcome = [await attempt(() => native.harness.waitForIdle(context))];
    if (finish === "failure") {
      const { taskId } = (await native.harness.snapshot(
        LiveDoc,
        conversationId as ConversationId,
        context,
      ))!.runFailure!;
      const failure = {
        ...scopeOf(native.storage)!,
        conversationId: conversationId as ConversationId,
        taskId,
      };
      const advanced = await advanceAfterFailure(releaseWriter(native), failure, context);
      outcome.push(
        advanced.outcome === "refused" ? `refused:${advanced.reason}` : advanced.outcome,
      );
      outcome.push(await attempt(() => native.harness.waitForIdle(context)));
    }
    const refused =
      inputs === "receipts" && reply !== "acknowledged" && reply !== "pending"
        ? reply === "acknowledged-elsewhere"
          ? "input-mismatch"
          : "input-refused"
        : undefined;
    const joined = mode === "all";
    const failed = finish === "failure";
    const before = failed ? [] : ["A"];
    expect({
      started: seen.map((users) => users.join("+")),
      commits: commits.map(({ placed, refused }) => ({
        placed: placed.map((id) => names.get(id)),
        refused,
      })),
      t3Unchanged: JSON.stringify(t3Deliveries(world)) === JSON.stringify(t3Rows),
    }).toEqual({
      started: [
        "A",
        ...(joined
          ? refused
            ? []
            : [[...before, "B", "C"].join("+")]
          : [[...before, "B"].join("+"), ...(refused ? [] : [[...before, "B", "C"].join("+")])]),
      ],
      commits: joined
        ? [{ placed: ["B", "C"], refused }]
        : [
            { placed: ["B"], refused: undefined },
            { placed: ["C"], refused },
          ],
      t3Unchanged: true,
    });
    if (refused === undefined) {
      expect(outcome).toEqual(failed ? ["ok", "released", "ok"] : ["ok"]);
      return;
    }
    // The refused commit failed the Session; a paused reopen finds every unstarted input exactly as it was queued.
    const result = { outcome, reopened: {}, recovered: {} };
    native = await world.openNative();
    const calls = world.runtime.calls();
    const state = async () => ({
      queue: await queueItems(native, conversationId, context),
      statuses: await statusesOf(native, [A, B, C], context),
    });
    result.reopened = { scheduling: await native.scheduling(), ...(await state()) };
    const recovered = await recoverInterrupted(native, world.context);
    result.recovered = {
      ...(await state()),
      interrupted: recovered.interrupted.map((run) => run.inputs.map((id) => names.get(id))),
      parked: recovered.parked.map((run) => run.reason),
      calls: world.runtime.calls() - calls,
    };
    const retained = kept.filter((item) => joined || names.get(item.id) === "C");
    // The run whose end would place the input loses that end: it reopens as placed and recovers interrupted.
    const endedA = failed ? "unanswered" : joined ? "placed" : "done";
    const endedB = joined ? "queued" : "placed";
    const settled = (status: string) => (status === "placed" ? "unanswered" : status);
    expect(result).toEqual({
      outcome: failed ? ["ok", joined ? `refused:${refused}` : "released", refused] : [refused],
      reopened: { scheduling: "paused", queue: retained, statuses: [endedA, endedB, "queued"] },
      recovered: {
        queue: retained,
        statuses: [settled(endedA), settled(endedB), "queued"],
        interrupted: joined ? (failed ? [] : [["A"]]) : [["B"]],
        parked: joined && failed ? ["after-failure"] : [],
        calls: 0,
      },
    });
    expect(JSON.stringify(t3Deliveries(world))).toBe(JSON.stringify(t3Rows));
  },
);

/** A native write no store holds: a batch with it refuses, after storing every batch before it. */
const absent = {
  type: "document.change",
  id: Number.MAX_SAFE_INTEGER as DocumentId,
  content: { kind: "base", version: 1, value: {} },
} as const;
/** Registers `queued` under `ticket` through any private fence route that records survey facts; none should exist. */
const register = async (storage: Storage, ticket: object, queued: readonly unknown[]) => {
  const fence = (await import("./PlacementFence.ts")) as unknown as Record<string, unknown>;
  const route = fence["surveyRecorder"];
  if (typeof route !== "function") return "absent";
  const record = route(storage) as
    | ((ticket: object, queued: readonly unknown[]) => void)
    | undefined;
  return attempt(async () => record?.(ticket, queued));
};

it.each([
  "seeded",
  "unseeded",
  "late",
  "refused",
  "transferred",
  "replaced",
  "during-zero",
  "during-prefix",
  "after-zero",
  "after-prefix",
] as const)(
  "releases a kept queue after paused recovery only through its own store's verified survey (%s)",
  async (variant) => {
    const seen: string[][] = [];
    const step: Script[number] = async (context, helpers) => {
      const users = sentUsers(context);
      seen.push(users);
      // A's run sleeps in a retry this process never wakes, as if it died there.
      if (users.at(-1) === "A")
        return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
      return `answer ${users.at(-1)}`;
    };
    await using world = await makeWorld(
      Array.from({ length: 6 }, () => step),
      { followUpMode: "all" },
      "receipts",
    );
    const { context } = world;
    let native = await world.openNative();
    const catalog = world.catalog(native.writer);
    define(catalog);
    const sleeping = retrySleeping(native.harness);
    const A = await admit(world, catalog, "A");
    await sleeping;
    const B = await admit(world, catalog, "B");
    // C's claim survives its owner unanswered: a lost reply, or later a deliberately substituted refusal.
    const C = await admit(world, catalog, "C", false);
    catalog.close();
    const names = new Map(
      [A, B, C].map(({ delivery }, i) => [delivery.nativeSubmissionId, "ABC"[i]]),
    );
    const conversationId = A.delivery.nativeConversationId;
    const kept = await queueItems(native, conversationId, context);

    // The next owner reopens paused, inherits C's claim and records its own complete comparison. The substituted
    // refusal of C follows it, so only the placement lock's receipt read can see it.
    await world.adopt(2, { ready: false });
    native = await world.openNative();
    expect(await recordReadiness(world, world.catalog(native.writer, 2))).toBe("ready");
    if (variant === "refused") {
      const refusal = {
        outcome: "refused",
        reason: "ambiguous",
        deliveryId: C.delivery.deliveryId,
      };
      expect(await settle(world, C.receipt, refusal)).toBe("settled");
    }
    let earlier: FactoryNativeSurvey | undefined;
    if (variant === "transferred") {
      // A genuine survey of an earlier paused open of this same file, whose pair then closed.
      await native.writer.recoverInterrupted();
      earlier = (await native.writer.survey({ storageId: "storage-1" })) as FactoryNativeSurvey;
      native = await world.openNative();
    }
    const recovered = await native.writer.recoverInterrupted();
    const [run] = recovered.interrupted;
    expect([run!.inputs, run!.queued].map((ids) => ids.map((id) => names.get(id)))).toEqual([
      ["A"],
      ["B", "C"],
    ]);
    expect(await recordRuns(world, native, "observation-1", run!)).toBe("recorded");
    const { storage } = native;
    const seed = (from: object, into = storage) =>
      attempt(async () => seedPlacedInputs(into, from));
    const received: number[] = [];
    /** A commit of nothing durable, or of one empty batch before the refused one. */
    const fault = async (prefix: boolean) => {
      const result = await storage.commit(
        prefix ? [[], [absent]] : [[absent]],
        (index) => received.push(index),
        context,
      );
      return `${result.stored}:${result.refused === undefined ? "none" : "refused"}`;
    };
    const refusals: Record<string, string> = {};
    if (variant === "transferred") {
      const queued = earlier!.admissions.filter((item) => item.inputStatus === "queued");
      refusals.earlier = await seed(earlier!);
      refusals.copy = await seed(structuredClone(earlier!));
      // A private caller repackages the earlier, otherwise legitimate, queue under a ticket of its own.
      const ticket = {};
      await register(storage, ticket, structuredClone(queued));
      refusals.ticket = await seed(ticket);
      refusals.again = await seed(earlier!);
    } else {
      const conversation = storage.conversation.bind(storage);
      let injected = "none";
      if (variant.startsWith("during-"))
        storage.conversation = async (...args) => {
          if (injected === "none") injected = await fault(variant === "during-prefix");
          return conversation(...args);
        };
      let survey: FactoryNativeSurvey;
      try {
        survey = (await native.writer.survey({ storageId: "storage-1" })) as FactoryNativeSurvey;
      } finally {
        storage.conversation = conversation;
      }
      if (variant === "late")
        await native.harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      if (variant.startsWith("after-")) injected = await fault(variant === "after-prefix");
      if (injected !== "none") refusals.fault = injected;
      if (variant === "seeded") {
        const other = await world.openPair("other.sqlite", "storage-2");
        const otherWriter = createFactoryPiWriter({
          storeIncarnation: world.storeIncarnation,
          instanceId,
          storageId: "storage-2",
          harness: other.harness,
          storage: other.storage,
          context,
          agent: { model: world.runtime.model },
          scan: { pageSize: 1, maxPages: 256 },
        });
        const otherSurvey = (await otherWriter.survey({ storageId: "storage-2" })) as object;
        refusals.copy = await seed(structuredClone(survey));
        refusals.otherStorage = await seed(survey, other.storage);
        refusals.otherSurvey = await seed(otherSurvey);
        // A fresh, untouched store seeds nothing harmlessly, once.
        refusals.empty = await seed(otherSurvey, other.storage);
        refusals.emptyAgain = await seed(otherSurvey, other.storage);
        refusals.plain = await seed({ ...survey });
        // The same reads of this storage, by a reader paired with another store's Harness.
        const unpaired = nativeReader({
          harness: other.harness,
          storage,
          context,
          scan: { pageSize: 1, maxPages: 256 },
          instanceId,
          storageId: "storage-1",
        });
        const foreignPair = await unpaired.survey(
          { storageId: "storage-1" },
          surveyWindow(storage),
        );
        refusals.unpaired = await seed(foreignPair);
        // Reads from a closed twin copy or a plain fake Storage using this store's Harness and window.
        const twinPath = world.path("twin.sqlite");
        {
          using src = new NodeSqlite.DatabaseSync(world.path("native.sqlite"), {
            readOnly: true,
            timeout: 0,
          });
          src.prepare("VACUUM INTO ?").run(twinPath);
        }
        const twin = await world.openPair(NodePath.basename(twinPath), "storage-1");
        let fakeSurvey: FactoryNativeSurvey;
        {
          using spyScan = vi.spyOn(storage, "scanSubmissions");
          using spyEntry = vi.spyOn(storage, "entry");
          using spyConv = vi.spyOn(storage, "conversation");
          using spyFind = vi.spyOn(storage, "findDocument");
          using spyDoc = vi.spyOn(storage, "document");
          const fakeStorage = {
            scanSubmissions: twin.storage.scanSubmissions.bind(twin.storage),
            entry: twin.storage.entry.bind(twin.storage),
            conversation: twin.storage.conversation.bind(twin.storage),
            findDocument: twin.storage.findDocument.bind(twin.storage),
            document: twin.storage.document.bind(twin.storage),
          } as unknown as Storage;
          const fakeReader = nativeReader({
            harness: native.harness,
            storage: fakeStorage,
            context,
            scan: { pageSize: 1, maxPages: 256 },
            instanceId,
            storageId: "storage-1",
          });
          fakeSurvey = await fakeReader.survey({ storageId: "storage-1" }, surveyWindow(storage));
          expect(
            spyScan.mock.calls.length +
              spyEntry.mock.calls.length +
              spyConv.mock.calls.length +
              spyFind.mock.calls.length +
              spyDoc.mock.calls.length,
          ).toBe(0);
        }
        refusals.fakeReader = await seed(fakeSurvey);
        const twinReader = nativeReader({
          harness: native.harness,
          storage: twin.storage,
          context,
          scan: { pageSize: 1, maxPages: 256 },
          instanceId,
          storageId: "storage-1",
        });
        const twinSurvey = await twinReader.survey(
          { storageId: "storage-1" },
          surveyWindow(storage),
        );
        refusals.otherReader = await seed(twinSurvey);
        // What the writer verified is fixed when the survey returns; later edits of the result change nothing.
        for (const item of survey.admissions) {
          const claim = item.claim as { receiptId: string; target: { factoryId: string } };
          claim.receiptId = "receipt-forged";
          claim.target.factoryId = "factory-forged";
          (item as { bodySha256: string }).bodySha256 = "a".repeat(64);
        }
        (survey.admissions as unknown[]).length = 0;
      }
      if (variant === "replaced") {
        // A private caller offers other facts under the genuine survey; the verified evidence stays.
        await register(storage, survey, []);
        refusals.copy = await seed(structuredClone(survey));
        const readerMod = (await import("./FactoryNativeReader.ts")) as unknown as Record<
          string,
          unknown
        >;
        refusals.leaked = "issuedSurvey" in readerMod ? "exported" : "absent";
        const other = await world.openPair("other-replace.sqlite", "storage-2");
        const missed = [
          takeIssuedSurvey(survey, other.storage, other.harness),
          takeIssuedSurvey(survey, storage, other.harness),
          takeIssuedSurvey(survey, other.storage, native.harness),
        ];
        expect(missed).toEqual([undefined, undefined, undefined]);
        const survey2 = (await native.writer.survey({
          storageId: "storage-1",
        })) as FactoryNativeSurvey;
        const claimed = takeIssuedSurvey(survey2, storage, native.harness);
        expect(claimed).toBeDefined();
        expect(Object.keys(claimed!).toSorted()).toEqual(["queued", "window"]);
        refusals.edit = await attempt(async () => {
          (claimed!.queued[0]!.claim as { receiptId: string }).receiptId = "receipt-forged";
        });
        refusals.truncate = await attempt(async () => {
          (claimed!.queued as unknown[]).length = 0;
        });
        expect(takeIssuedSurvey(survey2, storage, native.harness)).toBeUndefined();
        refusals.take = "ok";
      }
      if (variant !== "unseeded") refusals.seed = await seed(survey);
      if (variant === "seeded") {
        refusals.replacement = await seed(survey);
        const resurvey = await native.writer.survey({ storageId: "storage-1" });
        refusals.resurvey = await seed(resurvey as object);
      }
    }
    const t3Rows = JSON.stringify(t3Deliveries(world));
    const commits = placements(storage);
    seen.length = 0;
    const released = await releaseQueued(releaseWriter(native), permit(run!, "lease-2"), context);
    const idle = await attempt(() => native.harness.waitForIdle(context));
    const accepted = ["seeded", "replaced", "during-zero", "after-zero"].includes(variant);
    const reason = accepted
      ? undefined
      : variant === "refused"
        ? "input-refused"
        : "input-unproven";
    const faulted = variant.startsWith("during-") || variant.startsWith("after-");
    expect({
      refusals,
      received,
      released: released.outcome === "refused" ? `refused:${released.reason}` : released.outcome,
      idle,
      started: seen.map((users) => users.join("+")),
      commits: commits.map(({ placed, refused }) => ({
        placed: placed.map((id) => names.get(id)),
        refused,
      })),
      t3Unchanged: JSON.stringify(t3Deliveries(world)) === t3Rows,
    }).toEqual({
      refusals:
        variant === "seeded"
          ? {
              copy: "input-unproven",
              otherStorage: "input-unproven",
              otherSurvey: "input-unproven",
              empty: "ok",
              emptyAgain: "input-unproven",
              plain: "input-unproven",
              unpaired: "input-unproven",
              otherReader: "input-unproven",
              fakeReader: "input-unproven",
              seed: "ok",
              replacement: "input-unproven",
              resurvey: "input-unproven",
            }
          : variant === "transferred"
            ? {
                earlier: "input-unproven",
                copy: "input-unproven",
                ticket: "input-unproven",
                again: "input-unproven",
              }
            : variant === "replaced"
              ? {
                  copy: "input-unproven",
                  leaked: "absent",
                  take: "ok",
                  edit: "TypeError",
                  truncate: "TypeError",
                  seed: "ok",
                }
              : variant === "unseeded"
                ? {}
                : {
                    ...(faulted
                      ? { fault: variant.endsWith("prefix") ? "1:refused" : "0:refused" }
                      : {}),
                    seed: reason === undefined || variant === "refused" ? "ok" : "input-unproven",
                  },
      received: variant.endsWith("prefix") ? [0] : [],
      released: reason === undefined ? "released" : `refused:${reason}`,
      idle: reason === undefined ? "ok" : reason,
      started: reason === undefined ? ["B+C"] : [],
      commits: [{ placed: ["B", "C"], refused: reason }],
      t3Unchanged: true,
    });
    if (reason === undefined) return;
    native = await world.openNative();
    expect({
      scheduling: await native.scheduling(),
      queue: await queueItems(native, conversationId, context),
      statuses: await statusesOf(native, [A, B, C], context),
    }).toEqual({ scheduling: "paused", queue: kept, statuses: ["unanswered", "queued", "queued"] });
  },
);

it("isolates cached binding records and returned targets from caller mutation, and validates reader scan options", async () => {
  const step: Script[number] = async (context, helpers) => {
    if (sentUsers(context).at(-1) === "A")
      return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
    return "done";
  };
  await using world = await makeWorld([step, step], { followUpMode: "all" }, "receipts");
  const { context } = world;
  let native = await world.openNative();
  const catalog = world.catalog(native.writer);
  define(catalog);
  const sleeping = retrySleeping(native.harness);
  await admit(world, catalog, "A");
  await sleeping;
  const B = await admit(world, catalog, "B");
  catalog.close();
  // Nothing is placed here, so the successor records no comparison.
  await world.adopt(2, { ready: false });
  native = await world.openNative();
  await native.writer.recoverInterrupted();
  const first = (await native.writer.survey({ storageId: "storage-1" })) as FactoryNativeSurvey;
  const originalConversation = first.bindings[0]!.target.conversationId;
  (first.bindings[0]!.target as { conversationId: string }).conversationId = "edited";
  const second = (await native.writer.survey({ storageId: "storage-1" })) as FactoryNativeSurvey;
  expect(second.bindings[0]!.target.conversationId).toBe(originalConversation);
  expect(second.admissions.filter((item) => item.inputStatus === "queued")).toHaveLength(1);
  expect(second.reads).toBeLessThanOrEqual(first.reads);

  const scan = { pageSize: 2, maxPages: 64 };
  const reader = nativeReader({
    harness: native.harness,
    storage: native.storage,
    context,
    scan,
    instanceId,
    storageId: "storage-1",
  });
  const bound = new Map<number, Parameters<typeof reader.boundIds>[0]>();
  await reader.unique(ROOT_CONVERSATION_ID, new Map(), BINDING_PREFIX, bound);
  const cached = await reader.boundIds([...bound.values()][0]!);
  expect(
    await attempt(async () => {
      (cached.ids as number[]).length = 0;
    }),
  ).toBe("TypeError");
  scan.pageSize = 0;
  scan.maxPages = -1;
  const third = await reader.survey({ storageId: "storage-1" }, surveyWindow(native.storage));
  expect(third.bindings).toHaveLength(1);
  expect(third.bindings[0]!.target.conversationId).toBe(originalConversation);
  expect(
    third.admissions
      .filter((item) => item.inputStatus === "queued")
      .map((item) => item.claim.receiptId),
  ).toEqual([B.receipt.receiptId]);
  expect(await attempt(async () => seedPlacedInputs(native.storage, third))).toBe("ok");

  for (const invalid of [
    { pageSize: 0, maxPages: 1 },
    { pageSize: 1, maxPages: -1 },
    { pageSize: 1.5, maxPages: 1 },
    { pageSize: Number.NaN, maxPages: 1 },
  ]) {
    expect(() =>
      nativeReader({
        harness: native.harness,
        storage: native.storage,
        context,
        scan: invalid,
        instanceId,
        storageId: "storage-1",
      }),
    ).toThrow("Invalid Factory reader scan options");
  }
});

const DupBinding = defineEntry<JsonObject>("t3.factory.binding");
it("refuses to seed a genuine two-conversation survey whose queued admissions share a requestKey", async () => {
  const seen: string[][] = [];
  const step: Script[number] = async (context, helpers) => {
    const users = sentUsers(context);
    seen.push(users);
    if (users.at(-1) === "A")
      return { ...helpers.reply("transient"), stopReason: "error", errorMessage: "overloaded" };
    return `answer ${users.at(-1)}`;
  };
  await using world = await makeWorld(
    Array.from({ length: 4 }, () => step),
    { followUpMode: "all" },
    "receipts",
  );
  const { context } = world;
  let native = await world.openNative();
  const catalog = world.catalog(native.writer);
  define(catalog);
  const sleeping = retrySleeping(native.harness);
  const A = await admit(world, catalog, "A");
  const proofs: JsonObject[] = [];
  const origCommit = native.storage.commit;
  native.storage.commit = (batches, receive, ctx) => {
    for (const write of batches.flat())
      if (write.type === "entry" && write.value.kind === "t3.factory.proof")
        proofs.push(structuredClone((write.value.data as { proof: JsonObject }).proof));
    return origCommit(batches, receive, ctx);
  };
  await sleeping;
  const B = await admit(world, catalog, "B");
  native.storage.commit = origCommit;
  expect(proofs).toHaveLength(1);
  catalog.close();
  // The successor's complete comparison comes first; the damage below is outside every fence and comparison.
  await world.adopt(2, { ready: false });
  native = await world.openNative();
  expect(await recordReadiness(world, world.catalog(native.writer, 2))).toBe("ready");
  const bProof = proofs[0]!;
  const otherTarget = {
    ...(bProof["target"] as Record<string, unknown>),
    conversationId: "logical-other",
  };
  const otherProof = { ...bProof, target: otherTarget };
  await world.damage(async (harness) => {
    await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: world.runtime.model },
        init: async (tx, id) => {
          const ledger = await tx.createConversation({ ownership: { kind: "ownerless" } });
          const bindEntry = await tx.appendEntry(DupBinding, ROOT_CONVERSATION_ID, {
            data: {
              version: 2,
              nativeConversationId: id,
              ledgerConversationId: ledger.id,
              target: otherTarget,
            },
          });
          await tx.createSubmission({
            type: "write",
            status: "done",
            conversationId: ROOT_CONVERSATION_ID,
            requestId: "t3f:bind:logical-other",
            entry: bindEntry.id,
          });
          const sub = await tx.createSubmission({
            type: "input",
            status: "queued",
            requestId: B.delivery.nativeRequestId,
            conversationId: id,
          });
          const inbox = await tx.doc(InboxDoc, id);
          inbox.items.push({
            id: sub.id,
            mode: "followUp",
            content: "Synthetic text B",
            onAbort: "keep",
          });
          const proofEntry = await tx.appendEntry(ForgedProof, ledger.id, {
            data: {
              version: 1,
              nativeConversationId: id,
              nativeSubmissionId: sub.id,
              requestKey: B.delivery.nativeRequestId,
              bodySha256: sha("Synthetic text B"),
              proof: otherProof,
            },
          });
          await tx.createSubmission({
            type: "write",
            status: "done",
            conversationId: ledger.id,
            requestId: `t3f:proof:${B.delivery.nativeRequestId}`,
            entry: proofEntry.id,
          });
        },
      },
      context,
    );
  });
  native = await world.openNative();
  const recovered = await native.writer.recoverInterrupted();
  const [run] = recovered.interrupted;
  expect(run!.conversationId).toBe(A.delivery.nativeConversationId);
  expect(await recordRuns(world, native, "observation-1", run!)).toBe("recorded");
  const dupSurvey = (await native.writer.survey({
    storageId: "storage-1",
  })) as FactoryNativeSurvey;
  const queued = dupSurvey.admissions.filter((item) => item.inputStatus === "queued");
  expect(dupSurvey.bindings).toHaveLength(2);
  expect(queued).toHaveLength(2);
  expect(queued[0]!.claim.requestKey).toBe(B.delivery.nativeRequestId);
  expect(queued[1]!.claim.requestKey).toBe(B.delivery.nativeRequestId);
  expect(queued[0]!.nativeSubmissionId).not.toBe(queued[1]!.nativeSubmissionId);
  expect(await attempt(async () => seedPlacedInputs(native.storage, dupSurvey))).toBe(
    "input-unproven",
  );
  seen.length = 0;
  const released = await releaseQueued(releaseWriter(native), permit(run!, "lease-2"), context);
  // The damaged conversation's queue holds the whole store before the release reaches its inputs.
  expect(released).toEqual({ outcome: "refused", reason: "storage-held" });
  expect(seen).toEqual([]);
});

it.each(["before", "after"] as const)(
  "learns the queued input only from durable batches when storage refuses %s it",
  async (point) => {
    const ready = Promise.withResolvers<void>();
    const seen: string[][] = [];
    const step: Script[number] = async (ctx) => {
      const users = sentUsers(ctx);
      seen.push(users);
      if (users.at(-1) === "A") await ready.promise;
      return "done";
    };
    await using world = await makeWorld([step, step], { followUpMode: "all" }, "receipts");
    const native = await world.openNative();
    const catalog = world.catalog(native.writer);
    define(catalog);
    await admit(world, catalog, "A");
    const { storage } = native;
    const commit = storage.commit.bind(storage);
    const received: number[] = [];
    storage.commit = async (batches, receive, context) => {
      const batch = batches[0]!;
      const queued = batch.find((w) => w.type === "submission" && w.value.status === "queued");
      if (
        queued?.type !== "submission" ||
        queued.value.type !== "input" ||
        queued.value.status !== "queued"
      )
        return commit(batches, receive, context);
      expect(batches).toHaveLength(1);
      const refused = await commit(
        point === "before"
          ? [[...batch, absent]]
          : [
              batch,
              [
                {
                  type: "submission",
                  value: { ...queued.value, status: "unanswered", reason: "cancelled" },
                },
                absent,
              ],
            ],
        (index, seq) => {
          received.push(index);
          receive(index, seq);
        },
        context,
      );
      expect(refused.refused).toBeInstanceOf(Error);
      expect(refused.stored).toBe(point === "before" ? 0 : 1);
      expect((await storage.submission(queued.value.id, context))?.status).toBe(
        point === "before" ? undefined : "queued",
      );
      if (point === "before") return commit(batches, receive, context);
      // The extra refused batch was ours. The Harness submitted only the durable prefix.
      return { stored: refused.stored };
    };
    try {
      await admit(world, catalog, "B");
    } finally {
      storage.commit = commit;
      ready.resolve();
    }
    expect(received).toEqual(point === "before" ? [] : [0]);
    expect(await attempt(() => native.harness.waitForIdle(world.context))).toBe("ok");
    expect(seen).toEqual([["A"], ["A", "B"]]);
  },
);

const ForgedProof = defineEntry<JsonObject>("t3.factory.proof");
it.each([
  { row: "keyless", reason: "input-keyless" },
  { row: "keyless-bind", reason: "input-keyless" },
  { row: "unclaimed", reason: "input-unclaimed" },
  { row: "unrecorded", reason: "input-unproven" },
  { row: "invalid-proof", reason: "input-unproven" },
  { row: "forged-digest", reason: "input-mismatch" },
  { row: "other-store", reason: "input-unproven" },
  { row: "collision", reason: "input-unproven" },
  { row: "duplicate", reason: "input-unproven" },
  { row: "changed-text", reason: "input-mismatch" },
  { row: "lone surrogate", reason: "input-unproven" },
  { row: "duplicate within one commit", reason: "input-unproven" },
] as const)(
  "refuses a placed input no exact admission of this store proves ($row)",
  async ({ row, reason }) => {
    const ready = Promise.withResolvers<void>();
    const seen: string[][] = [];
    const step: Script[number] = async (context) => {
      const users = sentUsers(context);
      seen.push(users);
      if (users.at(-1) === "A") await ready.promise;
      return `answer ${users.at(-1)}`;
    };
    await using world = await makeWorld(
      Array.from({ length: 6 }, () => step),
      { followUpMode: "one-at-a-time" },
      "receipts",
    );
    const { context } = world;
    const native = await world.openNative();
    const catalog = world.catalog(native.writer);
    define(catalog);
    const fresh = (harness = native.harness) =>
      harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: world.runtime.model } },
        context,
      );
    const writeProof = async (
      tx: Tx,
      conversationId: ConversationId,
      id: SubmissionId,
      requestId: string,
      content: string,
      proof: JsonObject,
    ) => {
      const ledger = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const entry = await tx.appendEntry(ForgedProof, ledger.id, {
        data: {
          version: 1,
          nativeConversationId: conversationId,
          nativeSubmissionId: id,
          requestKey: requestId,
          bodySha256: sha(content),
          proof,
        },
      });
      await tx.createSubmission({
        type: "write",
        status: "done",
        conversationId: ledger.id,
        requestId: `t3f:proof:${requestId}`,
        entry: entry.id,
      });
    };
    const raw = async (
      conversation: Awaited<ReturnType<typeof fresh>>,
      requestId: string | undefined,
      name: string,
      proof?: JsonObject,
    ) =>
      conversation.commit(async (tx) => {
        const content = `Synthetic text ${name}`;
        const id = await conversation.submit(tx, {
          type: "input",
          ...(requestId === undefined ? {} : { requestId }),
          content,
          whenBusy: "followUp",
          onAbort: "keep",
        });
        if (proof !== undefined)
          await writeProof(tx, conversation.id, id, requestId!, content, proof);
      }, context);
    const forged = async (requestKey: string, digest: string) => {
      const { receipt } = await claimed(world, "F");
      const proof = {
        scope: "t3-factory-delivery-v2",
        target: target("logical-f"),
        revisionId: "rev-a1",
        deliveryId: "delivery-f",
        receiptId: receipt.receiptId,
        requestKey,
        digest,
      };
      return attempt(async () => raw(await fresh(), requestKey, "F", proof));
    };
    const queued = async (acknowledgeB = true) => {
      const A = await admit(world, catalog, "A");
      const B = await admit(
        world,
        catalog,
        row === "lone surrogate" ? "B\ufffd" : "B",
        acknowledgeB,
      );
      const conversation = (await native.harness.conversation(
        A.delivery.nativeConversationId as ConversationId,
        context,
      ))!;
      return { B, conversation };
    };
    const finish = async () => {
      ready.resolve();
      return attempt(() => native.harness.waitForIdle(context));
    };
    const refused = await (async () => {
      switch (row) {
        case "keyless":
          return attempt(async () => raw(await fresh(), undefined, "K"));
        case "keyless-bind":
          return attempt(async () => raw(await fresh(), "t3f:bind:logical-k", "K"));
        case "unclaimed": {
          // T3 saved the receipt, but no owner ever claimed it: the catalog is handed a claim T3 never made.
          const accepted = await t3(
            world.intake,
            "call",
            "accept",
            instanceId,
            JSON.stringify([envelope("U")]),
          );
          const saved = (accepted as unknown as { receipt: FactorySavedInput }).receipt;
          return attempt(() => catalog.deliver(saved, gate()));
        }
        case "unrecorded":
          return attempt(() => catalog.deliver(receipt("X"), gate()));
        case "invalid-proof":
          // The key is not the one the proof's delivery derives.
          return forged("t3f:delivery-g", sha("x"));
        case "forged-digest":
          return forged("t3f:delivery-f", sha("forged"));
        case "other-store": {
          const { B } = await queued();
          // A store whose own owner recorded its comparison, so only the missing admission refuses.
          const ready = await world.otherControl(world.intake, "instance-2", "storage-2");
          const other = await world.openPair("second.sqlite", "storage-2", ready);
          const result = await attempt(async () =>
            raw(await fresh(other.harness), B.delivery.nativeRequestId, "B"),
          );
          // The store that admitted B still starts it.
          expect(await finish()).toBe("ok");
          return result;
        }
        case "collision": {
          const { B, conversation } = await queued();
          // Pi answers a repeated key in one conversation with its existing submission and writes nothing.
          await raw(conversation, B.delivery.nativeRequestId, "B");
          const items = await queueItems(native, conversation.id, context);
          expect(items.map((item) => item.id)).toEqual([B.delivery.nativeSubmissionId]);
          // Another conversation of the same store can reuse the key; it never borrows B's admission. The failed
          // Session answers that commit only after A's model call in flight returns.
          const other = await fresh();
          const refusing = attempt(() => raw(other, B.delivery.nativeRequestId, "B"));
          ready.resolve();
          return refusing;
        }
        case "duplicate": {
          // A complete copy of B's own admission in another conversation, while B is still only claimed at T3.
          const proofs: JsonObject[] = [];
          const commit = native.storage.commit;
          native.storage.commit = (batches, receive, context) => {
            for (const write of batches.flat())
              if (write.type === "entry" && write.value.kind === "t3.factory.proof")
                proofs.push((write.value.data as { proof: JsonObject }).proof);
            return commit(batches, receive, context);
          };
          const { B } = await queued(false);
          native.storage.commit = commit;
          expect(proofs).toHaveLength(2);
          const other = await fresh();
          const refusing = attempt(() => raw(other, B.delivery.nativeRequestId, "B", proofs[1]));
          ready.resolve();
          return refusing;
        }
        case "duplicate within one commit": {
          const { proof } = request("F");
          return attempt(() =>
            native.harness.commit(async (tx) => {
              for (let index = 0; index < 2; index++) {
                const conversation = await tx.createConversation({
                  ownership: { kind: "ownerless" },
                });
                const { id } = await tx.createSubmission({
                  type: "input",
                  status: "queued",
                  requestId: proof.requestKey,
                  conversationId: conversation.id,
                });
                await writeProof(
                  tx,
                  conversation.id,
                  id,
                  proof.requestKey,
                  "Synthetic text F",
                  proof,
                );
              }
            }, context),
          );
        }
        case "lone surrogate":
        case "changed-text": {
          const { conversation } = await queued();
          await conversation.commit(async (tx) => {
            const inbox = await tx.doc(InboxDoc, conversation.id);
            (inbox.items[0] as { content: string }).content =
              row === "lone surrogate" ? "Synthetic text B\ud800" : "Synthetic text forged";
          }, context);
          return finish();
        }
      }
    })();
    expect({ refused, started: seen.map((users) => users.join("+")) }).toEqual({
      refused: reason,
      started:
        {
          "other-store": ["A", "A+B"],
          collision: ["A"],
          duplicate: ["A"],
          "changed-text": ["A"],
          "lone surrogate": ["A"],
        }[row as string] ?? [],
    });
  },
);

it("proves each placed input with keyed reads inside the native commit's existing T3 lock", async () => {
  const ready = Promise.withResolvers<void>();
  const step: Script[number] = async (context) => {
    const last = sentUsers(context).at(-1);
    if (last === "A") await ready.promise;
    return `answer ${last}`;
  };
  await using world = await makeWorld(
    Array.from({ length: 4 }, () => step),
    { followUpMode: "one-at-a-time" },
    "receipts",
  );
  const native = await world.openNative();
  const catalog = world.catalog(native.writer);
  define(catalog);
  using exec = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "exec");
  using prepare = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare");
  await admit(world, catalog, "A");
  await admit(world, catalog, "B");
  await admit(world, catalog, "C");
  ready.resolve();
  await native.harness.waitForIdle(world.context);
  const log = [exec, prepare]
    .flatMap((spy, kind) =>
      spy.mock.calls.map((args, i) => ({
        db: spy.mock.contexts[i] as object,
        op: kind === 0 ? "exec" : "prepare",
        sql: String(args[0]).replace(/\s+/g, " ").trim(),
        at: spy.mock.invocationCallOrder[i]!,
      })),
    )
    .toSorted((a, b) => a.at - b.at);
  // The control handle is the only one here that reads T3's file.
  const controls = new Set(log.filter((e) => e.sql.includes("factory_intake_")).map((e) => e.db));
  expect(controls.size).toBe(1);
  const [control] = controls;
  const windows = log.flatMap((event, start) => {
    if (event.db !== control || event.sql !== "BEGIN IMMEDIATE") return [];
    const end = log.findIndex((e, i) => i > start && e.db === control && e.sql === "ROLLBACK");
    const inside = log.slice(start, end + 1);
    const own = inside.filter((e) => e.db === control).map((e) => e.sql);
    const commit = inside.findIndex((e) => e.db !== control && e.sql === "COMMIT");
    const lastOwn = inside.findLastIndex((e) => e.db === control && e.op === "prepare");
    return [{ own, commit, lastOwn }];
  });
  const proving = windows.filter(({ own }) =>
    own.includes("SELECT * FROM factory_intake_delivery WHERE receipt_id = ?"),
  );
  const plain = windows.filter((w) => !proving.includes(w) && w.commit >= 0);
  // Every T3 receipt read is under BEGIN IMMEDIATE and before the one native COMMIT it admits.
  const receiptReads = log.filter(
    (e) => e.db === control && /factory_intake_(receipt|delivery)\b/.test(e.sql),
  ).length;
  const extra = [...new Set(proving[1]!.own)].filter((sql) => !plain[0]!.own.includes(sql));
  const counted = (own: readonly string[]) =>
    own.filter((sql) => /factory_intake_(receipt|delivery)\b/.test(sql)).length;
  expect({
    // A's idle admission, then B's and C's placements: each read precedes the one COMMIT it admits. A claim costs
    // fourteen statements, its cancellation check included, and an acknowledgement fifteen on top of the placement
    // verdict's thirteen; settlement reads no recorded comparison, so its verdict takes twelve.
    proving: proving.map(({ commit, lastOwn, own }) => [commit > lastOwn, own.length - 13]),
    plain: [...new Set(plain.map(({ own }) => own.length))],
    readsOutside: receiptReads - proving.reduce((n, { own }) => n + counted(own), 0),
    extra,
  }).toEqual({
    proving: [
      [true, 14],
      [true, 15],
      [true, 15],
    ],
    plain: [13, 12],
    readsOutside: 0,
    extra: [
      "SELECT * FROM factory_intake_receipt WHERE receipt_id = ?",
      expect.stringMatching(
        /^SELECT last_sequence, .* FROM factory_intake_instance WHERE instance_id = \?1 AND /,
      ),
      "SELECT * FROM factory_intake_delivery WHERE receipt_id = ?",
      "SELECT * FROM factory_intake_cancellation WHERE receipt_id = ?",
      "SELECT ordinal, sequence FROM factory_intake_owner WHERE instance_id = ? AND sequence > ? ORDER BY sequence ASC LIMIT 1",
      "SELECT ordinal, sequence FROM factory_intake_owner WHERE instance_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT 1",
    ],
  });
});

/** Every interrupted run T3 stored, as its rows hold it. */
function storedRuns(world: World) {
  using db = new NodeSqlite.DatabaseSync(world.intake, { readOnly: true });
  return db
    .prepare(
      "SELECT storage_id, conversation_id, task_id, first_entry, core_json FROM factory_intake_run ORDER BY 1, 2, 3, 4",
    )
    .all();
}
/** Every saved T3 receipt, the keys an input is known by before and after any native work. */
function savedReceipts(world: World) {
  using db = new NodeSqlite.DatabaseSync(world.intake, { readOnly: true });
  return JSON.stringify(db.prepare("SELECT * FROM factory_intake_receipt ORDER BY 1").all());
}
/** One intake store method run in a separate T3 process on JSON arguments. */
const t3Call = (world: World, method: string, ...args: unknown[]) =>
  t3(world.intake, "call", method, instanceId, JSON.stringify(args)) as Promise<
    { outcome: string } & Record<string, unknown>
  >;

it("recovers a late Stop across takeover, readiness, run evidence, survey seeding and Resume on one intake, catalog and store", async () => {
  const cut = Promise.withResolvers<void>();
  const seen: string[][] = [];
  const step: Script[number] = async (context) => {
    const users = sentUsers(context);
    seen.push(users);
    if (users.at(-1) === "A") await cut.promise;
    return `answer ${users.at(-1)}`;
  };
  await using world = await makeWorld(
    Array.from({ length: 4 }, () => step),
    { followUpMode: "all" },
    "receipts",
  );
  const { context } = world;
  let native = await world.openNative();
  const first = world.catalog(native.writer);
  define(first);

  // 1. Saved and claimed in order: A runs, B queues acknowledged, C queues with its reply lost.
  const A = await admit(world, first, "A");
  const B = await admit(world, first, "B");
  const C = await admit(world, first, "C", false);
  const inputs = [A, B, C];
  const names = new Map(inputs.map(({ delivery }, i) => [delivery.nativeSubmissionId, "ABC"[i]]));
  const byReceipt = new Map(inputs.map(({ receipt }, i) => [receipt.receiptId, "ABC"[i]]));
  const states = () =>
    Object.fromEntries(
      t3Deliveries(world).map((row) => [byReceipt.get(String(row.receipt_id)), row.state]),
    );
  const conversationId = A.delivery.nativeConversationId;
  expect(
    (await queueItems(native, conversationId, context)).map((item) => names.get(item.id)),
  ).toEqual(["B", "C"]);

  // 2. T3 commits a Stop while A's model call is in flight: the commit ending A, which places B and C, refuses.
  expect(await t3(world.intake, "stop", "stop-1", instanceId)).toMatchObject({
    stop: { generation: 1 },
  });
  cut.resolve();
  expect(await attempt(() => native.harness.waitForIdle(context))).toBe("held");
  first.close();
  const saved = states();
  expect(saved).toEqual({ A: "acknowledged", B: "acknowledged", C: "claimed" });

  // Owner 2 takes over under the Stop, bound to its generation, and reopens paused with no comparison recorded.
  await world.adopt(2, { ready: false, generation: 1 });
  native = await world.openNative();
  const calls = world.runtime.calls();
  expect(await native.scheduling()).toBe("paused");
  const owner = ownerProof(world);
  const untouched = controlRows(world.intake);

  // 3. Unready: a claim, C's late reply and placement all refuse first, and write nothing.
  const lateReply = {
    operation: "deliver",
    receiptId: C.receipt.receiptId,
    result: { outcome: "accepted", delivery: C.delivery },
  };
  expect({
    claim: (await t3Call(world, "claim", C.receipt, owner, LIMITS)).outcome,
    settle: (await t3Call(world, "settle", C.receipt, owner, lateReply)).outcome,
    placement: native.control.check(),
    unchanged: controlRows(world.intake) === untouched,
  }).toEqual({ claim: "unready", settle: "unready", placement: "unready", unchanged: true });

  // 4. Passive recovery and custody: A is interrupted with B and C kept, and T3 records nothing.
  const recovered = await native.writer.recoverInterrupted();
  const [run] = recovered.interrupted;
  expect({
    runs: recovered.interrupted.map((r) =>
      [r.inputs, r.queued].map((ids) => ids.map((id) => names.get(id))),
    ),
    parked: recovered.parked,
    statuses: await statusesOf(native, inputs, context),
  }).toEqual({
    runs: [[["A"], ["B", "C"]]],
    parked: [],
    statuses: ["unanswered", "queued", "queued"],
  });
  const request = await custodyRequest(world, world.catalog(native.writer, 2));
  // Acknowledged and fresh receipts are only counted; every other custody is listed by receipt.
  const custodyOf = async () => {
    const result = await t3Call(world, "deliveryCustody", request);
    const counts = result.counts as Readonly<Record<string, number>>;
    const items = result.items as ReadonlyArray<{ receiptId: string; custody: string }>;
    return {
      outcome: result.outcome,
      acknowledged: counts.acknowledged,
      items: items.map((item) => [byReceipt.get(item.receiptId), item.custody]),
    };
  };
  const custody = await custodyOf();
  expect(custody).toEqual({
    outcome: "consistent",
    acknowledged: 2,
    items: [["C", "pending-acknowledgement"]],
  });
  expect(controlRows(world.intake)).toBe(untouched);

  // 5. The same comparison becomes owner 2's record for storage-1; placement now waits only for the Stop.
  expect((await t3Call(world, "recordDeliveryReadiness", request)).outcome).toBe("ready");
  expect(native.control.check()).toBe("held");
  const ready = controlRows(world.intake);

  // 6. The attributed run, checked as T3 evidence, resolves the Stop and is stored. A forged report rolls back whole.
  const report = JSON.parse(
    JSON.stringify(await native.writer.attributeRun({ storageId: "storage-1", run: run! })),
  );
  expect(
    await t3RunEvidence(world.intake, instanceId, "storage-1", { reporter: owner, report }),
  ).toMatchObject({
    outcome: "checked",
    control: { generation: 1, hold: 1, resolved: false },
    run: {
      conversationId,
      inputs: [A.delivery.nativeSubmissionId],
      queued: [B.delivery.nativeSubmissionId, C.delivery.nativeSubmissionId],
    },
  });
  const evidence = { kind: "absent", owner, stopId: "stop-1", generation: 1 };
  const reportOf = (runs: unknown[]) => [{ storageId: "storage-1", coverage: "complete", runs }];
  const forged = structuredClone(report);
  forged.interrupted[0].claim.digest = sha("forged");
  expect(
    await t3Call(world, "resolveStop", instanceId, evidence, reportOf([forged])),
  ).toMatchObject({
    outcome: "unproven",
    reason: "evidence",
  });
  expect({ rows: controlRows(world.intake) === ready, custody: await custodyOf() }).toEqual({
    rows: true,
    custody,
  });
  expect(
    await t3Call(world, "resolveStop", instanceId, evidence, reportOf([report])),
  ).toMatchObject({
    outcome: "resolved",
  });
  expect(storedRuns(world)).toEqual([
    {
      storage_id: "storage-1",
      conversation_id: conversationId,
      task_id: run!.taskId,
      first_entry: run!.first,
      core_json: expect.any(String),
    },
  ]);

  // 7. Neither an unissued copy nor a survey read through another store's Harness restores the queue.
  const { storage } = native;
  const seed = (from: object) => attempt(async () => seedPlacedInputs(storage, from));
  const other = await world.openPair("other.sqlite", "storage-2");
  const genuine = (await native.writer.survey({ storageId: "storage-1" })) as FactoryNativeSurvey;
  const foreign = await nativeReader({
    harness: other.harness,
    storage,
    context,
    scan: { pageSize: 1, maxPages: 256 },
    instanceId,
    storageId: "storage-1",
  }).survey({ storageId: "storage-1" }, surveyWindow(storage));
  const refusals = {
    copy: await seed(structuredClone(genuine)),
    plain: await seed({ ...genuine }),
    foreign: await seed(foreign),
    // 8. The genuine survey of this paired store seeds B and C once.
    genuine: await seed(genuine),
    again: await seed(genuine),
  };
  expect(refusals).toEqual({
    copy: "input-unproven",
    plain: "input-unproven",
    foreign: "input-unproven",
    genuine: "ok",
    again: "input-unproven",
  });

  // 9. Only an explicit Resume opens the Stop. The release starts B and C once and never A, each receipt proven
  // again under the placement lock, which T3 rolls back.
  expect(native.control.check()).toBe("held");
  expect((await t3(world.intake, "resume", "stop-1", instanceId)).outcome).toBe("released");
  expect(native.control.check()).toBeUndefined();
  const t3Rows = JSON.stringify(t3Deliveries(world));
  const commits = placements(storage);
  seen.length = 0;
  const released = await releaseQueued(
    { ...releaseWriter(native), generation: 1 },
    {
      ...permit(run!, "lease-2"),
      authority: { kind: "released", stopId: "stop-1", generation: 1 },
    },
    context,
  );
  await native.harness.waitForIdle(context);
  const afterRelease = world.runtime.calls();
  expect({
    released: released.outcome,
    started: seen.map((users) => users.join("+")),
    commits: commits.map(({ placed, refused }) => ({
      placed: placed.map((id) => names.get(id)),
      refused,
    })),
    t3Unchanged: JSON.stringify(t3Deliveries(world)) === t3Rows,
    statuses: await statusesOf(native, inputs, context),
    calls: afterRelease - calls,
  }).toEqual({
    released: "released",
    started: ["B+C"],
    commits: [{ placed: ["B", "C"], refused: undefined }],
    t3Unchanged: true,
    statuses: ["unanswered", "done", "done"],
    calls: 1,
  });

  // 10. Reopened: nothing live, nothing retried, and the stored run decodes canonically to T3's recorded identity.
  native = await world.openNative();
  const scheduling = await native.scheduling();
  const again = await native.writer.recoverInterrupted();
  const record = (await t3Call(world, "interruptedRuns", instanceId)) as unknown as {
    outcome: string;
    stores: string[];
    identities: { runs: Array<{ key: Parameters<typeof keyOf>[0]; core: unknown }> };
  };
  const [row] = storedRuns(world);
  const core = decodeCore(String(row!.core_json));
  expect({
    scheduling,
    interrupted: again.interrupted.length,
    parked: again.parked,
    statuses: await statusesOf(native, inputs, context),
    calls: world.runtime.calls() - afterRelease,
    record: { outcome: record.outcome, stores: record.stores, runs: record.identities.runs.length },
    key: keyOf(record.identities.runs[0]!.key),
    canonical: core !== null && encodeCore(core) === row!.core_json,
    parity: JSON.stringify(record.identities.runs[0]!.core) === JSON.stringify(core),
    decided: core?.interrupted.map((input) =>
      input.kind === "receipt" ? byReceipt.get(input.receiptId) : input.kind,
    ),
    states: states(),
  }).toEqual({
    scheduling: "paused",
    interrupted: 0,
    parked: [],
    statuses: ["unanswered", "done", "done"],
    calls: 0,
    record: { outcome: "recorded", stores: ["storage-1"], runs: 1 },
    key: keyOf({ storageId: "storage-1", conversationId, taskId: run!.taskId, first: run!.first }),
    canonical: true,
    parity: true,
    decided: ["A"],
    states: saved,
  });
});

it.each(["answered", "interrupted"] as const)(
  "tells a late Stop after a committed answer from one that cuts its input, keeping keys and answers with no retry (%s)",
  async (variant) => {
    const cut = Promise.withResolvers<void>();
    const step: Script[number] = async (context) => {
      const last = sentUsers(context).at(-1);
      if (last === "X" && variant === "interrupted") await cut.promise;
      return `answer ${last}`;
    };
    await using world = await makeWorld(
      Array.from({ length: 3 }, () => step),
      { followUpMode: "all" },
      "receipts",
    );
    const { context } = world;
    let native = await world.openNative();
    let stopBeforeNative = false;
    const catalog = world.catalog({
      ...native.writer,
      async deliver(request, check) {
        // T3 commits the Stop after the catalog's checks, before this input's native commit.
        if (stopBeforeNative)
          expect(await t3(world.intake, "stop", "stop-late", instanceId)).toMatchObject({
            stop: { generation: 1 },
          });
        return native.writer.deliver(request, check);
      },
    });
    define(catalog);
    const X = await admit(world, catalog, "X");
    const conversationId = X.delivery.nativeConversationId;
    // Only X and Y ever enter this conversation; a failed Session closes its storage, so read before the Stop.
    const nativeInputs = async () =>
      (await native.keyed(conversationId, "t3f:")).map((row) => [
        row.requestId === X.delivery.nativeRequestId ? "X" : "Y",
        row.status,
      ]);
    let delivered: string;
    let Y: FactorySavedInput;
    let before: { receipts: string; native: unknown[] };
    if (variant === "answered") {
      // X's answer commits first; Y, already claimed at T3, meets the Stop at its own native commit.
      await native.harness.waitForIdle(context);
      const claim = await claimed(world, "Y");
      Y = claim.receipt;
      before = { receipts: savedReceipts(world), native: await nativeInputs() };
      stopBeforeNative = true;
      delivered = await attempt(() => catalog.deliver(Y, gate({ claim: claim.claim })));
    } else {
      // Y queues behind X; the Stop lands while X's model call is in flight.
      Y = (await admit(world, catalog, "Y")).receipt;
      before = { receipts: savedReceipts(world), native: await nativeInputs() };
      expect(await t3(world.intake, "stop", "stop-late", instanceId)).toMatchObject({
        stop: { generation: 1 },
      });
      cut.resolve();
      delivered = "ok";
      expect(await attempt(() => native.harness.waitForIdle(context))).toBe("held");
    }
    const byReceipt = new Map([
      [X.receipt.receiptId, "X"],
      [Y.receiptId, "Y"],
    ]);
    catalog.close();

    await world.adopt(2, { ready: false, generation: 1 });
    native = await world.openNative();
    const calls = world.runtime.calls();
    const reopened = { scheduling: await native.scheduling(), native: await nativeInputs() };
    const recovered = await native.writer.recoverInterrupted();
    const names = new Map(
      (await native.keyed(conversationId, "t3f:")).map(
        (row) => [row.id, row.requestId === X.delivery.nativeRequestId ? "X" : "Y"] as const,
      ),
    );
    expect({
      delivered,
      before: before.native,
      reopened,
      recovered: await nativeInputs(),
      runs: recovered.interrupted.map((r) =>
        [r.inputs, r.queued].map((ids) => ids.map((id) => names.get(id))),
      ),
      parked: recovered.parked,
      t3: Object.fromEntries(
        t3Deliveries(world).map((row) => [byReceipt.get(String(row.receipt_id)), row.state]),
      ),
      receiptsKept: savedReceipts(world) === before.receipts,
      calls: world.runtime.calls() - calls,
    }).toEqual(
      variant === "answered"
        ? {
            delivered: "held",
            before: [["X", "done"]],
            reopened: { scheduling: "paused", native: [["X", "done"]] },
            recovered: [["X", "done"]],
            runs: [],
            parked: [],
            t3: { X: "acknowledged", Y: "claimed" },
            receiptsKept: true,
            calls: 0,
          }
        : {
            delivered: "ok",
            before: [
              ["X", "placed"],
              ["Y", "queued"],
            ],
            reopened: {
              scheduling: "paused",
              native: [
                ["X", "placed"],
                ["Y", "queued"],
              ],
            },
            recovered: [
              ["X", "unanswered"],
              ["Y", "queued"],
            ],
            runs: [[["X"], ["Y"]]],
            parked: [],
            t3: { X: "acknowledged", Y: "acknowledged" },
            receiptsKept: true,
            calls: 0,
          },
    );
  },
);
