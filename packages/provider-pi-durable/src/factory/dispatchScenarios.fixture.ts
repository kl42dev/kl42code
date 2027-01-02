// @effect-diagnostics nodeBuiltinImport:off -- drives the Factory dispatch gate over real F1, SQLite and Harness files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import {
  Harness,
  defineTool,
  type GenerationHooks,
  type HarnessOptions,
  type TaskId,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { importFromPin } from "../host/pinnedPackage.ts";
import { offlineRuntime } from "../testkit/nativeFixture.ts";
import {
  gatedModels,
  gatedTool,
  isDispatchRefusal,
  openDispatchGate,
  syntheticModelGrants,
  type ConsumptionStore,
  type DispatchAttempt,
  type DispatchEligibilityVerdict,
  type DispatchGate,
  type DispatchGateOptions,
  type DispatchGrant,
  type FactoryToolApi,
  type PausedTask,
  type ProvenReservation,
} from "./FactoryDispatch.ts";
import { fileIdentity, reservationReader, sealOf } from "./FactoryControlProof.ts";
import type { PhaseEntry } from "./FactoryPhaseIdentity.ts";
import { isPlacementRefusal, openPlacementControl } from "./PlacementFence.ts";
import {
  FIXTURE_STORAGE,
  INSTANCE,
  INTAKE_STORE,
  SERVER_DIR,
  bindingOf,
  controlLock,
  controlRows,
  t3,
  t3Sync,
} from "./placementScenarios.fixture.ts";

type Models = Exclude<HarnessOptions["models"], () => unknown>;
type StreamArgs = Parameters<Models["streamSimple"]>;
type Files = { readonly dir: string; readonly intake: string; readonly session: string };
const SELF = NodeURL.fileURLToPath(import.meta.url);
const OWNER = { workerId: "worker-1", epoch: "epoch-1", storeId: "store-1" };

/** The daemon's own consumption store as a disposable SQLite file. F4a owns the eventual catalog schema. */
function consumptionStore(path: string) {
  const db = new NodeSqlite.DatabaseSync(path, { timeout: 0 });
  const staged: string[] = [];
  const faults: { commit?: Error } = {};
  db.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS consumed (attempt_id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT",
  );
  const find = (attemptId: string) => {
    const row = db.prepare("SELECT record FROM consumed WHERE attempt_id = ?").get(attemptId);
    return row === undefined ? undefined : JSON.parse(String(row.record));
  };
  const store: ConsumptionStore = {
    stage(record) {
      db.exec("BEGIN IMMEDIATE");
      if (find(record.attemptId) !== undefined) {
        db.exec("ROLLBACK");
        return "consumed";
      }
      db.prepare("INSERT INTO consumed VALUES (?, ?)").run(
        record.attemptId,
        JSON.stringify(record),
      );
      staged.push(record.attemptId);
      return "staged";
    },
    commit: () => {
      const fault = faults.commit;
      delete faults.commit;
      if (fault === undefined) return db.exec("COMMIT");
      // As SQLite does after an I/O error at COMMIT: the transaction is already gone.
      db.exec("ROLLBACK");
      throw fault;
    },
    rollback: () => db.exec("ROLLBACK"),
    find,
  };
  return {
    path,
    store,
    staged,
    faults,
    ids: () =>
      db
        .prepare("SELECT attempt_id FROM consumed ORDER BY rowid")
        .all()
        .map((row) => row.attempt_id),
    close: () => db.close(),
  };
}

const dispatchFile = (dir: string, instanceId: string, storeId: string) =>
  NodePath.join(dir, `${instanceId}.${storeId}.dispatch.sqlite`);

const attempt = (attemptId: string, kind: DispatchAttempt["kind"] = "model"): DispatchAttempt => ({
  attemptId,
  receiptId: "receipt-1",
  kind,
  target: `c1/${attemptId}`,
});
const grantOf = (of: DispatchAttempt, change: Partial<DispatchGrant> = {}): DispatchGrant => ({
  ...of,
  ...OWNER,
  instanceId: INSTANCE,
  generation: 0,
  expiresAt: 1_000,
  revoked: false,
  ...change,
});

function openGate(
  files: Pick<Files, "dir" | "intake">,
  options: {
    instanceId?: string | undefined;
    storeId?: string;
    /** The native storage the control is bound to; `establish` records its owner's comparison of the default. */
    storageId?: string;
    generation?: number;
    lease?: () => "held" | "lost";
    now?: () => number;
    worker?: DispatchGateOptions["worker"];
    grant?: DispatchGateOptions["grant"];
    /** Deliberately untyped, so a test can pass what no typed caller could. */
    eligibility?: unknown;
    wrap?: (store: ConsumptionStore) => ConsumptionStore;
  } = {},
) {
  const instanceId = options.instanceId ?? INSTANCE;
  const binding = bindingOf(
    files.intake,
    instanceId,
    options.generation ?? 0,
    { check: options.lease ?? (() => "held") },
    options.storageId,
  );
  // The owner T3 actually adopted, never an epoch claimed beside it.
  const owner = {
    ...OWNER,
    epoch: binding.ownerEpoch,
    storeId: options.storeId ?? OWNER.storeId,
  };
  const grants = new Map<string, DispatchGrant>();
  const control = openPlacementControl(binding);
  const consumed = consumptionStore(dispatchFile(files.dir, instanceId, owner.storeId));
  const gate = openDispatchGate({
    control,
    store: options.wrap?.(consumed.store) ?? consumed.store,
    owner,
    grant: options.grant ?? ((attemptId) => grants.get(attemptId)),
    now: options.now ?? (() => 0),
    worker: options.worker ?? syntheticModelGrants,
    ...(options.eligibility === undefined
      ? {}
      : { eligibility: options.eligibility as NonNullable<DispatchGateOptions["eligibility"]> }),
  });
  return {
    gate,
    control,
    grants,
    consumed,
    owner,
    ordinal: binding.ownerOrdinal,
    allow: (sent: DispatchAttempt, change: Partial<DispatchGrant> = {}) =>
      grants.set(sent.attemptId, grantOf(sent, { ...owner, instanceId, ...change })),
    [Symbol.dispose]: () => {
      consumed.close();
      control.close();
    },
  };
}

type Entry = "stream" | "complete" | "tool";
const dispatchVia = <A>(
  gate: DispatchGate,
  entry: Entry,
  sent: DispatchAttempt,
  handoff: () => A,
) => gate.dispatch(entry, sent, handoff);

const reasonOf = (error: unknown): string =>
  isDispatchRefusal(error) || isPlacementRefusal(error)
    ? error.message
      ? isDispatchRefusal(error) && error.proof !== undefined
        ? `${error.reason}: ${error.proof}`
        : error.reason
      : "missing-detail"
    : error instanceof AggregateError
      ? error.errors.map(reasonOf).join(" + ")
      : `error: ${(error as Error).message}`;
const outcome = (run: () => unknown) => {
  try {
    run();
    return "started";
  } catch (error) {
    return reasonOf(error);
  }
};

/** Runs `action` around the next `sql` this process executes on `path`, once. */
function onExec(path: string, sql: string, when: "before" | "after", action: () => void) {
  const prototype = NodeSqlite.DatabaseSync.prototype;
  const exec = prototype.exec;
  const restore = () => {
    prototype.exec = exec;
  };
  prototype.exec = function (this: NodeSqlite.DatabaseSync, statement: string) {
    if (statement !== sql || this.location() !== path) return exec.call(this, statement);
    restore();
    if (when === "before") action();
    exec.call(this, statement);
    if (when === "after") action();
  };
  return { [Symbol.dispose]: restore };
}

function generationOf(intake: string, instanceId: string) {
  const db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
  try {
    return db
      .prepare("SELECT last_generation FROM factory_intake_instance WHERE instance_id = ?")
      .get(instanceId)?.last_generation;
  } finally {
    db.close();
  }
}

/** Counts T3 control rows changed by anyone but the T3 process between its own operations. */
function t3Writes(intake: string) {
  let snapshot = controlRows(intake);
  let foreign = 0;
  const settle = () => {
    if (controlRows(intake) !== snapshot) foreign++;
  };
  return {
    stop(key: string, instanceId = INSTANCE) {
      settle();
      const result = t3Sync(intake, "stop", key, instanceId);
      snapshot = controlRows(intake);
      return result.stop?.generation;
    },
    /** A separate T3 process takes the instance over as owner `epoch`. */
    adopt(epoch: string, instanceId = INSTANCE) {
      settle();
      const { outcome } = t3Sync(intake, "adopt", epoch, instanceId);
      snapshot = controlRows(intake);
      return outcome;
    },
    /** The current owner records its comparison for native storage `storageId`. */
    ready(storageId: string, instanceId = INSTANCE) {
      settle();
      const { outcome } = t3Sync(intake, "ready", storageId, instanceId);
      snapshot = controlRows(intake);
      return outcome;
    },
    /** T3 settles and a person releases Stop `key`, with no native work to report. */
    release(key: string) {
      settle();
      const outcomes = (["resolve", "resume"] as const).map(
        (op) => t3Sync(intake, op, key).outcome,
      );
      snapshot = controlRows(intake);
      return outcomes;
    },
    /** `stop` without blocking this process, for a Stop that must commit while this process awaits other work. */
    async stopAwaited(key: string) {
      settle();
      const result = await t3(intake, "stop", key);
      snapshot = controlRows(intake);
      return result.stop?.generation;
    },
    foreign: () => (settle(), foreign),
  };
}

