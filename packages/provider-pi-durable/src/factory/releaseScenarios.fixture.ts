// @effect-diagnostics nodeBuiltinImport:off -- drives disposable Factory writer and T3 Stop processes over real SQLite files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { offlineRuntime } from "../testkit/nativeFixture.ts";
import { decodeCore, recordedReleaseCore } from "./FactoryControlProof.ts";
import type { InterruptedRun, ParkedQueue, ReleasePermission } from "./NativeRelease.ts";
import {
  admitsFreshInput,
  advanceAfterFailure,
  exclusionRequestId,
  recoverInterrupted,
  releaseQueued,
} from "./NativeRelease.ts";
import {
  openFencedHarness,
  openFencedSqliteStorage,
  openPlacementControl,
} from "./PlacementFence.ts";
import {
  bindingOf,
  controlRows,
  fifo,
  FIXTURE_STORAGE,
  fixtureFiles,
  INSTANCE,
  keylessReport,
  recordRuns,
  reportCore,
  startWorker,
  t3,
  type KeylessReport,
  type Worker,
} from "./placementScenarios.fixture.ts";

type Files = ReturnType<typeof fixtureFiles>;
type Receipt = { id: number; status: string; reason?: string; entry?: number };
type Trace = {
  calls: string[];
  requests: Array<{ users: string[]; tools: string[]; results: string[] }>;
  toolRuns: string[];
  runReads: number;
};
type Recovered = {
  tasks: Array<{ kind: string; background: boolean; status: string }>;
  interrupted: InterruptedRun[];
  parked: ParkedQueue[];
};
type Outcome = { outcome: string; reason?: string; submissionId?: number };

const open = (worker: Worker, options: Record<string, unknown> = {}) =>
  worker.call("open", { generation: 0, gated: [], failing: [], ...options });
const recover = (worker: Worker) => worker.call<Recovered>("recover");
const release = (worker: Worker, permission: ReleasePermission) =>
  worker.call<Outcome>("releaseQueued", { permission });
const advance = (worker: Worker, conversation: string, taskId: number) =>
  worker.call<Outcome>("advance", { conversation, taskId });
const receipt = (worker: Worker, request: string, conversation = "c1") =>
  worker.call<Receipt | null>("receipt", { conversation, request });
const trace = (worker: Worker) => worker.call<Trace>("trace");
const users = (value: Trace) => value.requests.map((request) => request.users);
// What the commit check requires of any release-kind entry of the never-stopped instance `establish` creates.
const OPEN_CLAIM = { instanceId: INSTANCE, epoch: "epoch-1", authority: "open", generation: 0 };

const report = (worker: Worker, run: InterruptedRun) =>
  worker.call<KeylessReport>("report", { run });
/** T3's current owner records `runs` as `worker`'s store shows them, as the daemon must before any release. */
async function recordRecovered(files: Files, worker: Worker, ...runs: InterruptedRun[]) {
  const reports: KeylessReport[] = [];
  for (const run of runs) reports.push(await report(worker, run));
  const result = await recordRuns(files.intake, reports);
  if (result.outcome !== "recorded")
    throw new Error(`Unrecorded fixture: ${JSON.stringify(result)}`);
  return reports;
}

function permit(run: InterruptedRun, change: Partial<ReleasePermission> = {}): ReleasePermission {
  return {
    storageId: run.storageId,
    permissionId: "permission-1",
    actor: { kind: "person", id: "person-1" },
    instanceId: INSTANCE,
    epoch: "epoch-1",
    authority: { kind: "open", generation: 0 },
    interrupted: run,
    ...change,
  };
}

/** Names the submissions of an interrupted run by their request IDs, so results compare across runs. */
async function describe(
  worker: Worker,
  run: InterruptedRun,
  requests: string[],
  conversation = "c1",
) {
  const ids = new Map<number, string>();
  for (const request of requests) {
    const found = await receipt(worker, request, conversation);
    if (found !== null) ids.set(found.id, request);
  }
  return {
    reason: run.reason,
    inputs: run.inputs.map((id) => ids.get(id) ?? id),
    queued: run.queued.map((id) => ids.get(id) ?? id),
    toolCalls: run.toolCalls.map((call) => call.name),
    bounded: run.first <= run.last,
  };
}

/**
 * No Stop: the writer dies while B's generation and a background compaction are at their model calls with C kept.
 * A new process recovers paused, refuses every unbound release, releases once, replays, and takes a fresh D.
 */
