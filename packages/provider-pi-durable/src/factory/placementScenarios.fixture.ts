// @effect-diagnostics nodeBuiltinImport:off -- drives disposable Factory writer and T3 Stop processes over real SQLite files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import {
  AgentDoc,
  defineDoc,
  defineTool,
  Harness,
  type HarnessOptions,
  type Storage,
  type SubmissionId,
  type Tx,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { offlineRuntime } from "../testkit/nativeFixture.ts";
import { controlProof, releaseCoreDigest } from "./FactoryControlProof.ts";
import { admitsFreshInput, type InterruptedRun } from "./NativeRelease.ts";
import {
  openFencedHarness,
  openFencedSqliteStorage,
  openPlacementControl,
  isPlacementRefusal,
  pairedStorage,
  type PlacementBinding,
  type PlacementControl,
  type PlacementLease,
} from "./PlacementFence.ts";

// Scenarios start hundreds of Node processes that load the same modules; compiling them once halves the CPU cost.
process.env.NODE_COMPILE_CACHE ??= NodePath.join(NodeOS.tmpdir(), "t3-factory-compile-cache");
const WORKER = NodeURL.fileURLToPath(new URL("./placementWorker.fixture.ts", import.meta.url));
// The authoritative v2 intake writer, run in its own process as T3 would.
export const INTAKE_STORE = new URL(
  "../../../../apps/server/src/factory/FactoryIntakeStore.ts",
  import.meta.url,
);
export const SERVER_DIR = NodeURL.fileURLToPath(
  new URL("../../../../apps/server/", import.meta.url),
);
export const INSTANCE = "factory-instance";
/** The storage `fixtureFiles` names and `establish` records its owner's comparison of. */
export const FIXTURE_STORAGE = "session";

export function fixtureFiles() {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fence-")));
  return {
    dir,
    intake: NodePath.join(dir, "intake.sqlite"),
    session: NodePath.join(dir, "session.sqlite"),
    /** What the trusted resolver names the session store; a worker opens it fenced under this ID. */
    storageId: FIXTURE_STORAGE,
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}
type Files = ReturnType<typeof fixtureFiles>;

const T3_SCRIPT = `
const [url, path, op, instanceId, key, extra] = process.argv.slice(1);
if (process.env.T3_NO_WAIT) {
  // A Stop that would have to wait for the control lock fails at once instead.
  const { DatabaseSync } = await import("node:sqlite");
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN IMMEDIATE") exec.call(this, "PRAGMA busy_timeout = 0");
    return exec.call(this, sql);
  };
}
const { open } = await import(url);
const Effect = await import("effect/Effect");
// A resolve takes its settled task IDs; a stop or resume may name another actor, session or release.
const extras = JSON.parse(extra || "[]");
const actor = { kind: "person", id: extras.actorId ?? "person-1" };
const limits = { maxReceipts: 64, maxBytes: 1 << 20 };
const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const store = yield* open(path);
  const accept = () => store.accept({ environmentId: "env", sourceNamespace: "source", requestId: key, instanceId,
    factoryId: "factory", revisionId: "revision", targetReservation: "main", delivery: "followUp",
    body: key, attachments: [], actor });
  const control = yield* store.inspect(instanceId);
  const generation = control.stops.find((stop) => stop.stopId === key)?.generation;
  const tasks = Array.isArray(extras) ? extras : [];
  // A pass must name every store T3 already knows; one the caller did not report is covered with no run.
  const covering = function* (given) {
    const known = yield* store.interruptedRuns(instanceId);
    const named = new Set(given.map((group) => group.storageId));
    return [...given, ...(known.stores ?? []).filter((id) => !named.has(id))
      .map((storageId) => ({ storageId, coverage: "complete", runs: [] }))];
  };
  switch (op) {
    case "stop":
      return yield* store.stop(instanceId, key, actor);
    case "establish": {
      yield* accept();
      const adopted = yield* store.adoptOwner(instanceId, { epoch: "epoch-1", expectedOrdinal: 0 });
      // The owner's own comparison of the one store it places into, through the real API.
      const ready = yield* store.recordDeliveryReadiness({ instanceId, storageId: extras.storageId ?? "session",
        owner: adopted.owner, limits, facts: [] });
      return ready.outcome === "ready" ? adopted : { outcome: "unready", ready: ready.outcome };
    }
    case "adopt":
      return yield* store.adoptOwner(instanceId, { epoch: key, expectedOrdinal: control.owner?.ordinal ?? 0 });
    case "ready":
      return yield* store.recordDeliveryReadiness({ instanceId, storageId: key, owner: control.owner, limits,
        facts: [] });
    case "resolve":
      return yield* store.resolveStop(instanceId, tasks.length > 0
        ? { kind: "settled", owner: control.owner, stopId: key, generation, settledTaskIds: tasks }
        : { kind: "absent", owner: control.owner, stopId: key, generation }, yield* covering([]));
    case "observe":
      return yield* store.recordInterrupted(instanceId, control.owner, key, yield* covering(extras.report));
    case "resume":
      return yield* store.resume({ instanceId, stopId: key, generation, releaseId: extras.releaseId ?? "release-" + key,
        authority: { kind: "person", actorId: actor.id, sessionId: extras.sessionId ?? "session-1" } });
    case "claim": {
      const { receipt } = yield* store.accept(extras.envelope);
      return { receipt, claim: yield* store.claim(receipt, extras.owner, extras.limits) };
    }
    case "call":
      return yield* store[key](...extras);
    default:
      return yield* accept();
  }
})).pipe(Effect.catch((error) => Effect.succeed({ outcome: "failed", errcode: error.cause?.errcode }))));
process.stdout.write(JSON.stringify(result));
`;

type T3Op =
  | "accept"
  | "establish"
  | "stop"
  | "adopt"
  | "ready"
  | "resolve"
  | "resume"
  | "claim"
  | "observe"
  | "call";
type T3Result = { outcome: string; stop?: { generation: number }; errcode?: number };
const t3Args = (intake: string, op: T3Op, key: string, instanceId: string, extra = "") => [
  "--input-type=module",
  "-e",
  T3_SCRIPT,
  INTAKE_STORE.href,
  intake,
  op,
  instanceId,
  key,
  extra,
];

/**
 * One v2 T3 operation in a separate process, named by `op` and keyed by `key`: `establish` adopts `epoch-1` and records
 * its comparison of `session` (or `extra.storageId`), `observe` records `extra.report` as an open observation, `call`
 * runs store method `key` on `extra`. Every Stop resolution and observation covers each store T3 already knows.
 */
export function t3(intake: string, op: T3Op, key: string, instanceId = INSTANCE, extra?: string) {
  return new Promise<T3Result>((resolve, reject) =>
    NodeChildProcess.execFile(
      process.execPath,
      t3Args(intake, op, key, instanceId, extra),
      { cwd: SERVER_DIR },
      (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(JSON.parse(stdout))),
    ),
  );
}

/** `t3`, blocking this process until the separate T3 process has committed, to cut inside a synchronous window. */
export function t3Sync(intake: string, op: T3Op, key: string, instanceId = INSTANCE, wait = true) {
  const stdout = NodeChildProcess.execFileSync(
    process.execPath,
    t3Args(intake, op, key, instanceId),
    {
      cwd: SERVER_DIR,
      encoding: "utf8",
      env: wait ? process.env : { ...process.env, T3_NO_WAIT: "1" },
    },
  );
  return JSON.parse(stdout) as T3Result;
}

/**
 * The J1 report of a recovered run in an unbound conversation, which J1 cannot attribute: every input keyless, with
 * the type and status its native row holds in `tx`.
 */
export async function keylessReport(tx: Tx, interrupted: InterruptedRun) {
  const { inputs, queued, unsafeContext, ...run } = interrupted;
  const items = async (ids: ReadonlyArray<SubmissionId>) => {
    const found = [];
    for (const id of ids) {
      const row = await tx.submission(id);
      if (row === undefined) throw new Error(`Missing submission ${id}`);
      found.push({
        kind: "unattributed" as const,
        nativeSubmissionId: id as number,
        type: row.type,
        status: row.status,
      });
    }
    return found;
  };
  return {
    storageId: run.storageId,
    run: { ...run, toolCalls: run.toolCalls.map(({ entry, id, name }) => ({ entry, id, name })) },
    interrupted: await items(inputs),
    queued: await items(queued),
    effects: run.toolCalls.length > 0 ? ("possible" as const) : ("none-recorded" as const),
    ...(unsafeContext && { unsafeContext }),
  };
}
export type KeylessReport = Awaited<ReturnType<typeof keylessReport>>;

/** The release core of a keyless report's run: what the fence must find T3 recorded for it. */
export const reportCore = ({ run, interrupted, effects }: KeylessReport) =>
  releaseCoreDigest(run, {
    reason: run.reason,
    last: run.last,
    target: null,
    inputs: interrupted.map(({ nativeSubmissionId, type, status }) => ({
      kind: "keyless" as const,
      nativeSubmissionId,
      type,
      status,
    })),
    toolCalls: run.toolCalls,
    effects,
  });

let observed = 0;
/** T3 records `reports` of one store as its current owner's open observation `id`, through the real API. */
export function recordRuns(
  intake: string,
  reports: ReadonlyArray<KeylessReport>,
  instanceId = INSTANCE,
  id = `observation-${++observed}`,
) {
  const storageId = reports[0]!.storageId;
  const report = [{ storageId, coverage: "complete", runs: reports }];
  return t3(intake, "observe", id, instanceId, JSON.stringify({ report }));
}

const EVIDENCE_SCRIPT = `
const [evidence, control, path, instanceId, storageId, extra] = process.argv.slice(1);
const { checkRunEvidence } = await import(evidence);
const { fileIdentity } = await import(control);
const { DatabaseSync } = await import("node:sqlite");
const { reporter, report } = JSON.parse(extra);
const db = new DatabaseSync(path, { readOnly: true });
db.exec("BEGIN");
const { store_incarnation } = db.prepare("SELECT store_incarnation FROM factory_intake_meta").get();
const file = { identity: fileIdentity(path), storeIncarnation: store_incarnation };
const result = checkRunEvidence({ db, path, file, instanceId, storageId, reporter, report });
db.exec("ROLLBACK");
db.close();
process.stdout.write(JSON.stringify(result));
`;

/** T3's read-only check of one J1 run report by `reporter`, in a separate process on its own snapshot. */
export function t3RunEvidence(
  intake: string,
  instanceId: string,
  storageId: string,
  evidence: { readonly reporter: unknown; readonly report: unknown },
) {
  const args = [
    "--input-type=module",
    "-e",
    EVIDENCE_SCRIPT,
    new URL("../../../../apps/server/src/factory/FactoryRunEvidence.ts", import.meta.url).href,
    new URL("./FactoryControlProof.ts", import.meta.url).href,
    intake,
    instanceId,
    storageId,
    JSON.stringify(evidence),
  ];
  return new Promise<{ outcome: string } & Record<string, unknown>>((resolve, reject) =>
    NodeChildProcess.execFile(
      process.execPath,
      args,
      { cwd: SERVER_DIR },
      (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(JSON.parse(stdout))),
    ),
  );
}

export const HISTORY_LIMIT = 10_000;

/** The instance's whole current history, observed as the daemon would persist it. Test-only: never a proof of itself. */
export function markOf(intake: string, instanceId = INSTANCE) {
  const db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
  try {
    db.exec("BEGIN");
    const store = db.prepare("SELECT store_incarnation FROM factory_intake_meta").get();
    const seen = controlProof(db, String(store?.store_incarnation)).continuityOf(
      instanceId,
      null,
      HISTORY_LIMIT,
    );
    if (seen.outcome !== "continuous") throw new Error(`Unobservable fixture: ${seen.outcome}`);
    return seen.latest;
  } finally {
    db.close();
  }
}

/** The binding a writer takes from T3's adoption: the store incarnation, the instance's current owner and history. */
export function bindingOf(
  intake: string,
  instanceId = INSTANCE,
  generation = 0,
  lease: PlacementLease = { check: () => "held" },
  storageId: PlacementBinding["storageId"] = FIXTURE_STORAGE,
): PlacementBinding {
  const db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
  try {
    const owner = db
      .prepare(
        "SELECT owner_epoch, owner_ordinal FROM factory_intake_instance WHERE instance_id = ?",
      )
      .get(instanceId);
    return {
      controlPath: intake,
      instanceId,
      storageId,
      storeIncarnation: String(
        db.prepare("SELECT store_incarnation FROM factory_intake_meta").get()?.store_incarnation,
      ),
      ownerEpoch: String(owner?.owner_epoch),
      ownerOrdinal: Number(owner?.owner_ordinal),
      generation,
      lease,
      observed: markOf(intake, instanceId),
      historyLimit: HISTORY_LIMIT,
    };
  } finally {
    db.close();
  }
}

/** Whether T3 could take its Stop write lock right now, without waiting. */
export function controlLock(intake: string) {
  const db = new NodeSqlite.DatabaseSync(intake, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    return "free";
  } catch (error) {
    if ((error as { errcode?: number }).errcode === 5) return "busy";
    throw error;
  } finally {
    db.close();
  }
}

/** Every control row T3 owns, for proving the writer changed none. */
export function controlRows(intake: string) {
  const db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
  try {
    return JSON.stringify(
      [
        "meta",
        "instance",
        "receipt",
        "envelope",
        "stop",
        "owner",
        "resolution",
        "release",
        "delivery",
        "readiness",
        "observation",
        "run_store",
        "run",
        "run_receipt",
        "run_sighting",
      ].map((table) => db.prepare(`SELECT * FROM factory_intake_${table} ORDER BY 1`).all()),
    );
  } finally {
    db.close();
  }
}

type Event = { event: string } & Record<string, unknown>;
type Message = { reply?: number; result?: unknown; error?: string; event?: string };

/** A Factory writer process; every reply and event arrives in its stdout order. */
export async function startWorker(files: Files, instanceId = INSTANCE) {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      WORKER,
      JSON.stringify({
        dir: files.dir,
        intake: files.intake,
        session: files.session,
        storageId: files.storageId,
        instanceId,
      }),
    ],
    { stdio: ["ignore", "pipe", "inherit", "ipc"] },
  );
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => resolve(code)),
  );
  const replies = new Map<number, PromiseWithResolvers<unknown>>();
  const events: Event[] = [];
  const waiting: Array<{ name: string; deferred: PromiseWithResolvers<Event> }> = [];
  NodeReadline.createInterface({ input: child.stdout! }).on("line", (line) => {
    const message = JSON.parse(line) as Message;
    if (message.reply !== undefined) {
      const deferred = replies.get(message.reply)!;
      replies.delete(message.reply);
      if (message.error === undefined) deferred.resolve(message.result);
      else deferred.reject(new Error(message.error));
      return;
    }
    const index = waiting.findIndex((waiter) => waiter.name === message.event);
    if (index === -1) events.push(message as Event);
    else waiting.splice(index, 1)[0]!.deferred.resolve(message as Event);
  });
  let nextId = 0;
  const worker = {
    pid: child.pid,
    call<T = unknown>(cmd: string, args: Record<string, unknown> = {}) {
      const deferred = Promise.withResolvers<unknown>();
      replies.set(++nextId, deferred);
      child.send({ id: nextId, cmd, ...args });
      return deferred.promise as Promise<T>;
    },
    next(name: string) {
      const index = events.findIndex((event) => event.event === name);
      if (index !== -1) return Promise.resolve(events.splice(index, 1)[0]!);
      const deferred = Promise.withResolvers<Event>();
      waiting.push({ name, deferred });
      return deferred.promise;
    },
    /** Ends the process as a crash would: no close, no checkpoint, locks dropped by the OS. */
    async kill() {
      child.kill("SIGKILL");
      return exited;
    },
    async exit() {
      child.send({ id: ++nextId, cmd: "exit" });
      return exited;
    },
    [Symbol.asyncDispose]: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    },
  };
  await worker.next("ready");
  return worker;
}
export type Worker = Awaited<ReturnType<typeof startWorker>>;