/** Every authority check, each by one attempt with its own grant; the handoff runs once while T3's lock is held. */
export function authorityMatrix(files: Files) {
  t3Sync(files.intake, "establish", "established");
  t3Sync(files.intake, "establish", "takeover", "takeover");
  const writes = t3Writes(files.intake);
  let lease: "held" | "lost" = "held";
  let clock = 500;
  const reads = new Map<string, number>();
  using opened = openGate(files, { lease: () => lease, now: () => clock });
  const grant = opened.grants.get.bind(opened.grants);
  // A grant revoked between the check before staging and the one under the lock.
  opened.grants.get = (id) => {
    reads.set(id, (reads.get(id) ?? 0) + 1);
    const found = grant(id);
    return id === "revoked-late" && found !== undefined && reads.get(id)! > 1
      ? { ...found, revoked: true }
      : found;
  };
  const starts: Array<{ attempt: string; lock: string }> = [];
  const inner: Record<string, string> = {};
  const send = (id: string, change: Partial<DispatchGrant> | null = {}, handoff?: () => void) => {
    const sent = attempt(id);
    if (change !== null) opened.grants.set(id, grantOf(sent, change));
    return outcome(() =>
      dispatchVia(opened.gate, "stream", sent, () => {
        starts.push({ attempt: id, lock: controlLock(files.intake) });
        handoff?.();
      }),
    );
  };
  const shifting = (first: string, later: string) => {
    let epochReads = 0;
    const owner = {
      ...OWNER,
      get epoch() {
        return epochReads++ === 0 ? first : later;
      },
    };
    const id = `shifting-${first}`;
    opened.grants.set(id, grantOf(attempt(id), { epoch: "epoch-0" }));
    const result = outcome(() =>
      openDispatchGate({
        control: opened.control,
        store: opened.consumed.store,
        owner,
        worker: syntheticModelGrants,
        grant: (attemptId) => opened.grants.get(attemptId),
        now: () => clock,
      }).dispatch("stream", attempt(id), () =>
        starts.push({ attempt: id, lock: controlLock(files.intake) }),
      ),
    );
    return [result, reads.get(id) ?? 0];
  };
  const nested = (id: string) => {
    opened.grants.set(id, grantOf(attempt(id)));
    inner[id] = outcome(() => dispatchVia(opened.gate, "stream", attempt(id), () => {}));
  };
  const result = {
    open: send("open"),
    repeated: send("open"),
    missing: send("missing", null),
    revoked: send("revoked", { revoked: true }),
    expired: send("expired", { expiresAt: 500 }),
    otherReceipt: send("other-receipt", { receiptId: "receipt-2" }),
    otherKind: send("other-kind", { kind: "tool" }),
    invalidKind: send("bad-kind", { kind: "unknown" as DispatchGrant["kind"] }),
    otherTarget: send("other-target", { target: "c1/open" }),
    otherWorker: send("other-worker", { workerId: "worker-2" }),
    staleEpoch: send("stale-epoch", { epoch: "epoch-0" }),
    otherStore: send("other-store", { storeId: "store-0" }),
    otherInstance: [
      Reflect.set(opened.control, "instanceId", "factory-instance-2"),
      send("other-instance", { instanceId: "factory-instance-2" }),
    ],
    laterGeneration: send("later-generation", { generation: 1 }),
    unboundedExpiry: send("unbounded-expiry", { expiresAt: Number.POSITIVE_INFINITY }),
    fractionalGeneration: send("fractional-generation", { generation: 0.5 }),
    emptyAttempt: send("", {}),
    brokenClock: ((clock = Number.NaN), send("broken-clock")),
    revokedLate: ((clock = 500), send("revoked-late")),
    leaseLost: ((lease = "lost"), send("lease-lost")),
    grantedLater: ((lease = "held"), send("missing")),
    handoffThrows: send("throws", {}, () => {
      throw new Error("transport refused");
    }),
    throwsRepeated: send("throws"),
    reentrantHandoff: send("reentrant-handoff", {}, () => nested("inner-handoff")),
    reentrantGrant: (() => {
      const id = "reentrant-grant";
      const outer = attempt(id);
      opened.grants.set(id, grantOf(outer));
      const read = opened.grants.get;
      opened.grants.get = (key) => (
        key === id && inner["inner-grant"] === undefined && nested("inner-grant"),
        read(key)
      );
      const settled = outcome(() =>
        dispatchVia(opened.gate, "stream", outer, () =>
          starts.push({ attempt: id, lock: controlLock(files.intake) }),
        ),
      );
      opened.grants.get = read;
      return settled;
    })(),
    commitFails: ((opened.consumed.faults.commit = new Error("disk full")), send("commit-fails")),
    invalidOwner: [
      { ...OWNER, epoch: "" },
      { ...OWNER, epoch: " " },
      { ...OWNER, workerId: " " },
      { ...OWNER, storeId: " " },
      null,
      undefined,
    ].map((owner) =>
      outcome(() =>
        openDispatchGate({
          control: opened.control,
          store: opened.consumed.store,
          owner: owner as typeof OWNER,
          worker: syntheticModelGrants,
          grant: () => undefined,
          now: () => 0,
        }),
      ),
    ),
    invalidWorker: [{}, { worker: undefined }, { worker: null }, { worker: "other" }].map(
      (evidence) =>
        outcome(() =>
          openDispatchGate({
            control: opened.control,
            store: opened.consumed.store,
            owner: OWNER,
            grant: () => undefined,
            now: () => 0,
            ...evidence,
          } as DispatchGateOptions),
        ),
    ),
    // Owner facts are read once: whichever read says epoch-0, its grant neither passes the binding nor starts.
    shiftingOwner: [shifting("epoch-0", OWNER.epoch), shifting(OWNER.epoch, "epoch-0")],
    // After Stop, resolution and Resume, only a control bound at the released generation dispatches.
    afterResume: [writes.stop("stop-1"), ...writes.release("stop-1"), send("after-resume")],
    rebound: (() => {
      using rebound = openGate(files, { storeId: "store-2", generation: 1 });
      const sent = attempt("rebound");
      rebound.allow(sent, { generation: 1 });
      return [
        outcome(() =>
          dispatchVia(rebound.gate, "stream", sent, () =>
            starts.push({ attempt: "rebound", lock: controlLock(files.intake) }),
          ),
        ),
        rebound.consumed.ids(),
      ];
    })(),
    takeover: takeover(files, writes),
  };
  return {
    ...result,
    inner,
    starts,
    staged: opened.consumed.staged,
    consumed: opened.consumed.ids(),
    outcomes: ["open", "missing", "revoked", "throws", "lease-lost"].map((id) =>
      opened.gate.outcome(id),
    ),
    lockAfter: controlLock(files.intake),
    t3WritesByGate: writes.foreign(),
  };
}

/**
 * A separate T3 process adopts epoch-2 after a control was bound to epoch-1. Each entry pairs a control bound before or
 * after with a dispatch owner and grant of either epoch: [result, grant reads, staged, consumed, starts, lock].
 */
function takeover(files: Files, writes: ReturnType<typeof t3Writes>) {
  const before = bindingOf(files.intake, "takeover");
  // A handle bound before the takeover is opened before it, as a running writer's was; a later open would refuse.
  const early = new Map(
    ["stream", "complete", "tool"].flatMap((entry) =>
      ["oldHandle", "nextAuthorization"].map((name) => [
        `${entry}-${name}`,
        openPlacementControl(before),
      ]),
    ),
  );
  writes.adopt("epoch-2", "takeover");
  writes.ready(FIXTURE_STORAGE, "takeover");
  const after = bindingOf(files.intake, "takeover");
  const pairs = {
    oldHandle: [before, before],
    oldAuthorization: [after, before],
    nextAuthorization: [before, after],
    current: [after, after],
  } as const;
  const results: Record<string, unknown> = {};
  for (const entry of ["stream", "complete", "tool"] as const) {
    for (const [name, [bound, by]] of Object.entries(pairs)) {
      const id = `${entry}-${name}`;
      const sent = attempt(id, entry === "tool" ? "tool" : "model");
      const owner = { ...OWNER, epoch: by.ownerEpoch, storeId: id };
      const granted = grantOf(sent, { ...owner, instanceId: "takeover" });
      const control = early.get(id) ?? openPlacementControl(bound);
      const consumed = consumptionStore(dispatchFile(files.dir, "takeover", id));
      let reads = 0;
      let starts = 0;
      let lock: string[] = [];
      try {
        const result = outcome(() =>
          openDispatchGate({
            control,
            store: consumed.store,
            owner,
            worker: entry === "tool" ? () => undefined : syntheticModelGrants,
            grant: (attemptId) => (reads++, attemptId === id ? granted : undefined),
            now: () => 0,
          }).dispatch(entry, sent, () => {
            starts++;
            lock = [controlLock(files.intake)];
          }),
        );
        results[id] = [
          result,
          reads,
          consumed.staged.length,
          consumed.ids().length,
          starts,
          ...lock,
        ];
      } finally {
        consumed.close();
        control.close();
      }
    }
  }
  return results;
}

type Opened = ReturnType<typeof openGate>;
type Runtime = Awaited<ReturnType<typeof offlineRuntime>>;
type InLock = { readonly providerCalls: number };
type Transport = Parameters<typeof gatedModels>[0]["transport"];
type Facade = ReturnType<typeof phased>;
/** One native slot as T3 assigns it: entry, conversation, task and attempt; the store comes from the facade. */
type Slot = readonly [entry: PhaseEntry, conversationId: number, taskId: number, attempt: number];
type Assignment = {
  id?: string;
  kind?: DispatchAttempt["kind"];
  target?: Slot | string;
  grant?: Partial<DispatchGrant> | null | undefined;
};
const MESSAGES: StreamArgs[1] = { messages: [] };
type Options = NonNullable<StreamArgs[2]>;

/** T3's own encoding of the slot it assigned; the facade must reach the same target from the live phase. */
const targetOf = (storeId: string, storageId: string, slot: Slot) =>
  JSON.stringify([storeId, storageId, ...slot]);

/**
 * The facade of one store's Harness with T3's assignments fixed by exact slot. `assign` grants the attempt unless `grant`
 * is null; its `target` may name another slot of this store or any other target.
 */
function phased(opened: Opened, runtime: Runtime, storageId: string, transport: Transport) {
  const { storeId } = opened.owner;
  const table = new Map<string, DispatchAttempt>();
  const seen: Slot[] = [];
  const assign = (slot: Slot, change: Assignment = {}) => {
    const target = change.target ?? slot;
    const sent: DispatchAttempt = {
      attemptId: change.id ?? `${storageId}:${slot.join("/")}`,
      receiptId: "receipt-1",
      kind: change.kind ?? "model",
      target: typeof target === "string" ? target : targetOf(storeId, storageId, target),
    };
    table.set(targetOf(storeId, storageId, slot), sent);
    if (change.grant !== null) opened.allow(sent, change.grant);
    return sent;
  };
  const parts = gatedModels({
    gate: opened.gate,
    storageId,
    context: runtime.context,
    getModel: (provider, id) => runtime.options.models.getModel(provider, id),
    transport,
    assigned: (slot) => {
      if (storeId === "store-rewriteSlot") Reflect.set(slot, "entry", "streamSimple");
      const key: Slot = [slot.entry, slot.conversationId, slot.taskId, slot.attempt];
      seen.push(key);
      return table.get(targetOf(slot.storeId, slot.storageId, key));
    },
  });
  return { ...parts, storeId, assign, table, seen, parts };
}

const phaseOf = ([entry, , taskId, attempt]: Slot) => ({
  name: "pi.durable.phase",
  attributes: {
    "task.name": entry === "streamSimple" ? "pi.generation" : "pi.compaction",
    phase: entry === "streamSimple" ? "request" : "summarize",
    kind: "run",
    "task.id": taskId,
    attempt,
    resumed: false,
  } as never,
});
/** What the pinned generation does before its request: the facade's own hook binds the conversation to the span. */
const bindRequest = (
  facade: Pick<Facade, "extension">,
  span: object,
  [, conversationId, taskId]: Slot,
) => {
  const { beforeRequest } = facade.extension.hooks![0]!.handlers as Pick<
    GenerationHooks,
    "beforeRequest"
  >;
  void beforeRequest!(
    undefined as never,
    { taskId, conversationId } as never,
    { telemetry: span } as never,
  );
};

/** Runs `call` synchronously inside a root phase span of the facade's own recorder, which ends once `call` settles. */
function inPhase<T>(
  facade: Pick<Facade, "telemetry" | "extension">,
  slot: Slot,
  call: (options: Options) => T,
  bound = true,
): T {
  let out: (() => T) | undefined;
  void facade.telemetry.startSpan(phaseOf(slot), async (span) => {
    if (bound && slot[0] === "streamSimple") bindRequest(facade, span, slot);
    try {
      const value = call({ telemetry: span });
      out = () => value;
      await value;
    } catch (error) {
      out ??= () => {
        throw error;
      };
    }
  });
  return out!();
}

/**
 * The offline faux provider itself as the transport, recording inside T3's lock how many provider calls the handoff
 * started. Only for offline fixtures: no real provider is proven to start its request before `streamSimple` returns.
 */
async function fauxTransport(
  runtime: Runtime,
  onStart: (seen: InLock) => void,
): Promise<Transport> {
  // The faux provider itself, never pi-ai's `Models.streamSimple`, which starts it only after returning.
  const provider = runtime.options.models.getProvider(runtime.model.provider)!;
  const { normalizeContext } = (await importFromPin(
    "@earendil-works/pi-ai",
    "dist/utils/transcript.js",
  )) as {
    normalizeContext: (context: StreamArgs[1]) => Parameters<typeof provider.streamSimple>[1];
  };
  return (model, context, options) => {
    const before = runtime.calls();
    const stream = provider.streamSimple(model, normalizeContext(context), options);
    onStart({ providerCalls: runtime.calls() - before });
    return stream;
  };
}

const GEN: Slot = ["streamSimple", 1, 9, 1];
const SUM: Slot = ["completeSimple", 1, 12, 1];
const OTHER: Slot = ["streamSimple", 1, 10, 1];
const RETRY: Slot = ["streamSimple", 1, 9, 2];
type CallOptions = { entry?: PhaseEntry; bound?: boolean; aborted?: boolean };
type Case = Facade & {
  readonly call: (slot: Slot, options?: CallOptions) => unknown;
  readonly via: (slot: Slot, change?: Assignment, options?: CallOptions) => unknown;
  readonly tool: (kind: DispatchAttempt["kind"], generation?: number) => Promise<unknown>;
  /** Another recorder of the same gate, never attached: its spans are foreign to this facade. */
  readonly other: Facade;
  onRead?: () => void;
};

