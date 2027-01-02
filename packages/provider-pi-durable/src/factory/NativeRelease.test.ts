import { expect, it } from "@effect/vitest";

import { hostSupported } from "../paths.ts";
import { fixtureFiles } from "./placementScenarios.fixture.ts";
import {
  backgroundCompactionAdvance,
  backgroundRecovery,
  compactionAdvanceRefused,
  compactionAdvanceStop,
  compactionAdvanceWaits,
  compactedRange,
  competingStop,
  corelessRelease,
  CROSSED_CASES,
  crossedPair,
  FAILURE_SHAPES,
  forgedRecords,
  HOLD_SHAPES,
  interruptedTool,
  mismatchedRecords,
  ordinaryFailure,
  pausedConversations,
  pendingRetry,
  placedRetry,
  queueOnlyRecord,
  REFUSED_SHAPES,
  RELEASE_CASES,
  releasedStop,
  SCOPED_CASES,
  scopedFailure,
  scopedStores,
  sharedStorageHold,
  strandedQueue,
  unsafeToolFreeFailure,
} from "./releaseScenarios.fixture.ts";

const id = expect.any(Number);
const done = (entry: string) => ({ id, status: "done", entry });
const placed = (entry: string) => ({ id, status: "placed", entry });
const queued = (content: string) => ({ id, status: "queued", queued: content });
const unanswered = (entry: string, reason = "aborted") => ({
  id,
  status: "unanswered",
  reason,
  entry,
});
const refused = (reason: string) => ({ outcome: "refused", reason });

it.skipIf(!hostSupported)(
  "recovers a dead writer's foreground and background work paused and releases only the kept queue once",
  async () => {
    using files = fixtureFiles();
    const settled = { A: done("A"), B: unanswered("B"), C: queued("C"), D: null, live: 0 };
    expect(await backgroundRecovery(files)).toEqual({
      entered: ["B", "compaction"],
      crashed: expect.objectContaining({ A: done("A"), B: placed("B"), C: queued("C"), live: 2 }),
      reopened: {
        ...settled,
        B: placed("B"),
        scheduling: "paused",
        live: 2,
        calls: [],
      },
      accounted: [
        { kind: "pi.compaction", background: true, status: "pending" },
        { kind: "pi.generation", background: false, status: "pending" },
      ],
      interrupted: {
        reason: "aborted",
        inputs: ["B"],
        queued: ["C"],
        toolCalls: [],
        bounded: true,
      },
      settled: { ...settled, scheduling: "running", calls: [] },
      beforeRecord: { release: refused("unready"), calls: [], registered: "ready" },
      refused: {
        agent: refused("actor"),
        owner: refused("wrong-owner"),
        epoch: refused("wrong-epoch"),
        generation: refused("stale-generation"),
        unproven: refused("release-unproven"),
        rangeMoved: refused("changed-identity"),
        queueChanged: refused("changed-identity"),
        noFailure: refused("missing-evidence"),
        reasonChanged: refused("changed-identity"),
        toolAdded: refused("changed-identity"),
        automatic: refused("not-eligible"),
      },
      malformed: {
        permissionId: refused("malformed"),
        epoch: refused("malformed"),
        actor: refused("malformed"),
        generation: refused("malformed"),
        task: refused("malformed"),
        queueDigest: refused("malformed"),
      },
      callsBeforeRelease: [],
      released: "released",
      releaseRequests: [["A", "C"]],
      replayed: true,
      repeated: refused("repeated"),
      replayChanged: refused("changed-identity"),
      afterD: [
        ["A", "C"],
        ["A", "C", "D"],
      ],
      final: {
        ...settled,
        C: done("C"),
        D: done("D"),
        scheduling: "running",
        calls: ["C", "D"],
      },
      bUnchanged: true,
      reopenedRecovery: { tasks: [], interrupted: [], parked: [] },
      reopenedReplay: true,
      reopenedCalls: [],
      controlUnchanged: true,
    });
  },
);

it.skipIf(!hostSupported).each(["future", "due"] as const)(
  "settles a %s committed retry without an attempt and releases B alone",
  async (deadline) => {
    using files = fixtureFiles();
    const common = {
      reopened: { A: placed("A"), B: queued("B"), scheduling: "paused", live: 1, calls: [] },
      accounted: [{ kind: "pi.generation", background: false, status: "sleeping" }],
      interrupted: {
        reason: "aborted",
        inputs: ["A"],
        queued: ["B"],
        toolCalls: [],
        bounded: true,
      },
      settled: { A: unanswered("A"), B: queued("B"), scheduling: "running", live: 0, calls: [] },
      aUnchanged: true,
    };
    expect(await pendingRetry(files, deadline)).toEqual(
      deadline === "future"
        ? {
            ...common,
            released: "released",
            replayed: "replayed",
            requests: [["B"]],
            final: {
              A: unanswered("A"),
              B: done("B"),
              scheduling: "running",
              live: 0,
              calls: ["B"],
            },
          }
        : {
            ...common,
            reopenedAfterAck: {
              A: unanswered("A"),
              B: placed("B"),
              scheduling: "paused",
              live: 1,
              calls: [],
            },
            recoveredAfterAck: ["aborted"],
            replayed: "replayed",
            calls: [],
            final: {
              A: unanswered("A"),
              B: unanswered("B"),
              scheduling: "running",
              live: 0,
              calls: [],
            },
          },
    );
  },
);

