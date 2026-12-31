// @effect-diagnostics nodeBuiltinImport:off -- drives the Factory dispatch gate over real F1, SQLite and Harness files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { Harness, defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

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

type Files = { readonly dir: string; readonly intake: string; readonly session: string };
const SELF = NodeURL.fileURLToPath(import.meta.url);
const OWNER = { workerId: "worker-1", epoch: "epoch-1", storeId: "store-1" };

/** The daemon's own consumption store as a disposable SQLite file. F4a owns the eventual catalog schema. */
function consumptionStore(path: string) {
  const db = new NodeSqlite.DatabaseSync(path, { timeout: 0 });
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
      return "staged";
    },
    commit: () => db.exec("COMMIT"),
    rollback: () => db.exec("ROLLBACK"),
    find,
  };
  return {
    path,
    store,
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
  generation: 0,
  expiresAt: 1_000,
  revoked: false,
  ...change,
});

function openGate(
  files: Pick<Files, "dir" | "intake">,
  options: { instanceId?: string; lease?: () => "held" | "lost"; now?: () => number } = {},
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
    generation: 0,
    grant: (attemptId) => grants.get(attemptId),
    now: options.now ?? (() => 0),
  });
  return {
    gate,
    grants,
    consumed,
    [Symbol.dispose]: () => {
      consumed.close();
      control.close();
    },
  };
}

const reasonOf = (error: unknown) =>
  isDispatchRefusal(error) || isPlacementRefusal(error)
    ? error.reason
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
  using opened = openGate(files, { lease: () => lease, now: () => 500 });
  const starts: Array<{ attempt: string; lock: string }> = [];
  const send = (id: string, change: Partial<DispatchGrant> | null = {}, handoff?: () => void) => {
    const sent = attempt(id);
    if (change !== null) opened.grants.set(id, grantOf(sent, change));
    return outcome(() =>
      opened.gate.dispatch(sent, () => {
        starts.push({ attempt: id, lock: controlLock(files.intake) });
        handoff?.();
      }),
    );
  };
  const result = {
    open: send("open"),
    repeated: send("open"),
    missing: send("missing", null),
    revoked: send("revoked", { revoked: true }),
    expired: send("expired", { expiresAt: 500 }),
    otherReceipt: send("other-receipt", { receiptId: "receipt-2" }),
    otherKind: send("other-kind", { kind: "tool" }),
    otherTarget: send("other-target", { target: "c1/open" }),
    otherWorker: send("other-worker", { workerId: "worker-2" }),
    staleEpoch: send("stale-epoch", { epoch: "epoch-0" }),
    otherStore: send("other-store", { storeId: "store-0" }),
    laterGeneration: send("later-generation", { generation: 1 }),
    leaseLost: ((lease = "lost"), send("lease-lost")),
    grantedLater: ((lease = "held"), send("missing")),
    handoffThrows: send("throws", {}, () => {
      throw new Error("transport refused");
    }),
    throwsRepeated: send("throws"),
  };
  return {
    ...result,
    starts,
    consumed: opened.consumed.ids(),
    outcomes: ["open", "missing", "revoked", "throws", "lease-lost"].map((id) =>
      opened.gate.outcome(id),
    ),
    lockAfter: controlLock(files.intake),
    t3WritesByGate: writes.foreign(),
  };
}