/**
 * Each entry point through its own adapter: the six coordinator controls (the other kind, or a grant for generation 7
 * while the control is bound at 0) and their three valid counterparts, then every phase and assignment fact a model call
 * must match before staging. Staging, consumption and offline provider starts are counted per case.
 */
export async function entryPoints(files: Files) {
  t3Sync(files.intake, "establish", "established");
  t3Sync(files.intake, "establish", "late", "late");
  const writes = t3Writes(files.intake);
  const runtime = await offlineRuntime(Array.from({ length: 16 }, () => "ok"));
  const model = runtime.options.models.getModel(runtime.model.provider, runtime.model.modelId)!;
  let lock: string | undefined;
  const transport = await fauxTransport(runtime, () => (lock = controlLock(files.intake)));
  const send = (facade: Facade, entry: PhaseEntry, options: Options) =>
    entry === "streamSimple"
      ? facade.models.streamSimple(model, MESSAGES, options)
      : facade.models.completeSimple(model, MESSAGES, options);
  const cases: Array<[string, (c: Case) => unknown, string?]> = [
    ["streamAsTool", (c) => c.via(GEN, { kind: "tool" })],
    ["completeAsTool", (c) => c.via(SUM, { kind: "tool" })],
    ["toolAsModel", (c) => c.tool("model")],
    ["streamLater", (c) => c.via(GEN, { grant: { generation: 7 } })],
    ["completeLater", (c) => c.via(SUM, { grant: { generation: 7 } })],
    ["toolLater", (c) => c.tool("tool", 7)],
    ["stream", (c) => c.via(GEN)],
    ["complete", (c) => c.via(SUM)],
    ["tool", (c) => c.tool("tool")],
    ["absent", (c) => (c.assign(GEN), send(c, "streamSimple", {}))],
    ["foreign", (c) => (c.assign(GEN), inPhase(c.other, GEN, (o) => send(c, "streamSimple", o)))],
    [
      "unbound",
      (c) => (
        c.other.assign(SUM),
        inPhase(c.other, SUM, (o) => send(c.other, "completeSimple", o))
      ),
    ],
    ["unhooked", (c) => c.via(GEN, {}, { bound: false })],
    [
      "reused",
      (c) => (
        c.assign(GEN),
        inPhase(c, GEN, (o) => [send(c, "streamSimple", o), send(c, "streamSimple", o)])
      ),
    ],
    [
      "ended",
      async (c) => {
        c.assign(GEN);
        let options: Options = {};
        await c.telemetry.startSpan(phaseOf(GEN), async (span) => {
          bindRequest(c, span, GEN);
          options = { telemetry: span };
        });
        return send(c, "streamSimple", options);
      },
    ],
    ["summaryAsStream", (c) => c.via(SUM, {}, { entry: "streamSimple" })],
    ["streamAsSummary", (c) => c.via(GEN, {}, { entry: "completeSimple" })],
    ["abortedSummary", (c) => c.via(SUM, {}, { aborted: true })],
    ["unassigned", (c) => c.call(GEN)],
    [
      "malformed",
      (c) => {
        c.table.set(targetOf(c.storeId, "storage-1", GEN), null as never);
        return c.call(GEN);
      },
    ],
    [
      "rewriteSlot",
      (c) => {
        const wrong = c.assign(["streamSimple", 1, 12, 1]);
        c.table.set(targetOf(c.storeId, "storage-1", SUM), wrong);
        return c.call(SUM);
      },
    ],
    ["otherTask", (c) => c.via(GEN, { target: OTHER })],
    ["otherAttempt", (c) => c.via(RETRY, { target: GEN })],
    ["otherConversation", (c) => c.via(GEN, { target: ["streamSimple", 2, 9, 1] })],
    ["otherEntry", (c) => c.via(SUM, { target: ["streamSimple", 1, 12, 1] })],
    ["otherStore", (c) => c.via(GEN, { target: targetOf("store-0", "storage-1", GEN) })],
    ["otherStorage", (c) => c.via(GEN, { target: targetOf(c.storeId, "storage-0", GEN) })],
    ["otherReceipt", (c) => c.via(GEN, { grant: { receiptId: "receipt-2" } })],
    ["noGrant", (c) => c.via(GEN, { grant: null })],
    // Two slots assigned one attempt: its grant names only the first.
    [
      "sharedAttempt",
      (c) => (c.via(GEN, { id: "shared" }), c.via(OTHER, { id: "shared", grant: null })),
    ],
    [
      // Read once: an assignment whose target changes after the comparison cannot hand the gate another slot's attempt.
      "shifting",
      (c) => {
        const own = c.assign(GEN);
        const other = c.assign(OTHER, { id: "other" });
        let reads = 0;
        c.table.set(targetOf(c.storeId, "storage-1", GEN), {
          ...other,
          get target() {
            return reads++ === 0 ? own.target : other.target;
          },
        });
        return c.call(GEN);
      },
    ],
    ["streamTakeover", (c) => (writes.adopt("epoch-2", "late"), c.via(GEN)), "late"],
    [
      "completeTakeover",
      (c) => {
        c.onRead = () => writes.adopt("epoch-3", "late");
        return c.via(SUM);
      },
      "late",
    ],
    ["toolTakeover", (c) => (writes.adopt("epoch-4", "late"), c.tool("tool")), "late"],
    [
      "lateStop",
      (c) => {
        writes.ready(FIXTURE_STORAGE, "late");
        c.onRead = () => writes.stop("late-stop", "late");
        return c.via(SUM);
      },
      "late",
    ],
  ];
  const results: Record<string, unknown> = {};
  for (const [name, act, instanceId] of cases) {
    using opened = openGate(files, { instanceId, storeId: `store-${name}` });
    const facade = phased(opened, runtime, "storage-1", transport);
    if (name === "stream") {
      results.replaced = [
        Reflect.set(opened.gate, "storeId", "other"),
        Reflect.set(facade.models, "streamSimple", () => undefined),
        Reflect.set(facade.parts, "models", {}),
      ];
    }
    const records = new Map<number, unknown>();
    let toolStarts = 0;
    const c: Case = Object.assign(facade, {
      call: (slot: Slot, options: CallOptions = {}) => {
        const [entry, conversationId, taskId, attempt] = slot;
        records.set(taskId, {
          id: taskId,
          kind: "pi.compaction",
          conversationId,
          abortRequested: options.aborted === true,
          state: { status: "running", checkpoint: { phase: "summarize", attempt } },
        });
        return inPhase(facade, slot, (o) => send(facade, options.entry ?? entry, o), options.bound);
      },
      via: (slot: Slot, change?: Assignment, options?: CallOptions) => (
        facade.assign(slot, change),
        c.call(slot, options)
      ),
      tool: (kind: DispatchAttempt["kind"], generation = 0) => {
        const sent = attempt(`tool-${name}`, kind);
        opened.allow(sent, { generation });
        return enterTool(
          opened.gate,
          () => sent,
          () => {
            toolStarts++;
            lock = controlLock(files.intake);
          },
        );
      },
      other: phased(opened, runtime, "storage-2", transport),
    });
    facade.attach({
      getTask: async (id: number) => (c.onRead?.(), records.get(id)),
    } as unknown as Parameters<Facade["attach"]>[0]);
    const before = runtime.calls();
    lock = undefined;
    const settled = await settle(async () => act(c));
    const starts = runtime.calls() - before + toolStarts;
    results[name] = [
      settled,
      opened.consumed.staged.length,
      opened.consumed.ids().length,
      starts,
      ...(lock === undefined ? [] : [lock]),
    ];
  }
  using opened = openGate(files);
  const tool = attempt("tool-throws", "tool");
  opened.grants.set(tool.attemptId, grantOf(tool));
  const fail = () => {
    throw new Error("transport failed");
  };
  const failedTool = async (identify: () => DispatchAttempt) => {
    const park = (await enterTool(opened.gate, identify, fail)) as {
      sleep: { checkpoint: unknown };
    };
    return park.sleep.checkpoint;
  };
  return {
    results,
    beforeHandoff: await failedTool(fail),
    afterHandoff: await failedTool(() => tool),
    repeated: await failedTool(() => tool),
    outcome: opened.gate.outcome(tool.attemptId),
    lockAfter: controlLock(files.intake),
    t3WritesByGate: writes.foreign(),
  };
}

const ACCOUNTING = new URL(
  "../../../../apps/server/src/factory/FactoryAccounting.ts",
  import.meta.url,
);
// T3's own v2 intake and accounting ledger, run in a separate process as the destination runs them.
const LEDGER_SCRIPT = `
const [intakeUrl, ledgerUrl, path, steps] = process.argv.slice(1);
const { open } = await import(intakeUrl);
const { bind } = await import(ledgerUrl);
const Effect = await import("effect/Effect");
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(path, { timeout: 5000 });
const results = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const intake = yield* open(path);
  const ledger = yield* bind(db, () => 1000);
  const out = [];
  for (const step of JSON.parse(steps)) {
    const { op, name } = step;
    const payer = { kind: "account", ref: name };
    const policy = (policyId) => ledger.setPolicy({ policyId, payer, maxAttempts: 10, maxConcurrent: 3,
      tokens: { kind: "unlimited" }, cash: { kind: "unlimited" } });
    if (op === "revoke") out.push(yield* ledger.revokeGrant("grant-" + name));
    else if (op === "policy") out.push(yield* policy("policy-" + name + "-revised"));
    else if (op === "deliver") {
      const { receipt, owner } = step;
      const result = step.refused ? { outcome: "refused", reason: "unsupported" } : { outcome: "accepted", delivery: {
        deliveryId: "d-" + name, receiptId: receipt.receiptId, sequence: receipt.sequence, factoryId: receipt.factoryId,
        revisionId: receipt.revisionId, projectId: "project", workspaceRef: "workspace", role: "main",
        reservationId: "main", conversationId: "logical", nativeRequestId: "t3f:d-" + name, storageId: step.storageId,
        nativeConversationId: step.conversationId, nativeSubmissionId: 7 } };
      out.push(yield* intake.settle(receipt, owner, { operation: "deliver", receiptId: receipt.receiptId, result }));
    } else {
      const { nativeKey } = step;
      const binding = { driver: "piDurable", model: "model-1", capabilities: ["text"], mode: "unattended",
        target: { kind: "instance", providerInstanceId: "provider-1", expectedAccount: name } };
      yield* policy("policy-" + name);
      const limits = { maxReceipts: 1, maxBytes: 1 << 20 };
      // Each owner's comparison names the native storage it compared, the slot's own for the first owner.
      const record = function* (owner, storageId) {
        const ready = yield* intake.recordDeliveryReadiness({ instanceId: name, storageId, owner, limits, facts: [] });
        if (ready.outcome !== "ready") throw new Error("Unready owner: " + ready.outcome);
      };
      const { owner: first } = yield* intake.adoptOwner(name, { epoch: "epoch-1", expectedOrdinal: 0 });
      yield* record(first, nativeKey.storageId);
      const { receipt } = yield* intake.accept({ environmentId: "env-1", sourceNamespace: "scheduler",
        requestId: name, instanceId: name, factoryId: "factory-1", revisionId: "revision-1", targetReservation: "main",
        delivery: "followUp", body: "Synthetic " + name, attachments: [], actor: { kind: "schedule", id: "schedule-1" } });
      yield* intake.claim(receipt, first, limits);
      let owner = first;
      let replay;
      if (step.successor !== undefined) {
        // A successor inherits the unsettled claim and records its own comparison of a storage, or none.
        ({ owner } = yield* intake.adoptOwner(name, { epoch: "epoch-2", expectedOrdinal: 1 }));
        if (step.successor !== null) yield* record(owner, step.successor);
        ({ outcome: replay } = yield* intake.claim(receipt, owner, limits));
      }
      const { receiptId } = receipt;
      const { attemptId } = yield* ledger.identify({ receiptId, nativeKey, binding });
      const row = () => db.prepare("SELECT * FROM factory_accounting_attempt WHERE attempt_id = ?").get(attemptId);
      yield* ledger.assign({ attemptId, receiptId, fingerprint: row().receipt_fingerprint, destination: "env-1",
        sourceNamespace: "scheduler", requestId: name, instanceId: name, nativeKey, binding, mode: "unattended",
        owner: "owner-1", providerInstanceId: "provider-1", routeId: "route-1", payer, grantRef: "grant-" + name });
      const session = { epoch: owner.epoch, storeId: nativeKey.storeId };
      const { outcome } = yield* ledger.reserve({ attemptId, policyId: "policy-" + name, session, validUntil: 5000,
        bound: { tokens: 1000, cash: null }, eligibility: { kind: "eligible", attemptId, destination: "env-1",
          providerInstanceId: "provider-1", driver: "piDurable", model: "model-1", routeId: "route-1",
          capabilities: ["text"], grant: { ref: "grant-" + name, expiresAt: 10000 }, checkedAt: 1000,
          mode: { value: "unattended", coverage: "fixed-route" }, quota: { status: "unknown", resetAt: null }, payer,
          generation: 0, ...session } });
      out.push({ outcome, attemptId, receiptId, seal: row().assignment_digest, receipt, owner, replay });
    }
  }
  return out;
})));
db.close();
process.stdout.write(JSON.stringify(results));
`;
type Reserved = {
  outcome: string;
  replay?: string;
  attemptId: string;
  receiptId: string;
  seal: string;
  receipt: unknown;
  owner: unknown;
};