it.skipIf(!hostSupported).each([
  { replay: "unsafe" as const, keep: true },
  { replay: "safe" as const, keep: false },
])(
  "excludes an interrupted $replay tool range and keeps the earlier pair (kept queue: $keep)",
  async ({ replay, keep }) => {
    using files = fixtureFiles();
    const pair = { tools: ["A"], results: ["result-A"], system: 0 };
    expect(await interruptedTool(files, replay, keep)).toEqual({
      entered: "tool:B",
      toolRunsBeforeCrash: ["A", "B"],
      accounted: ["pi.generation", "pi.tool"],
      interrupted: {
        reason: "aborted",
        inputs: ["B"],
        queued: keep ? ["C"] : [],
        toolCalls: ["fixture"],
        bounded: true,
      },
      toolsOmitted: refused("changed-identity"),
      released: "released",
      forgedReplay: refused("changed-identity"),
      releaseCalls: keep ? 1 : 0,
      requests: keep
        ? [
            { users: ["A", "C"], ...pair },
            { users: ["A", "C", "D"], ...pair },
          ]
        : [{ users: ["A", "D"], ...pair }],
      toolRunsAfterRecovery: [],
      bUnchanged: true,
      final: {
        A: done("A"),
        B: unanswered("B"),
        C: keep ? done("C") : null,
        D: done("D"),
        scheduling: "running",
        live: 0,
        calls: keep ? ["C", "D"] : ["D"],
      },
    });
  },
);

it.skipIf(!hostSupported)(
  "advances once past an ordinary failure, never past a collision or a Stop",
  async () => {
    using files = fixtureFiles();
    expect(await ordinaryFailure(files)).toEqual({
      reasons: ["model_error", "model_error", "model_error", "model_error", "model_error"],
      kept: {
        A1: unanswered("A1", "model_error"),
        B1: queued("B1"),
        scheduling: "running",
        live: 0,
        calls: ["A1"],
      },
      advanced: "released",
      replayed: "replayed",
      keptRequests: [["A1"], ["B1"]],
      final: expect.objectContaining({ A1: unanswered("A1", "model_error"), B1: done("B1") }),
      empty: "released",
      emptyAddedCalls: 0,
      emptyReplay: "replayed",
      freshAfterEmpty: ["D2"],
      collision: refused("collision"),
      afterTool: refused("not-eligible"),
      forgedAfterTool: refused("collision"),
      stranded: [refused("collision"), refused("collision")],
      mixed: ["released", "replayed", true],
      contradicted: {
        epoch: refused("wrong-epoch"),
        generation: refused("stale-generation"),
        instanceId: refused("wrong-owner"),
      },
      summaryOnly: {
        before: false,
        advanced: "released",
        replayed: "replayed",
        after: true,
        // Parked siblings hold the whole store after the reopen.
        reopened: false,
        foreign: false,
      },
      parked: [
        ["ambiguous-release", 0],
        ["after-failure", 0],
        ["ineligible-failure", 0],
        ["ambiguous-release", 0],
        ["ambiguous-release", 1],
        ["ambiguous-release", 1],
      ],
      otherConversation: refused("changed-identity"),
      emptyEpoch: refused("malformed"),
      held: refused("held"),
      replayAfterStop: "replayed",
      calls: [
        "A1",
        "B1",
        "A2",
        "D2",
        "A3",
        "A6",
        "old7",
        "A7",
        "old8",
        "A8",
        "old9",
        "A9",
        "compaction",
        "old10",
        "A10",
        "compaction",
        "B10",
        "A4",
        "A5",
        "A5+tool",
      ],
    });
  },
);

it.skipIf(!hostSupported)(
  "refuses a release whose commit meets a Stop, and a real Stop still holds after reopen",
  async () => {
    using files = fixtureFiles();
    const held = { A: unanswered("A"), B: queued("B"), live: 0, calls: [] };
    expect(await competingStop(files)).toEqual({
      atCommit: refused("held"),
      refusal: "held",
      reopened: { ...held, scheduling: "paused" },
      sameEvidence: true,
      staleGeneration: refused("stale-generation"),
      held: refused("held"),
      unproven: refused("held"),
      calls: [],
      final: expect.objectContaining(held),
      controlUnchanged: true,
    });
  },
);