export function fifo(files: Files, name: string) {
  const path = NodePath.join(files.dir, name);
  NodeChildProcess.execFileSync("mkfifo", [path]);
  return path;
}

type Refused = { reason: string; writes: string[]; calls: string[] };
const refusal = async (worker: Worker) => {
  const event = (await worker.next("refused")) as unknown as Refused;
  return {
    reason: event.reason,
    writes: [
      ...new Set(event.writes.filter((write) => write.startsWith("s") || write.startsWith("t"))),
    ],
    calls: event.calls,
  };
};
const open = (worker: Worker, options: Record<string, unknown> = {}) =>
  worker.call("open", { generation: 0, gated: [], failing: [], ...options });

/** A1 and A2 run in two conversations of one instance with B1 and B2 queued; T3 commits Stop before A1 ends. */
export async function stopBeforePromotion(files: Files) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A1", "B1", "C"], c2: ["A2", "B2"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A1", "A2"] });
  const conversations = {
    c1: await first.call("create", { name: "c1" }),
    c2: await first.call("create", { name: "c2" }),
  };
  const submitted: Record<string, unknown> = {};
  submitted.A1 = await first.call("submit", { conversation: "c1", request: "A1" });
  await first.call("resume");
  await first.next("entered");
  submitted.A2 = await first.call("submit", { conversation: "c2", request: "A2" });
  await first.next("entered");
  submitted.B1 = await first.call("submit", { conversation: "c1", request: "B1" });
  submitted.B2 = await first.call("submit", { conversation: "c2", request: "B2" });
  const stop = await t3(files.intake, "stop", "stop-1");
  const stopped = controlRows(files.intake);
  await first.call("release", { label: "A1" });
  const promotion = await refusal(first);
  await first.exit();

  await using second = await startWorker(files);
  const scheduling = await open(second, { conversations });
  const reopened = await second.call("state", requests);
  await second.call("settle");
  const settled = await second.call("state", requests);
  const idleSubmit = await second.call("submit", { conversation: "c1", request: "C" });
  const idleRefusal = await refusal(second);
  await second.exit();

  await using third = await startWorker(files);
  await open(third, { conversations });
  await third.call("settle");
  const release = await third.call("submit", {
    conversation: "c2",
    request: "release",
    kind: "continue",
  });
  const releaseRefusal = await refusal(third);
  await third.exit();

  await using last = await startWorker(files);
  await open(last, { conversations });
  return {
    submitted,
    generation: stop.stop?.generation,
    promotion,
    scheduling,
    reopened,
    settled,
    idleSubmit,
    idleRefusal,
    release,
    releaseRefusal,
    final: await last.call("state", requests),
    controlUnchanged: controlRows(files.intake) === stopped,
  };
}

/** A ends and B is placed under an open instance; T3 commits Stop before B's generation is reserved. */
export async function promotionBeforeStop(files: Files) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  const submitted: Record<string, unknown> = {};
  submitted.A = await first.call("submit", { conversation: "c1", request: "A" });
  await first.call("resume");
  await first.next("entered");
  submitted.B = await first.call("submit", { conversation: "c1", request: "B" });
  await first.call("holdPlacement", { request: "B" });
  await first.call("release", { label: "A" });
  await first.next("placed");
  await t3(files.intake, "stop", "stop-1");
  const stopped = controlRows(files.intake);
  await first.call("release", { label: "placement" });
  const reservation = await refusal(first);
  await first.exit();

  await using second = await startWorker(files);
  await open(second, { conversations });
  const reopened = await second.call("state", requests);
  await second.call("settle");
  const settled = await second.call("state", requests);
  const release = await second.call("submit", {
    conversation: "c1",
    request: "release",
    kind: "continue",
  });
  const releaseRefusal = await refusal(second);
  await second.exit();

  await using last = await startWorker(files);
  await open(last, { conversations });
  await last.call("settle");
  return {
    submitted,
    reservation,
    reopened,
    settled,
    release,
    releaseRefusal,
    final: await last.call("state", requests),
    controlUnchanged: controlRows(files.intake) === stopped,
  };
}

/**
 * Stop holds A's run and queued B. The paused writer settles A, T3 resolves and a person resumes; a writer still bound
 * before that Stop places nothing, and only one rebound at the released generation places B.
 */
export async function resumeAfterStop(files: Files) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.call("resume");
  await first.next("entered");
  await first.call("submit", { conversation: "c1", request: "B" });
  await t3(files.intake, "stop", "stop-1");
  await first.call("release", { label: "A" });
  const promotion = await refusal(first);
  await first.exit();

  await using second = await startWorker(files);
  await open(second, { conversations });
  const settledTasks = await second.call<string[]>("settle");
  const resolved = await t3(
    files.intake,
    "resolve",
    "stop-1",
    INSTANCE,
    JSON.stringify(settledTasks),
  );
  const resumed = await t3(files.intake, "resume", "stop-1");
  const stale = await second.call("submit", {
    conversation: "c1",
    request: "release",
    kind: "continue",
  });
  const staleRefusal = await refusal(second);
  await second.exit();

  await using third = await startWorker(files);
  await open(third, { conversations, generation: 1 });
  // T3 records A's interrupted run, as it must before anything of this store is placed again.
  const [run] = (await third.call<{ interrupted: InterruptedRun[] }>("recover")).interrupted;
  if (run === undefined) throw new Error("Missing interrupted run");
  await recordRuns(files.intake, [await third.call<KeylessReport>("report", { run })]);
  const released = controlRows(files.intake);
  await third.call("resume");
  const release = await third.call<{ outcome: string }>("releaseQueued", {
    permission: {
      storageId: run.storageId,
      permissionId: "release-1",
      actor: { kind: "person", id: "person-1" },
      instanceId: INSTANCE,
      epoch: "epoch-1",
      authority: { kind: "released", stopId: "stop-1", generation: 1 },
      interrupted: run,
    },
  });
  await third.call("idle");
  return {
    promotion,
    settledTasks: settledTasks.length,
    resolved: resolved.outcome,
    resumed: resumed.outcome,
    stale,
    staleRefusal,
    released: release.outcome,
    rebound: await third.call("state", requests),
    controlUnchanged: controlRows(files.intake) === released,
  };
}

type PassiveCase =
  | "abortOnNewerStop"
  | "abortAfterTakeover"
  | "editHeld"
  | "editAfterResume"
  | "editAfterLeaseLoss"
  | "editAfterTakeover"
  | "mixedHeld"
  | "adoptBeforeLock"
  | "adoptAtCommit";

/**
 * Stop holds A's run with B and C queued and the writer crashes. A paused writer bound before that Stop then marks A's
 * abort, or settles A, reopens, and edits B and cancels C in one commit, after the change `kind` names.
 */
export async function passiveAfterStop(files: Files, kind: PassiveCase) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B", "C"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  for (const request of ["A", "B", "C"]) {
    await first.call("submit", { conversation: "c1", request });
    if (request === "A") {
      await first.call("resume");
      await first.next("entered");
    }
  }
  await t3(files.intake, "stop", "stop-1");
  await first.kill();

  const abort = kind.startsWith("abort");
  let settled: string[] = [];
  if (!abort) {
    await using settling = await startWorker(files);
    await open(settling, { conversations });
    settled = await settling.call<string[]>("settle");
    await settling.exit();
  }
  await using writer = await startWorker(files);
  await open(writer, { conversations });
  const gate = fifo(files, "gate");
  if (kind.endsWith("Takeover")) await t3(files.intake, "adopt", "epoch-2");
  if (kind === "abortOnNewerStop") await t3(files.intake, "stop", "stop-2");
  if (kind === "editAfterLeaseLoss") await writer.call("lease", { state: "lost" });
  if (kind === "editAfterResume") {
    await t3(files.intake, "resolve", "stop-1", INSTANCE, JSON.stringify(settled));
    await t3(files.intake, "resume", "stop-1");
  }
  await writer.call("locks");
  await writer.call("state", requests);
  const barrier = {
    adoptBeforeLock: { path: files.intake, sql: "BEGIN IMMEDIATE", when: "before" },
    adoptAtCommit: { path: files.session, sql: "COMMIT", when: "before" },
  }[kind as string];
  if (barrier !== undefined) await writer.call("barrier", { barrier: { ...barrier, fifo: gate } });
  let before = controlRows(files.intake);
  const write = writer.call(abort ? "abort" : "passive", {
    conversation: "c1",
    write: kind === "mixedHeld",
  });
  const competing: unknown[] = [];
  // The barrier event precedes the write's reply, so this race is decided by the worker's output order.
  const reached = barrier && Promise.race([writer.next("barrier").then(() => true), write]);
  if ((await reached) === true) {
    const { outcome, errcode } = t3Sync(files.intake, "adopt", "epoch-2", INSTANCE, false);
    competing.push(errcode === undefined ? outcome : { outcome, errcode });
    before = controlRows(files.intake);
    NodeFS.writeFileSync(gate, "go");
  }
  const result: Record<string, unknown> = { settled: settled.length, outcome: await write };
  if (result.outcome !== "applied") {
    result.refused = await refusal(writer);
    result.latched = await writer.call(abort ? "abort" : "passive", { conversation: "c1" });
  }
  result.locks = await writer.call("locks");
  result.controlUnchanged = controlRows(files.intake) === before;
  if (kind === "adoptAtCommit")
    competing.push((await t3(files.intake, "adopt", "epoch-2")).outcome);
  await writer.exit();

  await using reader = await startWorker(files);
  await open(reader, { conversations });
  return {
    ...result,
    ...(competing.length > 0 ? { competing } : {}),
    reopened: await reader.call("state", requests),
    detail: await reader.call("detail", { conversation: "c1" }),
  };
}