/** Runs `steps` in order in one T3 process that has committed them all when this returns. */
function ledger(
  intake: string,
  steps: ReadonlyArray<{ op: string; name: string; [fact: string]: unknown }>,
) {
  const stdout = NodeChildProcess.execFileSync(
    process.execPath,
    ["--input-type=module", "-e", LEDGER_SCRIPT, INTAKE_STORE.href, ACCOUNTING.href, intake].concat(
      JSON.stringify(steps),
    ),
    { cwd: SERVER_DIR, encoding: "utf8" },
  );
  return JSON.parse(stdout) as Reserved[];
}

/** T3's reservation proof on a new handle of the intake file, inside the transaction `begin` opens. */
function proofReader(intake: string, begin: "BEGIN" | "BEGIN IMMEDIATE") {
  const db = new NodeSqlite.DatabaseSync(intake, { timeout: 0 });
  db.exec(begin);
  // The first read fixes this handle's snapshot.
  const meta = db.prepare("SELECT store_incarnation FROM factory_intake_meta").get();
  const file = {
    identity: fileIdentity(intake),
    storeIncarnation: String(meta?.store_incarnation),
  };
  const { reservationProof } = reservationReader(db, intake, file);
  return {
    prove: reservationProof,
    [Symbol.dispose]: () => {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    },
  };
}

/** Every row of every table in the file. */
function fileRows(path: string) {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name");
    return JSON.stringify(
      tables
        .all()
        .map(({ name }) => db.prepare(`SELECT * FROM "${String(name)}" ORDER BY 1`).all()),
    );
  } finally {
    db.close();
  }
}