export async function backgroundRecovery(files: Files) {
  await t3(files.intake, "establish", "established");
  const requests = ["A", "B", "C", "D"];
  await using first = await startWorker(files);
  await open(first, { background: true, gated: ["B", "compaction"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.call("resume");
  await first.call("idle");
  await first.call("submit", { conversation: "c1", request: "B" });
  const entered = [
    (await first.next("entered")).label,
    (await first.next("entered")).label,
  ].toSorted();
  await first.call("submit", { conversation: "c1", request: "C" });
  const crashed = await first.call("state", { requests: { c1: requests } });
  await first.kill();
  await t3(files.intake, "adopt", "epoch-2");
  let established = controlRows(files.intake);

  await using second = await startWorker(files);
  await open(second, { conversations });
  const reopened = await second.call("state", { requests: { c1: requests } });
  const recovered = await recover(second);
  const run = recovered.interrupted[0]!;
  const interrupted = await describe(second, run, requests);
  const settled = await second.call("state", { requests: { c1: requests } });
  const stopped = await receipt(second, "B");
  const own = { epoch: "epoch-2" };
  // The successor recovered passively with no record; nothing it kept moves until T3 holds its comparison.
  const refusedUnready = await release(second, permit(run, own));
  const untouched = controlRows(files.intake) === established;
  const beforeRecord = {
    release: refusedUnready,
    calls: (await trace(second)).calls,
    registered: (await t3(files.intake, "ready", FIXTURE_STORAGE)).outcome,
  };
  await recordRecovered(files, second, run);
  // T3's readiness and run rows are its only control writes; the writer adds none before or after them.
  established = controlRows(files.intake);
  const refused = {
    agent: await release(
      second,
      permit(run, { ...own, actor: { kind: "agent", id: "a" } as never }),
    ),
    owner: await release(second, permit(run, { ...own, instanceId: "other-instance" })),
    epoch: await release(second, permit(run)),
    generation: await release(
      second,
      permit(run, { ...own, authority: { kind: "open", generation: 1 } }),
    ),
    unproven: await release(
      second,
      permit(run, { ...own, authority: { kind: "released", stopId: "stop-1", generation: 1 } }),
    ),
    rangeMoved: await release(
      second,
      permit(run, { ...own, interrupted: { ...run, last: (run.last + 1) as never } }),
    ),
    queueChanged: await release(
      second,
      permit(run, { ...own, interrupted: { ...run, queued: [] } }),
    ),
    noFailure: await release(
      second,
      permit(run, {
        ...own,
        interrupted: { ...run, conversationId: (run.conversationId + 1000) as never },
      }),
    ),
    reasonChanged: await release(
      second,
      permit(run, { ...own, interrupted: { ...run, reason: "restart_limit" } }),
    ),
    toolAdded: await release(
      second,
      permit(run, {
        ...own,
        interrupted: { ...run, toolCalls: [{ entry: run.first, id: "call", name: "fixture" }] },
      }),
    ),
    automatic: await advance(second, "c1", run.taskId),
  };
  const malformed = {
    permissionId: await release(second, permit(run, { ...own, permissionId: "" })),
    epoch: await release(second, permit(run, { epoch: "" })),
    actor: await release(second, permit(run, { ...own, actor: { kind: "person", id: "" } })),
    generation: await release(
      second,
      permit(run, { ...own, authority: { kind: "open", generation: -1 } }),
    ),
    task: await release(
      second,
      permit(run, { ...own, interrupted: { ...run, taskId: "1" as never } }),
    ),
    queueDigest: await release(
      second,
      permit(run, { ...own, interrupted: { ...run, queueDigest: " " } }),
    ),
  };
  const beforeRelease = await trace(second);
  const released = await release(second, permit(run, own));
  await second.call("idle");
  const afterRelease = await trace(second);
  const replayed = await release(second, permit(run, own));
  const repeated = await release(second, permit(run, { ...own, permissionId: "permission-2" }));
  const replayChanged = await release(
    second,
    permit(run, { ...own, interrupted: { ...run, reason: "interrupted" } }),
  );
  await second.call("submit", { conversation: "c1", request: "D" });
  await second.call("idle");
  const final = await second.call("state", { requests: { c1: requests } });
  const afterD = await trace(second);
  const bAfter = await receipt(second, "B");
  await second.exit();
  const controlUnchanged = untouched && controlRows(files.intake) === established;
  await t3(files.intake, "adopt", "epoch-3");

  await using third = await startWorker(files);
  await open(third, { conversations });
  const again = await recover(third);
  const reopenedReplay = await release(third, permit(run, own));
  await third.call("idle");
  return {
    entered,
    crashed,
    reopened,
    accounted: recovered.tasks.toSorted((a, b) => a.kind.localeCompare(b.kind)),
    interrupted,
    settled,
    beforeRecord,
    refused,
    malformed,
    callsBeforeRelease: beforeRelease.calls,
    released: released.outcome,
    releaseRequests: users(afterRelease),
    replayed: replayed.outcome === "replayed" && replayed.submissionId === released.submissionId,
    repeated,
    replayChanged,
    afterD: users(afterD),
    final,
    bUnchanged: JSON.stringify(bAfter) === JSON.stringify(stopped),
    reopenedRecovery: again,
    reopenedReplay:
      reopenedReplay.outcome === "replayed" &&
      reopenedReplay.submissionId === released.submissionId,
    reopenedCalls: (await trace(third)).calls,
    controlUnchanged,
  };
}

/**
 * No Stop: A dies in its request with B kept; a second process commits A's retry and dies before or after its
 * deadline. Recovery leaves no attempt; one release runs B alone. `due` loses the release's reply to a crash.
 */
export async function pendingRetry(files: Files, deadline: "future" | "due") {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B"] } };
  await using first = await startWorker(files);
  await open(first, { retry: true, clock: 1000, gated: ["A"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.call("resume");
  await first.next("entered");
  await first.call("submit", { conversation: "c1", request: "B" });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, retry: true, clock: 1000 });
  const until = await second.call<number>("retryPending");
  await second.kill();

  await using third = await startWorker(files);
  await open(third, { conversations, retry: true, clock: deadline === "due" ? until : 1000 });
  const reopened = await third.call("state", requests);
  const recovered = await recover(third);
  await third.call("clock", { at: until + 1 });
  await third.call("idle");
  const settled = await third.call("state", requests);
  const run = recovered.interrupted[0]!;
  const interrupted = await describe(third, run, ["A", "B"]);
  const stopped = await receipt(third, "A");
  await recordRecovered(files, third, run);
  if (deadline === "future") {
    const released = await release(third, permit(run));
    await third.call("idle");
    const replayed = await release(third, permit(run));
    return {
      reopened,
      accounted: recovered.tasks,
      interrupted,
      settled,
      released: released.outcome,
      replayed: replayed.submissionId === released.submissionId ? replayed.outcome : "changed",
      requests: users(await trace(third)),
      final: await third.call("state", requests),
      aUnchanged: JSON.stringify(await receipt(third, "A")) === JSON.stringify(stopped),
    };
  }
  const gate = fifo(files, "gate");
  await third.call("barrier", {
    barrier: { path: files.session, sql: "COMMIT", when: "after", fifo: gate, locked: true },
  });
  void release(third, permit(run)).catch(() => undefined);
  // The writer is blocked right after the native COMMIT, so it cannot reply or reach a model call before the kill.
  await third.next("barrier");
  await third.kill();

  await t3(files.intake, "adopt", "epoch-2");
  await using fourth = await startWorker(files);
  await open(fourth, { conversations });
  const reopenedAfterAck = await fourth.call("state", requests);
  const afterAck = await recover(fourth);
  const replayed = await release(fourth, permit(run));
  await fourth.call("idle");
  return {
    reopened,
    accounted: recovered.tasks,
    interrupted,
    settled,
    reopenedAfterAck,
    recoveredAfterAck: afterAck.interrupted.map((next) => next.reason),
    replayed: replayed.outcome,
    calls: (await trace(fourth)).calls,
    final: await fourth.call("state", requests),
    aUnchanged: JSON.stringify(await receipt(fourth, "A")) === JSON.stringify(stopped),
  };
}

/**
 * No Stop: A completed a tool pair; B's tool is executing when the writer dies, C kept or nothing kept. Recovery adds no
 * tool or model call; the release excludes B's whole range and keeps A's pair for C and a fresh D.
 */
export async function interruptedTool(files: Files, replay: "safe" | "unsafe", keep: boolean) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B", "C", "D"] } };
  const tools = { tools: ["A", "B"], toolGated: ["B"], replay };
  await using first = await startWorker(files);
  await open(first, tools);
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.call("resume");
  await first.call("idle");
  await first.call("submit", { conversation: "c1", request: "B" });
  const entered = (await first.next("entered")).label;
  if (keep) await first.call("submit", { conversation: "c1", request: "C" });
  const crashed = await trace(first);
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, ...tools });
  const recovered = await recover(second);
  const run = recovered.interrupted[0]!;
  const interrupted = await describe(second, run, ["A", "B", "C"]);
  const stopped = await receipt(second, "B");
  await recordRecovered(files, second, run);
  const toolsOmitted = await release(second, permit({ ...run, toolCalls: [] }));
  const released = await release(second, permit(run));
  await second.call("idle");
  const afterRelease = (await trace(second)).requests.length;
  const forgedReplay = await release(second, permit({ ...run, toolCalls: [] }));
  await second.call("submit", { conversation: "c1", request: "D" });
  await second.call("idle");
  const after = await trace(second);
  return {
    entered,
    toolRunsBeforeCrash: crashed.toolRuns,
    accounted: recovered.tasks.map((task) => task.kind).toSorted(),
    interrupted,
    toolsOmitted,
    released: released.outcome,
    forgedReplay,
    releaseCalls: afterRelease,
    requests: after.requests,
    toolRunsAfterRecovery: after.toolRuns,
    bUnchanged: JSON.stringify(await receipt(second, "B")) === JSON.stringify(stopped),
    final: await second.call("state", requests),
  };
}

/** Ordinary failures under an open instance: one automatic advancement each, a collision, and a Stop that blocks it. */
export async function ordinaryFailure(files: Files) {
  await t3(files.intake, "establish", "established");
  await using worker = await startWorker(files);
  await open(worker, {
    gated: ["A1", "A7", "A8", "A9", "A10"],
    failing: ["A1", "A2", "A3", "A4", "A5+tool", "A6", "A7", "A8", "A9", "A10"],
    tools: ["A5"],
    replay: "unsafe",
  });
  const ids: Record<string, unknown> = {};
  for (const name of ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10"])
    ids[name] = await worker.call("create", { name });
  await worker.call("resume");
  const fail = async (conversation: string, request: string) => {
    await worker.call("submit", { conversation, request });
    await worker.call("idle");
    return worker.call<{ taskId: number; reason: string; first: number }>("failure", {
      conversation,
    });
  };
  await worker.call("submit", { conversation: "c1", request: "A1" });
  await worker.next("entered");
  await worker.call("submit", { conversation: "c1", request: "B1" });
  await worker.call("release", { label: "A1" });
  await worker.call("idle");
  const failure1 = await worker.call<{ taskId: number; reason: string }>("failure", {
    conversation: "c1",
  });
  const kept = await worker.call("state", { requests: { c1: ["A1", "B1"] } });
  const advanced = await advance(worker, "c1", failure1.taskId);
  await worker.call("idle");
  const replayed = await advance(worker, "c1", failure1.taskId);
  await worker.call("idle");
  const keptRequests = users(await trace(worker));

  const failure2 = await fail("c2", "A2");
  const beforeEmpty = (await trace(worker)).calls.length;
  const empty = await advance(worker, "c2", failure2.taskId);
  await worker.call("idle");
  const emptyAddedCalls = (await trace(worker)).calls.length - beforeEmpty;
  const emptyReplay = await advance(worker, "c2", failure2.taskId);
  await worker.call("submit", { conversation: "c2", request: "D2" });
  await worker.call("idle");
  const freshAfterEmpty = users(await trace(worker)).at(-1);

  const failure3 = await fail("c3", "A3");
  const failure6 = await fail("c6", "A6");
  const strandedFailures = [];
  for (const n of [7, 8]) {
    const conversation = "c" + n;
    const label = "A" + n;
    const old = await worker.call("submit", { conversation, request: "old" + n });
    await worker.call("idle");
    await worker.call("submit", { conversation, request: label });
    await worker.next("entered");
    await worker.call("submit", { conversation, request: "B" + n });
    await worker.call("release", { label });
    await worker.call("idle");
    const failure = await worker.call<{ taskId: number; first: number }>("failure", {
      conversation,
    });
    strandedFailures.push({ n, conversation, old, failure });
  }
  // A queued summary can be applied without starting another run, leaving the failure visible to Pi.
  const c9 = { conversation: "c9" };
  await worker.call("submit", { ...c9, request: "old9" });
  await worker.call("idle");
  await worker.call("submit", { ...c9, request: "A9" });
  await worker.next("entered");
  await worker.call("compacted", c9);
  await worker.call("release", { label: "A9" });
  await worker.call("idle");
  const failed = await worker.call<{ taskId: number }>("failure", c9);
  const summaryOnly = {
    before: await worker.call("admits", c9),
    advanced: (await advance(worker, "c9", failed.taskId)).outcome,
    replayed: (await advance(worker, "c9", failed.taskId)).outcome,
    after: await worker.call("admits", c9),
  };
  const c10 = { conversation: "c10" };
  await worker.call("submit", { ...c10, request: "old10" });
  await worker.call("idle");
  await worker.call("submit", { ...c10, request: "A10" });
  await worker.next("entered");
  await worker.call("submit", { ...c10, request: "B10" });
  await worker.call("compacted", c10);
  await worker.call("release", { label: "A10" });
  await worker.call("idle");
  const mixed = await worker.call<{ taskId: number }>("failure", c10);
  const first = await advance(worker, "c10", mixed.taskId);
  await worker.call("idle");
  const again = await advance(worker, "c10", mixed.taskId);
  const failure4 = await fail("c4", "A4");
  // Each parks its conversation, which holds every later placement in this store; a done write still lands.
  const failure5 = await fail("c5", "A5");
  await worker.call("note", {
    conversation: "c3",
    request: exclusionRequestId("after-failure", failure3.taskId as never),
  });
  const collision = await advance(worker, "c3", failure3.taskId);

  const afterTool = await advance(worker, "c5", failure5.taskId);
  // A stored advance record past a tool round, with exact omissions, never replays.
  await worker.call("forge", {
    conversation: "c5",
    request: exclusionRequestId("after-failure", failure5.taskId as never),
    includeToolCalls: true,
    kind: "t3.factory.after-failure",
    data: {
      conversationId: ids.c5,
      taskId: failure5.taskId,
      reason: "model_error",
      first: failure5.first,
      last: null,
      queued: [],
    },
  });
  const forgedAfterTool = await advance(worker, "c5", failure5.taskId);
  // An exact advance record that names another conversation never replays.
  await worker.call("forge", {
    conversation: "c6",
    request: exclusionRequestId("after-failure", failure6.taskId as never),
    kind: "t3.factory.after-failure",
    data: {
      conversationId: ids.c5,
      taskId: failure6.taskId,
      reason: "model_error",
      first: failure6.first,
      last: null,
      queued: [],
    },
  });
  const otherConversation = await advance(worker, "c6", failure6.taskId);

  const stranded = [];
  for (const { n, conversation, old, failure } of strandedFailures) {
    await worker.call("forge", {
      conversation,
      request: exclusionRequestId("after-failure", failure.taskId as never),
      kind: "t3.factory.after-failure",
      data: {
        conversationId: ids[conversation],
        taskId: failure.taskId,
        reason: "model_error",
        first: failure.first,
        last: null,
        queued: n === 7 ? [] : [old],
      },
    });
    stranded.push(await advance(worker, conversation, failure.taskId));
  }
  await worker.call("writer", { change: { epoch: "" } });
  const emptyEpoch = await advance(worker, "c4", failure4.taskId);
  // A writer whose own facts contradict its control never advances.
  const contradicted: Record<string, Outcome> = {};
  for (const change of [{ epoch: "other" }, { generation: 1 }, { instanceId: "other" }]) {
    await worker.call("writer", { change });
    contradicted[Object.keys(change)[0]!] = await advance(worker, "c4", failure4.taskId);
    await worker.call("writer", {
      change: { epoch: "epoch-1", generation: 0, instanceId: INSTANCE },
    });
  }
  await t3(files.intake, "stop", "stop-1");
  const held = await advance(worker, "c4", failure4.taskId);
  const replayAfterStop = await advance(worker, "c1", failure1.taskId);
  const after = await trace(worker);
  const final = await worker.call("state", { requests: { c1: ["A1", "B1"] } });
  await worker.kill();
  await using reopened = await startWorker(files);
  await open(reopened, { conversations: ids });
  const parked = (await recover(reopened)).parked.map((queue) => [
    queue.reason,
    queue.queued.length,
  ]);
  const reopenedAdmits = await reopened.call("admits", c9);
  await reopened.exit();
  // Another instance's writer on this file does not take c9's advance as its own.
  await t3(files.intake, "establish", "second", "other-instance");
  await using stranger = await startWorker(files, "other-instance");
  await open(stranger, { conversations: ids });
  return {
    reasons: [failure1, failure2, failure3, failure5, failure4].map((failure) => failure.reason),
    kept,
    advanced: advanced.outcome,
    replayed: replayed.submissionId === advanced.submissionId ? replayed.outcome : "changed",
    keptRequests,
    final,
    mixed: [first.outcome, again.outcome, again.submissionId === first.submissionId],
    contradicted,
    summaryOnly: {
      ...summaryOnly,
      reopened: reopenedAdmits,
      foreign: await stranger.call("admits", c9),
    },
    parked,
    empty: empty.outcome,
    emptyAddedCalls,
    emptyReplay: emptyReplay.outcome,
    freshAfterEmpty,
    collision,
    afterTool,
    forgedAfterTool,
    stranded,
    otherConversation,
    emptyEpoch,
    held,
    replayAfterStop: replayAfterStop.outcome,
    calls: after.calls,
  };
}

/**
 * No Stop at the crash. Recovery reads the open control, then T3 commits Stop while the release holds only the native
 * write lock. The commit is refused; after reopen the real Stop still holds every release.
 */
export async function competingStop(files: Files) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.call("resume");
  await first.next("entered");
  await first.call("submit", { conversation: "c1", request: "B" });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations });
  const recovered = await recover(second);
  const run = recovered.interrupted[0]!;
  await recordRecovered(files, second, run);
  const gate = fifo(files, "gate");
  // After the in-transaction check, just before the lock its COMMIT takes.
  await second.call("barrier", {
    barrier: { path: files.intake, sql: "BEGIN IMMEDIATE", when: "before", fifo: gate },
  });
  const releasing = release(second, permit(run));
  await second.next("barrier");
  await t3(files.intake, "stop", "stop-1");
  const stopped = controlRows(files.intake);
  NodeFS.writeFileSync(gate, "go");
  const atCommit = await releasing;
  const refusal = await second.next("refused");
  await second.exit();

  await using third = await startWorker(files);
  await open(third, { conversations, generation: 1 });
  const reopened = await third.call("state", requests);
  const again = await recover(third);
  const next = again.interrupted[0]!;
  const bound = { authority: { kind: "open", generation: 1 } } as const;
  return {
    atCommit,
    refusal: refusal.reason,
    reopened,
    sameEvidence: JSON.stringify(next) === JSON.stringify(run),
    staleGeneration: await release(third, permit(next)),
    held: await release(third, permit(next, bound)),
    unproven: await release(
      third,
      permit(next, { authority: { kind: "released", stopId: "stop-1", generation: 1 } }),
    ),
    calls: (await trace(third)).calls,
    final: await third.call("state", requests),
    controlUnchanged: controlRows(files.intake) === stopped,
  };
}

type Cut =
  | "first-system"
  | "before"
  | "inside"
  | "earlier"
  | "queued-before"
  | "queued-after"
  | "queued-inside";

/**
 * A summary next to B's run, B interrupted with C kept. A blocking compaction inside the run cuts `before` B, `inside`
 * it after a tool round, or `earlier` in A1's completed tool turn, so B's baseline system prompt must stay leading. A
 * manual summary finished while B was busy waits queued: cut at B (`queued-before`) or after B's tool round
 * (`queued-inside`). Only summaries of accepted context are released; one covering B parks the queue.
 */
export async function compactedRange(files: Files, cut: Cut) {
  await t3(files.intake, "establish", "established");
  const accepted = cut === "earlier" ? ["A0", "A1"] : ["A"];
  const requests = { requests: { c1: [...accepted, "B", "C", "D"] } };
  const tool = { replay: "unsafe" };
  const options = {
    "first-system": { gated: ["B"], tools: ["registered"], ...tool },
    before: { blocking: 500, gated: ["B"] },
    inside: { blocking: 500, gated: ["summary+tool"], tools: ["B"], ...tool },
    earlier: { blocking: 500, keep: 1200, gated: ["B"], tools: ["A1"], ...tool },
    "queued-before": { gated: ["B"] },
    "queued-after": { gated: ["B"] },
    "queued-inside": { gated: ["B+tool"], tools: ["B"], ...tool },
  }[cut];
  if (cut === "first-system") {
    await using initial = await startWorker(files);
    await open(initial);
    await initial.call("create", { name: "c1" });
    await initial.call("submit", { conversation: "c1", request: "A" });
    await initial.call("idle");
    await initial.exit();
  }
  await using first = await startWorker(files);
  await open(first, options);
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  const turn = async (request: string, pad?: number) => {
    await first.call("submit", { conversation: "c1", request, pad });
    await first.call("idle");
  };
  await first.call("resume");
  if (cut !== "first-system")
    for (const request of accepted) await turn(request, request === "A1" ? 2000 : undefined);
  const queued = cut.startsWith("queued");
  await first.call("submit", { conversation: "c1", request: "B", pad: queued ? undefined : 4000 });
  const entered = (await first.next("entered")).label;
  if (queued && cut !== "queued-after") await first.call("compacted", { conversation: "c1" });
  await first.call("submit", { conversation: "c1", request: "C" });
  if (cut === "queued-after") await first.call("compacted", { conversation: "c1" });
  const crashed = (await trace(first)).calls;
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, ...options, gated: [] });
  const recovered = await recover(second);
  const run = recovered.interrupted[0] ?? recovered.parked[0]?.run;
  if (recovered.interrupted.length > 0) await recordRecovered(files, second, run!);
  const result = {
    entered,
    crashed,
    interrupted: recovered.interrupted.length,
    parked: recovered.parked.map((parked) => parked.reason),
    evidence: run === undefined ? undefined : await describe(second, run, ["A", "B", "C"]),
    released: run === undefined ? undefined : await release(second, permit(run)),
  };
  await second.call("idle");
  // A fresh input next to an unreleased range would carry it; intake must hold it (deferred), so none is sent here.
  if (result.released?.outcome === "released") {
    await second.call("submit", { conversation: "c1", request: "D" });
    await second.call("idle");
  }
  const after = await trace(second);
  return {
    ...result,
    ...(result.released?.outcome === "released" &&
      run && { replay: (await release(second, permit(run))).outcome }),
    released: result.released?.outcome === "refused" ? result.released : result.released?.outcome,
    requests: after.requests,
    toolRuns: after.toolRuns,
    final: await second.call("state", requests),
  };
}