it.skipIf(!hostSupported)(
  "keeps neither command from waking another conversation's work before recovery, and proves each key unique",
  async () => {
    using files = fixtureFiles();
    const failed = unanswered("F", "model_error");
    expect(await pausedConversations(files)).toEqual({
      beforeRecovery: {
        release: refused("unsettled"),
        advance: refused("unsettled"),
        state: {
          A: unanswered("A"),
          B: queued("B"),
          X: placed("X"),
          F: failed,
          G: queued("G"),
          scheduling: "paused",
          live: 1,
          calls: [],
        },
      },
      recovery: {
        sameEvidence: true,
        interrupted: { reason: "aborted", inputs: ["X"], queued: [], toolCalls: [], bounded: true },
        parked: [["after-failure", "model_error"]],
      },
      released: "released",
      advanced: "released",
      calls: ["B", "G"],
      thirdState: {
        A: unanswered("A"),
        B: done("B"),
        X: unanswered("X"),
        F: failed,
        G: done("G"),
        scheduling: "running",
        live: 0,
        calls: ["B", "G"],
      },
      duplicated: refused("ambiguous"),
      afterRestart: {
        interrupted: 0,
        parked: [["ambiguous-release", true]],
        duplicated: refused("ambiguous"),
        replayed: "replayed",
      },
      exhausted: refused("ambiguous"),
      emptyEpoch: refused("malformed"),
      fourthCalls: [],
    });
  },
);

it
  .skipIf(!hostSupported)
  .each([
    "before",
    "inside",
    "earlier",
    "queued-before",
    "queued-after",
    "queued-inside",
    "first-system",
  ] as const)(
  "keeps the first system entry and only summaries of accepted work (%s)",
  async (cut) => {
    using files = fixtureFiles();
    const inbox = cut.startsWith("queued");
    const unsafe = cut.endsWith("inside");
    const evidence = {
      reason: "aborted",
      inputs: ["B"],
      queued: cut === "queued-after" ? ["C", id] : inbox ? [id, "C"] : ["C"],
      toolCalls: unsafe ? ["fixture"] : [],
      bounded: true,
    };
    const accepted = cut === "earlier" ? { A0: done("A0"), A1: done("A1") } : { A: done("A") };
    const common = { ...accepted, B: unanswered("B"), scheduling: "running", live: 0 };
    const kept =
      cut === "earlier"
        ? { users: ["summary", "A1"], tools: ["A1"], results: ["result-A1"] }
        : { users: [cut === "first-system" ? "A" : "summary"], tools: [], results: [] };
    const request = (...users: string[]) => ({
      ...kept,
      users: [...kept.users, ...users],
      system: 0,
    });
    expect(await compactedRange(files, cut)).toEqual({
      entered: { "queued-inside": "B+tool", inside: "summary+tool" }[cut as string] ?? "B",
      crashed: {
        "first-system": ["B"],
        before: ["A", "compaction", "B"],
        inside: ["A", "compaction", "B", "compaction", "summary+tool"],
        earlier: ["A0", "A1", "A1+tool", "compaction", "B"],
        "queued-before": ["A", "B", "compaction"],
        "queued-after": ["A", "B", "compaction"],
        "queued-inside": ["A", "B", "B+tool", "compaction"],
      }[cut],
      interrupted: unsafe ? 0 : 1,
      parked: unsafe ? ["unsafe-context"] : [],
      evidence,
      ...(unsafe
        ? {
            released: refused("unsafe-context"),
            requests: [],
            final: { ...common, C: queued("C"), D: null, calls: [] },
          }
        : {
            released: "released",
            replay: "replayed",
            requests: [request("C"), request("C", "D")],
            final: { ...common, C: done("C"), D: done("D"), calls: ["C", "D"] },
          }),
      toolRuns: [],
    });
  },
);

it.skipIf(!hostSupported)(
  "parks a queue an answered run kept when its afterRun task died, with no failure to release",
  async () => {
    using files = fixtureFiles();
    expect(await strandedQueue(files)).toEqual({
      admits: false,
      entered: "afterRun",
      accounted: ["fixture.after-run", "pi.generation"],
      interrupted: [],
      parked: [{ reason: "queued-without-failure", queued: ["B"], run: undefined }],
      final: { A: done("A"), B: queued("B"), scheduling: "running", live: 0, calls: [] },
    });
  },
);

