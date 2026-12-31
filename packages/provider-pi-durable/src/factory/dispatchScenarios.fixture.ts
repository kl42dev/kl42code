// @effect-diagnostics nodeBuiltinImport:off -- drives the Factory dispatch gate over real F1, SQLite and Harness files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import {
  Harness,
  defineTool,
  type HarnessOptions,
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
  type ConsumptionStore,
  type DispatchAttempt,
  type DispatchGate,
  type DispatchGrant,
} from "./FactoryDispatch.ts";
import { isPlacementRefusal, openPlacementControl } from "./PlacementFence.ts";
import { INSTANCE, controlLock, controlRows, t3, t3Sync } from "./placementScenarios.fixture.ts";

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
    instanceId?: string;
    lease?: () => "held" | "lost";
    now?: () => number;
  } = {},
) {
  const instanceId = options.instanceId ?? INSTANCE;
  const grants = new Map<string, DispatchGrant>();
  const control = openPlacementControl({
    controlPath: files.intake,
    instanceId,
    generation: 0,
    lease: { check: options.lease ?? (() => "held") },
  });
  const consumed = consumptionStore(NodePath.join(files.dir, `${instanceId}.dispatch.sqlite`));
  const gate = openDispatchGate({
    control,
    store: consumed.store,
    owner: OWNER,
    grant: (attemptId) => grants.get(attemptId),
    now: options.now ?? (() => 0),
  });
  return {
    gate,
    control,
    grants,
    consumed,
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
      ? error.reason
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
  t3Sync(files.intake, "accept", "established");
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
    otherInstance: (() => {
      Reflect.set(opened.control, "instanceId", "factory-instance-2");
      const result = send("other-instance", { instanceId: "factory-instance-2" });
      Reflect.set(opened.control, "instanceId", INSTANCE);
      return result;
    })(),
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
    invalidOwner: outcome(() =>
      openDispatchGate({
        control: opened.control,
        store: opened.consumed.store,
        owner: { ...OWNER, epoch: "" },
        grant: () => undefined,
        now: () => 0,
      }),
    ),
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
 * Each of the three entry points with an attempt and a matching grant for the other kind, or for generation 7 while the
 * control is bound at 0, and once correctly. Staging, consumption and starts are counted directly.
 */
export async function entryPoints(files: Files) {
  t3Sync(files.intake, "accept", "established");
  const writes = t3Writes(files.intake);
  const cases = [
    ["stream", "tool", 0],
    ["complete", "tool", 0],
    ["tool", "model", 0],
    ["stream", "model", 7],
    ["complete", "model", 7],
    ["tool", "tool", 7],
    ["stream", "model", 0],
    ["complete", "model", 0],
    ["tool", "tool", 0],
  ] as const;
  const results = [];
  for (const [index, [entry, kind, generation]] of cases.entries()) {
    using opened = openGate(files);
    Reflect.set(opened.control, "generation", generation);
    const sent = attempt(`entry-${index}`, kind);
    opened.grants.set(sent.attemptId, grantOf(sent, { generation }));
    let starts = 0;
    let lock: string | undefined;
    const settled = await settle(() =>
      enter(
        opened.gate,
        entry,
        () => sent,
        () => {
          starts++;
          lock = controlLock(files.intake);
        },
      ),
    );
    results.push({
      entry,
      kind,
      generation,
      settled,
      staged: opened.consumed.staged.length,
      consumed: opened.consumed.ids().filter((id) => id === sent.attemptId).length,
      starts,
      lock,
    });
  }
  using opened = openGate(files);
  const tool = attempt("tool-throws", "tool");
  opened.grants.set(tool.attemptId, grantOf(tool));
  const fail = () => {
    throw new Error("transport failed");
  };
  const failedTool = async (identify: () => DispatchAttempt) => {
    const park = (await enter(opened.gate, "tool", identify, fail)) as {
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

const settle = async (run: () => Promise<unknown>) => {
  try {
    const park = ((await run()) as { sleep?: { checkpoint?: { refused?: string } } } | undefined)
      ?.sleep;
    return park === undefined ? "started" : `parked: ${park.checkpoint?.refused}`;
  } catch (error) {
    return reasonOf(error);
  }
};

/** A finished stream for an offline handoff that does not need a model. */
const fakeStream = () =>
  ({ result: () => Promise.resolve({ role: "assistant" }) }) as unknown as ReturnType<
    Models["streamSimple"]
  >;

const NO_MODEL = {} as Parameters<Models["streamSimple"]>[0];
const PROBE = {
  name: "probe",
  description: "Offline fixture only",
  parameters: { type: "object", properties: {} },
};

/** One call through the adapter that owns `entry`, to an offline transport that only records its start. */
function enter(
  gate: DispatchGate,
  entry: Entry,
  identify: () => DispatchAttempt,
  start: () => void,
) {
  if (entry === "tool") {
    const transport = () => (start(), Promise.resolve({ output: [] }));
    const tool = gatedTool({ tool: PROBE, gate, identify, transport });
    return tool.execute({}, {} as Parameters<ToolRegistration["execute"]>[1], {} as never);
  }
  const transport = () => (start(), fakeStream());
  const models = gatedModels({ gate, getModel: () => undefined, identify, transport });
  return entry === "stream"
    ? Promise.resolve(models.streamSimple(NO_MODEL, { messages: [] }))
    : models.completeSimple(NO_MODEL, { messages: [] });
}

type Runtime = Awaited<ReturnType<typeof offlineRuntime>>;
type InLock = { readonly providerCalls: number };

/**
 * The adapter over the offline faux provider, recording inside T3's lock how many provider calls the handoff started.
 * Only for offline fixtures: no real provider is proven to start its request before `streamSimple` returns.
 */
async function offlineModels(
  gate: DispatchGate,
  runtime: Runtime,
  identify: Parameters<typeof gatedModels>[0]["identify"],
  onStart: (seen: InLock) => void,
) {
  // The faux provider itself, never pi-ai's `Models.streamSimple`, which starts it only after returning.
  const provider = runtime.options.models.getProvider(runtime.model.provider)!;
  const { normalizeContext } = (await importFromPin(
    "@earendil-works/pi-ai",
    "dist/utils/transcript.js",
  )) as {
    normalizeContext: (context: StreamArgs[1]) => Parameters<typeof provider.streamSimple>[1];
  };
  const catalog = runtime.options.models;
  return gatedModels({
    gate,
    getModel: (id, modelId) => catalog.getModel(id, modelId),
    identify,
    transport: (model, context, options) => {
      const before = runtime.calls();
      const stream = provider.streamSimple(model, normalizeContext(context), options);
      onStart({ providerCalls: runtime.calls() - before });
      return stream;
    },
  });
}

/** An actual F1 Stop from a second process at each cut around one start of the offline provider. */
export async function stopCuts(files: Files) {
  const cuts = ["pre-reservation", "staged", "inside", "dispatch-first"] as const;
  for (const cut of cuts) t3Sync(files.intake, "accept", cut, cut);
  const writes = t3Writes(files.intake);
  const results: Record<string, unknown> = {};
  for (const cut of cuts) {
    const runtime = await offlineRuntime(["first", "second"]);
    const model = runtime.options.models.getModel(runtime.model.provider, runtime.model.modelId)!;
    using opened = openGate(files, { instanceId: cut });
    const starts: Array<{ attempt: string; generation: unknown; lock: string } & InLock> = [];
    const at: Record<string, unknown> = {};
    let next = attempt(`${cut}-0`);
    const models = await offlineModels(
      opened.gate,
      runtime,
      () => next,
      (seen) =>
        starts.push({
          attempt: next.attemptId,
          generation: generationOf(files.intake, cut),
          ...seen,
          lock: controlLock(files.intake),
        }),
    );
    const streams: Array<ReturnType<Models["streamSimple"]>> = [];
    const send = (id: string) => {
      next = attempt(id);
      opened.grants.set(id, grantOf(next, { instanceId: cut }));
      return outcome(() => streams.push(models.streamSimple(model, { messages: [] })));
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
    const first = send(`${cut}-1`);
    if (cut === "inside" || cut === "dispatch-first") {
      at.stop = writes.stop("stop", cut);
      // Before any await, so a start deferred past the lock would still be missing here.
      at.providerCallsAtStop = runtime.calls();
    }
    results[cut] = {
      first,
      next: send(`${cut}-2`),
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
if (import.meta.main) crashChild(process.argv[2]!, process.argv[3]!, process.argv[4]!);

/** The worker dies before consumption, after it and after the handoff; a new process can never start it again. */
export function crashCuts(files: Files) {
  t3Sync(files.intake, "accept", "established");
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
const RAW = ["providers", "credentials", "modelsStore", "authContext", "setProvider"];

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
  t3Sync(files.intake, "accept", "established");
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
    const sent = attempt(`${key}-${n}`, kind === "tool" ? "tool" : "model");
    if (!(phase === "B" && n > 1) && !(phase === "D" && kind === "tool"))
      opened.grants.set(sent.attemptId, grantOf(sent));
    return sent;
  };
  const inLock: Array<InLock & { lock: string }> = [];
  const models = await offlineModels(
    logged,
    runtime,
    ({ operation }) => identify(operation === "stream" ? "model" : "summary"),
    (seen) => inLock.push({ ...seen, lock: controlLock(files.intake) }),
  );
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
      for (const read of ["getProvider", "getProviders"] as const)
        toolApiModels.push(
          outcome(() => (api.models[read] as (id: string) => unknown)(runtime.model.provider)),
        );
      return Promise.resolve({ output: [{ type: "text" as const, text: "probe output" }] });
    },
  );
  runtime.options.registry.install({ name: "factory-dispatch", tools: [probe] });
  const storage = await openNodeSqliteStorage(files.session);
  const parked = parks(storage);
  const options = {
    ...runtime.options,
    models,
    settings: {
      ...runtime.options.settings,
      afterFailedRun: "keep" as const,
      compaction: { enabled: false, keepRecentTokens: 1 },
    },
  };
  const harness = await Harness.open(storage, options, context);
  const agent = { cwd: files.dir, model: runtime.model };
  const c1 = await harness.root(context, { agent });
  const c2 = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, context);
  const submit = (conversation: typeof c1, request: string) =>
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
  phase = "S";
  await c1.compact(undefined, context);
  await harness.waitForIdle(context);
  phase = "B";
  await submit(c1, "B");
  await harness.waitForIdle(context);
  phase = "D";
  opened.grants.set("D-model-2", grantOf(attempt("D-model-2")));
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
  phase = "E";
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
  const reopened = await Harness.open(await openNodeSqliteStorage(files.session), options, context);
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
        (record.state as { checkpoint: { checkpoint?: unknown } }).checkpoint.checkpoint,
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
  transport: ToolRegistration["execute"],
) {
  return gatedTool({ tool, gate, identify, transport });
}