/** A answered and its afterRun task runs when the writer dies with B queued: no failure records B, so it is parked. */
export async function strandedQueue(files: Files) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B"] } };
  await using first = await startWorker(files);
  await open(first, { afterRun: true });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.call("resume");
  const entered = (await first.next("entered")).label;
  await first.call("submit", { conversation: "c1", request: "B" });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, afterRun: true });
  const recovered = await recover(second);
  await second.call("idle");
  const b = await receipt(second, "B");
  return {
    admits: await second.call("admits", { conversation: "c1" }),
    entered,
    accounted: recovered.tasks.map((task) => task.kind).toSorted(),
    interrupted: recovered.interrupted,
    parked: recovered.parked.map((parked) => ({
      reason: parked.reason,
      queued: parked.queued.map((id) => (id === b?.id ? "B" : id)),
      run: parked.run,
    })),
    final: await second.call("state", requests),
  };
}

/**
 * B is placed and its committed retry sleeps when the writer dies, with C kept; a T3 Stop may follow. Recovery before
 * and at the deadline makes no attempt; an open release runs C alone after A, a Stop holds it.
 */
export async function placedRetry(files: Files, deadline: "future" | "due", stop: boolean) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B", "C"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A", "B"], retry: true, clock: 1000 });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.call("resume");
  await first.next("entered");
  await first.call("submit", { conversation: "c1", request: "B" });
  await first.call("submit", { conversation: "c1", request: "C" });
  await first.call("release", { label: "A" });
  await first.next("entered");
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, retry: true, clock: 1000 });
  const until = await second.call<number>("retryPending");
  await second.kill();
  if (stop) await t3(files.intake, "stop", "stop-1");

  await using third = await startWorker(files);
  const clock = deadline === "due" ? until : 1000;
  const scheduling = await open(third, { conversations, retry: true, clock });
  const recovered = await recover(third);
  await third.call("clock", { at: until + 1 });
  await third.call("idle");
  const run = recovered.interrupted[0]!;
  const stopped = await receipt(third, "B");
  // A held instance records no open observation; the Stop refuses first either way.
  if (!stop) await recordRecovered(files, third, run);
  const released = await release(third, permit(run));
  await third.call("idle");
  return {
    scheduling,
    accounted: recovered.tasks,
    interrupted: await describe(third, run, ["A", "B", "C"]),
    released: released.outcome === "refused" ? released : released.outcome,
    requests: users(await trace(third)),
    bUnchanged: JSON.stringify(await receipt(third, "B")) === JSON.stringify(stopped),
    final: await third.call("state", requests),
  };
}

/**
 * Three conversations of one instance. c3 failed ordinarily with G kept; c1 was interrupted with B kept and recovered
 * by one process; c2 is mid-request when the next one dies. Reopened paused, neither command may wake c2's work; after
 * recovery each moves its own queue once. A forged release, a duplicate key and an exhausted search park or refuse.
 */
export async function pausedConversations(files: Files) {
  await t3(files.intake, "establish", "established");
  const names = { requests: { c1: ["A", "B"], c2: ["X"], c3: ["F", "G"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A", "F"], failing: ["F"] });
  const conversations: Record<string, unknown> = {};
  for (const name of ["c1", "c2", "c3"]) conversations[name] = await first.call("create", { name });
  await first.call("resume");
  await first.call("submit", { conversation: "c3", request: "F" });
  await first.next("entered");
  await first.call("submit", { conversation: "c3", request: "G" });
  await first.call("release", { label: "F" });
  await first.call("idle");
  const failure = await first.call<{ taskId: number }>("failure", { conversation: "c3" });
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.next("entered");
  await first.call("submit", { conversation: "c1", request: "B" });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, gated: ["X"] });
  const run = (await recover(second)).interrupted[0]!;
  await recordRecovered(files, second, run);
  await second.call("submit", { conversation: "c2", request: "X" });
  await second.next("entered");
  await second.kill();

  await using third = await startWorker(files);
  await open(third, { conversations });
  const beforeRecovery = {
    release: await release(third, permit(run)),
    advance: await advance(third, "c3", failure.taskId),
    state: await third.call("state", names),
  };
  const recovered = await recover(third);
  const runX = recovered.interrupted.find((next) => next.conversationId !== run.conversationId)!;
  const [reportX] = await recordRecovered(files, third, runX);
  const recovery = {
    sameEvidence: recovered.interrupted.some(
      (next) => JSON.stringify(next) === JSON.stringify(run),
    ),
    interrupted: await describe(third, runX, ["X"], "c2"),
    parked: recovered.parked.map((parked) => [parked.reason, parked.run?.reason]),
  };
  const released = await release(third, permit(run));
  await third.call("idle");
  const advanced = await advance(third, "c3", failure.taskId);
  await third.call("idle");
  // A release-kind write that omits exactly X's range with T3's recorded core, but carries no permission, must not
  // count as its release.
  await third.call("forge", {
    conversation: "c2",
    request: exclusionRequestId("release", runX.taskId),
    kind: "t3.factory.release",
    data: { ...runX, queued: [], toolCalls: [], ...OPEN_CLAIM, core: reportCore(reportX!) },
  });
  await third.call("duplicate", {
    conversation: "c1",
    request: exclusionRequestId("release", run.taskId),
    filler: 150,
  });
  const duplicated = await release(third, permit(run));
  const thirdState = await third.call("state", names);
  const calls = (await trace(third)).calls;
  await third.exit();

  await using fourth = await startWorker(files);
  await open(fourth, { conversations });
  const again = await recover(fourth);
  const afterRestart = {
    interrupted: again.interrupted.length,
    parked: again.parked.map((parked) => [parked.reason, parked.run?.taskId === runX.taskId]),
    duplicated: await release(fourth, permit(run)),
    replayed: (await advance(fourth, "c3", failure.taskId)).outcome,
  };
  await fourth.call("writer", { change: { scanLimit: 2 } });
  const exhausted = await advance(fourth, "c3", failure.taskId);
  await fourth.call("writer", { change: { epoch: "" } });
  const emptyEpoch = await release(fourth, permit(run));
  return {
    beforeRecovery,
    recovery,
    released: released.outcome,
    advanced: advanced.outcome,
    calls,
    thirdState,
    duplicated,
    afterRestart,
    exhausted,
    emptyEpoch,
    fourthCalls: (await trace(fourth)).calls,
  };
}

/**
 * Eight conversations of one dead writer. c1 (B1 interrupted, C1 kept) and c2 (B2 interrupted in its tool) get forged
 * release writes: an inverted range, and a truncated range with consistent omissions. c3 failed with a model error after
 * a tool round, G3 kept, and gets a forged advance record. c4 (B4 interrupted, nothing kept) is released for real.
 * After a restart every forgery stays visible and refused, the real release replays, and bad inputs are malformed.
 */
export async function forgedRecords(files: Files) {
  await t3(files.intake, "establish", "established");
  const names = { requests: { c1: ["B1", "C1"], c3: ["F3", "G3"], c5: ["B5", "C5"], c6: ["B6"] } };
  const options = {
    tools: ["B2", "F3"],
    toolGated: ["B2"],
    failing: ["F3+tool"],
    replay: "unsafe",
  };
  await using first = await startWorker(files);
  await open(first, {
    ...options,
    gated: ["F3+tool", "B1", "B4", "B5", "B6", "B7", "B8", "B9", "B10", "B11", "B12"],
  });
  const conversations: Record<string, unknown> = {};
  for (const name of ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10", "c11", "c12"])
    conversations[name] = await first.call("create", { name });
  await first.call("resume");
  await first.call("submit", { conversation: "c12", request: "A12" });
  await first.call("idle");
  for (const [conversation, request] of [
    ["c1", "B1"],
    ["c2", "B2"],
    ["c4", "B4"],
    ["c5", "B5"],
    ["c6", "B6"],
    ["c7", "B7"],
    ["c8", "B8"],
    ["c9", "B9"],
    ["c10", "B10"],
    ["c11", "B11"],
    ["c12", "B12"],
  ] as const) {
    await first.call("submit", { conversation, request });
    await first.next("entered");
  }
  // c3 fails after every other run was placed: from then on nothing of this store is placed.
  await first.call("submit", { conversation: "c3", request: "F3" });
  await first.next("entered");
  await first.call("submit", { conversation: "c3", request: "G3" });
  await first.call("releaseToEnd", { label: "F3+tool", conversation: "c3" });
  const failure = await first.call<{ taskId: number; first: number }>("failure", {
    conversation: "c3",
  });
  await first.call("submit", { conversation: "c1", request: "C1" });
  await first.call("submit", { conversation: "c5", request: "C5" });
  await first.call("compacted", { conversation: "c12" });
  // An unrecognised write that adds model context waits in c6's inbox while B6 runs.
  await first.call("note", { conversation: "c6", request: "foreign", model: true });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, ...options });
  const recovered = await recover(second);
  const [run1, run2, run4, run5, run7, run8, run9, run10, run11, run12] = recovered.interrupted;
  // T3 holds every run, so each forgery below carries the core T3 recorded for its key and passes the commit check.
  // c7's forgery names a later first entry, which T3 was told about too: a copied digest is the fence's limit.
  const shifted7 = { ...run7!, first: (run7!.first + 1) as never };
  const reports = await recordRecovered(files, second, ...recovered.interrupted, shifted7);
  const coreOf = (run: InterruptedRun) =>
    reportCore(
      reports.find(
        (found) => found.run.conversationId === run.conversationId && found.run.first === run.first,
      )!,
    );
  // c3's and c6's parked queues hold every queue of this store, so no real release moves.
  const drained = await release(second, permit(run12!));
  const released = await release(second, permit(run4!));
  await second.exit();

  // Written around the fence, which refuses a release-kind entry in a held store; each omits its range's model entries.
  await using forger = await startWorker(files);
  const { storeIncarnation, storageId } = run1!;
  const note = (conversation: string, kind: string, taskId: number, data: object) =>
    forger.call("unfenced", {
      conversationId: conversations[conversation],
      request: exclusionRequestId(
        kind === "release" ? "release" : "after-failure",
        taskId as never,
      ),
      kind: `t3.factory.${kind}`,
      data: kind === "release" ? { storeIncarnation, storageId, ...data } : data,
    });
  const bound = (run: InterruptedRun, last: number) => ({
    conversationId: run.conversationId,
    taskId: run.taskId,
    first: run.first,
    last,
    ...OPEN_CLAIM,
    core: coreOf(run),
  });
  await note("c1", "release", run1!.taskId, bound(run1!, 0));
  await note("c2", "release", run2!.taskId, bound(run2!, run2!.first));
  await note("c3", "after-failure", failure.taskId, {
    conversationId: 123456,
    taskId: failure.taskId,
    reason: "aborted",
    first: failure.first,
    last: 0,
  });
  // The record a release would store, written outside admission: c5's C5 never moved; c7's omits all but B7's input;
  // c8's omits only B8's input.
  const forge = (
    conversation: string,
    run: InterruptedRun,
    start: number,
    last = run.last,
    digest: string | null = run.queueDigest,
  ) => {
    const { conversationId, taskId, reason, inputs, queued, toolCalls } = run;
    return note(conversation, "release", taskId, {
      permissionId: "permission-1",
      actor: "person-1",
      ...OPEN_CLAIM,
      conversationId,
      taskId,
      reason,
      first: start,
      last,
      ...(digest !== null && { queueDigest: digest }),
      inputs,
      queued,
      toolCalls,
      core: coreOf({ ...run, first: start as never }),
    });
  };
  await forge("c5", run5!, run5!.first);
  await forge("c7", run7!, shifted7.first);
  await forge("c8", run8!, run8!.first, run8!.first);
  await forge("c9", run9!, run9!.first, run9!.last, null);
  await forge("c10", run10!, run10!.first, run10!.last, " ");
  await forge("c11", run11!, run11!.first, run11!.last, "queue-v1:" + "0".repeat(64));
  await forger.exit();

  await using third = await startWorker(files);
  await open(third, { conversations, ...options });
  const again = await recover(third);
  const malformed = async (change: Record<string, unknown>, act: () => Promise<Outcome>) => {
    await third.call("writer", { change });
    const outcome = await act();
    await third.call("writer", { change: { scanLimit: 100_000, instanceId: INSTANCE } });
    return outcome;
  };
  const replay4 = () => release(third, permit(run4!));
  return {
    recovered: {
      interrupted: recovered.interrupted.map((run) => run.toolCalls.length),
      parked: recovered.parked.map((parked) => [parked.reason, parked.run?.reason]),
    },
    released,
    again: {
      interrupted: again.interrupted.length,
      parked: again.parked.map((parked) => [
        parked.reason,
        parked.run?.taskId,
        parked.queued.length,
      ]),
    },
    writeOnly: [run12!.queued.length, drained, await release(third, permit(run12!))],
    expected: [run1, run2, failure, run5, run7, run8, run9, run10, run11].map((run) => run!.taskId),
    refused: {
      inverted: await release(third, permit(run1!)),
      truncated: await release(third, permit(run2!)),
      advance: await advance(third, "c3", failure.taskId),
      unplaced: await release(third, permit(run5!)),
      shifted: await release(third, permit(run7!)),
      truncatedRecord: await release(third, permit(run8!)),
    },
    admits: await Promise.all(
      Object.keys(conversations).map((conversation) => third.call("admits", { conversation })),
    ),
    replayed: await replay4(),
    malformed: {
      nanLimit: await malformed({ scanLimit: "NaN" }, replay4),
      infiniteLimit: await malformed({ scanLimit: "Infinity" }, replay4),
      instance: await malformed({ instanceId: "" }, () => advance(third, "c3", failure.taskId)),
      failure: await third
        .call<Outcome>("advance", { failure: null })
        .catch((error: Error) => error.message),
      range: await release(third, permit({ ...run4!, first: (run4!.last + 1) as never })),
    },
    calls: (await trace(third)).calls,
    final: await third.call("state", names),
  };
}

