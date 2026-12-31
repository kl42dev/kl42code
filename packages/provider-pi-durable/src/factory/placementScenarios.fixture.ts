// @effect-diagnostics nodeBuiltinImport:off -- drives disposable Factory writer and T3 Stop processes over real SQLite files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { Harness, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { offlineRuntime } from "../testkit/nativeFixture.ts";
import {
  openFencedSqliteStorage,
  openPlacementControl,
  isPlacementRefusal,
  type PlacementBinding,
} from "./PlacementFence.ts";

const WORKER = NodeURL.fileURLToPath(new URL("./placementWorker.fixture.ts", import.meta.url));
// The authoritative F1 writer, run in its own process as T3 would.
const INTAKE_STORE = new URL(
  "../../../../apps/server/src/factory/FactoryIntakeStore.ts",
  import.meta.url,
);
const SERVER_DIR = NodeURL.fileURLToPath(new URL("../../../../apps/server/", import.meta.url));
export const INSTANCE = "factory-instance";

export function fixtureFiles() {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fence-")));
  return {
    dir,
    intake: NodePath.join(dir, "intake.sqlite"),
    session: NodePath.join(dir, "session.sqlite"),
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}
type Files = ReturnType<typeof fixtureFiles>;

const T3_SCRIPT = `
const [url, path, op, instanceId, key] = process.argv.slice(1);
const { open } = await import(url);
const Effect = await import("effect/Effect");
const actor = { kind: "person", id: "person-1" };
const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const store = yield* open(path);
  return op === "stop"
    ? yield* store.stop(instanceId, key, actor)
    : yield* store.accept({ environmentId: "env", sourceNamespace: "source", requestId: key, instanceId,
        factoryId: "factory", revisionId: "revision", targetReservation: "main", delivery: "followUp",
        body: key, attachments: [], actor });
})));
process.stdout.write(JSON.stringify(result));
`;

type T3Result = { outcome: string; stop?: { generation: number } };
const t3Args = (intake: string, op: string, key: string, instanceId: string) => [
  "--input-type=module",
  "-e",
  T3_SCRIPT,
  INTAKE_STORE.href,
  intake,
  op,
  instanceId,
  key,
];

/** One F1 operation in a separate process: `accept` establishes the instance, `stop` commits an instance Stop. */
export function t3(intake: string, op: "accept" | "stop", key: string, instanceId = INSTANCE) {
  return new Promise<T3Result>((resolve, reject) =>
    NodeChildProcess.execFile(
      process.execPath,
      t3Args(intake, op, key, instanceId),
      { cwd: SERVER_DIR },
      (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(JSON.parse(stdout))),
    ),
  );
}

/** `t3`, blocking this process until the separate T3 process has committed, to cut inside a synchronous window. */
export function t3Sync(intake: string, op: "accept" | "stop", key: string, instanceId = INSTANCE) {
  const stdout = NodeChildProcess.execFileSync(
    process.execPath,
    t3Args(intake, op, key, instanceId),
    { cwd: SERVER_DIR, encoding: "utf8" },
  );
  return JSON.parse(stdout) as T3Result;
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
      ["instance", "receipt", "envelope", "stop"].map((table) =>
        db.prepare(`SELECT * FROM factory_intake_${table} ORDER BY 1`).all(),
      ),
    );
  } finally {
    db.close();
  }
}

type Event = { event: string } & Record<string, unknown>;
type Message = { reply?: number; result?: unknown; error?: string; event?: string };