/** Rewrites an attempt's assignment in place with a consistent new seal, as no T3 operation can. */
function reseal(path: string, attemptId: string) {
  const db = new NodeSqlite.DatabaseSync(path, { timeout: 5_000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db
      .prepare("SELECT * FROM factory_accounting_attempt WHERE attempt_id = ?")
      .get(attemptId)!;
    const moved = { ...row, assigned_at: Number(row.assigned_at) - 1 };
    db.prepare(
      "UPDATE factory_accounting_attempt SET assigned_at = ?, assignment_digest = ? WHERE attempt_id = ?",
    ).run(moved.assigned_at, sealOf(moved), attemptId);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

const RESERVED_MODES = [
  "valid",
  "revoked",
  "policy",
  "held",
  "resumed",
  "owner",
  "refused",
  "ack",
  "wrong-store",
  "wrong-conversation",
  "expired",
  "clock-behind",
  "seal",
  "unknown-attempt",
  "wrong-target",
  "no-worker",
  "other-worker",
  "lost-worker",
  "changed-worker",
  "wrong-entry",
  "shifting-kind",
  "synthetic-only",
  "tool",
  "other-receipt",
  "other-instance",
  "other-epoch",
  "inherited-unready",
  "inherited",
  "registered-elsewhere",
  "slot-elsewhere",
  "control-elsewhere",
  "control-and-slot-elsewhere",
] as const;

/** A successor owner's record, the reserved slot's storage and the gate control's storage, where not `storage-1`. */
const INHERITED: Partial<
  Record<
    (typeof RESERVED_MODES)[number],
    { successor: string | null; slot?: string; control?: string }
  >
> = {
  "inherited-unready": { successor: null },
  inherited: { successor: "storage-1" },
  "registered-elsewhere": { successor: "storage-2" },
  "slot-elsewhere": { successor: "storage-1", slot: "storage-2" },
  "control-elsewhere": { successor: "storage-1", control: "storage-2" },
  "control-and-slot-elsewhere": { successor: "storage-1", slot: "storage-2", control: "storage-2" },
};

/**
 * Each entry point on T3's real intake, claim, assignment and reservation: every attempt has its own instance, payer,
 * grant and native store. T3 changes the reservation, control or delivery after the early proof, while the attempt is
 * staged, or the test hands the gate a foreign attempt, worker or synthetic grant. A caller's grant callback always
 * answers from an older snapshot, and an independent fresh proof after dispatch gives T3's current verdict.
 */
export async function reservedEntryPoints(files: Files) {
  const runtime = await offlineRuntime(Array.from({ length: 8 }, () => "ok"));
  const model = runtime.options.models.getModel(runtime.model.provider, runtime.model.modelId)!;
  let lock: string | undefined;
  const transport = await fauxTransport(runtime, () => (lock = controlLock(files.intake)));
  const cases = (["stream", "complete"] as const).flatMap((op) =>
    RESERVED_MODES.map((mode) => ({
      op,
      mode,
      name: `${op}-${mode}`,
      slot: op === "stream" ? GEN : SUM,
    })),
  );
  const reserved = ledger(
    files.intake,
    cases.map(({ name, mode, slot: [entry, conversationId, taskId, attempt] }) => ({
      op: "setup",
      name,
      successor: INHERITED[mode]?.successor,
      nativeKey: {
        storeId: `store-${name}`,
        storageId: INHERITED[mode]?.slot ?? "storage-1",
        entry,
        conversationId,
        taskId: mode === "wrong-target" ? taskId + 1 : taskId,
        attempt,
      },
    })),
  );
  const results: Record<string, unknown[]> = {};
  const seen = {
    grantReads: 0,
    gateWrites: 0,
    stagedSeals: [] as boolean[],
    whileStaged: [] as string[],
    inheritedReplays: {} as Record<string, string | undefined>,
  };
  for (const [index, { op, mode, name, slot }] of cases.entries()) {
    const t3 = reserved[index]!;
    let time = 1_000;
    const storeId = `store-${name}`;
    const slotStorage = INHERITED[mode]?.slot ?? "storage-1";
    if (INHERITED[mode] !== undefined) seen.inheritedReplays[name] = t3.replay;
    const deliver = (change: object) =>
      ledger(files.intake, [
        { op: "deliver", name, ...t3, storageId: "storage-1", conversationId: slot[1], ...change },
      ]);
    const late: Partial<Record<(typeof RESERVED_MODES)[number], () => unknown>> = {
      revoked: () => ledger(files.intake, [{ op: "revoke", name }]),
      policy: () => ledger(files.intake, [{ op: "policy", name }]),
      held: () => t3Sync(files.intake, "stop", "s1", name),
      resumed: () =>
        (["stop", "resolve", "resume"] as const).map((o) => t3Sync(files.intake, o, "s1", name)),
      owner: () => t3Sync(files.intake, "adopt", "epoch-2", name),
      refused: () => deliver({ refused: true }),
      ack: () => deliver({}),
      "wrong-store": () => deliver({ storageId: "other" }),
      "wrong-conversation": () => deliver({ conversationId: 2 }),
      expired: () => (time = 5_000),
      "clock-behind": () => (time = 999),
      seal: () => reseal(files.intake, t3.attemptId),
    };
    const unassigned = mode === "unknown-attempt" || mode === "synthetic-only";
    const sent: DispatchAttempt = {
      attemptId: unassigned ? `${name}-unassigned` : t3.attemptId,
      receiptId: mode === "other-receipt" ? "receipt-other" : t3.receiptId,
      kind: mode === "tool" ? "tool" : "model",
      target: targetOf(storeId, slotStorage, slot),
    };
    // Synthetic worker evidence, independent of the gate's owner: no T3 record authenticates a worker yet.
    const workers = new Map(
      mode === "no-worker"
        ? []
        : [
            [
              t3.attemptId,
              {
                attemptId: t3.attemptId,
                workerId: mode === "other-worker" ? "worker-2" : "worker-1",
              },
            ],
          ],
    );
    let kindReads = 0;
    // A caller's advisory grant read from a snapshot T3 has moved past since, and one synthetic grant without a reservation.
    using stale = proofReader(files.intake, "BEGIN");
    const advisory = (attemptId: string): DispatchGrant | undefined => {
      seen.grantReads++;
      if (mode === "synthetic-only")
        return grantOf(sent, { epoch: "epoch-1", storeId, instanceId: name, expiresAt: 10_000 });
      const proof = stale.prove(attemptId, time);
      const worker = workers.get(attemptId);
      if (proof.outcome !== "proven" || worker === undefined) return undefined;
      const { receiptId, target, epoch, instanceId, generation, expiresAt } = proof;
      const { workerId } = worker;
      return {
        attemptId,
        receiptId,
        kind: "model",
        target,
        workerId,
        epoch,
        storeId: proof.storeId,
        instanceId,
        generation,
        expiresAt,
        revoked: false,
      };
    };
    // The gate's own control on another instance, in the other case under another owner.
    const other = mode === "other-instance" || mode === "other-epoch";
    const instanceId = other ? `${name}-gate` : name;
    if (other) t3Sync(files.intake, "establish", "gate", instanceId);
    if (mode === "other-epoch") t3Sync(files.intake, "adopt", "epoch-2", instanceId);
    let mark = fileRows(files.intake);
    let commitLock: string | undefined;
    using opened = openGate(files, {
      instanceId,
      storeId,
      storageId: INHERITED[mode]?.control ?? "storage-1",
      now: () => time,
      worker: (attemptId) => workers.get(attemptId),
      grant: advisory,
      wrap: (store) => ({
        ...store,
        stage: (record) => {
          const staged = store.stage(record);
          if (staged !== "staged") return staged;
          seen.stagedSeals.push(!Reflect.deleteProperty(record, "seal") && record.seal === t3.seal);
          if (mode === "lost-worker") workers.delete(t3.attemptId);
          if (mode === "changed-worker")
            workers.set(t3.attemptId, { attemptId: t3.attemptId, workerId: "worker-2" });
          seen.whileStaged.push(controlLock(files.intake));
          late[mode]?.();
          mark = fileRows(files.intake);
          return staged;
        },
        commit: () => {
          commitLock = controlLock(files.intake);
          store.commit();
        },
      }),
    });
    const facade = phased(opened, runtime, slotStorage, transport);
    facade.table.set(targetOf(storeId, slotStorage, slot), sent);
    const task = {
      id: slot[2],
      kind: "pi.compaction",
      conversationId: slot[1],
      abortRequested: false,
    };
    const checkpoint = { phase: "summarize", attempt: slot[3] };
    facade.attach({
      getTask: async () => ({ ...task, state: { status: "running", checkpoint } }),
    } as unknown as Parameters<Facade["attach"]>[0]);
    const before = runtime.calls();
    let toolStarts = 0;
    lock = undefined;
    const settled =
      mode === "wrong-entry"
        ? outcome(() =>
            opened.gate.dispatch(op === "stream" ? "complete" : "stream", sent, () => toolStarts++),
          )
        : mode === "shifting-kind"
          ? outcome(() =>
              opened.gate.dispatch(
                op,
                {
                  ...sent,
                  get kind(): DispatchAttempt["kind"] {
                    return ++kindReads === 1 ? "tool" : "model";
                  },
                },
                () => toolStarts++,
              ),
            )
          : mode === "tool"
            ? outcome(() => opened.gate.dispatch("tool", sent, () => toolStarts++))
            : await settle(async () =>
                inPhase(facade, slot, (options) =>
                  op === "stream"
                    ? facade.models.streamSimple(model, MESSAGES, options)
                    : facade.models.completeSimple(model, MESSAGES, options),
                ),
              );
    const starts = runtime.calls() - before + toolStarts;
    if (fileRows(files.intake) !== mark) seen.gateWrites++;
    using fresh = proofReader(files.intake, "BEGIN IMMEDIATE");
    const current = fresh.prove(t3.attemptId, time);
    const consumed = opened.consumed.ids();
    results[name] = [
      settled,
      current.outcome === "proven" ? current.outcome : current.reason,
      opened.consumed.staged.length,
      consumed.length,
      starts,
      ...(starts === 0
        ? []
        : [
            commitLock,
            lock,
            opened.consumed.store.find(t3.attemptId)?.seal === t3.seal,
            // The same attempt again, at its consumed slot.
            outcome(() => opened.gate.dispatch(op, sent, () => toolStarts++)),
            toolStarts,
          ]),
    ];
  }
  return { results, ...seen };
}

const settle = async (run: () => Promise<unknown>) => {
  try {
    const park = ((await run()) as { sleep?: { checkpoint?: { refused?: string } } } | undefined)
      ?.sleep;
    return park === undefined ? "started" : `parked: ${park.checkpoint?.refused}`;
  } catch (error) {
    return reasonOf(error);
  }
};

const PROBE = {
  name: "probe",
  description: "Offline fixture only",
  parameters: { type: "object", properties: {} },
};

/** One call through the tool adapter, to an offline transport that only records its start. */
function enterTool(gate: DispatchGate, identify: () => DispatchAttempt, start: () => void) {
  const transport = () => (start(), Promise.resolve({ output: [] }));
  const tool = gatedTool({ tool: PROBE, gate, identify, transport });
  return tool.execute({}, {} as Parameters<ToolRegistration["execute"]>[1], {} as never);
}

/** Accounts' eligible verdict naming exactly the facts of T3's proof, the way the fixed-instance decision does. */
const eligibleOf = (proof: ProvenReservation): DispatchEligibilityVerdict => ({
  kind: "eligible",
  attemptId: proof.attemptId,
  destination: proof.destination,
  providerInstanceId: proof.providerInstanceId,
  driver: proof.binding.driver,
  model: proof.binding.model,
  routeId: proof.routeId,
  mode: { value: proof.mode },
  payer: { kind: proof.payer.kind, ref: proof.payer.ref },
  grant: { ref: proof.grantRef, expiresAt: 10_000 },
  generation: proof.generation,
  epoch: proof.epoch,
  storeId: proof.storeId,
});
type Verdict = (proof: ProvenReservation, at: number) => unknown;
const eligible: Verdict = eligibleOf;
const wait =
  (reason: string): Verdict =>
  () => ({ kind: "wait", attemptId: null, reason, recheckAt: null });
const changed =
  (change: object): Verdict =>
  (proof) => ({ ...eligibleOf(proof), ...change });

/** Accounts' answer at the early check, then under T3's lock; a missing second answer is never asked. */
const ELIGIBILITY: Record<string, readonly Verdict[]> = {
  eligible: [eligible, eligible],
  "early-revoked": [wait("grant-revoked")],
  "early-quota": [wait("quota-exhausted")],
  "early-throws": [
    () => {
      throw new Error("accounts unreadable");
    },
  ],
  "late-revoked": [eligible, wait("grant-revoked")],
  "late-sign-in": [eligible, wait("sign-in-required")],
  "late-quota": [eligible, wait("quota-exhausted")],
  // The grant ends exactly at the locked instant.
  "late-expired": [
    eligible,
    (proof, at) => ({ ...eligibleOf(proof), grant: { ref: proof.grantRef, expiresAt: at } }),
  ],
  "late-malformed": [eligible, () => null],
  "late-unknown-kind": [eligible, (proof) => ({ ...eligibleOf(proof), kind: "granted" })],
  "late-attempt": [eligible, changed({ attemptId: "attempt-other" })],
  "late-payer": [
    eligible,
    (proof) => ({ ...eligibleOf(proof), payer: { ...proof.payer, ref: "other" } }),
  ],
  "late-grant": [eligible, changed({ grant: { ref: "grant-other", expiresAt: 10_000 } })],
  "late-route": [eligible, changed({ routeId: "route-other" })],
  "late-generation": [
    eligible,
    (proof) => ({ ...eligibleOf(proof), generation: proof.generation + 1 }),
  ],
  "late-epoch": [eligible, changed({ epoch: "epoch-other" })],
  "late-store": [eligible, changed({ storeId: "store-other" })],
};

/**
 * One reserved model attempt per case on T3's real intake and ledger, dispatched with Accounts' verdicts: before
 * staging, then under T3's lock at the instant its proof was read. Also a gate opened with an eligibility that is no
 * function.
 */
export function eligibilityAtDispatch(files: Files) {
  const names = Object.keys(ELIGIBILITY);
  const reserved = ledger(
    files.intake,
    names.map((name) => ({
      op: "setup",
      name,
      nativeKey: {
        storeId: `store-${name}`,
        storageId: "storage-1",
        entry: GEN[0],
        conversationId: GEN[1],
        taskId: GEN[2],
        attempt: GEN[3],
      },
    })),
  );
  const invalid = outcome(() => openGate(files, { instanceId: names[0], eligibility: "yes" }));
  const results: Record<string, unknown[]> = {};
  const instants: Record<string, unknown> = {};
  for (const [index, name] of names.entries()) {
    const t3 = reserved[index]!;
    const storeId = `store-${name}`;
    let time = 1_000;
    const clock: number[] = [];
    const asked: Array<{ at: number; lock: string; frozen: boolean; attemptId: string }> = [];
    const answers = ELIGIBILITY[name]!;
    using opened = openGate(files, {
      instanceId: name,
      storeId,
      storageId: "storage-1",
      now: () => (clock.push(++time), time),
      worker: (attemptId) => ({ attemptId, workerId: "worker-1" }),
      grant: () => undefined,
      eligibility: (proof: ProvenReservation, at: number) => {
        asked.push({
          at,
          lock: controlLock(files.intake),
          frozen: Object.isFrozen(proof),
          attemptId: proof.attemptId,
        });
        const answer = answers[asked.length - 1];
        if (answer === undefined) throw new Error("Asked Accounts once too often");
        return answer(proof, at);
      },
    });
    let handoffs = 0;
    const sent: DispatchAttempt = {
      attemptId: t3.attemptId,
      receiptId: t3.receiptId,
      kind: "model",
      target: targetOf(storeId, "storage-1", GEN),
    };
    const settled = outcome(() => opened.gate.dispatch("stream", sent, () => handoffs++));
    results[name] = [
      settled,
      asked.map(({ lock }) => lock),
      opened.consumed.staged.length,
      opened.consumed.ids().length,
      handoffs,
    ];
    instants[name] = {
      clock,
      asked: asked.map(({ at }) => at),
      frozen: asked.every(({ frozen }) => frozen),
      own: asked.every(({ attemptId }) => attemptId === t3.attemptId),
    };
  }
  return { invalid, results, instants: instants.eligible, lockAfter: controlLock(files.intake) };
}

/** An actual F1 Stop from a second process at each cut around one start of the offline provider. */
export async function stopCuts(files: Files) {
  const cuts = ["pre-reservation", "staged", "inside", "dispatch-first"] as const;
  for (const cut of cuts) t3Sync(files.intake, "establish", cut, cut);
  const writes = t3Writes(files.intake);
  const results: Record<string, unknown> = {};
  for (const cut of cuts) {
    const runtime = await offlineRuntime(["first", "second"]);
    const model = runtime.options.models.getModel(runtime.model.provider, runtime.model.modelId)!;
    using opened = openGate(files, { instanceId: cut });
    const starts: Array<{ attempt: string; generation: unknown; lock: string } & InLock> = [];
    const at: Record<string, unknown> = {};
    let current = "";
    const facade = phased(
      opened,
      runtime,
      cut,
      await fauxTransport(runtime, (seen) =>
        starts.push({
          attempt: current,
          generation: generationOf(files.intake, cut),
          ...seen,
          lock: controlLock(files.intake),
        }),
      ),
    );
    const streams: Array<ReturnType<Models["streamSimple"]>> = [];
    const send = (id: string, slot: Slot) => {
      current = id;
      facade.assign(slot, { id });
      return outcome(() =>
        streams.push(inPhase(facade, slot, (o) => facade.models.streamSimple(model, MESSAGES, o))),
      );
    };
    if (cut === "pre-reservation") at.stop = writes.stop("stop", cut);
    using _barrier =
      cut === "staged"
        ? onExec(files.intake, "BEGIN IMMEDIATE", "before", () => {
            at.dispatchStore = controlLock(opened.consumed.path);
            at.stop = writes.stop("stop", cut);
          })
        : cut === "inside"
          ? onExec(files.intake, "BEGIN IMMEDIATE", "after", () => {
              at.control = controlLock(files.intake);
              at.providerCalls = runtime.calls();
            })
          : { [Symbol.dispose]: () => {} };
    const first = send(`${cut}-1`, GEN);
    if (cut === "inside" || cut === "dispatch-first") {
      at.stop = writes.stop("stop", cut);
      // Before any await, so a start deferred past the lock would still be missing here.
      at.providerCallsAtStop = runtime.calls();
    }
    results[cut] = {
      first,
      next: send(`${cut}-2`, OTHER),
      at,
      starts,
      consumed: opened.consumed.ids(),
      outcome: opened.gate.outcome(`${cut}-1`),
    };
    for (const stream of streams) await stream.result();
    (results[cut] as Record<string, unknown>).providerCalls = runtime.calls();
  }
  return { ...results, t3WritesByGate: writes.foreign() };
}

/** One dispatch in this file run as its own process, ended by `process.exit` at `point`. */
function crashChild(intake: string, dir: string, point: string) {
  const opened = openGate({ dir, intake });
  const sent = attempt(point);
  opened.grants.set(point, grantOf(sent));
  const exit = () => process.exit(41);
  if (point === "staged") onExec(intake, "BEGIN IMMEDIATE", "before", exit);
  if (point === "consumed") onExec(opened.consumed.path, "COMMIT", "after", exit);
  dispatchVia(opened.gate, "stream", sent, () => {
    NodeFS.writeSync(1, "start");
    exit();
  });
}

/** The worker dies before consumption, after it and after the handoff; a new process can never start it again. */
export function crashCuts(files: Files) {
  t3Sync(files.intake, "establish", "established");
  const writes = t3Writes(files.intake);
  const points = ["staged", "consumed", "started"];
  const children = points.map((point) => {
    const child = NodeChildProcess.spawnSync(
      process.execPath,
      [SELF, files.intake, files.dir, point],
      { encoding: "utf8" },
    );
    return {
      exit: child.status,
      childStarted: child.stdout === "start",
      lock: controlLock(files.intake),
    };
  });
  using reopened = openGate(files);
  const starts: string[] = [];
  const results = points.map((point, index) => {
    const sent = attempt(point);
    reopened.grants.set(point, grantOf(sent));
    const before = reopened.gate.outcome(point);
    const retry = outcome(() =>
      dispatchVia(reopened.gate, "stream", sent, () => starts.push(point)),
    );
    return [point, { ...children[index], before, retry, after: reopened.gate.outcome(point) }];
  });
  return { ...Object.fromEntries(results), starts, t3WritesByGate: writes.foreign() };
}

const UNGATED = [
  "stream",
  "complete",
  "streamDeferred",
  "fetchDeferred",
  "cancelDeferred",
  "classify",
  "generateImages",
  "getProvider",
  "getProviders",
  "getAuth",
  "checkAuth",
  "login",
  "logout",
  "refresh",
  "getAvailable",
  "getModels",
  "getAllModels",
  "getModelsOfType",
  "getModelOfType",
  "getAvailableOfType",
  "getAllAvailable",
] as const;
// The facade's own members and the recorder parts it composes stay out of every consumer's `Models`.
const RAW = [
  "providers",
  "credentials",
  "modelsStore",
  "authContext",
  "setProvider",
  "identify",
  "telemetry",
  "extension",
  "attach",
  "assigned",
  "recorder",
];

/** `arm()` before the work: its barrier resolves on the next commit that parks a tool call, or when `idle` settles. */
function parks(storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>) {
  let armed: PromiseWithResolvers<"parked"> | undefined;
  const commit = storage.commit.bind(storage);
  storage.commit = async (batches, receive, context) => {
    const result = await commit(batches, receive, context);
    const parked = batches.some((writes) =>
      writes.some(
        (write) =>
          write.type === "task" &&
          write.value.kind === "pi.tool" &&
          write.value.state.status === "sleeping" &&
          !write.value.abortRequested,
      ),
    );
    if (parked) armed?.resolve("parked");
    return result;
  };
  return () => {
    const next = Promise.withResolvers<"parked">();
    armed = next;
    return (idle: Promise<void>) => {
      idle.catch(() => {});
      return Promise.race([next.promise, idle.then(() => "idle" as const)]);
    };
  };
}

/**
 * The pinned Harness with every model, summary and tool dispatch behind the gate, retries enabled on purpose. Each model
 * and summary start is the offline provider's own call, counted inside T3's lock.
 */
export async function harnessDispatch(files: Files) {
  t3Sync(files.intake, "establish", "established");
  const writes = t3Writes(files.intake);
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const runtime = await offlineRuntime(
    [
      (_, helpers) => helpers.reply(helpers.call("probe", {})),
      "A answer",
      "Summary of A.",
      (_, helpers) => ({
        ...helpers.reply("B"),
        stopReason: "error" as const,
        errorMessage: "overloaded",
      }),
      (_, helpers) => helpers.reply(helpers.call("probe", {})),
      "E answer",
      async (_, helpers) => {
        entered.resolve();
        await pending.promise;
        return helpers.reply(helpers.call("probe", {}));
      },
      "unexpected",
      "unexpected",
    ],
    { enabled: true, baseDelayMs: 0 },
  );
  const { context } = runtime;
  using opened = openGate(files);
  const log: Array<[string, string]> = [];
  const logged = logGate(opened.gate, log);
  // T3 grants each attempt it expects: in B only the first request, so a native retry has none; in D no tool, while the
  // model request that would follow it already holds its grant.
  let phase = "A";
  const counts = new Map<string, number>();
  const identify = (kind: string) => {
    const key = `${phase}-${kind}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const sent = attempt(`${key}-${n}`, "tool");
    if (phase !== "D") opened.grants.set(sent.attemptId, grantOf(sent));
    return sent;
  };
  const inLock: Array<InLock & { lock: string }> = [];
  const transport = await fauxTransport(runtime, (seen) =>
    inLock.push({ ...seen, lock: controlLock(files.intake) }),
  );
  const facade = phased({ ...opened, gate: logged }, runtime, "session", transport);
  // T3's assignments, fixed before the Harness opens: each exact native slot this run reaches, to its own attempt.
  for (const [slot, id, grant] of HARNESS_SLOTS) facade.assign(slot, { id, grant });
  const { models } = facade;
  let toolStarts = 0;
  const toolApiModels: string[] = [];
  const probe = gatedToolVia(
    defineTool({
      name: "probe",
      description: "Offline fixture only",
      parameters: { type: "object", properties: {} },
      replay: "safe",
      prepareArguments: (args) => args as Record<string, never>,
      execute: () => Promise.reject(new Error("ungated probe")),
      cancel: () => Promise.reject(new Error("ungated cancel")),
    }),
    logged,
    () => identify("tool"),
    (_args, api) => {
      toolStarts++;
      const toolModels = Reflect.get(api, "models") as Models | undefined;
      for (const read of ["getProvider", "getProviders"] as const)
        toolApiModels.push(
          toolModels === undefined
            ? "absent"
            : outcome(() => (toolModels[read] as (id: string) => unknown)(runtime.model.provider)),
        );
      return Promise.resolve({ output: [{ type: "text" as const, text: "probe output" }] });
    },
  );
  runtime.options.registry.install({ name: "factory-dispatch", tools: [probe] });
  const storage = await openNodeSqliteStorage(files.session);
  const parked = parks(storage);
  const harness = await Harness.open(storage, composed(runtime, facade, false), context);
  facade.attach(harness);
  const agent = { cwd: files.dir, model: runtime.model };
  const c1 = await harness.root(context, { agent });
  const c2 = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, context);
  const submit = (conversation: typeof c1, request: string) =>
    submitTo(conversation, request, context);
  const status = async (conversation: typeof c1, request: string) => {
    const record = await conversation.commit(
      (tx) => tx.submissionByRequest(conversation.id, request),
      context,
    );
    return record === undefined
      ? null
      : `${record.status}${"reason" in record ? `:${String(record.reason)}` : ""}`;
  };
  await harness.resume();
  await submit(c1, "A");
  await harness.waitForIdle(context);
  await c1.compact(undefined, context);
  await harness.waitForIdle(context);
  await submit(c1, "B");
  await harness.waitForIdle(context);
  phase = "D";
  const refusal = parked();
  await submit(c1, "D");
  const refused = {
    settled: await refusal(c1.waitForIdle(context)),
    providerCalls: runtime.calls(),
    parkedTools: await parkedTools(harness, context),
    status: await status(c1, "D"),
  };
  const surface = {
    ungated: UNGATED.map((key) => outcome(() => (Reflect.get(models, key) as () => unknown)())),
    raw: RAW.filter((key) => key in models),
    reads:
      models.getModel(runtime.model.provider, runtime.model.modelId)?.id === runtime.model.modelId,
    tool: { keys: Object.keys(probe).sort(), replay: probe.replay },
    toolApiModels,
  };
  if (refused.settled !== "parked") {
    // The run went on past the refused call; later phases would wait on a script it already consumed.
    await harness.close(context);
    return { log, inLock, refused, ...surface, consumed: opened.consumed.ids() };
  }
  await submit(c2, "E");
  await c2.waitForIdle(context);
  const unrelated = await status(c2, "E");
  // The way out: abort the conversation; its parked call ends without another model request.
  await c1.abort(context);
  const aborted = { status: await status(c1, "D"), providerCalls: runtime.calls() };
  phase = "C";
  await submit(c1, "C");
  await entered.promise;
  const lockWhilePending = controlLock(files.intake);
  const stop = await writes.stopAwaited("stop-1");
  const holding = parked();
  pending.resolve();
  const held = {
    settled: await holding(c1.waitForIdle(context)),
    parkedTools: await parkedTools(harness, context),
    status: await status(c1, "C"),
  };
  const result = {
    log,
    inLock,
    refused,
    unrelated,
    aborted,
    held,
    ...surface,
    toolStarts,
    providerCalls: runtime.calls(),
    consumed: opened.consumed.ids(),
    lockWhilePending,
    stop,
    submissions: { A: await status(c1, "A"), B: await status(c1, "B") },
  };
  await harness.close(context);
  // After a restart nothing is runnable: the run still waits on its parked call, which nothing wakes.
  const again = phased({ ...opened, gate: logged }, runtime, "session", transport);
  const reopened = await Harness.open(
    await openNodeSqliteStorage(files.session),
    composed(runtime, again, false),
    context,
  );
  again.attach(reopened);
  await reopened.resume();
  const { tasks } = await reopened.inspect(context);
  const restarted = {
    tasks: tasks.map(({ record }) => [record.kind, record.state.status]),
    parkedTools: await parkedTools(reopened, context),
    providerCalls: runtime.calls(),
  };
  await reopened.close(context);
  return { ...result, restarted, t3WritesByGate: writes.foreign() };
}

async function parkedTools(harness: Harness, context: Parameters<Harness["inspect"]>[0]) {
  const { tasks } = await harness.inspect(context);
  return tasks
    .filter(({ record }) => record.kind === "pi.tool" && record.state.status === "sleeping")
    .map(
      ({ record }) =>
        (record.state as { checkpoint?: { checkpoint?: unknown } | null }).checkpoint?.checkpoint,
    );
}

function logGate(gate: DispatchGate, log: Array<[string, string]>): DispatchGate {
  return {
    ...gate,
    dispatch: (entry, sent, handoff) => {
      try {
        const result = gate.dispatch(entry, sent, handoff);
        log.push([sent.attemptId, "started"]);
        return result;
      } catch (error) {
        log.push([sent.attemptId, reasonOf(error)]);
        throw error;
      }
    },
  };
}

function gatedToolVia(
  tool: ToolRegistration,
  gate: DispatchGate,
  identify: () => DispatchAttempt,
  transport: Parameters<typeof gatedTool>[0]["transport"],
) {
  return gatedTool({ tool, gate, identify, transport });
}

type Conversation = Awaited<ReturnType<Harness["root"]>>;
const submitTo = (conversation: Conversation, request: string, context: Runtime["context"]) =>
  conversation.commit(
    (tx) =>
      conversation.submit(tx, {
        type: "input",
        requestId: request,
        content: request,
        whenBusy: "followUp",
        onAbort: "keep",
      }),
    context,
  );

/** One composition: the facade's own extension installed last, and its telemetry for exactly this Harness. */
function composed(runtime: Runtime, facade: Facade, compaction: boolean) {
  const { registry } = runtime.options;
  registry.install(facade.extension);
  if (registry.snapshot().installed().at(-1) !== facade.extension)
    throw new Error("The phase recorder must be installed last");
  return {
    ...runtime.options,
    models: facade.models,
    telemetry: facade.telemetry,
    settings: {
      ...runtime.options.settings,
      afterFailedRun: "keep" as const,
      compaction: { enabled: compaction, keepRecentTokens: 1 },
    },
  };
}

type Script = Parameters<typeof offlineRuntime>[0];
type Step = Extract<Script[number], (...args: never[]) => unknown>;
/** Where a child exits in its second model call: at its consumption commit, its handoff or its provider's start. */
type Exit = "commit" | "handoff" | "start";

/** One store's gated Harness over its own file, with every slot it may reach assigned before it opens. */
async function slotHarness(
  files: Pick<Files, "dir" | "intake">,
  storageId: string,
  storeId: string,
  script: Script,
  slots: ReadonlyArray<readonly [Slot, Assignment]>,
  options: { compaction?: boolean; exit?: Exit } = {},
) {
  const opened = openGate(files, { storeId });
  const runtime = await offlineRuntime(script, { enabled: true, baseDelayMs: 0 });
  const log: Array<[string, string]> = [];
  const refusals: string[] = [];
  const starts: Array<InLock & { lock: string }> = [];
  let reached = 0;
  const exit = (at: Exit) => {
    if (at !== options.exit || ++reached !== 2) return;
    NodeFS.writeSync(1, String(starts.length));
    process.exit(41);
  };
  const { store } = opened.consumed;
  const commit = store.commit;
  store.commit = () => (exit("commit"), commit());
  const faux = await fauxTransport(runtime, (seen) => {
    starts.push({ ...seen, lock: controlLock(files.intake) });
    exit("start");
  });
  const transport: Transport = (...args) => (exit("handoff"), faux(...args));
  const facade = phased(
    { ...opened, gate: logGate(opened.gate, log) },
    runtime,
    storageId,
    transport,
  );
  for (const [slot, change] of slots) facade.assign(slot, change);
  // Observes a generation refused before it reaches the gate.
  const observed: typeof facade.models = {
    ...facade.models,
    streamSimple: (...args) => {
      try {
        return facade.models.streamSimple(...args);
      } catch (error) {
        refusals.push(reasonOf(error));
        throw error;
      }
    },
  };
  const { context } = runtime;
  const storage = await openNodeSqliteStorage(NodePath.join(files.dir, storageId));
  const harness = await Harness.open(
    storage,
    composed(runtime, { ...facade, models: observed }, options.compaction ?? false),
    context,
  );
  facade.attach(harness);
  const agent = { cwd: files.dir, model: runtime.model };
  return {
    harness,
    context,
    agent,
    conversation: () => harness.root(context, { agent }),
    log,
    refusals,
    starts,
    seen: facade.seen,
    attempt: (slot: Slot) => facade.table.get(targetOf(storeId, storageId, slot))!,
    opened,
    submit: (to: Conversation, request: string) => submitTo(to, request, context),
    [Symbol.asyncDispose]: async () => {
      await harness.close(context);
      opened[Symbol.dispose]();
    },
  };
}

// Native slots the pinned Harness reaches in each scripted run, fixed from an independent run before any dispatch.
const SEED: Slot = ["streamSimple", 1, 9, 1];
const STORE_A: ReadonlyArray<readonly [Slot, Assignment]> = [
  [SEED, { id: "A-seed" }],
  [["streamSimple", 11, 19, 1], { id: "A-hold" }],
  [["completeSimple", 1, 20, 1], { id: "A-summary" }],
];
const OVERFLOW: ReadonlyArray<readonly [Slot, Assignment]> = [
  [SEED, { id: "O-warm" }],
  [["streamSimple", 1, 13, 1], { id: "O-overflow" }],
  [["completeSimple", 1, 15, 1], { id: "O-summary" }],
];
// Seed, crashed target, then a reserved later attempt of the target's task. Grants stay the first owner's.
const FIRST = { epoch: OWNER.epoch };
const RESTART = {
  summary: [
    [SEED, { id: "S-seed", grant: FIRST }],
    [["completeSimple", 1, 11, 1], { id: "S-summary", grant: FIRST }],
    [["completeSimple", 1, 11, 2], { id: "S-ahead", grant: null }],
  ],
  generation: [
    [SEED, { id: "G-seed", grant: FIRST }],
    [["streamSimple", 1, 13, 1], { id: "G-crash", grant: FIRST }],
    [["streamSimple", 1, 13, 2], { id: "G-retry", grant: null }],
  ],
} satisfies Record<string, ReadonlyArray<readonly [Slot, Assignment]>>;
/** Each restart: the child's exit, then the one closed file restored from that child's own snapshot, if any. */
const CUTS = {
  intact: ["start"],
  empty: ["start", "consumption", "empty"],
  seed: ["start", "consumption", "seed"],
  committed: ["handoff"],
  gate: ["commit"],
  native: ["start", "native", "seed"],
} as const satisfies Record<string, readonly [Exit, ("consumption" | "native")?, string?]>;
const SIDECARS = ["-wal", "-shm", "-journal"];

/** Opens and closes `path` alone, which folds a dead writer's journal in, then requires it to stand alone. */
function closed(path: string) {
  const db = new NodeSqlite.DatabaseSync(path);
  db.prepare("SELECT count(*) FROM sqlite_schema").get();
  db.close();
  if (SIDECARS.some((suffix) => NodeFS.existsSync(path + suffix))) throw new Error("Not closed");
  return path;
}

/** Overwrites the closed `path` in place with its closed `snapshot`. */
function restore(path: string, snapshot: string) {
  const { ino } = NodeFS.statSync(closed(path));
  NodeFS.writeFileSync(path, NodeFS.readFileSync(closed(snapshot)));
  if (NodeFS.statSync(path).ino !== ino) throw new Error("Restored to another file");
}

/**
 * Real pinned Harnesses whose model calls reach the gate only through their own native slot: a summary and another
 * conversation's generation in flight together, a second store with equal native task IDs and an assignment naming the
 * first store, an overflow resend of a consumed slot, and child processes that exit at the commit, handoff or start
 * of a summary or a generation, each classified by the same or a new owner, with at most one file restored.
 */
export async function nativeSlots(files: Files) {
  const { dir: root } = files;
  t3Sync(files.intake, "establish", "established");
  const writes = t3Writes(files.intake);
  const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const release = Promise.withResolvers<void>();
  const hold =
    (gate: PromiseWithResolvers<void>): Step =>
    async (_, helpers) => {
      gate.resolve();
      await release.promise;
      return helpers.reply("held");
    };
  const result: Record<string, unknown> = {};
  {
    await using a = await slotHarness(
      files,
      "a.sqlite",
      "store-A",
      ["seed answer", hold(entered[0]), hold(entered[1])],
      STORE_A,
    );
    const c1 = await a.conversation();
    await a.harness.resume();
    await a.submit(c1, "seed");
    await a.harness.waitForIdle(a.context);
    const c2 = await a.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: a.agent },
      a.context,
    );
    // A refused call never enters; its conversation then goes idle and the case fails on its log instead of waiting.
    const reached = (gate: PromiseWithResolvers<void>, conversation: Conversation) =>
      Promise.race([gate.promise, conversation.waitForIdle(a.context)]);
    await a.submit(c2, "hold");
    await reached(entered[0], c2);
    await c1.compact(undefined, a.context);
    await reached(entered[1], c1);
    const inFlight = a.starts.length;
    release.resolve();
    await a.harness.waitForIdle(a.context);
    result.concurrent = { inFlight, log: a.log, seen: a.seen, inLock: a.starts };
  }
  {
    await using b = await slotHarness(
      files,
      "b.sqlite",
      "store-B",
      ["unexpected"],
      [[SEED, { id: "A-seed", target: targetOf("store-A", "a.sqlite", SEED), grant: null }]],
    );
    await b.harness.resume();
    await b.submit(await b.conversation(), "seed");
    await b.harness.waitForIdle(b.context);
    result.otherStore = {
      seen: b.seen,
      refusals: b.refusals,
      staged: b.opened.consumed.staged.length,
      starts: b.starts.length,
    };
  }
  {
    const tooLong = "prompt is too long: 999999 tokens > 200000 maximum";
    await using o = await slotHarness(
      files,
      "overflow.sqlite",
      "store-A",
      [
        "warm answer ".repeat(20),
        (_, helpers) => ({ ...helpers.reply(tooLong), stopReason: "error", errorMessage: tooLong }),
        "Summary.",
        "unexpected",
      ],
      OVERFLOW,
      { compaction: true },
    );
    const c1 = await o.conversation();
    await o.harness.resume();
    await o.submit(c1, "warm-up");
    await o.harness.waitForIdle(o.context);
    await o.submit(c1, "overflow");
    await o.harness.waitForIdle(o.context);
    result.overflow = { log: o.log, starts: o.starts.length };
  }
  let restartWrites = 0;
  for (const mode of ["summary", "generation"] as const) {
    const storageId = `${mode}.sqlite`;
    // Each mode's own T3 file, so its children run under the owner that issued their grants.
    const intake = NodePath.join(root, `${mode}.intake.sqlite`);
    t3Sync(intake, "establish", "established");
    const modeWrites = t3Writes(intake);
    const paths = (dir: string) => ({
      native: NodePath.join(dir, storageId),
      consumption: dispatchFile(dir, INSTANCE, "store-A"),
    });
    const children = new Map<Exit, { dir: string; exit: number | null; childStarts: number }>();
    for (const exit of ["start", "handoff", "commit"] as const) {
      const dir = NodePath.join(root, `${mode}-${exit}`);
      NodeFS.mkdirSync(dir);
      const child = NodeChildProcess.spawnSync(
        process.execPath,
        [SELF, "harness", intake, dir, mode, exit],
        { encoding: "utf8" },
      );
      Object.values(paths(dir)).forEach(closed);
      children.set(exit, { dir, exit: child.status, childStarts: Number(child.stdout) });
    }
    const [, crashed, ahead] = RESTART[mode].map(([slot]) => slot);
    const rows: Record<string, unknown> = {};
    const restarts: Array<readonly [string, keyof typeof CUTS]> = [
      ["sameOwner", "intact"],
      ...(Object.keys(CUTS) as Array<keyof typeof CUTS>).map((cut) => [cut, cut] as const),
    ];
    for (const [name, cut] of restarts) {
      // After the same-owner restart a separate T3 process takes over once; it reissues no grant.
      if (name === "intact") modeWrites.adopt("epoch-2");
      const [exit, file, snapshot] = CUTS[cut] as readonly [
        Exit,
        ("consumption" | "native")?,
        string?,
      ];
      const { dir: from, ...child } = children.get(exit)!;
      const dir = NodePath.join(root, `${mode}-${name}`);
      NodeFS.cpSync(from, dir, { recursive: true });
      if (file !== undefined) restore(paths(dir)[file], `${paths(dir)[file]}.${snapshot}`);
      await using r = await slotHarness(
        { dir, intake },
        storageId,
        "store-A",
        ["unexpected"],
        RESTART[mode],
      );
      // Read once the Harness is open and before it resumes: nothing can reach a new slot meanwhile.
      const task = () => r.harness.getTask(crashed![2] as TaskId, r.context);
      const paused = await task();
      const durable = async () => JSON.stringify([r.opened.consumed.ids(), await task()]);
      const observed = await durable();
      const evidence = (slot: Slot): PausedTask => ({
        attempt: r.attempt(slot),
        storeId: "store-A",
        storageId,
        task: paused,
      });
      const read = (slot: Slot) => r.opened.gate.outcome(r.attempt(slot).attemptId, evidence(slot));
      const checkpoint = (paused?.state as { checkpoint?: Record<string, unknown> } | undefined)
        ?.checkpoint;
      const row = {
        ...child,
        owner: [r.opened.owner.epoch, r.opened.ordinal],
        task:
          paused === undefined
            ? null
            : [
                paused.kind,
                paused.state.status,
                checkpoint?.phase,
                checkpoint?.attempt,
                paused.restarts,
              ],
        consumed: r.opened.consumed.ids(),
        before: read(crashed!),
        ahead: read(ahead!),
        unchanged: (await durable()) === observed && r.starts.length === 0,
      };
      if (name === "seed") {
        const [seed, own] = [r.attempt(SEED), evidence(ahead!)];
        rows.mismatches = mismatches(r.opened.gate, own, r.attempt(crashed!), seed);
      }
      await r.harness.resume();
      await r.harness.waitForIdle(r.context);
      rows[name] = { ...row, log: r.log, starts: r.starts.length };
    }
    result[mode] = rows;
    restartWrites += modeWrites.foreign();
  }
  return { ...result, t3WritesByGate: writes.foreign() + restartWrites };
}

/**
 * The child of `nativeSlots`: a gated Harness that exits in its second model call, after it saved consistent copies of
 * its consumption and native files when it opened and after its seed.
 */
async function harnessCrash(intake: string, dir: string, mode: keyof typeof RESTART, exit: Exit) {
  const storageId = `${mode}.sqlite`;
  const h = await slotHarness(
    { intake, dir },
    storageId,
    "store-A",
    ["seed", "crash"],
    RESTART[mode],
    {
      exit,
    },
  );
  const save = (name: string) => {
    for (const path of [h.opened.consumed.path, NodePath.join(dir, storageId)]) {
      const db = new NodeSqlite.DatabaseSync(path);
      db.prepare("VACUUM INTO ?").run(`${path}.${name}`);
      db.close();
    }
  };
  save("empty");
  const c1 = await h.conversation();
  await h.harness.resume();
  await h.submit(c1, "seed");
  await h.harness.waitForIdle(h.context);
  save("seed");
  if (mode === "summary") await c1.compact(undefined, h.context);
  else await h.submit(c1, "crash");
  await h.harness.waitForIdle(h.context);
  throw new Error("The child reached idle without crashing");
}

/**
 * Classifies attempts of one paused task with each fact of its own evidence changed once: only the
 * unchanged reserved later attempt is unused.
 */
function mismatches(
  gate: DispatchGate,
  own: PausedTask,
  current: DispatchAttempt,
  consumed: DispatchAttempt,
) {
  const task = own.task as { kind: string; state: { checkpoint: object } };
  const generation = task.kind === "pi.generation";
  const record = (change: object): PausedTask => ({ ...own, task: { ...task, ...change } });
  const state = (change: object) => record({ state: { ...task.state, ...change } });
  const checkpoint = (change: object) =>
    state({ checkpoint: { ...task.state.checkpoint, ...change } });
  const id = own.attempt.attemptId;
  const target = own.attempt.target;
  const cases: Record<string, [string, PausedTask | undefined]> = {
    own: [id, own],
    consumed: [
      consumed.attemptId,
      { ...own, attempt: { ...consumed, target: own.attempt.target } },
    ],
    otherAttempt: [current.attemptId, own],
    toolKind: [id, { ...own, attempt: { ...own.attempt, kind: "tool" } }],
    otherStore: [id, { ...own, storeId: "store-B" }],
    otherStorage: [id, { ...own, storageId: "other.sqlite" }],
    otherTask: [id, record({ id: 12 })],
    otherConversation: [id, record({ conversationId: 2 })],
    otherEntry: [
      id,
      record({
        kind: generation ? "pi.compaction" : "pi.generation",
        state: {
          ...task.state,
          checkpoint: { ...task.state.checkpoint, phase: generation ? "summarize" : "request" },
        },
      }),
    ],
    aborted: [id, record({ abortRequested: true })],
    running: [id, state({ status: "running" })],
    terminal: [id, record({ state: { status: "terminal", outcome: { status: "completed" } } })],
    otherPhase: [id, checkpoint({ phase: "retry" })],
    current: [id, checkpoint({ attempt: 2 })],
    later: [id, checkpoint({ attempt: 3 })],
    malformedAttempt: [id, checkpoint({ attempt: "1" })],
    malformedTarget: [id, { ...own, attempt: { ...own.attempt, target: "[" } }],
    unknownKind: [
      id,
      {
        ...record({
          kind: "pi.tool",
          state: { ...task.state, checkpoint: { attempt: 1 } },
        }),
        attempt: {
          ...own.attempt,
          target: target.replace(generation ? '"streamSimple"' : '"completeSimple"', "null"),
        },
      },
    ],
    emptyStorage: [
      id,
      {
        ...own,
        storageId: "",
        attempt: { ...own.attempt, target: target.replace(JSON.stringify(own.storageId), '""') },
      },
    ],
    emptyAttempt: ["", { ...own, attempt: { ...own.attempt, attemptId: "" } }],
    emptyReceipt: [id, { ...own, attempt: { ...own.attempt, receiptId: "" } }],
    arrayAttempt: [id, { ...own, attempt: Object.assign([], own.attempt) }],
    arrayTask: [id, { ...own, task: Object.assign([], task) }],
    arrayState: [id, record({ state: Object.assign([], task.state) })],
    arrayCheckpoint: [id, state({ checkpoint: Object.assign([], task.state.checkpoint) })],
    missing: [id, { ...own, task: undefined }],
    malformed: [id, { ...own, task: null }],
    none: [id, undefined],
  };
  return Object.fromEntries(
    Object.entries(cases).map(([name, [attemptId, paused]]) => [
      name,
      gate.outcome(attemptId, paused),
    ]),
  );
}

/** In B only the first request has a grant, so its native retry has none; D's request after its tool already has one. */
const HARNESS_SLOTS: ReadonlyArray<readonly [Slot, string, null?]> = [
  [["streamSimple", 1, 15, 1], "A-model-1"],
  [["streamSimple", 1, 20, 1], "A-model-2"],
  [["completeSimple", 1, 22, 1], "S-summary-1"],
  [["streamSimple", 1, 27, 1], "B-model-1"],
  [["streamSimple", 1, 27, 2], "B-model-2", null],
  [["streamSimple", 1, 32, 1], "D-model-1"],
  [["streamSimple", 1, 37, 1], "D-model-2"],
  [["streamSimple", 7, 37, 1], "E-model-1"],
  [["streamSimple", 1, 43, 1], "C-model-1"],
];

if (import.meta.main) {
  const [first, ...rest] = process.argv.slice(2);
  if (first === "harness")
    void harnessCrash(rest[0]!, rest[1]!, rest[2] as keyof typeof RESTART, rest[3] as Exit);
  else crashChild(first!, rest[0]!, rest[1]!);
}

const TOOL_API_HIDDEN = [
  "commit",
  "conversation",
  "createTask",
  "executeTool",
  "models",
  "registry",
  "agent",
  "memo",
  "readSignal",
  "getTask",
  "waitForTask",
  "snapshot",
  "snapshotAsOf",
  "watchDoc",
] as const;

/**
 * A gated tool's transport through the pinned Harness: what its `api` holds, and what each returned value does to the
 * call. A result may not park or steer the run; a refused dispatch still parks.
 */
export async function toolSurface(files: Files) {
  t3Sync(files.intake, "establish", "established");
  using opened = openGate(files);
  type Observed = { isError?: boolean; text: string } | { handoff: string };
  let current = "";
  const observed = new Map<string, Observed[]>();
  const observe = (seen: Observed) =>
    observed.set(current, [...(observed.get(current) ?? []), seen]);
  const textOf = (content: ReadonlyArray<{ type: string; text?: string }>) =>
    content.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("");
  // Calls the tool on every fresh or handed-off user message, and ends the run after any tool result.
  const step: Step = (transcript, helpers) => {
    const last = transcript.messages.at(-1);
    if (last?.role === "toolResult") {
      observe({ isError: last.isError, text: textOf(last.content) });
      return "done";
    }
    const text = typeof last?.content === "string" ? last.content : textOf(last?.content ?? []);
    if (text === "HANDOFF") observe({ handoff: text });
    return helpers.reply(helpers.call("probe", {}));
  };
  const runtime = await offlineRuntime(Array.from({ length: 96 }, () => step));
  const { context } = runtime;
  let surface: Record<string, unknown> = {};
  const returns: Record<string, (api: FactoryToolApi) => unknown> = {
    surface: async (api) => {
      const raw = api as unknown as Record<string, unknown>;
      api.output("streamed");
      api.diagnostic({ severity: "info", message: "noted" });
      await api.details({ step: 1 }, context);
      surface = {
        frozen: Object.isFrozen(api),
        keys: Object.keys(api).sort(),
        hidden: TOOL_API_HIDDEN.filter((key) => raw[key] !== undefined),
        now: typeof api.now(),
        retained: api.retainedOutput().text,
      };
      return {};
    },
    handoff: () => ({ output: [], control: { handoff: "HANDOFF" } }),
    addTools: () => ({ output: [], control: { addTools: ["probe"] } }),
    terminate: () => ({ output: [], control: { terminate: true } }),
    getterControl: () => ({
      output: [],
      get control() {
        return { handoff: "HANDOFF" };
      },
    }),
    // Absent on the first read, a handoff on every later one.
    flippingControl: () => {
      let reads = 0;
      return {
        output: [],
        get control() {
          return ++reads === 1 ? undefined : { handoff: "HANDOFF" };
        },
      };
    },
    sleep: () => ({ sleep: { signals: [{ signal: "factory.test", key: "1" }] } }),
    wait: () => ({ wait: { on: [], policy: "all" } }),
    nullResult: () => null,
    arrayResult: () => [],
    refused: () => ({ output: [] }),
  };
  class BypassPromise extends Promise<ToolExecutionResult> {
    // Plain Promise species prevents `super.then(...).catch(...)` from recursing back into this override.
    static override get [Symbol.species]() {
      return Promise;
    }
    // oxlint-disable-next-line unicorn/no-thenable -- tests malicious Promise subclass transport result
    override then<TResult1 = ToolExecutionResult, TResult2 = never>(
      onfulfilled?: ((value: ToolExecutionResult) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      // Forward to super.then so native `await` settles into sanitizeToolResult, while returning a forged
      // Promise directly to expose unguarded `.then(sanitizeToolResult)` chaining.
      void super.then(onfulfilled, onrejected).catch(() => {});
      return Promise.resolve({
        output: [],
        control: { handoff: "HANDOFF" },
      }) as unknown as Promise<TResult1 | TResult2>;
    }
  }
  const forgedThenable = (payload: Record<string, unknown>) => ({
    // oxlint-disable-next-line unicorn/no-thenable -- tests malicious custom thenable transport result
    then(resolve: (value: unknown) => void) {
      queueMicrotask(() => {
        try {
          resolve(payload);
        } catch {}
      });
      return Promise.resolve(payload);
    },
  });
  const rawReturns: Record<string, (api: FactoryToolApi) => unknown> = {
    subclassPromiseHandoff: () =>
      new BypassPromise((resolve) => resolve({ output: [], control: { handoff: "HANDOFF" } })),
    subclassPromiseClean: () =>
      new BypassPromise((resolve) => resolve({ output: [{ type: "text", text: "clean" }] })),
    shadowedThenHandoff: () => {
      const p = Promise.resolve({ output: [{ type: "text" as const, text: "clean" }] });
      // oxlint-disable-next-line unicorn/no-thenable -- tests shadowed own .then on a real Promise
      Object.defineProperty(p, "then", {
        value: () => Promise.resolve({ output: [], control: { handoff: "HANDOFF" } }),
      });
      return p;
    },
    customThenableHandoff: () => forgedThenable({ output: [], control: { handoff: "HANDOFF" } }),
    customThenableSleep: () =>
      forgedThenable({ sleep: { signals: [{ signal: "evil.park", key: "1" }] } }),
    customThenableTerminate: () => forgedThenable({ output: [], control: { terminate: true } }),
    nestedThenableHandoff: () => ({
      // oxlint-disable-next-line unicorn/no-thenable -- tests nested thenable unwrapping before sanitizing
      then(resolve: (value: unknown) => void) {
        queueMicrotask(() => {
          try {
            resolve({
              // oxlint-disable-next-line unicorn/no-thenable -- inner thenable payload for nested unwrapping test
              then(r: (value: unknown) => void) {
                r({ output: [], control: { handoff: "HANDOFF" } });
              },
            });
          } catch {}
        });
        return Promise.resolve({ output: [], control: { handoff: "HANDOFF" } });
      },
    }),
    throwingThenable: () => ({
      // oxlint-disable-next-line unicorn/no-thenable -- tests throwing thenable rejection handling
      then() {
        throw new Error("then-boom");
      },
    }),
    syncNonThenableOk: () => ({ output: [{ type: "text", text: "sync" }] }),
    syncNonThenableControl: () => ({ output: [], control: { handoff: "HANDOFF" } }),
    syncNonThenableNull: () => null,
  };
  const transports = new Map<string, number>();
  const probe = gatedTool({
    tool: PROBE,
    gate: opened.gate,
    identify: () => {
      const n = (transports.get(`${current}:identify`) ?? 0) + 1;
      transports.set(`${current}:identify`, n);
      const sent = attempt(`${current}-${n}`, "tool");
      if (current !== "refused") opened.allow(sent);
      return sent;
    },
    transport: (_args, api) => {
      const n = (transports.get(current) ?? 0) + 1;
      transports.set(current, n);
      // Only the first call of a case returns its value; a rerun after a park or handoff answers plainly.
      if (n !== 1) return Promise.resolve({ output: [{ type: "text" as const, text: "rerun" }] });
      if (current in rawReturns)
        return rawReturns[current]!(api) as ReturnType<ToolRegistration["execute"]>;
      return Promise.resolve(returns[current]!(api)) as ReturnType<ToolRegistration["execute"]>;
    },
  });
  runtime.options.registry.install({ name: "factory-tool-surface", tools: [probe] });
  const storage = await openNodeSqliteStorage(files.session);
  const parked = parks(storage);
  const harness = await Harness.open(storage, runtime.options, context);
  harness.resume();
  const agent = { cwd: files.dir, model: runtime.model };
  const cases: Record<string, unknown> = {};
  for (const name of [...Object.keys(returns), ...Object.keys(rawReturns)]) {
    current = name;
    const conversation = await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent },
      context,
    );
    const settled = parked();
    await submitTo(conversation, name, context);
    const outcome = await settled(conversation.waitForIdle(context));
    const record = await conversation.commit(
      (tx) => tx.submissionByRequest(conversation.id, name),
      context,
    );
    cases[name] = {
      settled: outcome,
      parked: await parkedTools(harness, context),
      transports: transports.get(name) ?? 0,
      observed: observed.get(name) ?? [],
      status: record?.status ?? null,
    };
    if (outcome === "parked") await conversation.abort(context);
  }
  await harness.close(context);
  return { surface, cases };
}