/**
 * One idle submit with the writer paused inside its commit. `inside` and `committed` crash it while it holds T3's lock,
 * before and after the native COMMIT. `native` stalls it holding only the native write lock while T3 commits Stop.
 */
export async function lockWindow(files: Files, point: "inside" | "committed" | "native") {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A"] } };
  const barrier = {
    inside: { path: files.intake, sql: "BEGIN IMMEDIATE", when: "after" },
    committed: { path: files.intake, sql: "ROLLBACK", when: "before" },
    native: { path: files.session, sql: "BEGIN IMMEDIATE", when: "after" },
  }[point];
  const gate = fifo(files, "gate");
  await using first = await startWorker(files);
  await open(first);
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("barrier", { barrier: { ...barrier, fifo: gate } });
  const submit = first.call("submit", { conversation: "c1", request: "A" });
  await first.next("barrier");
  const lockAtBarrier = controlLock(files.intake);
  let outcome: Record<string, unknown>;
  if (point === "native") {
    await t3(files.intake, "stop", "stop-1");
    NodeFS.writeFileSync(gate, "go");
    outcome = { submitted: await submit, refused: await refusal(first) };
    await first.exit();
  } else {
    await first.kill();
    outcome = { lockAfterExit: controlLock(files.intake) };
    await t3(files.intake, "stop", "stop-1");
  }
  const stopped = controlRows(files.intake);
  await using second = await startWorker(files);
  await open(second, { conversations });
  const reopened = await second.call("state", requests);
  await second.call("settle");
  return {
    lockAtBarrier,
    ...outcome,
    reopened,
    settled: await second.call("state", requests),
    controlUnchanged: controlRows(files.intake) === stopped,
  };
}

/**
 * One idle submit on a real fenced Harness by each writer in turn: an owner with no record, the same owner after it
 * recorded another store, its successor before its own record, and that successor after recording this store.
 */
export async function readinessAtCommit(files: Files) {
  await t3(files.intake, "accept", "seed");
  await t3(files.intake, "adopt", "epoch-1");
  const requests = { requests: { c1: ["A"] } };
  let conversations: Record<string, unknown> | undefined;
  const writer = async (generation = 0) => {
    await using worker = await startWorker(files);
    await open(worker, { generation, ...(conversations && { conversations }) });
    conversations ??= { c1: await worker.call("create", { name: "c1" }) };
    const submitted = (await worker.call("submit", { conversation: "c1", request: "A" })) as {
      error?: string;
    };
    if (submitted.error !== undefined) {
      const refused = submitted.error === "PlacementRefusal" ? await refusal(worker) : undefined;
      await worker.exit();
      return { submitted, refused };
    }
    await worker.call("resume");
    await worker.call("idle");
    const state = await worker.call("state", requests);
    await worker.exit();
    return { state };
  };
  const unready = await writer();
  const otherStore = (await t3(files.intake, "ready", "other")).outcome;
  const wrongStore = await writer();
  await t3(files.intake, "adopt", "epoch-2");
  const successor = await writer();
  const registered = (await t3(files.intake, "ready", FIXTURE_STORAGE)).outcome;
  const placed = await writer();
  return {
    unready,
    otherStore,
    wrongStore,
    successor,
    registered,
    placed,
  };
}

/** A failed run keeps B queued on an idle conversation; a manual compaction already running places its summary after Stop. */
export async function compactionAfterStop(files: Files) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["seed", "A", "B"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A", "compaction"], failing: ["A"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("submit", { conversation: "c1", request: "seed" });
  await first.call("resume");
  await first.call("idle");
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.next("entered");
  await first.call("submit", { conversation: "c1", request: "B" });
  await first.call("release", { label: "A" });
  await first.call("idle");
  const beforeStop = await first.call("state", requests);
  await first.call("compact", { conversation: "c1" });
  await first.next("entered");
  await t3(files.intake, "stop", "stop-1");
  const stopped = controlRows(files.intake);
  await first.call("release", { label: "compaction" });
  const summary = await refusal(first);
  await first.exit();

  await using second = await startWorker(files);
  await open(second, { conversations });
  await second.call("settle");
  return {
    beforeStop,
    summary,
    settled: await second.call("state", requests),
    controlUnchanged: controlRows(files.intake) === stopped,
  };
}

/**
 * A conversation-owned compaction finishes after `c1`'s run ended with `B` kept (and `c2` idle).
 * The fence refuses placing `B` without that failure's release (or `"unsafe-context"` when a
 * summary already covered the run), while sibling `c2` still admits and answers `Z`.
 */
export async function compactionAfterFailure(
  files: Files,
  shape: "model-error" | "turn-limit" | "unsafe-model-error",
) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["seed", "A", "B"], c2: ["Z"] } };
  const unsafe = shape === "unsafe-model-error";
  const turnLimit = shape === "turn-limit";
  await using first = await startWorker(files);
  await open(first, {
    tools: ["A"],
    replay: "unsafe",
    ...(turnLimit
      ? { toolGated: ["A"], gated: ["compaction"] }
      : unsafe
        ? { gated: ["A+tool"], failing: ["A+tool"] }
        : { gated: ["A+tool", "compaction"], failing: ["A+tool"] }),
  });
  const conversations = {
    c1: await first.call("create", { name: "c1", ...(turnLimit && { maxTurns: 1 }) }),
    c2: await first.call("create", { name: "c2" }),
  };
  await first.call("submit", { conversation: "c1", request: "seed" });
  await first.call("resume");
  await first.call("idle");
  await first.call("submit", { conversation: "c1", request: "A", ...(unsafe && { pad: 4000 }) });
  const gate = (await first.next("entered")).label;
  if (unsafe) await first.call("compacted", { conversation: "c1" });
  await first.call("submit", { conversation: "c1", request: "B" });
  await first.call("release", { label: gate });
  await first.call("idle");
  const before = await first.call("state", requests);
  const siblingAdmits = await first.call("admits", { conversation: "c2" });
  await first.call("compact", { conversation: "c1" });
  if (!unsafe) {
    await first.next("entered");
    await first.call("release", { label: "compaction" });
  }
  const failed = await first.call("idle").then(
    () => false,
    () => true,
  );
  const summary = failed ? (await refusal(first)).reason : "not-refused";
  await first.exit();

  await using second = await startWorker(files);
  await open(second, { conversations });
  await second.call("settle");
  const settled = await second.call("state", requests);
  await second.call("resume");
  await second.call("submit", { conversation: "c2", request: "Z" });
  await second.call("idle");
  const afterSibling = await second.call("state", requests);
  return { before, siblingAdmits, summary, settled, afterSibling };
}

const zeroFloor = { generation: 0, releasedGeneration: 0, ownerOrdinal: 0, lastSequence: 0 };