type ReleaseCase = {
  /** `false`: never stopped, bound at generation 0. */
  readonly stop?: false;
  /** `false`: the Stop stays held. */
  readonly resume?: false;
  /** A second Stop, `again`, is resolved and resumed before the release. */
  readonly again?: true;
  /** After Resume another owner, `epoch-next`, takes over and releases. */
  readonly adopt?: true;
  /** Nothing was kept queued. */
  readonly empty?: true;
  /**
   * T3 commits a new Stop, or a takeover, while the release holds only the native write lock; `unrecord` deletes T3's
   * recorded run after the release's own check, just before its COMMIT takes the control lock.
   */
  readonly late?: "stop" | "adopt" | "unrecord";
  /** A release-kind entry for the run written straight to the conversation with this claim, as other code could. */
  readonly forged?: Record<string, unknown>;
  readonly permission?: Partial<ReleasePermission>;
  readonly writer?: Record<string, unknown>;
  /** The writer names a valid control of another T3 file with the same instance and owner text. */
  readonly foreign?: true;
  /** A wrong value at the call (`next`: one past the range), corrected in the caller's object right after it. */
  readonly shift?: readonly [ReadonlyArray<string>, unknown];
  /**
   * After the person was shown the held run, the exact owner changes the kept queue under Stop: B's bytes, B's bytes
   * and back, or C cancelled. The release uses the shown run, then a fresh one if refused.
   */
  readonly passive?: "edit" | "aba" | "cancel";
};

const openAt = (generation: number) => ({ authority: { kind: "open", generation } }) as const;
const releasedAt = (stopId: string, generation: number) =>
  ({ authority: { kind: "released", stopId, generation } }) as const;

export const RELEASE_CASES = {
  exact: {},
  empty: { empty: true },
  cycle: { again: true },
  adopted: { adopt: true },
  "never-open": { stop: false },
  "open-with-stop": {
    stop: false,
    permission: { authority: { ...openAt(0).authority, stopId: "bogus" } as never },
  },
  "blank-permission": { permission: { permissionId: "   " } },
  "blank-actor": { permission: { actor: { kind: "person", id: "   " } } },
  "forged-instance": { stop: false, forged: { ...OPEN_CLAIM, instanceId: "another" } },
  "late-stop": { late: "stop" },
  "late-adopt": { late: "adopt" },
  "forged-open": {
    stop: false,
    forged: { ...OPEN_CLAIM, epoch: "caller-only" },
  },
  "forged-released": {
    forged: { ...OPEN_CLAIM, authority: "released", generation: 1, stopId: "missing" },
  },
  "forged-store": { stop: false, forged: { ...OPEN_CLAIM, storageId: "other-session" } },
  "forged-incarnation": { stop: false, forged: { ...OPEN_CLAIM, storeIncarnation: "other-file" } },
  "forged-coreless": { stop: false, forged: OPEN_CLAIM },
  "forged-core": {
    stop: false,
    forged: { ...OPEN_CLAIM, core: `release-core-v2:${"0".repeat(64)}` },
  },
  "forged-legacy-core": {
    stop: false,
    forged: { ...OPEN_CLAIM, core: `release-core-v1:${"0".repeat(64)}` },
  },
  "late-unrecord": { late: "unrecord" },
  open: { permission: openAt(1) },
  wrong: { permission: releasedAt("missing", 1) },
  held: { resume: false },
  previous: { again: true, permission: releasedAt("held", 2) },
  masked: { permission: openAt(0), writer: { generation: 0 } },
  epoch: { permission: { epoch: "caller-only" }, writer: { epoch: "caller-only" } },
  instance: { permission: { instanceId: "another" }, writer: { instanceId: "another" } },
  "never-released": { stop: false, permission: releasedAt("held", 0) },
  "never-epoch": {
    stop: false,
    permission: { epoch: "caller-only" },
    writer: { epoch: "caller-only" },
  },
  "never-instance": {
    stop: false,
    permission: { instanceId: "another" },
    writer: { instanceId: "another" },
  },
  "never-forward": { stop: false, permission: openAt(1), writer: { generation: 1 } },
  "never-foreign": { stop: false, foreign: true },
  "released-foreign": { foreign: true, permission: openAt(0), writer: { generation: 0 } },
  "shift-epoch": { stop: false, shift: [["epoch"], "other"] },
  "shift-generation": { stop: false, shift: [["authority", "generation"], 1] },
  "shift-range": { stop: false, shift: [["interrupted", "last"], "next"] },
  "edit-held": { passive: "edit" },
  "aba-held": { passive: "aba" },
  "cancel-held": { passive: "cancel" },
} satisfies Record<string, ReleaseCase>;

/**
 * A0 answered, then the writer dies in A's model request with B and C kept (none with `empty`), under a held Stop or
 * none. T3 resolves the settled task and a person resumes; a reopened writer bound to the real control releases the
 * kept queue only for the never-stopped instance or the exact proven release of its bound Stop, as the exact owner.
 * Unless `record` is false, T3's owner records the recovered run first whenever no Stop holds the instance.
 */
export async function releasedStop(files: Files, name: keyof typeof RELEASE_CASES, record = true) {
  const kind: ReleaseCase = RELEASE_CASES[name];
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A0", "A", "B", "C", "D"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["A"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("resume");
  await first.call("submit", { conversation: "c1", request: "A0" });
  await first.call("idle");
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.next("entered");
  if (!kind.empty)
    for (const request of ["B", "C"]) await first.call("submit", { conversation: "c1", request });
  const stopped = kind.stop !== false;
  if (stopped) await t3(files.intake, "stop", "held");
  await first.kill();

  await using recovering = await startWorker(files);
  await open(recovering, { conversations, generation: stopped ? 1 : 0 });
  const live = await recovering.call<{ tasks: Array<[number]> }>("detail", { conversation: "c1" });
  const shown = (await recover(recovering)).interrupted[0];
  if (kind.passive)
    await recovering.call("queueChange", { conversation: "c1", change: kind.passive });
  await recovering.exit();
  let generation = stopped ? 1 : 0;
  const cycle = async (stopId: string, stop = stopId !== "held") => {
    if (stop) generation = (await t3(files.intake, "stop", stopId)).stop!.generation;
    const settled = stopId === "held" ? live.tasks.map(([id]) => String(id)) : [];
    await t3(files.intake, "resolve", stopId, INSTANCE, JSON.stringify(settled));
    await t3(files.intake, "resume", stopId);
  };
  if (stopped && kind.resume !== false) await cycle("held");
  if (kind.again) await cycle("again");
  // The new owner places only after it recorded its comparison for this storage.
  if (kind.adopt) {
    await t3(files.intake, "adopt", "epoch-next");
    await t3(files.intake, "ready", FIXTURE_STORAGE);
  }
  const owner = kind.adopt ? "epoch-next" : "epoch-1";

  await using worker = await startWorker(files);
  await open(worker, { conversations, generation });
  const run = (await recover(worker)).interrupted[0]!;
  const evidence = await describe(worker, run, ["A", "B", "C"]);
  if (record && kind.resume !== false) await recordRecovered(files, worker, run);
  const decide = (decided: InterruptedRun) =>
    permit(decided, {
      epoch: owner,
      ...(stopped ? releasedAt(generation > 1 ? "again" : "held", generation) : openAt(0)),
      ...kind.permission,
    });
  let permission = decide(kind.passive ? shown! : run);
  if (kind.writer) await worker.call("writer", { change: kind.writer });
  using other = fixtureFiles();
  if (kind.foreign) {
    await t3(other.intake, "establish", "independent");
    await worker.call("foreignControl", { intake: other.intake, generation: 0 });
  }
  const before = controlRows(files.intake);
  let outcome: Outcome;
  let retry: Outcome | undefined;
  if (kind.late) {
    const gate = fifo(files, "gate");
    const at =
      kind.late === "unrecord"
        ? { path: files.intake, sql: "BEGIN IMMEDIATE", when: "before" }
        : { path: files.session, sql: "BEGIN IMMEDIATE", when: "after" };
    await worker.call("barrier", { barrier: { ...at, fifo: gate } });
    const releasing = release(worker, permission);
    // A release refused before its native transaction never reaches the barrier.
    const reached = await Promise.race([
      worker.next("barrier").then(() => true),
      releasing.then(() => false),
    ]);
    if (reached) {
      if (kind.late === "stop") await t3(files.intake, "stop", "late");
      else if (kind.late === "adopt") await t3(files.intake, "adopt", "epoch-late");
      else {
        // The one raw write into T3's recorded runs: a record lost between the check and the commit.
        const db = new NodeSqlite.DatabaseSync(files.intake);
        db.exec("PRAGMA foreign_keys = OFF");
        db.exec("DELETE FROM factory_intake_run");
        db.close();
      }
      NodeFS.writeFileSync(gate, "go");
    }
    outcome = await releasing;
  } else if (kind.shift) {
    const [path, value] = kind.shift;
    const parent = (root: unknown) =>
      path.slice(0, -1).reduce((at, key) => (at as Record<string, unknown>)[key], root) as Record<
        string,
        unknown
      >;
    const wrong = structuredClone(permission);
    parent(wrong)[path.at(-1)!] = value === "next" ? run.last + 1 : value;
    ({ first: outcome, retry } = await worker.call<{ first: Outcome; retry: Outcome }>(
      "releaseShifted",
      { permission: wrong, fix: [[path, parent(permission)[path.at(-1)!]]] },
    ));
  } else if (kind.forged) {
    const request = exclusionRequestId("release", run.taskId);
    const { conversationId, taskId, first } = run;
    const data = { conversationId, taskId, first, ...kind.forged };
    const note = { conversation: "c1", request, kind: "t3.factory.release", data };
    // The refusal event precedes the failed reply in the worker's output.
    outcome = await worker.call("note", note).then(
      () => ({ outcome: "released" }),
      async () => ({
        outcome: "refused",
        reason: ((await worker.next("refused")) as unknown as { reason: string }).reason,
      }),
    );
  } else outcome = await release(worker, permission);
  let untouched: { calls: string[]; exclusion: string | null } | undefined;
  if (kind.passive && outcome.outcome === "refused") {
    untouched = {
      calls: (await trace(worker)).calls,
      exclusion: (await receipt(worker, exclusionRequestId("release", run.taskId)))?.status ?? null,
    };
    // The person decides again on what the queue holds now.
    permission = decide(run);
    retry = await release(worker, permission);
  }
  const controlUnchanged = kind.late ? true : controlRows(files.intake) === before;
  const moved = (retry ?? outcome).outcome === "released";
  if (moved) await worker.call("idle");
  const replay = moved ? (await release(worker, permission)).outcome : undefined;
  // The decision on the queue as first shown, once the release is stored.
  const staleReplay = kind.passive && (await release(worker, decide(shown!)));
  const trace1 = await trace(worker);
  // A commit refused at the native COMMIT fails the Session; the next process shows what it left.
  const failed = (kind.late !== undefined || kind.forged !== undefined) && !moved;
  const state = failed ? null : await worker.call("state", requests);
  const exclusion = failed
    ? null
    : await receipt(worker, exclusionRequestId("release", run.taskId));
  await worker.exit();

  let crossInstance: { misrouted: Outcome; relabeled: Outcome } | undefined;
  let foreignFailure: { parked: string[]; admits: boolean } | undefined;
  if (name === "never-open" || name === "empty") {
    const instanceId = "other-instance";
    await t3(files.intake, "establish", "second", instanceId);
    await using foreign = await startWorker(files, instanceId);
    await open(foreign, { conversations });
    crossInstance = {
      misrouted: await release(foreign, { ...permission, instanceId }),
      relabeled: await release(foreign, {
        ...permission,
        instanceId,
        interrupted: { ...permission.interrupted, instanceId },
      }),
    };
    if (name === "empty") {
      foreignFailure = {
        parked: (await recover(foreign)).parked.map((item) => item.reason),
        admits: await foreign.call<boolean>("admits", { conversation: "c1" }),
      };
    }
  }

  // A later process: a replay after a new Stop is read-only; a refused release left the same run to recover.
  const unrecorded = outcome.outcome === "refused" && outcome.reason === "run-unrecorded";
  let later: Record<string, unknown> | undefined;
  if (moved || failed || unrecorded) {
    if (moved) generation = (await t3(files.intake, "stop", "after")).stop!.generation;
    if (moved && kind.adopt) await t3(files.intake, "adopt", "epoch-after");
    if (kind.late === "stop") {
      generation = 2;
      await cycle("late", false);
    }
    if (kind.late === "adopt") await t3(files.intake, "ready", FIXTURE_STORAGE);
    await using reopened = await startWorker(files);
    await open(reopened, { conversations, generation });
    const again = await recover(reopened);
    const kept = await reopened.call("state", requests);
    const owned = kind.late === "adopt" ? { epoch: "epoch-late" } : {};
    const authority = kind.late === "stop" ? releasedAt("late", 2) : {};
    const next = await release(reopened, { ...permission, ...owned, ...authority });
    // A stored release answers before any T3 read.
    const { runReads } = await trace(reopened);
    await reopened.call("idle");
    later = {
      interrupted: again.interrupted.map((found) => JSON.stringify(found) === JSON.stringify(run)),
      parked: again.parked.length,
      kept,
      release: next.outcome === "refused" ? next : next.outcome,
      sameSubmission: moved ? next.submissionId === (retry ?? outcome).submissionId : undefined,
      ...(moved && { runReads }),
      requests: users(await trace(reopened)),
      state: await reopened.call("state", requests),
    };
  }
  return {
    evidence,
    outcome: outcome.outcome === "refused" ? outcome : outcome.outcome,
    ...(crossInstance && { crossInstance }),
    ...(foreignFailure && { foreignFailure }),
    ...(retry && { retry: retry.outcome }),
    ...(untouched && { untouched }),
    ...(staleReplay && { staleReplay: staleReplay.reason ?? staleReplay.outcome }),
    replay,
    requests: users(trace1),
    calls: trace1.calls,
    state,
    exclusion: exclusion?.status ?? null,
    controlUnchanged,
    later,
  };
}