/** A Factory writer process; every reply and event arrives in its stdout order. */
export async function startWorker(files: Files) {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      WORKER,
      JSON.stringify({
        dir: files.dir,
        intake: files.intake,
        session: files.session,
        instanceId: INSTANCE,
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
  await t3(files.intake, "accept", "established");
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
  await t3(files.intake, "accept", "established");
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
 * One idle submit with the writer paused inside its commit. `inside` and `committed` crash it while it holds T3's lock,
 * before and after the native COMMIT. `native` stalls it holding only the native write lock while T3 commits Stop.
 */
export async function lockWindow(files: Files, point: "inside" | "committed" | "native") {
  await t3(files.intake, "accept", "established");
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

/** A failed run keeps B queued on an idle conversation; a manual compaction already running places its summary after Stop. */
export async function compactionAfterStop(files: Files) {
  await t3(files.intake, "accept", "established");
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

/** Admission decisions of the control boundary alone, over T3-written and deliberately damaged intake files. */
export async function controlMatrix(files: Files) {
  await t3(files.intake, "accept", "established");
  await t3(files.intake, "accept", "unicode", "inst-\ufffd");
  const admitted: string[] = [];
  const attempt = (name: string, binding: Partial<PlacementBinding> = {}, checkOnly = false) => {
    const control = openPlacementControl({
      controlPath: files.intake,
      instanceId: INSTANCE,
      generation: 0,
      lease: { check: () => "held" },
      ...binding,
    });
    try {
      if (checkOnly) return control.check() ?? "admitted";
      control.admit(() => admitted.push(name));
      return "admitted";
    } catch (error) {
      if (isPlacementRefusal(error)) return error.reason;
      throw error;
    } finally {
      control.close();
    }
  };
  const rows = controlRows(files.intake);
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
    notEstablished: attempt("notEstablished", { instanceId: "unknown-instance" }),
    boundAhead: attempt("boundAhead", { generation: 1 }),
    invalidGeneration: [-1, 0.5, NaN].map((generation) => attempt("invalid", { generation })),
    aliasedInstance: attempt("alias", { instanceId: "inst-\ud800" }),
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

  const watcher = openPlacementControl({
    controlPath: files.intake,
    instanceId: INSTANCE,
    generation: 0,
    lease: { check: () => "held" },
  });
  result.watcherBeforeStop = watcher.check() ?? "admits";
  await t3(files.intake, "stop", "stop-1");
  result.watcherAfterStop = watcher.check();
  result.staleBinding = attempt("staleBinding");
  result.currentBinding = attempt("currentBinding", { generation: 1 });
  const raw = new NodeSqlite.DatabaseSync(files.intake);
  raw.exec("UPDATE factory_intake_stop SET status = 'released'");
  result.unknownStatus = attempt("unknownStatus", { generation: 1 });
  raw.exec("UPDATE factory_intake_stop SET status = 'pending'");
  raw.exec("UPDATE factory_intake_instance SET last_generation = 2");
  result.missingStop = attempt("missingStop", { generation: 2 });
  // An older state written back in place, as a restore would leave it.
  raw.exec(
    "UPDATE factory_intake_instance SET last_generation = 0; DELETE FROM factory_intake_stop",
  );
  result.watcherAfterRestore = watcher.check();
  result.restoredForWriterBoundAtStop = attempt("restoredForWriterBoundAtStop", { generation: 1 });
  result.corruptGeneration = ["", "0x0", new Uint8Array()].map((value) => {
    raw
      .prepare("UPDATE factory_intake_instance SET last_generation = ? WHERE instance_id = ?")
      .run(value, INSTANCE);
    return attempt("damaged");
  });
  raw.exec("UPDATE factory_intake_instance SET last_generation = 0");
  raw.exec("DROP TABLE factory_intake_envelope");
  result.partialSchema = attempt("partial");
  result.watcherAfterSchemaLoss = watcher.check();
  raw.close();
  const replacement = NodePath.join(files.dir, "replacement.sqlite");
  NodeFS.copyFileSync(files.intake, replacement);
  NodeFS.renameSync(replacement, files.intake);
  result.watcherAfterReplace = watcher.check();
  NodeFS.rmSync(files.intake);
  result.watcherAfterDelete = watcher.check();
  watcher.close();
  result.absent = (() => {
    try {
      openPlacementControl({
        controlPath: files.intake,
        instanceId: INSTANCE,
        generation: 0,
        lease: { check: () => "held" },
      });
      return "opened";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code;
    }
  })();
  result.absentStillAbsent = !NodeFS.existsSync(files.intake);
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

/**
 * Storage-level commits on a copy of a real session: a fenced commit between two document reads, a native refusal
 * after an admitted prefix, and a statement failure while staging.
 */
export async function storageBinding(files: Files) {
  await t3(files.intake, "accept", "established");
  await t3(files.intake, "accept", "stopped", "stopped-instance");
  await t3(files.intake, "stop", "stop-1", "stopped-instance");
  const runtime = await offlineRuntime([]);
  const { context } = runtime;
  const base = NodePath.join(files.dir, "base.sqlite");
  const plain = await openNodeSqliteStorage(base);
  let harness = await Harness.open(plain, runtime.options, context);
  const root = (await harness.root(context, { agent: { cwd: files.dir, model: runtime.model } }))
    .id;
  await harness.close(context);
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
  await harness.close(context);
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
  ) => {
    const path = NodePath.join(files.dir, `${name}.sqlite`);
    NodeFS.copyFileSync(base, path);
    if (fault !== undefined) {
      const raw = new NodeSqlite.DatabaseSync(path);
      raw.exec(fault);
      raw.close();
    }
    let leaseChecks = 0;
    const control = openPlacementControl({
      controlPath: files.intake,
      instanceId,
      generation: 0,
      lease: {
        check: () => {
          leaseChecks++;
          return "held";
        },
      },
    });
    const storage = await openFencedSqliteStorage(path, control);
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
  return {
    held: await run("held", "stopped-instance", [placement]),
    idleWrite: await run("reset", "stopped-instance", [reset]),
    queuedOnly: await run("queued", "stopped-instance", [queued]),
    continuation: await run("continuation", "stopped-instance", [
      placement.filter((write) => write.type === "entry" || write.type === "task"),
    ]),
    mixed: await run("mixed", "stopped-instance", [[], placement]),
    prefixThenNativeRefusal: await run("open", INSTANCE, [placement, placement]),
    stagingFailure: await run(
      "failing",
      INSTANCE,
      [placement],
      "CREATE TRIGGER reject BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT, 'synthetic I/O'); END",
    ),
  };
}