/** Admission decisions of the control boundary alone, over T3-written and deliberately damaged intake files. */
export async function controlMatrix(files: Files) {
  await t3(files.intake, "establish", "established");
  await t3(files.intake, "accept", "unowned", "unowned");
  await t3(files.intake, "accept", "unicode", "inst-\ufffd");
  const admitted: string[] = [];
  const first = bindingOf(files.intake);
  const attempt = (name: string, binding: Partial<PlacementBinding> = {}, checkOnly = false) => {
    try {
      const control = openPlacementControl({ ...first, ...binding });
      try {
        if (checkOnly) return control.check() ?? "admitted";
        control.admit(() => admitted.push(name));
        return "admitted";
      } finally {
        control.close();
      }
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    }
  };
  const rows = controlRows(files.intake);
  const mutable = { ...first, observed: { ...first.observed }, floor: { ...zeroFloor } };
  const opened = openPlacementControl(mutable);
  Object.assign(mutable, { instanceId: "unowned", ownerEpoch: "epoch-9", generation: 7 });
  Object.assign(mutable, { historyLimit: 0, floor: { ...zeroFloor, lastSequence: 99 } });
  Object.assign(mutable.observed, { sequence: 99, digest: "0".repeat(64) });
  const result: Record<string, unknown> = {
    open: attempt("open"),
    leaseLost: attempt("leaseLost", { lease: { check: () => "lost" } }),
    leaseThrows: attempt("leaseThrows", {
      lease: {
        check: () => {
          throw new Error("lease store unreadable");
        },
      },
    }),
    notEstablished: attempt("notEstablished", {
      instanceId: "unknown-instance",
      observed: markOf(files.intake, "unknown-instance"),
    }),
    noOwner: attempt("noOwner", {
      instanceId: "unowned",
      observed: markOf(files.intake, "unowned"),
    }),
    boundAhead: attempt("boundAhead", { generation: 1 }),
    ownerAhead: attempt("ownerAhead", { ownerOrdinal: 2 }),
    otherEpoch: attempt("otherEpoch", { ownerEpoch: "epoch-2" }),
    otherIncarnation: attempt("otherIncarnation", { storeIncarnation: "another-store" }),
    invalidGeneration: [-1, 0.5, NaN].map((generation) => attempt("invalid", { generation })),
    invalidOwner: [
      { ownerOrdinal: 0 },
      { ownerOrdinal: 1.5 },
      { ownerEpoch: " " },
      { storeIncarnation: "" },
    ].map((binding) => attempt("invalid", binding)),
    aliasedInstance: attempt("alias", { instanceId: "inst-\ud800" }),
    invalidProof: [
      { observed: null },
      { observed: { ...first.observed, digest: "not-a-digest" } },
      { observed: markOf(files.intake, "unowned") },
      { historyLimit: 0 },
      { floor: null },
      { floor: { ...zeroFloor, lastSequence: -1 } },
      { floor: { ...zeroFloor, releasedGeneration: 1 } },
      { floor: { ...zeroFloor, ownerOrdinal: 1 } },
      { floor: { ...zeroFloor, generation: 1 } },
      { floor: Object.assign([], zeroFloor) },
      { floor: { ...zeroFloor, lastSequence: Symbol("invalid") } },
      {
        floor: {
          ...zeroFloor,
          get lastSequence(): number {
            throw new Error("Unreadable floor");
          },
        },
      },
    ].map((binding) => attempt("invalid", binding as Partial<PlacementBinding>)),
    mutatedAfterOpen: (() => {
      opened.admit(() => admitted.push("mutatedAfterOpen"));
      opened.close();
      return "admitted";
    })(),
    checkLost: attempt("lost", { lease: { check: () => "lost" } }, true),
    checkThrows: attempt(
      "throws",
      {
        lease: {
          check: () => {
            throw new Error("offline");
          },
        },
      },
      true,
    ),
  };
  result.unchangedByChecks = controlRows(files.intake) === rows;

  const watcher = openPlacementControl(first);
  result.watcherBeforeStop = watcher.check() ?? "admits";
  await t3(files.intake, "stop", "stop-1");
  result.watcherAfterStop = watcher.check();
  result.staleBinding = attempt("staleBinding");
  result.currentBinding = attempt("currentBinding", { generation: 1 });
  const boundWhileHeld = openPlacementControl({ ...first, generation: 1 });
  await t3(files.intake, "resolve", "stop-1");
  result.resolvedButHeld = [attempt("resolved"), attempt("resolved", { generation: 1 })];
  await t3(files.intake, "resume", "stop-1");
  result.releasedOlderBinding = attempt("releasedOlderBinding");
  result.releasedExactBinding = attempt("releasedExactBinding", { generation: 1 });
  result.watcherAfterRelease = watcher.check();
  result.boundWhileHeldAfterRelease = boundWhileHeld.check() ?? "admits";
  await t3(files.intake, "adopt", "epoch-2");
  const current = { generation: 1, ownerEpoch: "epoch-2", ownerOrdinal: 2 };
  result.takeover = {
    previousOwner: attempt("previousOwner", { generation: 1 }),
    boundWhileHeld: boundWhileHeld.check(),
    olderOrdinal: attempt("olderOrdinal", { ...current, ownerOrdinal: 1 }),
    // A new owner places only after its own comparison; its predecessor's record is not its own.
    unregistered: attempt("unregistered", current),
    registered: (await t3(files.intake, "ready", FIXTURE_STORAGE)).outcome,
    adopted: attempt("adopted", current),
  };
  boundWhileHeld.close();
  await t3(files.intake, "accept", "after-takeover");
  const changed = controlRows(files.intake);

  // Damaged or older copies of the current file, each written in place on its own inode.
  const raw = new NodeSqlite.DatabaseSync(files.intake, { readOnly: true });
  const copy = (name: string, damage?: string) => {
    const path = NodePath.join(files.dir, `${name}.sqlite`);
    raw.exec(`VACUUM INTO '${path}'`);
    if (damage !== undefined) write(path, damage);
    return path;
  };
  const write = (path: string, sql: string) => {
    const db = new NodeSqlite.DatabaseSync(path, { enableForeignKeyConstraints: false });
    db.exec(sql);
    db.close();
  };
  const damaged = (name: string, sql?: string) =>
    attempt(name, { ...current, controlPath: copy(name, sql) });
  result.files = {
    exactCopy: damaged("exactCopy"),
    v1: damaged("v1", "PRAGMA user_version = 1"),
    unknownVersion: damaged("unknownVersion", "PRAGMA user_version = 3"),
    foreignId: damaged("foreignId", "PRAGMA application_id = 7"),
    extraTrigger: damaged(
      "extraTrigger",
      "CREATE TRIGGER extra AFTER INSERT ON factory_intake_stop BEGIN SELECT 1; END",
    ),
    droppedTable: damaged("droppedTable", "DROP TABLE factory_intake_delivery"),
    otherIncarnation: damaged(
      "otherIncarnation",
      "UPDATE factory_intake_meta SET store_incarnation = 'another-store'",
    ),
    stopMissing: damaged("stopMissing", "UPDATE factory_intake_instance SET last_generation = 2"),
    releaseMissing: damaged("releaseMissing", "DELETE FROM factory_intake_release"),
    scheduleAuthority: damaged(
      "scheduleAuthority",
      `UPDATE factory_intake_release SET authority_json = '{"kind":"schedule","actorId":"s","sessionId":"s"}'`,
    ),
    evidenceStop: damaged(
      "evidenceStop",
      "UPDATE factory_intake_resolution SET evidence_json = replace(evidence_json, 'stop-1', 'stop-9')",
    ),
    notDatabase: (() => {
      const path = NodePath.join(files.dir, "garbage.sqlite");
      NodeFS.writeFileSync(path, "not a database file at all, only text".repeat(64));
      return attempt("notDatabase", { ...current, controlPath: path });
    })(),
    otherStore: await (async () => {
      const path = NodePath.join(files.dir, "other-store.sqlite");
      await t3(path, "establish", "established");
      return attempt("otherStore", { ...current, controlPath: path, ownerEpoch: "epoch-1" });
    })(),
  };

  // Each handle remembers the highest generation, release, owner and sequence it saw on its file.
  // A fresh handle on the older file fails its history proof; a handle that saw the regression stays refused.
  const regressed = async (
    name: string,
    older: string,
    before?: (path: string) => Promise<unknown>,
    after?: string,
  ) => {
    const path = copy(name);
    const handle = openPlacementControl({ ...first, ...current, controlPath: path });
    const seen = [handle.check() ?? "admits"];
    if (before !== undefined) {
      await before(path);
      seen.push(handle.check() ?? "admits");
    }
    write(path, older);
    seen.push(handle.check() ?? "admits", attempt(name, { ...current, controlPath: path }));
    if (after !== undefined) {
      write(path, after);
      seen.push(handle.check() ?? "admits");
    }
    handle.close();
    return seen;
  };
  result.regressed = {
    generation: await regressed(
      "olderGeneration",
      "DELETE FROM factory_intake_stop WHERE generation = 2; UPDATE factory_intake_instance SET last_generation = 1",
      (path) => t3(path, "stop", "stop-2"),
    ),
    release: await regressed(
      "olderRelease",
      "DELETE FROM factory_intake_release; UPDATE factory_intake_instance SET released_generation = 0",
    ),
    owner: await regressed(
      "olderOwner",
      "DELETE FROM factory_intake_readiness WHERE owner_ordinal = 2; DELETE FROM factory_intake_owner WHERE ordinal = 2; UPDATE factory_intake_instance SET owner_ordinal = 1, owner_epoch = 'epoch-1'",
    ),
    sequence: await regressed(
      "olderSequence",
      "UPDATE factory_intake_instance SET last_sequence = last_sequence - 1",
      undefined,
      "UPDATE factory_intake_instance SET last_sequence = last_sequence + 1",
    ),
  };
  raw.close();

  // A real Stop from another process while admit holds the lock, and the lock held by another writer.
  const contended: Record<string, unknown> = {};
  const holder = openPlacementControl({ ...first, ...current });
  holder.admit(() => {
    contended.stopInAdmit = t3Sync(files.intake, "stop", "stop-2", INSTANCE, false);
    admitted.push("contended");
  });
  holder.close();
  const writer = new NodeSqlite.DatabaseSync(files.intake);
  writer.exec("BEGIN IMMEDIATE");
  contended.busy = withControlBegin(files.intake, () => attempt("busy", current));
  contended.invalid = withControlBegin(files.intake, () =>
    attempt("invalid", { ...current, ownerOrdinal: 0 }),
  );
  writer.exec("ROLLBACK");
  writer.close();
  contended.readOnlyHandle = withControlBegin(
    files.intake,
    () => attempt("downgraded", current),
    true,
  );
  const mode = NodeFS.statSync(files.intake).mode;
  NodeFS.chmodSync(files.intake, 0o444);
  try {
    contended.readOnly = attempt("read-only", current, true);
  } finally {
    NodeFS.chmodSync(files.intake, mode);
  }
  contended.unchangedByAdmit = controlRows(files.intake) === changed;
  contended.stopAfter = (await t3(files.intake, "stop", "stop-2")).stop?.generation;
  contended.heldAfter = attempt("heldAfter", current);
  result.contended = contended;

  const replacement = NodePath.join(files.dir, "replacement.sqlite");
  NodeFS.copyFileSync(files.intake, replacement);
  NodeFS.renameSync(replacement, files.intake);
  result.watcherAfterReplace = watcher.check();
  NodeFS.rmSync(files.intake);
  result.watcherAfterDelete = watcher.check();
  watcher.close();
  result.absent = attempt("absent", current);
  result.absentWithoutLease = attempt("absentLost", { lease: { check: () => "lost" } });
  result.absentWithInvalidOwner = attempt("absentInvalid", { ownerOrdinal: 0 });
  result.absentWithoutAuthority = attempt("absentBoth", {
    lease: { check: () => "lost" },
    observed: Object.assign([], first.observed),
  });
  result.absentStillAbsent = !NodeFS.existsSync(files.intake);
  result.directory = attempt("directory", { controlPath: files.dir });
  const foreign = new NodeSqlite.DatabaseSync(files.intake);
  foreign.exec("CREATE TABLE factory_intake_instance (instance_id TEXT, last_generation INTEGER)");
  foreign.prepare("INSERT INTO factory_intake_instance VALUES (?, 0)").run(INSTANCE);
  foreign.close();
  const foreignBytes = NodeFS.readFileSync(files.intake);
  result.foreign = attempt("foreign");
  result.foreignUnchanged = NodeFS.readFileSync(files.intake).equals(foreignBytes);
  result.admitted = admitted;
  return result;
}

// Exercise a busy writer without a timeout, or model a read-only handle despite a writable path, until `body` settles.
function withControlBegin<A>(path: string, body: () => A, readOnly = false): A {
  const prototype = NodeSqlite.DatabaseSync.prototype;
  const exec = prototype.exec;
  prototype.exec = function (this: NodeSqlite.DatabaseSync, sql: string) {
    if (sql !== "BEGIN IMMEDIATE" || this.location() !== path) return exec.call(this, sql);
    exec.call(this, "PRAGMA busy_timeout = 0");
    exec.call(this, sql);
    if (readOnly) exec.call(this, "PRAGMA query_only = ON");
  };
  const restore = () => {
    prototype.exec = exec;
  };
  let result: A;
  try {
    result = body();
  } catch (error) {
    restore();
    throw error;
  }
  if (result instanceof Promise) return result.finally(restore) as A;
  restore();
  return result;
}

// The stored ID's read; controlOf's bound probe of the same table stays part of every proof.
const READINESS_SQL = /^SELECT storage_id FROM factory_intake_readiness /;

/**
 * Readiness at each placement verdict of live handles bound to `left` or `right`: before T3 records the owner's
 * comparison, after it records `left`, under a Stop, after its Resume, after a takeover and after the record is lost out
 * of band. Each entry is [check, admit, release, settle], with the callbacks and readiness reads of each.
 */
export async function readinessMatrix(files: Files) {
  await t3(files.intake, "accept", "seed");
  await t3(files.intake, "adopt", "epoch-1");
  const first = bindingOf(files.intake, INSTANCE, 0, undefined, "left");
  const { storeIncarnation } = first;
  let reads = 0;
  let prepared = 0;
  const prototype = NodeSqlite.DatabaseSync.prototype;
  const prepare = prototype.prepare;
  prototype.prepare = function (this: NodeSqlite.DatabaseSync, sql: string) {
    if (this.location() === files.intake) {
      prepared++;
      if (READINESS_SQL.test(sql)) reads++;
    }
    return prepare.call(this, sql);
  } as typeof prepare;
  const handles: PlacementControl[] = [];
  const handle = (binding: Partial<PlacementBinding> = {}) => {
    const control = openPlacementControl({ ...first, ...binding });
    handles.push(control);
    return control;
  };
  const reason = (run: () => unknown) => {
    try {
      const refused = run();
      return typeof refused === "string" ? refused : "passed";
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    }
  };
  /** [outcome, callbacks run, readiness reads] of check, admit, release and settle on one handle. */
  const actions = (control: PlacementControl, epoch = "epoch-1") => {
    const claim = {
      instanceId: INSTANCE,
      storeIncarnation,
      epoch,
      authority: control.generation === 0 ? "open" : "released",
      generation: control.generation,
      ...(control.generation === 0 ? {} : { stopId: `stop-${control.generation}` }),
      // A run T3 never recorded: a release that passes every other check refuses `run-unrecorded`.
      conversationId: 1,
      taskId: 1,
      first: 1,
    };
    return (
      [
        () => control.check(),
        (run: () => void) => control.admit(run),
        (run: () => void) => control.release([claim])(run),
        (run: () => void) => control.settle(run),
      ] as const
    ).map((act) => {
      let calls = 0;
      reads = 0;
      const outcome = reason(() => act(() => void calls++));
      return [outcome, calls, reads];
    });
  };
  const rows = () => `${controlRows(files.intake)}${readinessRows(files.intake)}`;
  try {
    const left = handle();
    const right = handle({ storageId: "right" });
    const result: Record<string, unknown> = {};
    const before = rows();
    result.unregistered = { left: actions(left), right: actions(right) };
    result.unregisteredWrites = rows() !== before;
    result.registered = [
      (await t3(files.intake, "ready", "left")).outcome,
      (await t3(files.intake, "ready", "right")).outcome,
    ];
    // The same handles, opened before the record existed, read it at their next verdict.
    result.afterRegistration = { left: actions(left), right: actions(right) };
    // An advisory answer is a snapshot; the commit proves the record again under its own lock.
    const db = new NodeSqlite.DatabaseSync(files.intake);
    const lose = () =>
      db
        .prepare("DELETE FROM factory_intake_readiness WHERE instance_id = ? AND owner_ordinal = ?")
        .run(INSTANCE, 1);
    const advised = left.check() ?? "passed";
    lose();
    result.advisoryThenLost = [advised, reason(() => left.admit(() => {})), left.check()];
    result.reRegistered = (await t3(files.intake, "ready", "left")).outcome;
    // Statements the one verdict prepares: the primary-key read is the whole added cost.
    prepared = 0;
    left.admit(() => {});
    result.admitStatements = prepared;
    result.plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT storage_id FROM factory_intake_readiness WHERE instance_id = ? AND owner_ordinal = ?",
      )
      .all(INSTANCE, 1)
      .map((row) => row.detail);
    await t3(files.intake, "stop", "stop-1");
    result.underStop = { left: actions(left), right: actions(right) };
    await t3(files.intake, "resolve", "stop-1");
    await t3(files.intake, "resume", "stop-1");
    const rebound = handle({ generation: 1 });
    const reboundRight = handle({ generation: 1, storageId: "right" });
    result.afterResume = {
      left: actions(left),
      rebound: actions(rebound),
      right: actions(reboundRight),
    };
    await t3(files.intake, "adopt", "epoch-2");
    const successor = { generation: 1, ownerEpoch: "epoch-2", ownerOrdinal: 2 };
    const adopted = handle(successor);
    result.afterTakeover = { previous: actions(rebound), adopted: actions(adopted, "epoch-2") };
    result.successorRegistered = (await t3(files.intake, "ready", "left")).outcome;
    const unchanged = rows();
    result.successor = actions(adopted, "epoch-2");
    reads = 0;
    const opened = handle(successor);
    opened.observe();
    opened.highest();
    result.passiveReads = reads;
    result.placementWrites = rows() !== unchanged;
    db.close();
    return result;
  } finally {
    prototype.prepare = prepare;
    for (const control of handles) control.close();
  }
}