type CrossedCase = {
  readonly act: "release" | "advance" | "recover" | "admits";
  /**
   * What the writer takes from the other file's real pair; `raw`: all three, its Harness opened outside the helper.
   * `swap` and `late` change the caller's objects right after an advance starts: the other Harness, or the right task.
   */
  readonly cross: "storage" | "harness" | "raw" | "swap" | "late";
  /** The writer's file: `held` until T3 releases its Stop after the crossed call. */
  readonly x?: "held";
  /** The other file: another owner took over, it was never recovered, or it released its own run. */
  readonly y?: "adopted" | "live" | "cleared";
  /** The writer's own pair acted first, so the crossed call is an exact retry. */
  readonly retry?: true;
  /** Nothing was kept queued. */
  readonly empty?: true;
};

export const CROSSED_CASES = {
  "release-storage": { act: "release", cross: "storage" },
  "release-harness": { act: "release", cross: "harness" },
  "release-raw": { act: "release", cross: "raw" },
  "release-storage-held": { act: "release", cross: "storage", x: "held" },
  "release-harness-adopted": { act: "release", cross: "harness", y: "adopted" },
  "replay-storage": { act: "release", cross: "storage", retry: true },
  "replay-harness": { act: "release", cross: "harness", retry: true },
  "advance-harness": { act: "advance", cross: "harness" },
  "advance-storage-held": { act: "advance", cross: "storage", x: "held" },
  "advance-replay-harness": { act: "advance", cross: "harness", retry: true },
  "advance-swap": { act: "advance", cross: "swap" },
  "advance-late": { act: "advance", cross: "late" },
  "recover-harness": { act: "recover", cross: "harness", y: "live" },
  "recover-storage": { act: "recover", cross: "storage", empty: true, y: "cleared" },
  "admits-storage": { act: "admits", cross: "storage", empty: true, y: "cleared" },
} satisfies Record<string, CrossedCase>;

/**
 * Two T3 files, one instance and owner text each, whose writers died with the same history: A0 answered, then A
 * interrupted in its model request (or failed with a model error) with B and C kept. One process opens each file's
 * real fenced pair and acts with the writer's pair crossed with the other's, then the right pair acts after a reopen.
 */
export async function crossedPair(files: Files, other: Files, name: keyof typeof CROSSED_CASES) {
  const kind: CrossedCase = CROSSED_CASES[name];
  const requests = { requests: { c1: ["A0", "A", "B", "C"] } };
  const failing = kind.act === "advance" ? { failing: ["A"] } : {};
  const kept = kind.empty ? [] : kind.act === "advance" ? ["B"] : ["B", "C"];
  const died = async (into: Files, stop: boolean) => {
    await t3(into.intake, "establish", "established");
    await using first = await startWorker(into);
    await open(first, { gated: ["A"], ...failing });
    const created = await first.call<number>("create", { name: "c1" });
    await first.call("resume");
    await first.call("submit", { conversation: "c1", request: "A0" });
    await first.call("idle");
    await first.call("submit", { conversation: "c1", request: "A" });
    await first.next("entered");
    for (const request of kept) await first.call("submit", { conversation: "c1", request });
    if (kind.act === "advance") {
      await first.call("release", { label: "A" });
      await first.call("idle");
    }
    if (stop) await t3(into.intake, "stop", "held");
    if (kind.act === "advance") await first.exit();
    else await first.kill();
    return created;
  };
  const settle = async (into: Files, generation: number) => {
    await using recovering = await startWorker(into);
    await open(recovering, { conversations, generation, ...failing });
    const live = await recovering.call<{ tasks: Array<[number]> }>("detail", {
      conversation: "c1",
    });
    await recover(recovering);
    await recovering.exit();
    return live.tasks.map(([task]) => String(task));
  };
  const c1 = await died(files, kind.x === "held");
  const conversations = { c1 };
  const sameIds = (await died(other, false)) === c1;
  const settled = await settle(files, kind.x === "held" ? 1 : 0);
  if (kind.y !== "live") await settle(other, 0);
  if (kind.y === "adopted") await t3(other.intake, "adopt", "epoch-next");
  if (kind.y === "cleared") {
    await using own = await startWorker(other);
    await open(own, { conversations });
    const cleared = (await recover(own)).interrupted[0]!;
    await recordRecovered(other, own, cleared);
    await release(own, permit(cleared));
    await own.exit();
  }

  await using worker = await startWorker(files);
  await open(worker, { conversations, generation: kind.x === "held" ? 1 : 0, ...failing });
  const run = kind.act === "release" ? (await recover(worker)).interrupted[0]! : undefined;
  // Only the writer's own file records its run, and only while no Stop holds it.
  if (run !== undefined && kind.x !== "held") await recordRecovered(files, worker, run);
  const failure =
    kind.act === "advance"
      ? await worker.call<{ taskId: number }>("failure", { conversation: "c1" })
      : undefined;
  const act = (on: Worker) =>
    kind.act === "release"
      ? release(on, permit(run!))
      : kind.act === "advance"
        ? advance(on, "c1", failure!.taskId)
        : kind.act === "recover"
          ? recover(on).then(({ interrupted, parked }) => ({
              interrupted: interrupted.length,
              parked: parked.map((queue) => queue.reason),
            }))
          : on.call<boolean>("admits", { conversation: "c1" });
  if (kind.retry) {
    await act(worker);
    await worker.call("idle");
  }
  await worker.call("pairOther", {
    intake: other.intake,
    session: other.session,
    generation: 0,
    raw: kind.cross === "raw",
  });
  const before = (await trace(worker)).calls.length;
  let crossed;
  if (kind.cross === "swap" || kind.cross === "late") {
    const late = kind.cross === "late";
    crossed = await worker.call<Outcome>("advanceShifted", {
      taskId: failure!.taskId + (late ? 1 : 0),
      ...(late ? { fix: failure!.taskId } : { swap: true }),
    });
    if (crossed.outcome === "released") await worker.call("idle");
  } else {
    await worker.call("cross", { side: kind.cross });
    crossed = await act(worker).catch((error: Error) => error.message);
  }
  const calls = (await trace(worker)).calls.slice(before);
  const alive = {
    writer: await worker.call("state", requests).then(
      () => true,
      () => false,
    ),
    other: await worker.call("otherDetail").catch((error: Error) => error.message),
  };
  await worker.exit();

  if (kind.x === "held") {
    await t3(files.intake, "resolve", "held", INSTANCE, JSON.stringify(settled));
    await t3(files.intake, "resume", "held");
  }
  await using right = await startWorker(files);
  await open(right, { conversations, generation: kind.x === "held" ? 1 : 0, ...failing });
  const recovered = await recover(right);
  const unchanged = await right.call("state", requests);
  // T3 records the run the right pair acts on, unless the writer's pass above already did.
  const rightRun = recovered.interrupted[0] ?? run;
  if (kind.act !== "advance" && rightRun !== undefined && (run === undefined || kind.x === "held"))
    await recordRecovered(files, right, rightRun);
  const taskId = failure?.taskId ?? (recovered.interrupted[0] ?? run)!.taskId;
  const rightAct = () =>
    kind.act === "advance"
      ? advance(right, "c1", failure!.taskId)
      : release(
          right,
          permit(recovered.interrupted[0] ?? run!, {
            ...(kind.x === "held" && {
              authority: { kind: "released", stopId: "held", generation: 1 },
            }),
          }),
        );
  const admitsBefore = await right.call<boolean>("admits", { conversation: "c1" });
  const first = (await rightAct()).outcome;
  await right.call("idle");
  const replay = (await rightAct()).outcome;
  const admitsAfter = await right.call<boolean>("admits", { conversation: "c1" });
  const rightCalls = (await trace(right)).calls;
  await right.exit();

  // The same native file opened for another instance sees neither the advance nor its replay as its own.
  let foreign: Record<string, unknown> | undefined;
  if (kind.act === "advance") {
    await t3(files.intake, "establish", "second", "other-instance");
    await using stranger = await startWorker(files, "other-instance");
    await open(stranger, { conversations, ...failing });
    foreign = {
      replay: await advance(stranger, "c1", failure!.taskId),
      parked: (await recover(stranger)).parked.map((queue) => queue.reason),
      admits: await stranger.call<boolean>("admits", { conversation: "c1" }),
    };
  }

  await using reopened = await startWorker(other);
  await open(reopened, { conversations, ...failing });
  const otherState = await reopened.call<Record<string, unknown>>("state", requests);
  const exclusion = await receipt(
    reopened,
    exclusionRequestId(kind.act === "advance" ? "after-failure" : "release", taskId as never),
  );
  return {
    sameIds,
    crossed,
    calls,
    alive,
    unchanged,
    right: { admitsBefore, first, replay, admitsAfter, calls: rightCalls },
    foreign,
    other: { ...otherState, exclusion: exclusion?.status ?? null },
  };
}

type Said = { readonly role: string; readonly content: unknown };
const userText = ({ role, content }: Said) =>
  role !== "user"
    ? []
    : [
        typeof content === "string"
          ? content
          : (content as Array<{ text?: string }>).map((block) => block.text ?? "").join(""),
      ];

type ScopedCase = {
  /** `open`: never stopped; `held`: settled under a real Stop, resolved and resumed; `failure`: an ordinary failure. */
  readonly mode: "open" | "held" | "failure";
  /** `right-first`: both stores open while right gets left's decision; `left-closed`: left acts and closes first. */
  readonly order: "right-first" | "left-closed";
  readonly other?: "intake" | "instance";
  /** Right kept the same bytes under the same IDs as left. */
  readonly same?: true;
  /** Nothing was kept: the exclusion alone clears the failure that blocks fresh input. */
  readonly empty?: true;
};

export const SCOPED_CASES = {
  "open-right-first": { mode: "open", order: "right-first" },
  "open-left-closed": { mode: "open", order: "left-closed" },
  "held-right-first": { mode: "held", order: "right-first" },
  "held-left-closed": { mode: "held", order: "left-closed" },
  "failure-right-first": { mode: "failure", order: "right-first" },
  "failure-left-closed": { mode: "failure", order: "left-closed" },
  "open-other-intake": { mode: "open", order: "left-closed", same: true, other: "intake" },
  "failure-other-intake": { mode: "failure", order: "right-first", same: true, other: "intake" },
  "failure-other-instance": {
    mode: "failure",
    order: "left-closed",
    same: true,
    other: "instance",
  },
  "open-same-bytes": { mode: "open", order: "right-first", same: true },
  "open-empty": { mode: "open", order: "right-first", empty: true },
  "failure-empty": { mode: "failure", order: "left-closed", empty: true },
} satisfies Record<string, ScopedCase>;

/**
 * Two session stores, left and right, whose writers died with the same numeric
 * history: A interrupted in its model request (or failed) with B and C kept. One process opens both real fenced pairs
 * in this test process; left's serialized decision is applied to right's writer, then each acts with its own.
 */