it.skipIf(!hostSupported).each([
  { deadline: "future" as const, stop: false },
  { deadline: "future" as const, stop: true },
  { deadline: "due" as const, stop: false },
  { deadline: "due" as const, stop: true },
])(
  "settles a placed B's $deadline retry without an attempt and releases only C (Stop: $stop)",
  async ({ deadline, stop }) => {
    using files = fixtureFiles();
    expect(await placedRetry(files, deadline, stop)).toEqual({
      scheduling: "paused",
      accounted: [{ kind: "pi.generation", background: false, status: "sleeping" }],
      interrupted: {
        reason: "aborted",
        inputs: ["B"],
        queued: ["C"],
        toolCalls: [],
        bounded: true,
      },
      released: stop ? refused("held") : "released",
      requests: stop ? [] : [["A", "C"]],
      bUnchanged: true,
      final: {
        A: done("A"),
        B: unanswered("B"),
        C: stop ? queued("C") : done("C"),
        scheduling: "running",
        live: 0,
        calls: stop ? [] : ["C"],
      },
    });
  },
);

it.skipIf(!hostSupported)(
  "keeps forged or truncated release records and ineligible failures visible and refused after restart",
  async () => {
    using files = fixtureFiles();
    const result = await forgedRecords(files);
    const [task1, task2, task3, task5, task7, task8, task9, task10, task11] = result.expected;
    expect(result).toEqual({
      recovered: {
        interrupted: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
        parked: [
          ["ineligible-failure", "model_error"],
          ["unsafe-context", "aborted"],
        ],
      },
      // c6's unrecorded interruption under an unsafe context holds every queue of the store, so c4 and c12 stay
      // unreleased.
      released: refused("storage-held"),
      again: {
        interrupted: 2,
        parked: [
          ["ambiguous-release", task1, 1],
          ["ambiguous-release", task2, 0],
          ["ineligible-failure", task3, 1],
          ["ambiguous-release", task5, 1],
          ["unsafe-context", id, 1],
          ["ambiguous-release", task7, 0],
          ["ambiguous-release", task8, 0],
          ["ambiguous-release", task9, 0],
          ["ambiguous-release", task10, 0],
          ["ambiguous-release", task11, 0],
        ],
      },
      writeOnly: [1, refused("storage-held"), refused("storage-held")],
      expected: [id, id, id, id, id, id, id, id, id],
      refused: {
        inverted: refused("collision"),
        truncated: refused("collision"),
        advance: refused("collision"),
        unplaced: refused("collision"),
        shifted: refused("changed-identity"),
        truncatedRecord: refused("collision"),
      },
      admits: [false, false, false, false, false, false, false, false, false, false, false, false],
      replayed: refused("storage-held"),
      malformed: {
        nanLimit: refused("malformed"),
        infiniteLimit: refused("malformed"),
        instance: refused("malformed"),
        failure: refused("malformed"),
        range: refused("malformed"),
      },
      calls: [],
      final: {
        B1: unanswered("B1"),
        C1: queued("C1"),
        F3: unanswered("F3", "model_error"),
        G3: queued("G3"),
        B5: unanswered("B5"),
        C5: queued("C5"),
        B6: unanswered("B6"),
        scheduling: "paused",
        live: 0,
        calls: [],
      },
    });
  },
);

const REFUSED: Partial<Record<keyof typeof RELEASE_CASES, string>> = {
  open: "release-unproven",
  wrong: "release-unproven",
  held: "held",
  previous: "release-unproven",
  masked: "stale-generation",
  epoch: "wrong-epoch",
  instance: "wrong-owner",
  "open-with-stop": "malformed",
  "blank-permission": "malformed",
  "blank-actor": "malformed",
  "forged-instance": "release-unproven",
  "never-released": "release-unproven",
  "never-epoch": "wrong-epoch",
  "never-instance": "wrong-owner",
  "never-forward": "stale-generation",
  "never-foreign": "wrong-owner",
  "released-foreign": "wrong-owner",
  "late-stop": "held",
  "late-adopt": "owner-changed",
  "forged-open": "release-unproven",
  "forged-released": "release-unproven",
  "forged-store": "release-unproven",
  "forged-incarnation": "release-unproven",
  "forged-coreless": "run-mismatch",
  "forged-core": "run-mismatch",
  "forged-legacy-core": "run-mismatch",
  "late-unrecord": "run-unrecorded",
  "shift-epoch": "wrong-epoch",
  "shift-generation": "stale-generation",
  "shift-range": "changed-identity",
  "edit-held": "changed-identity",
  "cancel-held": "changed-identity",
};