/**
 * Which control verdicts read T3's recorded runs, seen by a SQLite authorizer on each handle of the T3 file: only a
 * release's commit check and its advisory check, each under the fenced store. A claim for a run T3 recorded for
 * another store finds nothing here.
 */
export async function runReadScope(files: Files) {
  await t3(files.intake, "accept", "seed");
  await t3(files.intake, "adopt", "epoch-1");
  await t3(files.intake, "ready", "left");
  const binding = bindingOf(files.intake, INSTANCE, 0, undefined, "left");
  const run = (storageId: string, conversationId: number): KeylessReport => ({
    storageId,
    run: {
      storeIncarnation: binding.storeIncarnation,
      instanceId: INSTANCE,
      storageId,
      conversationId: conversationId as never,
      reason: "aborted",
      taskId: 9 as never,
      first: 3 as never,
      last: 6 as never,
      queueDigest: `queue-v1:${"0".repeat(64)}`,
      toolCalls: [],
    },
    interrupted: [
      { kind: "unattributed", nativeSubmissionId: 4, type: "input", status: "unanswered" },
    ],
    queued: [],
    effects: "none-recorded",
  });
  const own = run("left", 5);
  const foreign = run("other", 7);
  // A recorded run whose context a summary covers, and a recorded failure with no receipt to decide.
  const unsafe: KeylessReport = { ...run("left", 8), unsafeContext: true };
  const failed = run("left", 9);
  failed.run.reason = "turn_limit";
  const recorded = [
    (await recordRuns(files.intake, [foreign])).outcome,
    (await recordRuns(files.intake, [own, unsafe, failed])).outcome,
  ];
  const claimOf = (report: KeylessReport) => ({
    instanceId: INSTANCE,
    storeIncarnation: binding.storeIncarnation,
    epoch: "epoch-1",
    authority: "open",
    generation: 0,
    storageId: report.storageId,
    conversationId: report.run.conversationId,
    taskId: report.run.taskId,
    first: report.run.first,
    core: reportCore(report),
  });

  let acting = "open";
  const read = new Set<string>();
  const watched = new WeakSet<NodeSqlite.DatabaseSync>();
  const prototype = NodeSqlite.DatabaseSync.prototype;
  const prepare = prototype.prepare;
  prototype.prepare = function (this: NodeSqlite.DatabaseSync, sql: string) {
    if (!watched.has(this) && this.location() === files.intake) {
      watched.add(this);
      this.setAuthorizer((action, table) => {
        if (action === NodeSqlite.constants.SQLITE_READ && table === "factory_intake_run")
          read.add(acting);
        return NodeSqlite.constants.SQLITE_OK;
      });
    }
    return prepare.call(this, sql);
  } as typeof prepare;
  const control = openPlacementControl(binding);
  const targetOf = (report: KeylessReport, change: object = {}) => {
    const { conversationId, taskId, first } = report.run;
    const found = control.recordedTarget({ conversationId, taskId, first, ...change });
    return found.outcome === "found" ? `found:${JSON.stringify(found.target)}` : found.reason;
  };
  const outcome = (name: string, act: () => unknown) => {
    acting = name;
    try {
      const refused = act();
      return typeof refused === "string" ? refused : "passed";
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    }
  };
  try {
    const none = () => {};
    const outcomes = {
      observe: outcome("observe", () => void control.observe()),
      check: outcome("check", () => control.check()),
      checkClaims: outcome("checkClaims", () => control.check([claimOf(own)])),
      reservation: outcome("reservation", () => void control.reservation("attempt-1", () => 1)),
      admit: outcome("admit", () => control.admit(none)),
      admitReserved: outcome("admitReserved", () =>
        control.admitReserved("attempt-1", () => 1, none),
      ),
      settle: outcome("settle", () => control.settle(none)),
      releaseNone: outcome("releaseNone", () => control.release([])(none)),
      release: outcome("release", () => control.release([claimOf(own)])(none)),
      checkRelease: outcome("checkRelease", () => control.checkRelease([claimOf(own)])),
      crossStore: outcome("crossStore", () => control.release([claimOf(foreign)])(none)),
      crossStoreCheck: outcome("crossStoreCheck", () => control.checkRelease([claimOf(foreign)])),
      recordedTarget: outcome("recordedTarget", () => targetOf(own)),
      crossStoreTarget: outcome("crossStoreTarget", () => targetOf(foreign)),
      // The fenced store decides the lookup; a key naming another store is ignored.
      callerStoreTarget: outcome("callerStoreTarget", () =>
        targetOf(foreign, { storageId: foreign.storageId }),
      ),
      invalidTarget: outcome("invalidTarget", () => targetOf(own, { taskId: -1 })),
      unsafeRelease: outcome("unsafeRelease", () => control.checkRelease([claimOf(unsafe)])),
      unsafeTarget: outcome("unsafeTarget", () => targetOf(unsafe)),
      failedRelease: outcome("failedRelease", () => control.checkRelease([claimOf(failed)])),
    };
    return { recorded, outcomes, read: [...read] };
  } finally {
    prototype.prepare = prepare;
    control.close();
  }
}

/** Every owner's recorded comparison in T3's file. */
export function readinessRows(intake: string) {
  const db = new NodeSqlite.DatabaseSync(intake, { readOnly: true });
  try {
    return JSON.stringify(db.prepare("SELECT * FROM factory_intake_readiness ORDER BY 1, 2").all());
  } finally {
    db.close();
  }
}

/** The storage a binding names is fixed once, exactly, before any caller callback or native file. */
export async function storageScope(files: Files) {
  await t3(files.intake, "establish", "established");
  const base = bindingOf(files.intake);
  const attempt = (binding: unknown) => {
    try {
      const control = openPlacementControl(binding as PlacementBinding);
      try {
        return control.check() ?? "admits";
      } finally {
        control.close();
      }
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    }
  };
  const { storageId: _omitted, ...omitted } = base;
  let reads = 0;
  let leaseChecks = 0;
  const counted = {
    ...base,
    lease: {
      check: () => {
        leaseChecks++;
        if (reads !== 1) throw new Error("Lease checked before the storage was read");
        return "held" as const;
      },
    },
    get storageId() {
      reads++;
      return FIXTURE_STORAGE;
    },
  };
  const mutable = { ...base };
  const control = openPlacementControl(mutable);
  mutable.storageId = "other";
  const { context } = await offlineRuntime([]);
  const path = (name: string) => NodePath.join(files.dir, `${name}.sqlite`);
  const opens = async (storageId: string) => {
    try {
      const storage = await openFencedSqliteStorage(path(storageId), control, storageId);
      await storage.close(context);
      return "opened";
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    }
  };
  const result = {
    exact: attempt(base),
    invalid: [
      omitted,
      { ...base, storageId: undefined },
      { ...base, storageId: "" },
      { ...base, storageId: " \t" },
      { ...base, storageId: "\0session" },
      { ...base, storageId: " \0session" },
      { ...base, storageId: "session\ud800" },
      { ...base, storageId: new String(FIXTURE_STORAGE) },
      { ...base, storageId: { toString: () => FIXTURE_STORAGE } },
      { ...base, storageId: 7 },
      {
        ...base,
        get storageId(): string {
          throw new Error("Unreadable storage");
        },
      },
    ].map(attempt),
    // An embedded NUL is part of an opaque ID, so it names another store.
    embeddedNul: attempt({ ...base, storageId: "session\0" }),
    padded: attempt({ ...base, storageId: " session" }),
    readOnce: [attempt(counted), reads, leaseChecks],
    mutatedAfterOpen: control.check() ?? "admits",
    otherStorage: await opens("other"),
    otherStorageFile: NodeFS.existsSync(path("other")),
    sameStorage: await opens(FIXTURE_STORAGE),
  };
  control.close();
  return result;
}

/**
 * An adopted owner with no record, bound by symbols in place of a storage ID: none opens a control or a fenced store,
 * or places. A control bound to one real storage opens it passively and places only once T3 recorded that storage.
 */
export async function symbolScope(files: Files) {
  await t3(files.intake, "accept", "unready");
  await t3(files.intake, "adopt", "epoch-1");
  const { context } = await offlineRuntime([]);
  let placed = 0;
  const place = () => void placed++;
  const outcome = async (success: string, attempt: () => unknown) => {
    try {
      await attempt();
      return success;
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    }
  };
  const path = (name: string) => NodePath.join(files.dir, `${name}.sqlite`);
  const symbols = [Symbol("synthetic storages"), Symbol.for("synthetic storages"), Symbol()];
  const bySymbol = [];
  for (const symbol of symbols)
    bySymbol.push(
      await outcome("admitted", async () => {
        const control = openPlacementControl({
          ...bindingOf(files.intake),
          storageId: symbol as unknown as string,
        });
        try {
          control.admit(place);
          for (const storageId of ["left", "right"])
            await (
              await openFencedSqliteStorage(path(storageId), control, storageId)
            ).close(context);
        } finally {
          control.close();
        }
      }),
    );
  const bound = openPlacementControl(bindingOf(files.intake, INSTANCE, 0, undefined, "left"));
  const opens = (storageId: string) =>
    outcome("opened", async () => {
      const storage = await openFencedSqliteStorage(path(storageId), bound, storageId);
      await storage.close(context);
    });
  try {
    return {
      bySymbol,
      symbolStore: await outcome("opened", () =>
        openFencedSqliteStorage(path("symbol"), bound, Symbol("left") as unknown as string),
      ),
      left: await opens("left"),
      right: await opens("right"),
      otherFiles: ["symbol", "right"].filter((name) => NodeFS.existsSync(path(name))),
      unready: await outcome("admitted", () => bound.admit(place)),
      reserved: await outcome("admitted", () => bound.admitReserved("attempt-1", () => 1, place)),
      placedBefore: placed,
      registered: (await t3(files.intake, "ready", "left")).outcome,
      after: await outcome("admitted", () => bound.admit(place)),
      placed,
    };
  } finally {
    bound.close();
  }
}

/**
 * Storage-level commits on a copy of a real session: a fenced commit between two document reads, a native refusal
 * after an admitted prefix, and a statement failure while staging.
 */