/** An actual F1 Stop from a second process at each cut around one handoff. */
export function stopCuts(files: Files) {
  const cuts = ["pre-reservation", "staged", "inside", "dispatch-first"] as const;
  for (const cut of cuts) t3Sync(files.intake, "accept", cut, cut);
  const writes = t3Writes(files.intake);
  const results: Record<string, unknown> = {};
  for (const cut of cuts) {
    using opened = openGate(files, { instanceId: cut });
    const starts: Array<{ attempt: string; generation: unknown; lock: string }> = [];
    const at: Record<string, unknown> = {};
    const send = (id: string) => {
      const sent = attempt(id);
      opened.grants.set(id, grantOf(sent));
      return outcome(() =>
        opened.gate.dispatch(sent, () =>
          starts.push({
            attempt: id,
            generation: generationOf(files.intake, cut),
            lock: controlLock(files.intake),
          }),
        ),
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
            })
          : { [Symbol.dispose]: () => {} };
    const first = send(`${cut}-1`);
    if (cut === "inside" || cut === "dispatch-first") at.stop = writes.stop("stop", cut);
    results[cut] = {
      first,
      next: send(`${cut}-2`),
      at,
      starts,
      consumed: opened.consumed.ids(),
      outcome: opened.gate.outcome(`${cut}-1`),
    };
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
  opened.gate.dispatch(sent, () => {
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
    const retry = outcome(() => reopened.gate.dispatch(sent, () => starts.push(point)));
    return [point, { ...children[index], before, retry, after: reopened.gate.outcome(point) }];
  });
  return { ...Object.fromEntries(results), starts, t3WritesByGate: writes.foreign() };
}

/** The pinned Harness with every model, summary and tool dispatch behind the gate, retries enabled on purpose. */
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
  const logged: DispatchGate = {
    ...opened.gate,
    dispatch: (sent, handoff) => {
      try {
        const result = opened.gate.dispatch(sent, handoff);
        log.push([sent.attemptId, "started"]);
        return result;
      } catch (error) {
        log.push([sent.attemptId, reasonOf(error)]);
        throw error;
      }
    },
  };
  // T3 grants each attempt it expects; within B only the first request, so a native retry has none.
  let phase = "A";
  const counts = new Map<string, number>();
  const identify = (kind: string) => {
    const key = `${phase}-${kind}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const sent = attempt(`${key}-${n}`, kind === "tool" ? "tool" : "model");
    if (phase !== "B" || n === 1) opened.grants.set(sent.attemptId, grantOf(sent));
    return sent;
  };
  const models = gatedModels(
    runtime.options.models,
    logged,
    ({ entry }) => identify(entry === "stream" ? "model" : "summary"),
    (model, transcript, options) => runtime.options.models.streamSimple(model, transcript, options),
  );
  let toolStarts = 0;
  runtime.options.registry.install({
    name: "factory-dispatch",
    tools: [
      gatedTool(
        defineTool({
          name: "probe",
          description: "Offline fixture only",
          parameters: { type: "object", properties: {} },
          execute: () => Promise.reject(new Error("ungated probe")),
        }),
        logged,
        () => identify("tool"),
        () => {
          toolStarts++;
          return Promise.resolve({ output: [{ type: "text" as const, text: "probe output" }] });
        },
      ),
    ],
  });
  const storage = await openNodeSqliteStorage(files.session);
  const harness = await Harness.open(
    storage,
    {
      ...runtime.options,
      models,
      settings: {
        ...runtime.options.settings,
        afterFailedRun: "keep",
        compaction: { enabled: false, keepRecentTokens: 1 },
      },
    },
    context,
  );
  const c1 = await harness.root(context, { agent: { cwd: files.dir, model: runtime.model } });
  const submit = (request: string) =>
    c1.commit(
      (tx) =>
        c1.submit(tx, {
          type: "input",
          requestId: request,
          content: request,
          whenBusy: "followUp",
          onAbort: "keep",
        }),
      context,
    );
  await harness.resume();
  await submit("A");
  await harness.waitForIdle(context);
  phase = "S";
  await c1.compact(undefined, context);
  await harness.waitForIdle(context);
  phase = "B";
  await submit("B");
  await harness.waitForIdle(context);
  phase = "C";
  await submit("C");
  await entered.promise;
  const lockWhilePending = controlLock(files.intake);
  const stop = await writes.stopAwaited("stop-1");
  pending.resolve();
  await harness.waitForIdle(context);
  const status = async (request: string) => {
    const record = await c1.commit((tx) => tx.submissionByRequest(c1.id, request), context);
    return record === undefined
      ? null
      : `${record.status}${"reason" in record ? `:${String(record.reason)}` : ""}`;
  };
  const result = {
    log,
    ungated: [
      "stream",
      "complete",
      "streamDeferred",
      "fetchDeferred",
      "cancelDeferred",
      "classify",
    ].map((key) => outcome(() => (Reflect.get(models, key) as () => unknown)())),
    reads:
      models.getModel(runtime.model.provider, runtime.model.modelId)?.id === runtime.model.modelId,
    toolStarts,
    providerCalls: runtime.calls(),
    consumed: opened.consumed.ids(),
    lockWhilePending,
    stop,
    submissions: { A: await status("A"), B: await status("B"), C: await status("C") },
  };
  await harness.close(context);
  return { ...result, t3WritesByGate: writes.foreign() };
}