it.skipIf(!hostSupported).each(Object.keys(RELEASE_CASES) as Array<keyof typeof RELEASE_CASES>)(
  "releases a kept queue only for the exact owner's never-stopped instance or latest proven release (%s)",
  async (name) => {
    using files = fixtureFiles();
    const empty = name === "empty";
    const reason = REFUSED[name];
    // A passive change refuses the shown decision; a fresh one releases what the queue holds now.
    const shifted = name.startsWith("shift") || name === "edit-held" || name === "cancel-held";
    const failed = name.startsWith("late") || name.startsWith("forged");
    const reopened = reason === undefined || shifted || failed;
    const cancelled = name === "cancel-held";
    const kept = empty ? [] : cancelled ? ["B"] : ["B", "C"];
    const b = name === "edit-held" ? "B-edited" : "B";
    const ran = kept.map((label) => (label === "B" ? b : label));
    const state = (status: (label: string) => object, calls: string[], scheduling = "running") => ({
      A0: done("A0"),
      A: unanswered("A"),
      B: empty ? null : status(b),
      C: empty ? null : cancelled ? { id, status: "unanswered", reason: "cancelled" } : status("C"),
      D: null,
      scheduling,
      live: 0,
      calls,
    });
    // A's interrupted request never reaches the model again; A0's answered turn stays in context.
    const requests = ran.map((_, index) => ["A0", ...ran.slice(0, index + 1)]);
    const later = {
      interrupted: failed ? [true] : [],
      parked: 0,
      kept: state(failed ? queued : done, [], "paused"),
      release: failed ? "released" : "replayed",
      sameSubmission: failed ? undefined : true,
      requests: failed ? requests : [],
      // A stored release answers before any T3 read.
      ...(!failed && { runReads: 0 }),
      state: state(done, failed ? ran : []),
    };
    const refusedState = state(queued, [], "paused");
    // T3 keeps no record of a run deleted out of band, so a later process still refuses it.
    if (name === "late-unrecord")
      Object.assign(later, {
        release: refused("run-unrecorded"),
        requests: [],
        state: state(queued, []),
      });
    expect(await releasedStop(files, name)).toEqual({
      ...((name === "never-open" || empty) && {
        crossInstance: {
          misrouted: refused("wrong-store"),
          relabeled: refused("changed-identity"),
        },
      }),
      ...(empty && { foreignFailure: { parked: ["ambiguous-release"], admits: false } }),
      ...(name.endsWith("-held") &&
        reason !== undefined && { untouched: { calls: [], exclusion: null } }),
      // Replaying the decision first shown answers only if its queue was the one released.
      ...(name.endsWith("-held") &&
        name !== "held" && {
          staleReplay: reason === undefined ? "replayed" : "changed-identity",
        }),
      evidence: { reason: "aborted", inputs: ["A"], queued: kept, toolCalls: [], bounded: true },
      ...(reason === undefined
        ? {
            outcome: "released",
            replay: "replayed",
            requests,
            calls: ran,
            state: state(done, ran),
            exclusion: "done",
          }
        : shifted
          ? {
              outcome: refused(reason),
              retry: "released",
              replay: "replayed",
              requests,
              calls: ran,
              state: state(done, ran),
              exclusion: "done",
            }
          : {
              outcome: refused(reason),
              requests: [],
              calls: [],
              state: failed ? null : refusedState,
              exclusion: null,
            }),
      controlUnchanged: true,
      later: reopened ? later : undefined,
    });
  },
);

// Without T3's record of the run, a release that passes every other check refuses; an earlier refusal keeps its reason.
const UNRECORDED: Partial<Record<keyof typeof RELEASE_CASES, string>> = {
  exact: "run-unrecorded",
  empty: "run-unrecorded",
  cycle: "run-unrecorded",
  adopted: "run-unrecorded",
  "never-open": "run-unrecorded",
  "forged-coreless": "run-unrecorded",
  held: "held",
  open: "release-unproven",
  masked: "stale-generation",
  epoch: "wrong-epoch",
  "never-forward": "stale-generation",
  "forged-open": "release-unproven",
};

it.skipIf(!hostSupported).each(Object.keys(UNRECORDED) as Array<keyof typeof RELEASE_CASES>)(
  "releases no queue of a run T3 never recorded and keeps every earlier refusal (%s)",
  async (name) => {
    using files = fixtureFiles();
    const reason = UNRECORDED[name]!;
    const failed = name.startsWith("late") || name.startsWith("forged");
    const result = await releasedStop(files, name, false);
    expect({
      outcome: result.outcome,
      requests: result.requests,
      calls: result.calls,
      exclusion: result.exclusion,
      misrouted: result.crossInstance?.misrouted,
      later: result.later && {
        interrupted: result.later.interrupted,
        release: result.later.release,
        requests: result.later.requests,
      },
    }).toEqual({
      outcome: refused(reason),
      requests: [],
      calls: [],
      exclusion: null,
      misrouted: name === "never-open" || name === "empty" ? refused("wrong-store") : undefined,
      // The run stays interrupted, and a reopened writer still finds no record.
      later:
        reason === "run-unrecorded" || failed
          ? { interrupted: [true], release: refused("run-unrecorded"), requests: [] }
          : undefined,
    });
  },
);