export async function storageBinding(files: Files) {
  await t3(files.intake, "establish", "established");
  await t3(files.intake, "establish", "stopped", "stopped-instance");
  await t3(files.intake, "stop", "stop-1", "stopped-instance");
  await t3(files.intake, "establish", "resumed", "resumed-instance");
  await t3(files.intake, "stop", "stop-1", "resumed-instance");
  await t3(files.intake, "resolve", "stop-1", "resumed-instance");
  await t3(files.intake, "resume", "stop-1", "resumed-instance");
  await t3(files.intake, "establish", "taken", "taken-instance");
  await t3(files.intake, "adopt", "epoch-2", "taken-instance");
  await t3(files.intake, "ready", FIXTURE_STORAGE, "taken-instance");
  const runtime = await offlineRuntime([]);
  const { context } = runtime;
  const base = NodePath.join(files.dir, "base.sqlite");
  const plain = await openNodeSqliteStorage(base);
  const unfencedHarness = await openFencedHarness(plain, runtime.options, context).then(
    () => "opened",
    (error: Error) => error.message,
  );
  let harness = await Harness.open(plain, runtime.options, context);
  const root = (await harness.root(context, { agent: { cwd: files.dir, model: runtime.model } }))
    .id;
  await harness.close(context);
  const control = openPlacementControl(bindingOf(files.intake));
  const badControl = async (blank: boolean | "storageId" | "mode") => {
    const path = NodePath.join(files.dir, `${String(blank)}.sqlite`);
    try {
      const bad =
        blank === true
          ? openPlacementControl({ ...bindingOf(files.intake), instanceId: "" })
          : blank
            ? control
            : { ...control };
      try {
        const storage = await openFencedSqliteStorage(
          path,
          bad,
          blank === "mode" ? "mode" : blank ? "   " : "copy",
          // An input mode this fence does not know never opens as the default.
          blank === "mode" ? ("receipt" as never) : undefined,
        );
        await storage.close(context);
      } finally {
        if (blank === true) bad.close();
      }
    } catch (error) {
      if (!isPlacementRefusal(error)) throw error;
      return [error.reason, NodeFS.existsSync(path)];
    }
    return "opened";
  };
  const blank = await badControl(true);
  const copy = await badControl(false);
  const blankId = await badControl("storageId");
  const unknownMode = await badControl("mode");
  const aborted = await openFencedSqliteStorage(
    NodePath.join(files.dir, "abort.sqlite"),
    control,
    FIXTURE_STORAGE,
  );
  const cause = new Error("cancelled open");
  const cancelled = await openFencedHarness(aborted, runtime.options, {
    ...context,
    abortSignal: AbortSignal.abort(cause),
  }).catch((error: unknown) => error === cause);
  const closed = await aborted.scanSubmissions({}, 1, undefined, context).then(
    () => false,
    () => true,
  );
  await aborted.close(context);
  const single = await openFencedSqliteStorage(
    NodePath.join(files.dir, "single.sqlite"),
    control,
    FIXTURE_STORAGE,
  );
  const opening = openFencedHarness(single, runtime.options, context);
  const second = openFencedHarness(single, runtime.options, context).catch(() => undefined);
  const first = await opening;
  const duplicate = await second;
  const scheduling = (await first.inspect(context)).scheduling;
  const missingStore = await first
    .commit((tx) => admitsFreshInput(null as never, tx, root, context), context)
    .catch(() => "threw");
  await first.close(context);
  await duplicate?.close(context);
  control.close();
  NodeFS.copyFileSync(base, files.session);
  const captured = await openNodeSqliteStorage(files.session);
  const batches: Array<Parameters<Storage["commit"]>[0][number]> = [];
  const commit = captured.commit.bind(captured);
  captured.commit = (groups, receive, commitContext) => {
    batches.push(...groups);
    return commit(groups, receive, commitContext);
  };
  harness = await Harness.open(captured, runtime.options, context);
  const conversation = (await harness.conversation(root, context))!;
  await conversation.commit(
    (tx) => conversation.submit(tx, { type: "write", entry: { kind: "pi.reset", head: "self" } }),
    context,
  );
  await conversation.commit(
    (tx) => conversation.submit(tx, { type: "input", requestId: "A", content: "A" }),
    context,
  );
  await conversation.commit(
    (tx) =>
      conversation.submit(tx, {
        type: "input",
        requestId: "B",
        content: "B",
        whenBusy: "followUp",
        onAbort: "keep",
      }),
    context,
  );
  const note = defineDoc<{ noted?: boolean }>({
    kind: "local.note",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
    checkpointWhen: () => true,
  });
  await conversation.commit(async (tx) => {
    (await tx.doc(note, root)).noted = true;
  }, context);
  await harness.close(context);
  const passive = batches.at(-1)!;
  const reset = batches.find((writes) =>
    writes.some((write) => write.type === "submission" && write.value.type === "write"),
  )!;
  const queued = batches.find((writes) =>
    writes.some((write) => write.type === "submission" && write.value.status === "queued"),
  )!;
  const placement = batches.find((writes) =>
    writes.some((write) => write.type === "submission" && write.value.status === "placed"),
  )!;

  const run = async (
    name: string,
    instanceId: string,
    writes: Parameters<Storage["commit"]>[0],
    fault?: string,
    binding?: Partial<PlacementBinding>,
  ) => {
    const path = NodePath.join(files.dir, `${name}.sqlite`);
    NodeFS.copyFileSync(base, path);
    if (fault !== undefined) {
      const raw = new NodeSqlite.DatabaseSync(path);
      raw.exec(fault);
      raw.close();
    }
    let leaseChecks = 0;
    let control;
    try {
      control = openPlacementControl({
        ...bindingOf(files.intake, instanceId, 0, {
          check: () => {
            leaseChecks++;
            return "held";
          },
        }),
        ...binding,
      });
    } catch (error) {
      // A refused open returns no control, so native storage is never opened or committed.
      if (!isPlacementRefusal(error)) throw error;
      return { reads: [], stored: null, refused: error.reason, received: [], leaseChecks };
    }
    // Each copy is the one store its control names; the file name only keeps the cases apart.
    const storage = await openFencedSqliteStorage(path, control, FIXTURE_STORAGE);
    const received: number[] = [];
    const before = storage.document(1 as never, "current", context);
    const committed = storage.commit(writes, (index) => received.push(index), context);
    const after = storage.document(1 as never, "current", context);
    const [readBefore, outcome, readAfter] = await Promise.allSettled([before, committed, after]);
    const result = outcome.status === "fulfilled" ? outcome.value : undefined;
    const stored = await storage.scanSubmissions({}, 10, undefined, context);
    await storage.close(context);
    control.close();
    return {
      reads: [readBefore.status, readAfter.status],
      stored: result?.stored ?? null,
      refused:
        outcome.status === "rejected"
          ? `rejected: ${String(outcome.reason)}`
          : isPlacementRefusal(result?.refused)
            ? result.refused.reason
            : result?.refused === undefined
              ? null
              : "native",
      received,
      leaseChecks,
      submissions: stored.items.length,
    };
  };
  // Writes that place no work, by the owner of a held, resumed, taken or broken instance; the stored count or refusal.
  let ownedRuns = 0;
  const owned = async (
    instanceId: string,
    binding?: Partial<PlacementBinding>,
    writes = [passive],
  ) => {
    const outcome = await run(`owned-${++ownedRuns}`, instanceId, writes, undefined, binding);
    return outcome.refused ?? outcome.stored;
  };
  const previous = { ownerEpoch: "epoch-1", ownerOrdinal: 1 };
  const writer = new NodeSqlite.DatabaseSync(files.intake);
  writer.exec("BEGIN IMMEDIATE");
  const busy = await withControlBegin(files.intake, () => owned("stopped-instance"));
  writer.exec("ROLLBACK");
  writer.close();
  return {
    unfencedHarness,
    pairing: {
      blank,
      copy,
      blankId,
      unknownMode,
      cancelled,
      closed,
      duplicate: duplicate !== undefined,
      scheduling,
      missingStore,
    },
    owned: {
      open: await owned(INSTANCE),
      held: await owned("stopped-instance"),
      resumed: await owned("resumed-instance"),
      adopted: await owned("taken-instance"),
      previousOwner: await owned("taken-instance", previous),
      leaseLost: await owned("stopped-instance", { lease: { check: () => "lost" } }),
      notEstablished: await owned("unknown-instance", previous),
      boundAhead: await owned("stopped-instance", { generation: 2 }),
      invalidOwner: await owned("stopped-instance", { ownerOrdinal: 0 }),
      otherIncarnation: await owned("stopped-instance", { storeIncarnation: "another-store" }),
      busy,
      readOnlyHandle: await withControlBegin(files.intake, () => owned("stopped-instance"), true),
      mixedHeld: await owned("stopped-instance", undefined, [passive, placement]),
      mixedResumed: await owned("resumed-instance", undefined, [passive, placement]),
    },
    held: await run("held", "stopped-instance", [placement]),
    idleWrite: await run("reset", "stopped-instance", [reset]),
    queuedOnly: await run("queued", "stopped-instance", [queued]),
    continuation: await run("continuation", "stopped-instance", [
      placement.filter((write) => write.type === "entry" || write.type === "task"),
    ]),
    mixed: await run("mixed", "stopped-instance", [[], placement]),
    forked: await run("forked", INSTANCE, [placement], undefined, {
      observed: { ...markOf(files.intake), digest: "0".repeat(64) },
    }),
    prefixThenNativeRefusal: await run("open", INSTANCE, [placement, placement]),
    stagingFailure: await run(
      "failing",
      INSTANCE,
      [placement],
      "CREATE TRIGGER reject BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT, 'synthetic I/O'); END",
    ),
  };
}

type Fork = {
  stopId?: string;
  stopActor?: string;
  tasks?: string[];
  resume?: { actorId?: string; sessionId?: string; releaseId?: string };
};

/**
 * Handles reopened over closed restores of the same inode followed only by legal T3 calls. Each case carries the
 * observation a handle made before it closed into the next handle: [open, settle, place], stopping at the first refusal.
 */
export async function reopenMatrix(files: Files) {
  await t3(files.intake, "establish", "established");
  const start = markOf(files.intake);
  // Every SQLite handle closed: the last writable close removes the sidecars read-only readers leave, so the main
  // file alone is the whole database.
  const closed = (path: string) => {
    const db = new NodeSqlite.DatabaseSync(path);
    db.exec("SELECT count(*) FROM sqlite_schema");
    db.close();
    for (const suffix of ["-wal", "-shm", "-journal"])
      if (NodeFS.existsSync(path + suffix)) throw new Error(`Open handle on ${path}`);
    return path;
  };
  const copy = (from: string, name: string) => {
    const path = NodePath.join(files.dir, `${name}.sqlite`);
    NodeFS.copyFileSync(closed(from), path);
    return path;
  };
  const restore = (snapshot: string, path: string) => {
    const inode = NodeFS.statSync(closed(path)).ino;
    NodeFS.writeFileSync(path, NodeFS.readFileSync(snapshot));
    if (NodeFS.statSync(path).ino !== inode) throw new Error("Restore changed the inode");
  };
  const summary = (path: string) => {
    const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
    try {
      return db
        .prepare("SELECT * FROM factory_intake_instance WHERE instance_id = ?")
        .get(INSTANCE);
    } finally {
      db.close();
    }
  };
  let untouched = true;
  const use = (binding: PlacementBinding) => {
    const rows = controlRows(binding.controlPath);
    const seen: string[] = [];
    try {
      const control = openPlacementControl(binding);
      seen.push("open");
      try {
        control.settle(() => seen.push("settled"));
        control.admit(() => seen.push("placed"));
      } finally {
        control.close();
      }
    } catch (error) {
      if (!isPlacementRefusal(error)) throw error;
      seen.push(error.reason);
    }
    untouched &&=
      controlRows(binding.controlPath) === rows && controlLock(binding.controlPath) === "free";
    return seen;
  };
  const stop = (path: string, id: string, actorId?: string) =>
    t3(path, "stop", id, INSTANCE, actorId === undefined ? undefined : JSON.stringify({ actorId }));
  const release = async (path: string, id: string, fork: Fork = {}) => {
    await t3(path, "resolve", id, INSTANCE, JSON.stringify(fork.tasks ?? []));
    await t3(path, "resume", id, INSTANCE, JSON.stringify(fork.resume ?? {}));
  };
  // Two Stops, each released unless held; a fork changes only facts before the final Stop.
  const history = async (path: string, held: boolean, fork: Fork = {}) => {
    const first = fork.stopId ?? "stop-1";
    await stop(path, first, fork.stopActor);
    if (!held) await release(path, first, fork);
    await stop(path, "final");
    if (!held) await release(path, "final");
  };
  const bound = (path: string, generation: number, observed = start) => ({
    ...bindingOf(path, INSTANCE, generation),
    observed,
  });

  // [kind, held, fork]: undefined keeps the file; a fork restores the start and writes that history instead.
  const tails: Array<[string, boolean, Fork | undefined]> = [
    ["clean", false, undefined],
    ["heldOriginal", true, undefined],
    ["identicalReplay", false, {}],
    ["resolutionFork", false, { tasks: ["task-1"] }],
    ["sessionFork", false, { resume: { sessionId: "session-2" } }],
    ["actorFork", false, { resume: { actorId: "person-2" } }],
    ["releaseFork", false, { resume: { releaseId: "release-other" } }],
    ["stopFork", false, { stopId: "stop-other" }],
    ["heldActorFork", true, { stopActor: "person-2" }],
    ["heldIdFork", true, { stopId: "stop-other" }],
  ];
  const origin = copy(files.intake, "origin");
  const result: Record<string, unknown> = {};
  let sameTail = true;
  for (const [kind, held, fork] of tails) {
    const path = copy(origin, kind);
    await history(path, held);
    const first = use(bound(path, 2));
    const observed = markOf(path);
    const tail = JSON.stringify(summary(path));
    if (fork !== undefined) {
      restore(origin, path);
      await history(path, held, fork);
    }
    sameTail &&= JSON.stringify(summary(path)) === tail;
    result[kind] = [first, use(bound(path, 2, observed))];
    if (kind === "stopFork") {
      const prior = { ...observed };
      const replacement = markOf(path);
      result.swappedDuringLease = use({
        ...bound(path, 2, prior),
        lease: {
          check: () => {
            Object.assign(prior, replacement);
            return "held";
          },
        },
      });
    }
  }
  result.sameTail = sameTail;

  // A person's Stop lost by a restore to before it, then refilled by another Stop at the same position.
  const lost = copy(origin, "lost");
  await stop(lost, "stop-1");
  await release(lost, "stop-1");
  const released = copy(lost, "released");
  await stop(lost, "stop-2");
  const heldMark = markOf(lost);
  const beforeLoss = use(bound(lost, 1));
  restore(released, lost);
  const lostStop = use(bound(lost, 1, heldMark));
  const renamed = copy(lost, "renamed");
  await stop(lost, "stop-2x");
  result.lostStop = [beforeLoss, lostStop];
  result.lostHeldStop = use(bound(lost, 1, heldMark));
  await release(lost, "stop-2x");
  result.placedOverLostStop = use(bound(lost, 2, heldMark));
  // The same older file at a new inode: the proof is about content, not identity.
  NodeFS.renameSync(renamed, lost);
  result.newInode = use(bound(lost, 1, heldMark));

  // The same epoch adopted again after a restore to before its adoption, then an equal receipt and Stop.
  const readopted = copy(origin, "readopted");
  await t3(readopted, "adopt", "epoch-2");
  await t3(readopted, "ready", FIXTURE_STORAGE);
  await t3(readopted, "accept", "receipt-1");
  await stop(readopted, "stop-1");
  const adoptedMark = markOf(readopted);
  const beforeReadoption = use(bound(readopted, 0));
  restore(origin, readopted);
  const again = (await t3(readopted, "adopt", "epoch-2")).outcome;
  await t3(readopted, "ready", FIXTURE_STORAGE);
  await t3(readopted, "accept", "receipt-1");
  await stop(readopted, "stop-1");
  result.reAdopted = [beforeReadoption, again, use(bound(readopted, 0, adoptedMark))];

  // Receipts a handle saw after its last observation: only its floor remembers them.
  const floored = copy(origin, "floored");
  await t3(floored, "accept", "receipt-1");
  const observedOnce = copy(floored, "observed-once");
  const watcher = openPlacementControl(bound(floored, 0));
  const lastObserved = markOf(floored);
  await t3(floored, "accept", "receipt-2");
  watcher.settle(() => undefined);
  const floor = {
    ...zeroFloor,
    ownerOrdinal: 1,
    lastSequence: Number(summary(floored)?.last_sequence),
  };
  watcher.close();
  restore(observedOnce, floored);
  result.floor = {
    unfloored: use(bound(floored, 0, lastObserved)),
    floored: use({ ...bound(floored, 0, lastObserved), floor }),
  };

  // Legal growth since the observation, a budget smaller than the history, and an owner T3 moved since.
  const grown = copy(origin, "grown");
  await t3(grown, "accept", "receipt-1");
  await stop(grown, "stop-3");
  result.appended = use(bound(grown, 0));
  result.exhausted = use({ ...bound(grown, 0), historyLimit: 1 });
  await t3(grown, "adopt", "epoch-2");
  result.ownerMoved = use({ ...bound(grown, 1), ownerEpoch: "epoch-1", ownerOrdinal: 1 });
  result.untouched = untouched;
  return result;
}