export async function scopedStores(files: Files, name: keyof typeof SCOPED_CASES) {
  const kind: ScopedCase = SCOPED_CASES[name];
  const failed = kind.mode === "failure";
  const store = (storageId: string) => ({
    ...files,
    session: NodePath.join(files.dir, `${storageId}.sqlite`),
    storageId,
  });
  const left = store("left");
  const right = store("right");
  const instanceOf = (side: typeof left) =>
    side === right && kind.other === "instance" ? "instance-2" : INSTANCE;
  const adopted = async (side: typeof left) => {
    await t3(side.intake, "accept", "established", instanceOf(side));
    await t3(side.intake, "adopt", "epoch-1", instanceOf(side));
  };
  // Every intake that must keep left's history gets each T3 write; another file or instance keeps its own.
  const intakes = [files.intake];
  const everywhere = async (
    op: "stop" | "resolve" | "resume" | "adopt",
    key: string,
    extra?: string,
  ) => {
    const results = [];
    for (const intake of intakes) results.push(await t3(intake, op, key, INSTANCE, extra));
    return results[0]!;
  };
  if (kind.other) {
    right.storageId = left.storageId;
    if (kind.other === "intake") right.intake = NodePath.join(files.dir, "right-intake.sqlite");
    await adopted(right);
  }
  await adopted(left);
  if (!kind.other) {
    // One owner records one storage, so right takes a byte copy of left's closed intake before either records: the
    // same incarnation, instance, owner and history. Test-only: two such files never serve one running system.
    const sidecars = ["-wal", "-shm", "-journal"].filter((suffix) =>
      NodeFS.existsSync(`${files.intake}${suffix}`),
    );
    if (sidecars.length > 0) throw new Error(`Intake still open: ${sidecars.join(", ")}`);
    right.intake = NodePath.join(files.dir, "copy-intake.sqlite");
    NodeFS.copyFileSync(files.intake, right.intake, NodeFS.constants.COPYFILE_EXCL);
    intakes.push(right.intake);
  }
  // Each owner records its own storage through T3 before its writer places, as any owner must.
  const registered = async (side: typeof left) => {
    const control = openPlacementControl(
      bindingOf(side.intake, instanceOf(side), 0, undefined, side.storageId),
    );
    try {
      const before = control.check();
      const ready = (await t3(side.intake, "ready", side.storageId, instanceOf(side))).outcome;
      return [before, ready, control.check() ?? "admits"];
    } finally {
      control.close();
    }
  };
  const registration = { left: await registered(left), right: await registered(right) };
  // What both controls bind apart from their file and storage: equal only for the two copies.
  const scope = (side: typeof left) => {
    const {
      controlPath: _path,
      storageId: _storage,
      lease: _lease,
      ...rest
    } = bindingOf(side.intake, instanceOf(side));
    return JSON.stringify(rest);
  };
  const identity = [scope(left) === scope(right)];
  const bodies = { left: "left", right: kind.same ? "left" : "right" };
  const died = async (into: typeof left, body: string) => {
    await using first = await startWorker(into, instanceOf(into));
    await open(first, { gated: ["A"], failing: failed ? ["A"] : [] });
    await first.call("create", { name: "c1" });
    await first.call("resume");
    await first.call("submit", { conversation: "c1", request: "A" });
    await first.next("entered");
    for (const label of kind.empty ? [] : ["B", "C"])
      await first.call("submit", { conversation: "c1", request: `${label}-${body}` });
    if (!failed) return first.kill();
    await first.call("release", { label: "A" });
    await first.call("idle");
    await first.exit();
  };
  await died(left, bodies.left);
  await died(right, bodies.right);

  let generation = 0;
  // Both stores keep the same numeric conversation and task; reopened after a release, recovery finds no run.
  let target: InterruptedRun | undefined;
  const openStore = async (into: typeof left, storageId = into.storageId, intake = into.intake) => {
    const instanceId = instanceOf(into);
    const bound = intakes.includes(intake) && instanceId === INSTANCE ? generation : 0;
    const control = openPlacementControl(
      bindingOf(intake, instanceId, bound, undefined, storageId),
    );
    const requests: string[][] = [];
    const runtime = await offlineRuntime(
      Array.from({ length: 4 }, () => ({ messages }: { messages: ReadonlyArray<Said> }) => {
        requests.push(messages.flatMap(userText));
        return "ok";
      }),
    );
    const { context } = runtime;
    const settings = { ...runtime.options.settings, afterFailedRun: "keep" as const };
    const storage = await openFencedSqliteStorage(into.session, control, storageId);
    const harness = await openFencedHarness(storage, { ...runtime.options, settings }, context);
    const live = (await harness.inspect(context)).tasks.map(
      ({ record }) => `${storageId}/${record.id}`,
    );
    const recovered = await recoverInterrupted({ harness, storage }, context);
    const epoch = control.ownerEpoch;
    const writer = { harness, storage, control, instanceId, epoch, generation: bound };
    const run = failed ? recovered.parked[0]?.run : recovered.interrupted[0];
    const { conversationId, taskId } = (target ??= run)!;
    const kept = (request: string) =>
      storage.submissionByRequest(conversationId, request, context).then(
        (found) => found?.status ?? null,
        () => "failed",
      );
    const body = into === left ? bodies.left : bodies.right;
    return {
      writer,
      context,
      run,
      live,
      check: () => control.check() ?? "admits",
      register: async () => (await t3(intake, "ready", storageId, instanceId)).outcome,
      // T3 records this store's run as J1 reports it, in every file that keeps left's history, else in its own.
      record: async () => {
        const report = await harness.commit((tx) => keylessReport(tx, run!), context);
        for (const file of kind.other ? [intake] : intakes) {
          const result = await recordRuns(file, [report], instanceId, `observe-${storageId}`);
          if (result.outcome !== "recorded") throw new Error(`Unrecorded ${storageId}`);
        }
      },
      recovered: [
        ...recovered.interrupted.map(() => "interrupted"),
        ...recovered.parked.map((queue) => queue.reason),
      ],
      // A decision as J1 would serialize it from this store's recovered run.
      decision: () =>
        JSON.stringify(
          failed
            ? {
                storageId,
                storeIncarnation: run!.storeIncarnation,
                instanceId: run!.instanceId,
                conversationId: run!.conversationId,
                taskId: run!.taskId,
              }
            : {
                storageId,
                permissionId: `only-${into.storageId}`,
                actor: { kind: "person", id: "person-1" },
                instanceId,
                epoch,
                authority:
                  kind.mode === "held"
                    ? { kind: "released", stopId: "held", generation: 1 }
                    : { kind: "open", generation: 0 },
                interrupted: { ...run!, storageId },
              },
        ),
      apply: async (decision: string) => {
        const outcome = failed
          ? await advanceAfterFailure(writer, JSON.parse(decision), context)
          : await releaseQueued(writer, JSON.parse(decision), context);
        if (outcome.outcome === "released") await harness.waitForIdle(context);
        return outcome.outcome === "refused" ? outcome : outcome.outcome;
      },
      admits: () =>
        harness
          .conversation(conversationId, context)
          .then((found) =>
            found!.commit((tx) => admitsFreshInput(writer, tx, found!.id, context), context),
          ),
      async state() {
        return {
          A: await kept("A"),
          B: await kept(`B-${body}`),
          C: await kept(`C-${body}`),
          exclusion: await kept(exclusionRequestId(failed ? "after-failure" : "release", taskId)),
          requests: requests.slice(),
        };
      },
      async [Symbol.asyncDispose]() {
        try {
          await harness.close(context);
        } finally {
          control.close();
        }
      },
    };
  };
  type Side = Awaited<ReturnType<typeof openStore>>;

  if (kind.mode === "held") {
    generation = (await everywhere("stop", "held")).stop!.generation;
    const settled: string[] = [];
    for (const into of [left, right]) {
      await using held = await openStore(into);
      settled.push(...held.live);
    }
    await everywhere("resolve", "held", JSON.stringify(settled));
    await everywhere("resume", "held");
  }
  // A failure is advanced by a successor with no record, which records its storage on the open handle.
  if (failed) await everywhere("adopt", "epoch-2");
  identity.push(scope(left) === scope(right));
  // Numeric evidence only; whether the kept bytes match too is `sameQueue`.
  const numeric = (run: InterruptedRun) =>
    JSON.stringify({
      ...run,
      storeIncarnation: undefined,
      instanceId: undefined,
      storageId: undefined,
      queueDigest: undefined,
    });
  const sameRun = (one: InterruptedRun, other: InterruptedRun) => numeric(one) === numeric(other);
  // An unregistered handle's own decision is refused and moves nothing until T3 holds its storage.
  const recorded = async (on: Side, decision: string) =>
    on.check() === "unready"
      ? {
          waiting: {
            refused: await on.apply(decision),
            state: await on.state(),
            registered: await on.register(),
          },
        }
      : {};
  // Left's decision on right's writer, then right's own, then left's again over right's stored exclusion.
  const crossed = async (on: Side, decision: string) => {
    const first = await on.apply(decision);
    const retry = await on.apply(decision);
    const state = await on.state();
    const waiting = await recorded(on, on.decision());
    if (!failed) await on.record();
    const own = await on.apply(on.decision());
    const replay = await on.apply(on.decision());
    return {
      first,
      retry,
      state,
      own: {
        ...waiting,
        first: own,
        replay,
        afterOwn: await on.apply(decision),
        state: await on.state(),
      },
    };
  };
  const acted = async (on: Side, decision: string) => {
    const waiting = await recorded(on, decision);
    if (!failed) await on.record();
    return {
      ...waiting,
      first: await on.apply(decision),
      retry: await on.apply(decision),
      state: await on.state(),
    };
  };
  let decision: string;
  let leftRun: InterruptedRun;
  let sparse: Outcome[] | undefined;
  let sameIds: boolean | undefined;
  let sameQueue: boolean | undefined;
  let foreign: Awaited<ReturnType<typeof crossed>> | undefined;
  let leftBefore: unknown;
  let own;
  {
    await using l = await openStore(left);
    decision = l.decision();
    leftRun = l.run!;
    if (name === "open-empty") {
      sparse = [];
      for (const field of ["queued", "inputs", "toolCalls"]) {
        const permission = permit({ ...leftRun, [field]: new Array(1) });
        sparse.push(await releaseQueued(l.writer, permission, l.context));
      }
    }
    if (kind.order === "right-first") {
      await using r = await openStore(right);
      sameIds = sameRun(leftRun, r.run!);
      sameQueue = leftRun.queueDigest === r.run!.queueDigest;
      foreign = await crossed(r, decision);
      // Left's queue is untouched until its own writer acts.
      leftBefore = await l.state();
    }
    own = await acted(l, decision);
  }
  if (kind.order === "left-closed") {
    await using r = await openStore(right);
    sameIds = sameRun(leftRun, r.run!);
    sameQueue = leftRun.queueDigest === r.run!.queueDigest;
    foreign = await crossed(r, decision);
  }
  // A fresh handle under a new Stop, then after a takeover: the left decision replays on left only.
  generation = (await everywhere("stop", "after")).stop!.generation;
  const replays = async () => {
    await using l = await openStore(left);
    await using r = await openStore(right);
    return {
      owners: [l.writer.epoch, r.writer.epoch],
      checks: [l.check(), r.check()],
      recovered: l.recovered,
      left: await l.apply(decision),
      right: await r.apply(decision),
      calls: [(await l.state()).requests, (await r.state()).requests],
    };
  };
  const underStop = await replays();
  await everywhere("adopt", "epoch-next");
  identity.push(scope(left) === scope(right));
  const afterTakeover = await replays();
  // The released file reopened under another storage ID, or another T3 file naming the same instance and owner: its
  // stored exclusion no longer counts.
  const moved = await openStore(left, "left-moved");
  const renamed = JSON.parse(decision.replaceAll('"left"', '"left-moved"'));
  const reassigned = {
    recovered: moved.recovered,
    admits: await moved.admits(),
    original: await moved.apply(decision),
    renamed: await moved.apply(JSON.stringify(renamed)),
    state: await moved.state(),
  };
  await moved[Symbol.asyncDispose]();
  const intake = NodePath.join(files.dir, "elsewhere.sqlite");
  // Its owner recorded this same storage, so only the file's identity tells it apart.
  await t3(intake, "establish", "established", INSTANCE, JSON.stringify({ storageId: "left" }));
  await using elsewhere = await openStore(left, "left", intake);
  return {
    registration,
    identity,
    sameIds,
    sparse,
    sameQueue,
    foreign,
    leftBefore,
    own,
    underStop,
    afterTakeover,
    moved: reassigned,
    elsewhere: {
      recovered: elsewhere.recovered,
      admits: await elsewhere.admits(),
      original: await elsewhere.apply(decision),
      state: await elsewhere.state(),
    },
  };
}

/** The conversation names of `runs`, in the order given. */
const namesOf = (conversations: Record<string, unknown>, runs: ReadonlyArray<InterruptedRun>) =>
  runs.map((run) =>
    Object.keys(conversations).find((name) => conversations[name] === run.conversationId),
  );

/**
 * T3 records four runs of one store in one observation: c1's with a wrong last entry, c2's with a wrong reason, c3's
 * with a wrong tool name, c4's exactly. Only c4 releases, on the Harness that refused the others; they stay interrupted.
 */
export async function mismatchedRecords(files: Files) {
  await t3(files.intake, "establish", "established");
  const options = { tools: ["B3"], toolGated: ["B3"], replay: "unsafe" };
  const names = ["c1", "c2", "c3", "c4"];
  await using first = await startWorker(files);
  await open(first, { ...options, gated: ["B1", "B2", "B4"] });
  const conversations: Record<string, unknown> = {};
  for (const name of names) conversations[name] = await first.call("create", { name });
  await first.call("resume");
  for (const [index, name] of names.entries()) {
    await first.call("submit", { conversation: name, request: `B${index + 1}` });
    await first.next("entered");
  }
  for (const [index, name] of names.entries())
    await first.call("submit", { conversation: name, request: `C${index + 1}` });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { ...options, conversations });
  const recovered = (await recover(second)).interrupted;
  const runs = names.map((name) =>
    recovered.find((run) => run.conversationId === conversations[name])!,
  );
  const reports: KeylessReport[] = [];
  for (const run of runs) reports.push(await report(second, run));
  const [last, reason, tool, exact] = reports as [
    KeylessReport,
    KeylessReport,
    KeylessReport,
    KeylessReport,
  ];
  const recorded = await recordRuns(files.intake, [
    { ...last, run: { ...last.run, last: (last.run.last + 1) as never } },
    { ...reason, run: { ...reason.run, reason: "interrupted" } },
    {
      ...tool,
      run: {
        ...tool.run,
        toolCalls: tool.run.toolCalls.map((call) => ({ ...call, name: "other" })),
      },
    },
    exact,
  ]);
  const outcomes: Outcome[] = [];
  for (const run of runs) outcomes.push(await release(second, permit(run)));
  await second.call("idle");
  const { calls } = await trace(second);
  await second.exit();

  await using third = await startWorker(files);
  await open(third, { ...options, conversations });
  const again = await recover(third);
  return {
    toolCalls: runs.map((run) => run.toolCalls.length),
    recorded: recorded.outcome,
    outcomes: outcomes.map((found) => found.reason ?? found.outcome),
    calls,
    again: { interrupted: namesOf(conversations, again.interrupted), parked: again.parked.length },
  };
}