it.skipIf(!hostSupported)(
  "refuses a release whose run T3 recorded differently before any commit, then releases an exact one",
  async () => {
    using files = fixtureFiles();
    expect(await mismatchedRecords(files)).toEqual({
      toolCalls: [0, 0, 1, 0],
      recorded: "recorded",
      outcomes: ["run-mismatch", "run-mismatch", "run-mismatch", "released"],
      calls: ["C4"],
      again: { interrupted: ["c1", "c2", "c3"], parked: 0 },
    });
  },
);

it.skipIf(!hostSupported)(
  "releases a run T3 recorded with another queue and later observed without it",
  async () => {
    using files = fixtureFiles();
    expect(await queueOnlyRecord(files)).toEqual({
      queued: 2,
      recorded: ["recorded", "recorded"],
      outcome: "released",
      calls: ["B", "C"],
    });
  },
);

it.skipIf(!hostSupported).each([undefined, "release-core-v1"] as const)(
  "parks a stored release without a current core as ambiguous and never replays it (%s)",
  async (legacy) => {
    using files = fixtureFiles();
    expect(await corelessRelease(files, legacy)).toEqual({
      released: "released",
      interrupted: 0,
      parked: [["c2", "ambiguous-release"]],
      // c2 is not accounted for, so c1 of the same store waits too.
      admits: [false, false],
      replay: ["replayed", "changed-identity"],
      calls: [],
    });
  },
);

it.skipIf(!hostSupported).each(Object.keys(CROSSED_CASES) as Array<keyof typeof CROSSED_CASES>)(
  "uses a native store only with the Harness opened on it: %s",
  async (name) => {
    using files = fixtureFiles();
    using other = fixtureFiles();
    const kind: { act: string; cross: string; y?: string; retry?: true; empty?: true } =
      CROSSED_CASES[name];
    // The swapped Harness came after the call: the writer's own pair advances, the later act replays.
    const advancedFirst = kind.retry === true || kind.cross === "swap";
    const advance = kind.act === "advance";
    const kept = kind.empty ? [] : advance ? ["B"] : ["B", "C"];
    const requests = (status: (label: string) => object, a: object = unanswered("A")) => ({
      A0: done("A0"),
      A: advance ? unanswered("A", "model_error") : a,
      B: kept.includes("B") ? status("B") : null,
      C: kept.includes("C") ? status("C") : null,
    });
    const cleared = kind.y === "cleared";
    expect(await crossedPair(files, other, name)).toEqual({
      sameIds: true,
      crossed:
        kind.act === "admits"
          ? false
          : kind.act === "recover"
            ? expect.stringContaining("Harness opened on its fenced storage")
            : kind.cross === "swap"
              ? { outcome: "released", submissionId: id }
              : refused(kind.cross === "late" ? "changed-identity" : "unpaired"),
      calls: kind.cross === "swap" ? kept : [],
      alive: {
        writer: true,
        other: {
          scheduling: expect.any(String),
          live: kind.y === "live" ? 1 : 0,
          queued: cleared ? 0 : kept.length,
        },
      },
      unchanged: expect.objectContaining(requests(advancedFirst ? done : queued)),
      right: {
        admitsBefore: advancedFirst,
        first: advancedFirst ? "replayed" : "released",
        replay: "replayed",
        admitsAfter: true,
        calls: advancedFirst ? [] : kept,
      },
      foreign: advance
        ? { replay: refused("changed-identity"), parked: [], admits: true }
        : undefined,
      other: expect.objectContaining({
        ...requests(queued, kind.y === "live" ? placed("A") : unanswered("A")),
        live: kind.y === "live" ? 1 : 0,
        exclusion: cleared ? "done" : null,
      }),
    });
  },
);