/**
 * One handle's observations: the anchor it keeps whatever its caller mutates, no history read on any hot path, a
 * rebind from its last observation and floor, and a fork it detects that nothing on that handle may get past.
 */
export async function observations(files: Files) {
  await t3(files.intake, "establish", "established");
  const reason = (run: () => unknown) => {
    try {
      run();
      return "admitted";
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    }
  };
  const frozen = (seen: object) =>
    Object.values(seen).every((value) => typeof value !== "object" || Object.isFrozen(value)) &&
    Object.isFrozen(seen);
  const supplied = bindingOf(files.intake);
  const watcher = openPlacementControl(supplied);
  const db = new NodeSqlite.DatabaseSync(files.intake);
  // The owner's recorded comparison references the owner row, so it goes first.
  db.exec(`DELETE FROM factory_intake_readiness; DELETE FROM factory_intake_owner;
    UPDATE factory_intake_instance SET owner_ordinal = 0, owner_epoch = NULL, last_sequence = 1`);
  db.close();
  const ownerLost = [watcher.check()];
  await t3(files.intake, "adopt", "epoch-1");
  await t3(files.intake, "ready", FIXTURE_STORAGE);
  ownerLost.push(watcher.check());
  watcher.close();

  const input = { ...supplied, observed: { ...supplied.observed }, floor: { ...zeroFloor } };
  const control = openPlacementControl(input);
  Object.assign(input, { instanceId: "unowned", historyLimit: 0 });
  Object.assign(input.observed, { sequence: 0, digest: "f".repeat(64) });
  Object.assign(input.floor, { lastSequence: 99 });
  const { opened } = control;
  const atOpen = markOf(files.intake);
  await t3(files.intake, "stop", "stop-2");
  const rows = controlRows(files.intake);
  const underStop = [
    reason(() => control.settle(() => undefined)),
    reason(() => control.admit(() => undefined)),
  ];
  const first = control.observe();
  const again = control.observe();
  const observed = {
    opened: [opened.checked, opened.latest],
    first: [first.checked, first.latest, first.generation, first.releasedGeneration],
    again: [again.checked, again.latest],
    highest: control.highest(),
    frozen: [opened, first, again, control.highest()].every(frozen),
    nested: reason(() => control.settle(() => control.observe())),
    rowsUnchanged: controlRows(files.intake) === rows,
  };
  const expected = {
    opened: [supplied.observed, atOpen],
    first: [atOpen, markOf(files.intake), 1, 0],
    again: [first.latest, first.latest],
  };

  // A budget that the history outgrows while the handle is open: hot paths never read it, observe() refuses.
  const narrow = openPlacementControl({
    ...bindingOf(files.intake),
    historyLimit: first.latest.sequence,
  });
  await t3(files.intake, "accept", "receipt-1");
  await t3(files.intake, "accept", "receipt-2");
  const budget = [
    reason(() => narrow.settle(() => undefined)),
    narrow.check(),
    reason(() => narrow.observe()),
    reason(() => narrow.settle(() => undefined)),
    narrow.highest().lastSequence,
  ];
  narrow.close();

  // A person's Resume: the old handle settles but cannot place; its successor opens from its last observation.
  await t3(files.intake, "resolve", "stop-2");
  await t3(files.intake, "resume", "stop-2");
  const handoff = control.observe();
  const placed: string[] = [];
  const rebound = openPlacementControl({
    ...bindingOf(files.intake, INSTANCE, 1),
    observed: handoff.latest,
    floor: control.highest(),
  });
  const rebind = [
    reason(() => control.admit(() => placed.push("old"))),
    reason(() => control.settle(() => undefined)),
    reason(() => rebound.admit(() => placed.push("rebound"))),
    placed,
  ];
  control.close();

  // A changed fact below the anchor: the handle refuses from then on, even after the fact is put back.
  const surgery = (requestId: string, to: string) => {
    const db = new NodeSqlite.DatabaseSync(files.intake);
    db.prepare("UPDATE factory_intake_receipt SET request_id = ? WHERE request_id = ?").run(
      to,
      requestId,
    );
    db.close();
  };
  surgery("receipt-1", "receipt-9");
  const fork = [rebound.check() ?? "admits", reason(() => rebound.observe())];
  surgery("receipt-9", "receipt-1");
  fork.push(
    reason(() => rebound.observe()),
    reason(() => rebound.settle(() => undefined)),
    rebound.check() ?? "admits",
  );
  rebound.close();
  return { ownerLost, underStop, observed, expected, budget, rebind, fork };
}

/**
 * A fenced Harness runs only `afterFailedRun: "keep"` on a writable Session. Refused options leave storage unclaimed
 * and open, each static case reports [open, reopen with valid options]; runtime cases fail run A with B queued behind it.
 */
export async function harnessPolicy(files: Files) {
  await t3(files.intake, "establish", "established");
  const control = openPlacementControl(bindingOf(files.intake));
  const runtime = await offlineRuntime([]);
  const { context } = runtime;
  const base = runtime.options.settings;
  let count = 0;
  const next = () => NodePath.join(files.dir, `policy-${++count}.sqlite`);
  const outcome = async (open: () => Promise<Harness>) => {
    try {
      await (await open()).close(context);
      return "opened";
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      if (error instanceof Error) return error.message;
      throw error;
    }
  };
  const attempt = async (options: unknown) => {
    const storage = await openFencedSqliteStorage(next(), control, FIXTURE_STORAGE);
    const first = await outcome(() =>
      openFencedHarness(storage, options as HarnessOptions, context),
    );
    const reopen = await outcome(() => openFencedHarness(storage, runtime.options, context));
    await storage.close(context);
    return [first, reopen];
  };
  const withSettings = (settings: unknown) => ({ ...runtime.options, settings });
  const cause = new Error("settings unavailable");
  const { settings: _omitted, ...omitted } = runtime.options;

  /** Fails run A with B queued behind it; `flip` runs while A waits, `probe` right after open and at the end. */
  const failedRun = async (
    build: (options: HarnessOptions) => unknown,
    flip: () => void = () => {},
    probe: () => unknown = () => undefined,
  ) => {
    const started = Promise.withResolvers<void>();
    const failing = Promise.withResolvers<void>();
    const run = await offlineRuntime([
      async (_transcript, helpers) => {
        started.resolve();
        await failing.promise;
        return { ...helpers.reply("broken"), stopReason: "error", errorMessage: "invalid request" };
      },
      "B answered",
      "B answered",
    ]);
    const path = next();
    const storage = await openFencedSqliteStorage(path, control, FIXTURE_STORAGE);
    const harness = await openFencedHarness(
      storage,
      build(run.options) as HarnessOptions,
      run.context,
    );
    const atOpen = probe();
    let began: boolean | string;
    try {
      const root = (
        await harness.root(run.context, { agent: { cwd: files.dir, model: run.model } })
      ).id;
      const conversation = (await harness.conversation(root, run.context))!;
      harness.resume();
      await conversation.commit(
        (tx) => conversation.submit(tx, { type: "input", requestId: "A", content: "A" }),
        run.context,
      );
      // A Harness that cannot run A is idle at once instead of waiting on the gate.
      began = await Promise.race([
        started.promise.then(() => true),
        harness.waitForIdle(run.context).then(() => false),
      ]);
      if (began) {
        await conversation.commit(
          (tx) =>
            conversation.submit(tx, {
              type: "input",
              requestId: "B",
              content: "B",
              whenBusy: "followUp",
              onAbort: "keep",
            }),
          run.context,
        );
        flip();
        failing.resolve();
        await harness.waitForIdle(run.context).catch(() => undefined);
      }
    } catch (error) {
      began = error instanceof Error ? error.message : String(error);
    }
    await harness.close(run.context).catch(() => undefined);
    const reopened = await openNodeSqliteStorage(path);
    const stored = await reopened.scanSubmissions({}, 10, undefined, run.context);
    await reopened.close(run.context);
    return {
      began,
      bStarts: Math.max(run.calls() - 1, 0),
      B: stored.items.find((item) => item.requestId === "B")?.status ?? null,
      probe: [atOpen, probe()],
    };
  };
  const mutated = (afterFailedRun: string) => {
    const settings: Record<string, unknown> = { ...base };
    return failedRun(
      (options) => ({ ...options, settings }),
      () => void (settings.afterFailedRun = afterFailedRun),
    );
  };
  // `followUpMode` counts resolutions: each reads the policy once, the first at open.
  const getter = (later: string) => {
    let flipped = false;
    let reads = 0;
    let resolutions = 0;
    const settings = {
      ...base,
      get afterFailedRun() {
        reads++;
        return flipped ? later : "keep";
      },
      get followUpMode() {
        resolutions++;
        return "one-at-a-time" as const;
      },
    };
    return failedRun(
      (options) => ({ ...options, settings }),
      () => void (flipped = true),
      () => [reads > 0 && reads === resolutions, reads],
    );
  };
  const dynamic = (later: string) => {
    let flipped = false;
    return failedRun(
      (options) => ({
        ...options,
        settings: () => ({ ...base, afterFailedRun: flipped ? later : "keep" }),
      }),
      () => void (flipped = true),
    );
  };
  let settingsReads = 0;
  let readOnlyReads = 0;
  const onceOptions = failedRun(
    ({ settings: _settings, ...options }) => ({
      ...options,
      get settings() {
        return ++settingsReads === 1 ? base : { ...base, afterFailedRun: "continue" };
      },
      get readOnly() {
        return ++readOnlyReads !== 1;
      },
    }),
    () => {},
    () => [settingsReads, readOnlyReads],
  );
  const onceResult = await onceOptions;
  let liveReads = 0;
  const liveObject = await failedRun(
    (options) => ({
      ...options,
      settings: {
        ...base,
        get followUpMode() {
          liveReads++;
          return "one-at-a-time" as const;
        },
      },
    }),
    () => {},
    () => liveReads,
  );
  let liveCalls = 0;
  const liveFunction = await failedRun(
    (options) => ({
      ...options,
      settings: () => {
        liveCalls++;
        return base;
      },
    }),
    () => {},
    () => liveCalls,
  );
  const grew = ({ probe: [atOpen, atEnd] }: { probe: unknown[] }) =>
    (atEnd as number) > (atOpen as number);

  const result = {
    refused: {
      continue: await attempt(withSettings({ ...base, afterFailedRun: "continue" })),
      withdraw: await attempt(withSettings({ ...base, afterFailedRun: "withdraw" })),
      other: await attempt(withSettings({ ...base, afterFailedRun: "other" })),
      nullPolicy: await attempt(withSettings({ ...base, afterFailedRun: null })),
      continueFunction: await attempt(
        withSettings(() => ({ ...base, afterFailedRun: "continue" })),
      ),
      withdrawFunction: await attempt(
        withSettings(() => ({ ...base, afterFailedRun: "withdraw" })),
      ),
      nullSettings: await attempt(withSettings(null)),
      arraySettings: await attempt(withSettings([])),
      textSettings: await attempt(withSettings("keep")),
      readOnly: await attempt({ ...runtime.options, readOnly: true }),
      readOnlyText: await attempt({ ...runtime.options, readOnly: "true" }),
      nullOptions: await attempt(null),
      arrayOptions: await attempt([]),
      throwingSettings: await attempt(
        withSettings(() => {
          throw cause;
        }),
      ),
    },
    accepted: [
      omitted,
      withSettings({}),
      withSettings({ afterFailedRun: "keep" }),
      withSettings(() => undefined),
      withSettings(() => ({})),
      withSettings(() => ({ afterFailedRun: "keep" })),
      { ...runtime.options, readOnly: false },
    ],
    runtime: {
      keep: await failedRun((options) => options),
      mutatedContinue: await mutated("continue"),
      mutatedWithdraw: await mutated("withdraw"),
      getterContinue: await getter("continue"),
      getterWithdraw: await getter("withdraw"),
      dynamicContinue: await dynamic("continue"),
      dynamicWithdraw: await dynamic("withdraw"),
      optionsOnce: onceResult,
    },
    live: { object: grew(liveObject), function: grew(liveFunction) },
  };
  const accepted = [];
  for (const options of result.accepted) {
    const storage = await openFencedSqliteStorage(next(), control, FIXTURE_STORAGE);
    accepted.push(
      await outcome(() => openFencedHarness(storage, options as HarnessOptions, context)),
    );
    await storage.close(context);
  }
  const reentrantCase = async (
    build: (storage: Storage, report: (inner: Promise<string>) => void) => unknown,
    mode: "normal" | "invalid" | "cancelled" = "normal",
  ) => {
    const storage = await openFencedSqliteStorage(next(), control, FIXTURE_STORAGE);
    let inner: Promise<string> | undefined;
    const report = (attemptInner: Promise<string>) => {
      inner ??= attemptInner;
    };
    const first = await outcome(() =>
      openFencedHarness(
        storage,
        build(storage, report) as HarnessOptions,
        mode === "cancelled"
          ? { ...context, abortSignal: AbortSignal.abort(new Error("cancelled open")) }
          : context,
      ),
    );
    const innerOutcome = inner === undefined ? "not-invoked" : await inner;
    const row = [first, innerOutcome];
    if (mode === "invalid") {
      row.push(await outcome(() => openFencedHarness(storage, runtime.options, context)));
    }
    await storage.close(context);
    return row;
  };
  const reentrant = {
    settingsFn: await reentrantCase((storage, report) =>
      withSettings(() => {
        report(outcome(() => openFencedHarness(storage, runtime.options, context)));
        return base;
      }),
    ),
    optionsGetter: await reentrantCase((storage, report) => ({
      ...omitted,
      get settings() {
        report(outcome(() => openFencedHarness(storage, runtime.options, context)));
        return base;
      },
    })),
    settingsGetter: await reentrantCase((storage, report) => {
      let fired = false;
      return withSettings({
        ...base,
        get afterFailedRun() {
          if (!fired) {
            fired = true;
            report(outcome(() => openFencedHarness(storage, runtime.options, context)));
          }
          return "keep";
        },
      });
    }),
    outerInvalid: await reentrantCase(
      (storage, report) =>
        withSettings(() => {
          report(outcome(() => openFencedHarness(storage, runtime.options, context)));
          return { ...base, afterFailedRun: "continue" };
        }),
      "invalid",
    ),
    outerCancelled: await reentrantCase(
      (storage, report) =>
        withSettings(() => {
          report(outcome(() => openFencedHarness(storage, runtime.options, context)));
          return base;
        }),
      "cancelled",
    ),
  };
  control.close();
  return { ...result, accepted, reentrant };
}