/**
 * T3 recorded the run with another queue, then observed no run at all: the queue is no part of the release core, so
 * the release still matches what T3 recorded.
 */
export async function queueOnlyRecord(files: Files) {
  await t3(files.intake, "establish", "established");
  await using first = await startWorker(files);
  await open(first, { gated: ["A"] });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("resume");
  await first.call("submit", { conversation: "c1", request: "A" });
  await first.next("entered");
  for (const request of ["B", "C"]) await first.call("submit", { conversation: "c1", request });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations });
  const run = (await recover(second)).interrupted[0]!;
  const shown = await report(second, run);
  const other = { ...shown.run, queueDigest: `queue-v1:${"0".repeat(64)}` };
  const empty = { report: [{ storageId: FIXTURE_STORAGE, coverage: "complete", runs: [] }] };
  const recorded = [
    (await recordRuns(files.intake, [{ ...shown, run: other, queued: [] }])).outcome,
    (await t3(files.intake, "observe", "empty", INSTANCE, JSON.stringify(empty))).outcome,
  ];
  const outcome = await release(second, permit(run));
  await second.call("idle");
  return {
    queued: run.queued.length,
    recorded,
    outcome: outcome.outcome,
    calls: (await trace(second)).calls,
  };
}

/**
 * Storage written around the fence holds c2's release entry with exact authority but no core, or with T3's recorded
 * core under the retired `legacy` tag: c2's queue parks ambiguous and never replays, while c1's recorded release stays
 * valid. Neither admits fresh input while c2 is not accounted for.
 */
export async function corelessRelease(files: Files, legacy?: "release-core-v1") {
  await t3(files.intake, "establish", "established");
  await using first = await startWorker(files);
  await open(first, { gated: ["A1", "A2"] });
  const conversations = {
    c1: await first.call("create", { name: "c1" }),
    c2: await first.call("create", { name: "c2" }),
  };
  await first.call("resume");
  for (const [name, request] of [
    ["c1", "A1"],
    ["c2", "A2"],
  ] as const) {
    await first.call("submit", { conversation: name, request });
    await first.next("entered");
  }
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations });
  const recovered = (await recover(second)).interrupted;
  const [run1, run2] = (["c1", "c2"] as const).map((name) =>
    recovered.find((run) => run.conversationId === conversations[name])!,
  ) as [InterruptedRun, InterruptedRun];
  await recordRecovered(files, second, run1, run2);
  const released = await release(second, permit(run1));
  await second.exit();

  const { storageId, storeIncarnation, conversationId, taskId, reason, inputs, queued } = run2;
  const legacyCore = () => {
    using db = new NodeSqlite.DatabaseSync(files.intake, { readOnly: true });
    const { core_json } = db
      .prepare(
        "SELECT core_json FROM factory_intake_run WHERE storage_id = ? AND conversation_id = ? AND task_id = ? AND first_entry = ?",
      )
      .get(storageId, conversationId, taskId, run2.first)!;
    const current = recordedReleaseCore(run2, decodeCore(core_json as string)!)!;
    return `${legacy}:${current.slice(current.indexOf(":") + 1)}`;
  };
  await using forger = await startWorker(files);
  await forger.call("unfenced", {
    conversationId,
    request: exclusionRequestId("release", taskId),
    kind: "t3.factory.release",
    // What an exact release of c2 stores, less its core.
    data: {
      permissionId: "permission-1",
      actor: "person-1",
      instanceId: INSTANCE,
      storeIncarnation,
      epoch: "epoch-1",
      authority: "open",
      generation: 0,
      storageId,
      conversationId,
      taskId,
      reason,
      first: run2.first,
      last: run2.last,
      inputs,
      queued,
      toolCalls: run2.toolCalls,
      queueDigest: run2.queueDigest,
      ...(legacy !== undefined && { core: legacyCore() }),
    },
  });
  await forger.exit();

  await using third = await startWorker(files);
  await open(third, { conversations });
  const again = await recover(third);
  const replay = async (run: InterruptedRun) => {
    const found = await release(third, permit(run));
    return found.reason ?? found.outcome;
  };
  return {
    released: released.outcome,
    interrupted: again.interrupted.length,
    parked: again.parked.map((parked) => [
      parked.conversationId === conversations.c2 ? "c2" : "c1",
      parked.reason,
    ]),
    admits: [
      await third.call("admits", { conversation: "c1" }),
      await third.call("admits", { conversation: "c2" }),
    ],
    replay: [await replay(run1), await replay(run2)],
    calls: (await trace(third)).calls,
  };
}

export const HOLD_SHAPES = {
  "unsafe-context": { gated: ["A+tool"], tools: ["A"], replay: "unsafe" },
  "queued-without-failure": { afterRun: true },
  unrecorded: { gated: ["A"] },
};

/**
 * c2's writer died in X with Y kept and T3 recorded that run; c3 is idle. Then c1 is left as `shape` says with B kept,
 * and the writer dies again. While c1 is not accounted for, no queue of the store starts, also after a reopen, and
 * passive reads still answer. Once T3 records an interrupted c1, c3 takes fresh input and c2 releases Y, while c1's B
 * waits for its own release and A never repeats. A summary that covers c1's run keeps that release refused.
 */
export async function sharedStorageHold(files: Files, shape: keyof typeof HOLD_SHAPES) {
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A", "B"], c2: ["X", "Y"], c3: ["Z"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["X"] });
  const conversations: Record<string, unknown> = {};
  for (const name of ["c1", "c2", "c3"]) conversations[name] = await first.call("create", { name });
  await first.call("resume");
  await first.call("submit", { conversation: "c2", request: "X" });
  await first.next("entered");
  await first.call("submit", { conversation: "c2", request: "Y" });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, ...HOLD_SHAPES[shape] });
  const x = (await recover(second)).interrupted[0]!;
  await recordRecovered(files, second, x);
  await second.call("resume");
  await second.call("submit", { conversation: "c1", request: "A" });
  await second.next("entered");
  if (shape === "unsafe-context") await second.call("compacted", { conversation: "c1" });
  await second.call("submit", { conversation: "c1", request: "B" });
  await second.kill();

  const name = (id: unknown) => Object.keys(conversations).find((key) => conversations[key] === id);
  const held = async (worker: Worker) => {
    const recovered = await recover(worker);
    const waiting = {
      interrupted: recovered.interrupted.map((run) => name(run.conversationId)).toSorted(),
      parked: recovered.parked.map((queue) => [name(queue.conversationId), queue.reason]),
      admits: await worker.call("admits", { conversation: "c3" }),
      release: await release(worker, permit(x)),
    };
    // Fresh input placed around the writer's intake check still meets the fence.
    const submitted = await worker.call<{ error?: string }>("submit", {
      conversation: "c3",
      request: "Z",
    });
    // The refusal event precedes the reply that reports it.
    const placed =
      submitted?.error === undefined ? "placed" : (await worker.next("refused")).reason;
    return { ...waiting, placed, calls: (await trace(worker)).calls };
  };
  await using third = await startWorker(files);
  await open(third, { conversations });
  const before = await held(third);
  await third.kill();

  await using fourth = await startWorker(files);
  await open(fourth, { conversations });
  const reopened = await held(fourth);
  await fourth.kill();
  if (shape !== "unrecorded" && shape !== "unsafe-context") return { held: before, reopened };

  await using fifth = await startWorker(files);
  await open(fifth, { conversations });
  const { interrupted, parked } = await recover(fifth);
  const runs = [...interrupted, ...parked.flatMap((queue) => (queue.run ? [queue.run] : []))];
  const a = runs.find((run) => run.conversationId === conversations.c1)!;
  await recordRecovered(files, fifth, a);
  await fifth.call("resume");
  const accounted = {
    admits: await fifth.call("admits", { conversation: "c3" }),
    released: (await release(fifth, permit(x))).outcome,
  };
  await fifth.call("idle");
  await fifth.call("submit", { conversation: "c3", request: "Z" });
  await fifth.call("idle");
  const waiting = (await fifth.call<Record<string, Receipt>>("state", requests)).B!.status;
  const ownRelease = await release(fifth, permit(a));
  const own = ownRelease.reason ?? ownRelease.outcome;
  await fifth.call("idle");
  return {
    held: before,
    reopened,
    accounted: { ...accounted, waiting, own, calls: (await trace(fifth)).calls },
  };
}

type FailureShape = {
  /** The gate c1's run waits at while B is submitted behind it. */
  readonly gate: string;
  readonly options: Record<string, unknown>;
  readonly maxTurns?: number;
  readonly pad?: number;
  /** A summary of c1 finished while its run was busy, waiting queued in its inbox. */
  readonly summary?: boolean;
  /** The writer dies at the gate instead of the run failing. */
  readonly stop?: boolean;
  /** The failure record then loses its inputs, which only damage does. */
  readonly damaged?: boolean;
  /** An ordinary failure its automatic advance answers, which T3 never records. */
  readonly ordinary?: boolean;
};
const TOOL = { tools: ["A"], replay: "unsafe" };
export const FAILURE_SHAPES = {
  "tool-free": { gate: "A", ordinary: true, options: { gated: ["A"], failing: ["A"] } },
  "model-error": { gate: "A+tool", options: { ...TOOL, gated: ["A+tool"], failing: ["A+tool"] } },
  "turn-limit": { gate: "tool:A", maxTurns: 1, options: { ...TOOL, toolGated: ["A"] } },
  // A blocking compaction inside the run, then an ordinary failure.
  "compacted-failure": {
    gate: "summary+tool",
    pad: 4000,
    options: { ...TOOL, blocking: 500, gated: ["summary+tool"], failing: ["summary+tool"] },
  },
  // A summary queued in the inbox during the run, then an ordinary failure.
  "queued-summary-failure": {
    gate: "A+tool",
    summary: true,
    options: { ...TOOL, gated: ["A+tool"], failing: ["A+tool"] },
  },
  // A blocking compaction inside the run, then the writer dies and recovery ends the run as aborted.
  "compacted-stop": {
    gate: "summary+tool",
    pad: 4000,
    stop: true,
    options: { ...TOOL, blocking: 500, gated: ["summary+tool"] },
  },
  // An unreadable record: the queued-summary failure with its inputs dropped. A real incomplete record (a continue that
  // ends `nothing_to_answer`) has no range, so no summary can be read against it.
  "incomplete-unsafe": {
    gate: "A+tool",
    summary: true,
    damaged: true,
    options: { ...TOOL, gated: ["A+tool"], failing: ["A+tool"] },
  },
} satisfies Record<string, FailureShape>;

/**
 * c2's writer died in X with Y kept and T3 recorded that run; c3 is idle; c1 answered A0. Then c1's next run ends as
 * `shape` says with B kept behind it, and the writer restarts. A complete failure accounts for c1 by itself: c3 takes
 * fresh input and c2 releases Y while c1 holds B. An interruption counts once T3 records it, and an incomplete record
 * holds every queue. Once T3 records c1's run its own release needs a safe context; A never repeats.
 */
export async function scopedFailure(files: Files, shape: keyof typeof FAILURE_SHAPES) {
  const { gate, options, maxTurns, pad, summary, stop, damaged, ordinary }: FailureShape =
    FAILURE_SHAPES[shape];
  await t3(files.intake, "establish", "established");
  const requests = { requests: { c1: ["A0", "A", "B"], c2: ["X", "Y"], c3: ["Z"] } };
  await using first = await startWorker(files);
  await open(first, { gated: ["X"] });
  const conversations: Record<string, unknown> = {};
  conversations.c1 = await first.call("create", { name: "c1", maxTurns });
  for (const name of ["c2", "c3"]) conversations[name] = await first.call("create", { name });
  await first.call("resume");
  await first.call("submit", { conversation: "c1", request: "A0" });
  await first.call("idle");
  await first.call("submit", { conversation: "c2", request: "X" });
  await first.next("entered");
  await first.call("submit", { conversation: "c2", request: "Y" });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations, ...options });
  const x = (await recover(second)).interrupted[0]!;
  await recordRecovered(files, second, x);
  await second.call("resume");
  await second.call("submit", { conversation: "c1", request: "A", pad });
  const entered = (await second.next("entered")).label;
  if (summary) await second.call("compacted", { conversation: "c1" });
  await second.call("submit", { conversation: "c1", request: "B" });
  let running: Record<string, unknown> | undefined;
  if (!stop) {
    await second.call("release", { label: gate });
    await second.call("idle");
    if (damaged) await second.call("dropFailureInputs", { conversation: "c1" });
    running = {
      c1: await second.call("admits", { conversation: "c1" }),
      c3: await second.call("admits", { conversation: "c3" }),
    };
  }
  await second.kill();

  const name = (id: unknown) => Object.keys(conversations).find((key) => conversations[key] === id);
  const reopen = async (worker: Worker) => {
    await open(worker, { conversations });
    const found = await recover(worker);
    await worker.call("resume");
    const run = [
      ...found.interrupted,
      ...found.parked.flatMap((queue) => (queue.run ? [queue.run] : [])),
    ].find((candidate) => candidate.conversationId === conversations.c1);
    return { found, run };
  };
  // A refused placement fails its writer's session, so a held store is measured by a writer that then exits.
  const siblings = async (worker: Worker) => {
    const admits = {
      c1: await worker.call("admits", { conversation: "c1" }),
      c3: await worker.call("admits", { conversation: "c3" }),
    };
    const released = await release(worker, permit(x));
    const submitted = await worker.call<{ error?: string }>("submit", {
      conversation: "c3",
      request: "Z",
    });
    const placed =
      submitted?.error === undefined ? "placed" : (await worker.next("refused")).reason;
    return { admits, released: released.reason ?? released.outcome, placed };
  };
  await using third = await startWorker(files);
  const { found: recovered, run: ownRun } = await reopen(third);
  // A failure is accounted for before T3 records it; an interruption only after.
  const held = stop || damaged ? await siblings(third) : undefined;
  const early = held === undefined ? await siblings(third) : undefined;
  if (held !== undefined) await third.kill();
  await using fourth = held === undefined ? undefined : await startWorker(files);
  const active = fourth ?? third;
  const run = fourth === undefined ? ownRun : (await reopen(fourth)).run;
  const recordable = !ordinary && run !== undefined && run.inputs.length > 0;
  if (recordable) await recordRecovered(files, active, run);
  const accounted = early ?? (stop ? await siblings(active) : undefined);
  await active.call("idle");
  const own = run === undefined ? undefined : await release(active, permit(run));
  await active.call("idle");
  const state = await active.call<Record<string, Receipt | null>>("state", requests);
  return {
    entered,
    running,
    recovered: {
      interrupted: recovered.interrupted.map((run) => name(run.conversationId)).toSorted(),
      parked: recovered.parked.map((queue) => [
        name(queue.conversationId),
        queue.reason,
        queue.run?.reason,
        queue.run?.toolCalls.length,
      ]),
    },
    ...(held && { held }),
    recordable,
    ...(accounted && { accounted }),
    own: own?.reason ?? own?.outcome,
    state: Object.fromEntries(
      ["A", "B", "Y", "Z"].map((request) => [request, state[request]?.status ?? null]),
    ),
    calls: (await trace(active)).calls,
  };
}