it.skipIf(!hostSupported).each(Object.keys(SCOPED_CASES) as Array<keyof typeof SCOPED_CASES>)(
  "moves only the queue of the store a decision was recovered from: %s",
  async (name) => {
    using files = fixtureFiles();
    const kind: { mode: string; order: string; other?: string; same?: true; empty?: true } =
      SCOPED_CASES[name];
    const { order, other, same, empty } = kind;
    const failed = kind.mode === "failure";
    const state = (moved: boolean, requests: string[][] = []) => ({
      A: "unanswered",
      B: empty ? null : moved ? "done" : "queued",
      C: empty ? null : moved ? "done" : "queued",
      exclusion: moved ? "done" : null,
      requests,
    });
    // A's interrupted request never reaches the model again.
    const ran = (body: string) => (empty ? [] : [[`B-${body}`], [`B-${body}`, `C-${body}`]]);
    const right = same ? "left" : "right";
    // A failure is advanced by an adopted successor that records its storage on the open handle first.
    const waiting = {
      waiting: { refused: refused("unready"), state: state(false), registered: "ready" },
    };
    const owner = failed ? "epoch-2" : "epoch-1";
    // Right's own file or instance saw neither the Stop nor the takeovers.
    const replays = (left: string, check: string) => ({
      owners: [left, other ? "epoch-1" : left],
      checks: [check, other ? "admits" : check],
      recovered: [],
      left: "replayed",
      right: refused("wrong-store"),
      calls: [[], []],
    });
    const registered = ["unready", "ready", "admits"];
    expect(await scopedStores(files, name)).toEqual({
      registration: { left: registered, right: registered },
      // Only the two copies share incarnation, instance, owner and history, through every T3 write.
      identity: Array(3).fill(other === undefined),
      sameIds: true,
      sparse: name === "open-empty" ? Array(3).fill(refused("malformed")) : undefined,
      // Identical kept bytes, or none, leave nothing for a queue digest to tell apart.
      sameQueue: same === true || empty === true,
      foreign: {
        first: refused("wrong-store"),
        retry: refused("wrong-store"),
        state: state(false),
        own: {
          ...(failed && !other && waiting),
          first: "released",
          replay: "replayed",
          afterOwn: refused("wrong-store"),
          state: state(true, ran(right)),
        },
      },
      leftBefore: order === "right-first" ? state(false) : undefined,
      own: {
        ...(failed && waiting),
        first: "released",
        retry: "replayed",
        state: state(true, ran("left")),
      },
      underStop: replays(owner, "held"),
      // The unregistered successor only replays what its store already holds.
      afterTakeover: replays("epoch-next", "unready"),
      moved: {
        // Placed work answered the run; only a failure that stayed needs the exclusion it no longer proves.
        recovered: empty ? ["ambiguous-release"] : [],
        admits: !empty,
        original: refused("wrong-store"),
        renamed: refused("changed-identity"),
        state: state(true),
      },
      elsewhere: {
        recovered: empty ? ["ambiguous-release"] : [],
        admits: !empty,
        original: refused("wrong-store"),
        state: state(true),
      },
    });
  },
);

it.skipIf(!hostSupported).each(Object.keys(HOLD_SHAPES) as Array<keyof typeof HOLD_SHAPES>)(
  "holds every queue of a store while one conversation is not accounted for: %s",
  async (shape) => {
    using files = fixtureFiles();
    const held = {
      interrupted: shape === "unrecorded" ? ["c1", "c2"] : ["c2"],
      parked: shape === "unrecorded" ? [] : [["c1", shape]],
      admits: false,
      release: refused("storage-held"),
      placed: "storage-held",
      calls: [],
    };
    expect(await sharedStorageHold(files, shape)).toEqual({
      held,
      reopened: held,
      ...(shape === "unrecorded" && {
        accounted: {
          admits: true,
          released: "released",
          waiting: "queued",
          own: "released",
          calls: ["Y", "Z", "B"],
        },
      }),
      // Recorded, the interruption accounts for c1, whose own queue a summary of the run keeps held.
      ...(shape === "unsafe-context" && {
        accounted: {
          admits: true,
          released: "released",
          waiting: "queued",
          own: "unsafe-context",
          calls: ["Y", "Z"],
        },
      }),
    });
  },
);

it.skipIf(!hostSupported).each(Object.keys(FAILURE_SHAPES) as Array<keyof typeof FAILURE_SHAPES>)(
  "holds only the failed conversation's own queue once its run is accounted for: %s",
  async (shape) => {
    using files = fixtureFiles();
    const interrupted = shape === "compacted-stop";
    const incomplete = shape === "incomplete-unsafe";
    const ordinary = shape === "tool-free";
    const unsafe = !ordinary && shape !== "model-error" && shape !== "turn-limit";
    const reason = { "turn-limit": "turn_limit", "compacted-stop": "aborted" }[shape as string];
    const storageHeld = {
      admits: { c1: false, c3: false },
      released: "storage-held",
      placed: "storage-held",
    };
    const continued = { admits: { c1: false, c3: true }, released: "released", placed: "placed" };
    const result = await scopedFailure(files, shape);
    expect({ ...result, calls: result.calls.toSorted() }).toEqual({
      entered: FAILURE_SHAPES[shape].gate,
      running: interrupted
        ? undefined
        : incomplete
          ? { c1: false, c3: false }
          : { c1: false, c3: true },
      recovered: {
        interrupted: ["c2"],
        parked: [
          [
            "c1",
            ordinary ? "after-failure" : unsafe ? "unsafe-context" : "ineligible-failure",
            reason ?? "model_error",
            ordinary ? 0 : 1,
          ],
        ],
      },
      // Until T3 records the interruption, or for good while no record can account for the run.
      ...((interrupted || incomplete) && { held: storageHeld }),
      recordable: !incomplete && !ordinary,
      ...(!incomplete && { accounted: continued }),
      // An ordinary failure is its automatic advance's, never a person's release.
      own: ordinary ? "not-eligible" : unsafe ? "unsafe-context" : "released",
      state: {
        A: "unanswered",
        B: unsafe || ordinary ? "queued" : "done",
        Y: incomplete ? "queued" : "done",
        Z: incomplete ? null : "done",
      },
      calls: incomplete ? [] : unsafe || ordinary ? ["Y", "Z"] : ["B", "Y", "Z"],
    });
  },
);