type Batches = Parameters<Storage["commit"]>[0];

/**
 * A fenced storage is a closed facade over its native storage: no database, counter or `SqliteStorage` method reaches
 * the unfenced commit, while Stopped a replayed placement writes nothing, and both `entry` overloads still read.
 */
export async function storageFacade(files: Files) {
  await t3(files.intake, "establish", "established");
  const control = openPlacementControl(bindingOf(files.intake));
  const runtime = await offlineRuntime(["answered"]);
  const { context } = runtime;
  const path = (name: string) => NodePath.join(files.dir, `${name}.sqlite`);
  const surfaceOf = (storage: Storage) => ({
    db: typeof (storage as unknown as Record<string, unknown>).db,
    nextId: typeof (storage as unknown as Record<string, unknown>).nextId,
    native: storage instanceof SqliteStorage,
    plain: Object.getPrototypeOf(storage) === Object.prototype,
    keys: Object.keys(storage).sort(),
  });

  const storage = await openFencedSqliteStorage(path("facade"), control, FIXTURE_STORAGE);
  const harness = await openFencedHarness(storage, runtime.options, context);
  const paired = pairedStorage(harness);
  const root = await harness.root(context, { agent: { cwd: files.dir, model: runtime.model } });
  harness.resume();
  await root.commit(
    (tx) => root.submit(tx, { type: "input", requestId: "A", content: "A" }),
    context,
  );
  await harness.waitForIdle(context);
  const { items } = await storage.scanEntries({ conversationId: root.id }, 1, undefined, context);
  const latest = items[0]!.id;
  const entries = [
    (await storage.entry(latest, context))?.entry.id === latest,
    (await storage.entry(root.id, latest, context))?.entry.id === latest,
  ];
  const facade = { ...surfaceOf(storage), paired: paired === storage, entries };
  await harness.close(context);

  // Every commit of an unfenced Harness's root and first input, replayed into fresh fenced files under a Stop.
  const captured: Batches[] = [];
  const plain = await openNodeSqliteStorage(path("plain"));
  const commit = plain.commit.bind(plain);
  plain.commit = (batches, receive, context) => {
    captured.push(structuredClone(batches));
    return commit(batches, receive, context);
  };
  const unfenced = await Harness.open(plain, runtime.options, context);
  const source = await unfenced.root(context, { agent: { cwd: files.dir, model: runtime.model } });
  await source.commit(
    (tx) => source.submit(tx, { type: "input", requestId: "B", content: "B" }),
    context,
  );
  await unfenced.close(context);
  await t3(files.intake, "stop", "stop-1");
  const submissions = async (name: string) => {
    const reopened = await openNodeSqliteStorage(path(name));
    const { items } = await reopened.scanSubmissions({}, 10, undefined, context);
    await reopened.close(context);
    return items.length;
  };
  const replay = async (
    name: string,
    commitVia: (storage: Storage, batches: Batches) => unknown,
  ) => {
    const target = await openFencedSqliteStorage(path(name), control, FIXTURE_STORAGE);
    const outcomes = [];
    for (const batches of captured) {
      try {
        const result = (await commitVia(target, batches)) as { stored: number; refused?: unknown };
        outcomes.push(
          isPlacementRefusal(result.refused) ? result.refused.reason : `stored ${result.stored}`,
        );
      } catch (error) {
        outcomes.push(isPlacementRefusal(error) ? error.reason : "rejected");
      }
    }
    const removed = delete (target as unknown as Record<string, unknown>).commit;
    const afterDelete = typeof target.commit;
    await target.close(context);
    const placing = captured.findIndex((batches) =>
      batches.some((writes) => writes.some((write) => write.type === "submission")),
    );
    return {
      placement: outcomes[placing],
      submissions: await submissions(name),
      afterDelete: [removed, afterDelete],
    };
  };
  const receive = () => {};
  const result = {
    facade,
    fenced: await replay("fenced", (target, batches) => target.commit(batches, receive, context)),
    prototype: await replay("prototype", (target, batches) =>
      SqliteStorage.prototype.commit.call(target, batches, receive, context),
    ),
    plainSubmissions: await submissions("plain"),
  };
  control.close();
  return result;
}

/**
 * A fenced Harness runs no `conversationCreated` hook and only a function `env`, read once before the storage is
 * claimed; `env` reads documents through a frozen reader that holds no Session.
 */
export async function harnessHooks(files: Files) {
  await t3(files.intake, "establish", "established");
  const control = openPlacementControl(bindingOf(files.intake));
  const runtime = await offlineRuntime([]);
  const { context } = runtime;
  let count = 0;
  const next = () => NodePath.join(files.dir, `hooks-${++count}.sqlite`);
  const outcome = async (open: () => Promise<Harness>) => {
    try {
      await (await open()).close(context);
      return "opened";
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      if (error instanceof Error) return error.message;
      throw error;
    }
  };
  const attempt = async (options: unknown) => {
    const storage = await openFencedSqliteStorage(next(), control, FIXTURE_STORAGE);
    const first = await outcome(() =>
      openFencedHarness(storage, options as HarnessOptions, context),
    );
    const reopen = await outcome(() => openFencedHarness(storage, runtime.options, context));
    await storage.close(context);
    return [first, reopen];
  };
  const created = () => {};
  let envReads = 0;
  const onceEnv = await attempt({
    ...runtime.options,
    get env() {
      return ++envReads === 1 ? () => undefined : "bad";
    },
  });

  const run = await offlineRuntime([
    (_transcript, helpers) => helpers.reply(helpers.call("probe", {})),
    "done",
  ]);
  run.options.registry.install({
    name: "hooks-probe",
    tools: [
      defineTool({
        name: "probe",
        description: "Offline fixture only",
        parameters: { type: "object", properties: {} },
        execute: () => Promise.resolve({ output: [{ type: "text" as const, text: "probed" }] }),
      }),
    ],
  });
  const storage = await openFencedSqliteStorage(next(), control, FIXTURE_STORAGE);
  const seen: unknown[] = [];
  const harness = await openFencedHarness(
    storage,
    {
      ...run.options,
      env: async ({ conversationId, read }, callContext) => {
        const raw = read as unknown as Record<string, unknown>;
        const { items } = await storage.scanEntries({ conversationId }, 1, undefined, callContext);
        seen.push({
          frozen: Object.isFrozen(read),
          keys: Object.keys(read).sort(),
          exposed: [
            "commit",
            "conversation",
            "storage",
            "lineStorage",
            "resume",
            "abortTask",
            "close",
          ].filter((key) => raw[key] !== undefined),
          snapshot: (await read.snapshot(AgentDoc, conversationId, callContext))?.cwd,
          snapshotAsOf: (
            await read.snapshotAsOf(AgentDoc, conversationId, items[0]!.id, callContext)
          )?.cwd,
        });
        return undefined;
      },
    },
    run.context,
  );
  const root = await harness.root(run.context, { agent: { cwd: files.dir, model: run.model } });
  harness.resume();
  await root.commit(
    (tx) => root.submit(tx, { type: "input", requestId: "A", content: "A" }),
    run.context,
  );
  await harness.waitForIdle(run.context);
  await harness.close(run.context);

  const result = {
    refused: {
      conversationCreated: await attempt({ ...runtime.options, conversationCreated: created }),
      inheritedConversationCreated: await attempt(
        Object.assign(Object.create({ conversationCreated: created }), runtime.options),
      ),
      textEnv: await attempt({ ...runtime.options, env: "bad" }),
      objectEnv: await attempt({ ...runtime.options, env: {} }),
      nullEnv: await attempt({ ...runtime.options, env: null }),
    },
    accepted: await attempt({
      ...runtime.options,
      conversationCreated: undefined,
      env: undefined,
    }),
    onceEnv: [...onceEnv, envReads],
    envCalled: seen.length > 0,
    // Each call's view; all are the same.
    env: [...new Set(seen.map((view) => JSON.stringify(view)))].map((view) => JSON.parse(view)),
    dir: files.dir,
  };
  control.close();
  return result;
}