/**
 * Coalesced tool-free inputs `A1a` + `A1b` with a summary starting at `A1b > first`, followed by `model_error`.
 * `releaseQueued` must report `"unsafe-context"`, matching `advanceAfterFailure` and `decideInterrupted`.
 */
export async function unsafeToolFreeFailure(files: Files) {
  await t3(files.intake, "establish", "established");
  await using first = await startWorker(files);
  await open(first, { gated: ["A0"], blocking: 500, failing: ["A1b"], followUpMode: "all" });
  const conversations = { c1: await first.call("create", { name: "c1" }) };
  await first.call("resume");
  await first.call("submit", { conversation: "c1", request: "A0", pad: 4000 });
  await first.next("entered");
  await first.call("submit", { conversation: "c1", request: "A1a", pad: 4000 });
  await first.call("submit", { conversation: "c1", request: "A1b" });
  await first.call("release", { label: "A0" });
  await first.call("idle");
  const failure = await first.call<{ taskId: number; first: number }>("failure", {
    conversation: "c1",
  });
  await first.kill();

  await using second = await startWorker(files);
  await open(second, { conversations });
  const found = await recover(second);
  const parked = found.parked.find((queue) => queue.conversationId === conversations.c1)!;
  await recordRecovered(files, second, parked.run!);
  const advanced = await advance(second, "c1", failure.taskId);
  const released = await release(second, permit(parked.run!));
  return {
    parked: [
      parked.reason,
      parked.run?.reason,
      parked.run?.toolCalls.length,
      parked.run?.unsafeContext,
    ],
    advanced: advanced.reason ?? advanced.outcome,
    released: released.reason ?? released.outcome,
  };
}

type Compactions = {
  compactions: Array<[boolean, string, boolean, string | null]>;
  refusals: number;
};
const compactionsOf = (worker: Worker, conversation = "c1") =>
  worker.call<Compactions>("compactions", { conversation });

/**
 * c1 answered A0; c2's S1 is at its model call. c1's A1 fails before any tool call while c1's background compaction is
 * at its summary request, with B1 kept unless `queued` is false. T3's automatic advance ends that compaction, whether
 * its transport honors the abort signal or ignores it, then omits A1 and places B1 while S1 runs on untouched.
 */
export async function backgroundCompactionAdvance(
  files: Files,
  signal: "honor" | "ignore",
  queued: boolean,
) {
  await t3(files.intake, "establish", "established");
  await using worker = await startWorker(files);
  await open(worker, {
    background: true,
    signal,
    gated: ["A1", "compaction", "S1"],
    failing: ["A1"],
  });
  for (const name of ["c1", "c2"]) await worker.call("create", { name });
  await worker.call("resume");
  await worker.call("submit", { conversation: "c1", request: "A0" });
  await worker.call("idle");
  await worker.call("submit", { conversation: "c2", request: "S1" });
  const sibling = (await worker.next("entered")).label;
  await worker.call("submit", { conversation: "c1", request: "A1" });
  const entered = [(await worker.next("entered")).label, (await worker.next("entered")).label];
  if (queued) await worker.call("submit", { conversation: "c1", request: "B1" });
  await worker.call("releaseToEnd", { conversation: "c1", label: "A1" });
  const failure = await worker.call<{ taskId: number; reason: string }>("failure", {
    conversation: "c1",
  });
  const changed = await advance(worker, "c1", failure.taskId + 1000);
  const untouched = await compactionsOf(worker);
  const pending = advance(worker, "c1", failure.taskId);
  // The ignoring transport returns its summary only once the abort is marked.
  if (signal === "ignore") {
    const marked = await Promise.race([
      worker.call("abortMarked").then(() => true),
      pending.then(() => false),
    ]);
    if (marked) await worker.call("release", { label: "compaction" });
  }
  const advanced = await pending;
  await worker.call("release", { label: "S1" });
  await worker.call("idle");
  // A later run's own compaction may summarize once c1 moved on.
  await worker.call("release", { label: "compaction" });
  await worker.call("compactionsEnded");
  const replayed = await advance(worker, "c1", failure.taskId);
  const admits = await worker.call("admits", { conversation: "c1" });
  if (!queued && admits) {
    await worker.call("submit", { conversation: "c1", request: "D1" });
    await worker.call("idle");
  }
  const state = await worker.call<Record<string, Receipt | null>>("state", {
    requests: { c1: ["A1", "B1", "D1"], c2: ["S1"] },
  });
  return {
    entered: [sibling, ...entered.toSorted()],
    reason: failure.reason,
    changed: changed.reason ?? changed.outcome,
    untouched: untouched.compactions,
    advanced: advanced.reason ?? advanced.outcome,
    replayed: replayed.submissionId === advanced.submissionId ? replayed.outcome : "changed",
    admits,
    health: await worker.call("health"),
    ...(await compactionsOf(worker)),
    state: Object.fromEntries(
      ["A1", "B1", "D1", "S1"].map((request) => [request, state[request]?.status ?? null]),
    ),
    requests: users(await trace(worker)),
  };
}

/** c1 answered A0, then its run fails at `gate` while its background compaction is at its summary request, B1 kept. */
async function failWhileCompacting(worker: Worker, gate = "A1", during?: () => Promise<unknown>) {
  await worker.call("submit", { conversation: "c1", request: "A0" });
  await worker.call("idle");
  await worker.call("submit", { conversation: "c1", request: "A1" });
  const entered = [(await worker.next("entered")).label, (await worker.next("entered")).label];
  await during?.();
  await worker.call("submit", { conversation: "c1", request: "B1" });
  await worker.call("releaseToEnd", { conversation: "c1", label: gate });
  const failure = await worker.call<{ taskId: number; reason: string }>("failure", {
    conversation: "c1",
  });
  return { entered: entered.toSorted(), failure };
}

/**
 * A Stop while c1's advance would end its background compaction acts at once: `before` the call nothing is aborted,
 * `during` the abort the advance answers before waiting for the compaction to settle. B1 never starts.
 */
export async function compactionAdvanceStop(files: Files, timing: "before" | "during") {
  await t3(files.intake, "establish", "established");
  await using worker = await startWorker(files);
  await open(worker, {
    background: true,
    signal: timing === "before" ? "honor" : "ignore",
    gated: ["A1", "compaction"],
    failing: ["A1"],
  });
  await worker.call("create", { name: "c1" });
  await worker.call("resume");
  const { failure } = await failWhileCompacting(worker);
  const command = { conversation: "c1", taskId: failure.taskId };
  type Seen = { outcome: Outcome; compactions: Compactions["compactions"] };
  if (timing === "before") await t3(files.intake, "stop", "stop-1");
  const pending = worker.call<Seen>("advanceSeen", command);
  const marked =
    timing === "during" &&
    (await Promise.race([worker.call("abortMarked").then(() => true), pending.then(() => false)]));
  if (marked) {
    await t3(files.intake, "stop", "stop-1");
    await worker.call("release", { label: "compaction" });
  }
  const seen = await pending;
  if (marked) await worker.call("compactionsEnded");
  await worker.call("idle");
  const state = await worker.call<Record<string, Receipt | null>>("state", {
    requests: { c1: ["A1", "B1"] },
  });
  return {
    advanced: seen.outcome.reason ?? seen.outcome.outcome,
    atAnswer: seen.compactions,
    ...(await compactionsOf(worker)),
    health: await worker.call("health"),
    state: { A1: state.A1?.status, B1: state.B1?.status },
    requests: users(await trace(worker)),
  };
}

export const REFUSED_SHAPES = {
  "tool-bearing": {
    gate: "A1+tool",
    options: {
      tools: ["A1"],
      replay: "unsafe",
      gated: ["A1+tool", "compaction"],
      failing: ["A1+tool"],
    },
  },
  // A write with model content kept behind the run would land in later context.
  "unsafe-context": {
    gate: "A1",
    note: true,
    options: { gated: ["A1", "compaction"], failing: ["A1"] },
  },
  // c3's run was aborted while A1 ran, and T3 has not recorded that interruption yet.
  "storage-held": {
    gate: "A1",
    interrupted: true,
    options: { gated: ["A1", "compaction", "X"], failing: ["A1"] },
  },
} satisfies Record<
  string,
  { gate: string; note?: true; interrupted?: true; options: Record<string, unknown> }
>;

/** An advance its own checks refuse aborts nothing: c1's background compaction keeps summarizing. */
export async function compactionAdvanceRefused(files: Files, shape: keyof typeof REFUSED_SHAPES) {
  const {
    gate,
    options,
    ...change
  }: (typeof REFUSED_SHAPES)[keyof typeof REFUSED_SHAPES] & {
    note?: true;
    interrupted?: true;
  } = REFUSED_SHAPES[shape];
  await t3(files.intake, "establish", "established");
  await using worker = await startWorker(files);
  await open(worker, { background: true, signal: "honor", ...options });
  for (const name of ["c1", "c3"]) await worker.call("create", { name });
  await worker.call("resume");
  const { entered, failure } = await failWhileCompacting(worker, gate, async () => {
    if (change.note) await worker.call("note", { conversation: "c1", request: "N1", model: true });
    if (!change.interrupted) return;
    await worker.call("submit", { conversation: "c3", request: "X" });
    await worker.next("entered");
    await worker.call("abortConversation", { conversation: "c3" });
  });
  const advanced = await advance(worker, "c1", failure.taskId);
  return {
    entered,
    advanced: advanced.reason ?? advanced.outcome,
    ...(await compactionsOf(worker)),
  };
}

/**
 * Advances that wait while c1's compaction is live: on a Harness reopened `paused`, and for a `manual` compaction.
 * Neither is aborted by the advance; once recovery or the person ends it, the advance places B1.
 */
export async function compactionAdvanceWaits(files: Files, shape: "paused" | "manual") {
  await t3(files.intake, "establish", "established");
  const conversations: Record<string, unknown> = {};
  await using first = await startWorker(files);
  await open(first, {
    ...(shape === "paused" && { background: true }),
    signal: "honor",
    gated: ["A1", "compaction"],
    failing: ["A1"],
  });
  conversations.c1 = await first.call("create", { name: "c1" });
  await first.call("resume");
  let failure: { taskId: number };
  if (shape === "paused") {
    ({ failure } = await failWhileCompacting(first));
    await first.kill();
  } else {
    await first.call("submit", { conversation: "c1", request: "A0" });
    await first.call("idle");
    await first.call("submit", { conversation: "c1", request: "A1" });
    await first.next("entered");
    await first.call("submit", { conversation: "c1", request: "B1" });
    await first.call("releaseToEnd", { conversation: "c1", label: "A1" });
    failure = await first.call<{ taskId: number }>("failure", { conversation: "c1" });
    await first.call("compact", { conversation: "c1" });
    await first.next("entered");
  }
  await using second = shape === "paused" ? await startWorker(files) : undefined;
  const worker = second ?? first;
  if (second !== undefined) await open(second, { conversations });
  const waited = await advance(worker, "c1", failure.taskId);
  const detail = await worker.call<{ scheduling: string; tasks: unknown[] }>("detail", {
    conversation: "c1",
  });
  const ended = shape === "paused" ? (await recover(worker)).tasks : await worker.call("abort");
  if (second !== undefined) await second.call("resume");
  const advanced = await advance(worker, "c1", failure.taskId);
  await worker.call("idle");
  const state = await worker.call<Record<string, Receipt | null>>("state", {
    requests: { c1: ["A1", "B1"] },
  });
  return {
    waited: waited.reason ?? waited.outcome,
    detail: {
      scheduling: detail.scheduling,
      tasks: detail.tasks.map((task) => (task as unknown[]).slice(1)),
    },
    ended,
    advanced: advanced.reason ?? advanced.outcome,
    state: { A1: state.A1?.status, B1: state.B1?.status },
    requests: users(await trace(worker)),
  };
}