it.skipIf(!hostSupported)(
  "refuses releasing a tool-free model_error under an unsafe context with unsafe-context",
  async () => {
    using files = fixtureFiles();
    expect(await unsafeToolFreeFailure(files)).toEqual({
      parked: ["unsafe-context", "model_error", 0, true],
      advanced: "unsafe-context",
      released: "unsafe-context",
    });
  },
);

it.skipIf(!hostSupported).each([
  ["honor", true],
  ["ignore", true],
  ["honor", false],
] as const)(
  "ends a background compaction before advancing a tool-free failure (signal %s, kept queue %s)",
  async (signal, queued) => {
    using files = fixtureFiles();
    expect(await backgroundCompactionAdvance(files, signal, queued)).toEqual({
      entered: ["S1", "A1", "compaction"],
      reason: "model_error",
      // Its own checks refuse another run's advance before anything is aborted.
      changed: "changed-identity",
      untouched: [[true, "running", false, null]],
      advanced: "released",
      replayed: "replayed",
      admits: true,
      health: { scheduling: "running", live: 0 },
      // The failed run's compaction ends without a summary; the next run's own one summarizes later.
      compactions: [
        [true, "terminal", true, "aborted"],
        [true, "terminal", false, "completed"],
      ],
      refusals: 0,
      state: {
        A1: "unanswered",
        B1: queued ? "done" : null,
        D1: queued ? null : "done",
        S1: "done",
      },
      requests: [["A0"], ["S1"], ["A0", "A1"], ["A0", queued ? "B1" : "D1"]],
    });
  },
);

it.skipIf(!hostSupported).each(["before", "during"] as const)(
  "a Stop %s the abort of a background compaction holds the advance at once",
  async (timing) => {
    using files = fixtureFiles();
    const during = timing === "during";
    const aborted = [[true, "terminal", true, "aborted"]];
    expect(await compactionAdvanceStop(files, timing)).toEqual({
      advanced: "held",
      // `during` answers once the abort is joined, before the compaction settles.
      atAnswer: [[true, "running", during, null]],
      compactions: during ? aborted : [[true, "running", false, null]],
      health: { scheduling: "running", live: during ? 0 : 1 },
      refusals: 0,
      state: { A1: "unanswered", B1: "queued" },
      requests: [["A0"], ["A0", "A1"]],
    });
  },
);

it.skipIf(!hostSupported).each(Object.keys(REFUSED_SHAPES) as Array<keyof typeof REFUSED_SHAPES>)(
  "a refused advance leaves the background compaction running: %s",
  async (shape) => {
    using files = fixtureFiles();
    expect(await compactionAdvanceRefused(files, shape)).toEqual({
      entered: [REFUSED_SHAPES[shape].gate, "compaction"],
      advanced: { "tool-bearing": "not-eligible" }[shape as string] ?? shape,
      compactions: [[true, "running", false, null]],
      refusals: 0,
    });
  },
);

it.skipIf(!hostSupported).each(["paused", "manual"] as const)(
  "an advance never aborts a compaction on a %s path",
  async (shape) => {
    using files = fixtureFiles();
    const paused = shape === "paused";
    expect(await compactionAdvanceWaits(files, shape)).toEqual({
      waited: "unsettled",
      detail: {
        scheduling: paused ? "paused" : "running",
        tasks: [[paused ? "pending" : "running", false]],
      },
      ended: paused ? [{ kind: "pi.compaction", background: true, status: "pending" }] : "applied",
      advanced: "released",
      state: { A1: "unanswered", B1: "done" },
      requests: paused ? [["A0", "B1"]] : [["A0"], ["A0", "A1"], ["A0", "B1"]],
    });
  },
);
