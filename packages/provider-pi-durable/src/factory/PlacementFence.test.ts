import { expect, it } from "@effect/vitest";

import { hostSupported } from "../paths.ts";
import {
  compactionAfterFailure,
  compactionAfterStop,
  controlMatrix,
  fixtureFiles,
  harnessHooks,
  harnessPolicy,
  lockWindow,
  passiveAfterStop,
  promotionBeforeStop,
  observations,
  readinessAtCommit,
  readinessMatrix,
  reopenMatrix,
  resumeAfterStop,
  runReadScope,
  stopBeforePromotion,
  storageBinding,
  storageFacade,
  storageScope,
  symbolScope,
} from "./placementScenarios.fixture.ts";

const queued = (id: number, content: string) => ({ id, status: "queued", queued: content });
const aborted = (id: number, content: string) => ({
  id,
  status: "unanswered",
  reason: "aborted",
  entry: content,
});

it.skipIf(!hostSupported)(
  "admits only the exact owner at a released bound generation and never writes T3's file",
  async () => {
    using files = fixtureFiles();
    const invalid = "invalid-control";
    expect(await controlMatrix(files)).toEqual({
      open: "admitted",
      leaseLost: "lease-lost",
      leaseThrows: "lease-lost",
      notEstablished: "not-established",
      noOwner: "not-established",
      boundAhead: "regressed",
      ownerAhead: "regressed",
      otherEpoch: "owner-changed",
      otherIncarnation: invalid,
      invalidGeneration: [invalid, invalid, invalid],
      invalidOwner: [invalid, invalid, invalid, invalid],
      aliasedInstance: invalid,
      invalidProof: Array.from({ length: 12 }, () => invalid),
      mutatedAfterOpen: "admitted",
      checkLost: "lease-lost",
      checkThrows: "lease-lost",
      unchangedByChecks: true,
      watcherBeforeStop: "admits",
      watcherAfterStop: "held",
      staleBinding: "held",
      currentBinding: "held",
      resolvedButHeld: ["held", "held"],
      releasedOlderBinding: "generation-changed",
      releasedExactBinding: "admitted",
      watcherAfterRelease: "generation-changed",
      boundWhileHeldAfterRelease: "admits",
      takeover: {
        previousOwner: "owner-changed",
        boundWhileHeld: "owner-changed",
        olderOrdinal: "owner-changed",
        unregistered: "unready",
        registered: "ready",
        adopted: "admitted",
      },
      files: {
        exactCopy: "admitted",
        v1: invalid,
        unknownVersion: invalid,
        foreignId: invalid,
        extraTrigger: invalid,
        droppedTable: invalid,
        otherIncarnation: invalid,
        stopMissing: invalid,
        releaseMissing: invalid,
        scheduleAuthority: invalid,
        evidenceStop: invalid,
        notDatabase: invalid,
        otherStore: invalid,
      },
      // A fresh handle on the older file fails its history proof at open; the old handle stays refused.
      regressed: {
        generation: ["admits", "held", "regressed", invalid],
        release: ["admits", "regressed", invalid],
        owner: ["admits", "regressed", invalid],
        sequence: ["admits", "regressed", invalid, "regressed"],
      },
      contended: {
        stopInAdmit: { outcome: "failed", errcode: 5 },
        busy: "control-busy",
        invalid,
        readOnly: "control-unavailable",
        readOnlyHandle: "control-unavailable",
        unchangedByAdmit: true,
        stopAfter: 2,
        heldAfter: "held",
      },
      watcherAfterReplace: "control-unavailable",
      watcherAfterDelete: "control-unavailable",
      absent: "control-unavailable",
      absentWithoutLease: "lease-lost",
      absentWithInvalidOwner: invalid,
      absentWithoutAuthority: "lease-lost",
      absentStillAbsent: true,
      directory: "control-unavailable",
      foreign: invalid,
      foreignUnchanged: true,
      admitted: [
        "open",
        "mutatedAfterOpen",
        "releasedExactBinding",
        "adopted",
        "exactCopy",
        "contended",
      ],
    });
  },
);

it.skipIf(!hostSupported)(
  "binds the hold to the commit's own transaction and types each failure",
  async () => {
    using files = fixtureFiles();
    const reads = ["fulfilled", "fulfilled"];
    // The open's history proof checks the lease once, before the commit checks it again.
    const refused = {
      reads,
      stored: 0,
      refused: "held",
      received: [],
      leaseChecks: 2,
      submissions: 0,
    };
    expect(await storageBinding(files)).toEqual({
      unfencedHarness: "Open a Factory Harness only on fenced storage",
      pairing: {
        blank: ["invalid-control", false],
        copy: ["invalid-control", false],
        blankId: ["invalid-control", false],
        unknownMode: ["invalid-control", false],
        cancelled: true,
        closed: true,
        duplicate: false,
        scheduling: "paused",
        missingStore: false,
      },
      owned: {
        open: 1,
        held: 1,
        resumed: 1,
        adopted: 1,
        previousOwner: "owner-changed",
        leaseLost: "lease-lost",
        notEstablished: "not-established",
        boundAhead: "regressed",
        invalidOwner: "invalid-control",
        otherIncarnation: "invalid-control",
        busy: "control-busy",
        readOnlyHandle: "control-unavailable",
        mixedHeld: "held",
        mixedResumed: "generation-changed",
      },
      held: refused,
      idleWrite: refused,
      queuedOnly: refused,
      continuation: refused,
      mixed: refused,
      forked: { reads: [], stored: null, refused: "forked", received: [], leaseChecks: 1 },
      prefixThenNativeRefusal: {
        reads,
        stored: 1,
        refused: "native",
        received: [0],
        leaseChecks: 2,
        submissions: 1,
      },
      stagingFailure: {
        reads,
        stored: null,
        refused: "rejected: Error: synthetic I/O",
        received: [],
        leaseChecks: 1,
        submissions: 0,
      },
    });
  },
);

it.skipIf(!hostSupported)(
  "keeps queued input of both conversations when Stop commits first",
  async () => {
    using files = fixtureFiles();
    const settled = {
      A1: aborted(14, "A1"),
      B1: queued(19, "B1"),
      C: null,
      A2: aborted(17, "A2"),
      B2: queued(20, "B2"),
      live: 0,
      calls: [],
    };
    expect(await stopBeforePromotion(files)).toEqual({
      submitted: { A1: 14, A2: 17, B1: 19, B2: 20 },
      generation: 1,
      promotion: {
        reason: "held",
        writes: [
          "submission:input:placed",
          "submission:input:done",
          "task:pi.generation:pending",
          "task:pi.generation:terminal",
        ],
        calls: ["A1", "A2"],
      },
      scheduling: "paused",
      reopened: {
        A1: { id: 14, status: "placed", entry: "A1" },
        B1: queued(19, "B1"),
        C: null,
        A2: { id: 17, status: "placed", entry: "A2" },
        B2: queued(20, "B2"),
        scheduling: "paused",
        live: 2,
        calls: [],
      },
      settled: { ...settled, scheduling: "running" },
      idleSubmit: { error: "PlacementRefusal" },
      idleRefusal: {
        reason: "held",
        writes: [
          "submission:input:queued",
          "submission:input:placed",
          "task:pi.generation:pending",
        ],
        calls: [],
      },
      release: { error: "PlacementRefusal" },
      releaseRefusal: {
        reason: "held",
        writes: [
          "submission:continue:placed",
          "submission:input:placed",
          "task:pi.generation:pending",
        ],
        calls: [],
      },
      final: { ...settled, scheduling: "paused" },
      controlUnchanged: true,
    });
  },
);

it.skipIf(!hostSupported)(
  "keeps B's interrupted receipt when its placement commits first",
  async () => {
    using files = fixtureFiles();
    const settled = {
      A: { id: 8, status: "done", entry: "A" },
      B: aborted(10, "B"),
      live: 0,
      calls: [],
    };
    expect(await promotionBeforeStop(files)).toEqual({
      submitted: { A: 8, B: 10 },
      reservation: { reason: "held", writes: ["task:pi.generation:running"], calls: ["A"] },
      reopened: {
        A: { id: 8, status: "done", entry: "A" },
        B: { id: 10, status: "placed", entry: "B" },
        scheduling: "paused",
        live: 1,
        calls: [],
      },
      settled: { ...settled, scheduling: "running" },
      release: { error: "PlacementRefusal" },
      releaseRefusal: {
        reason: "held",
        writes: ["submission:continue:placed", "task:pi.generation:pending"],
        calls: [],
      },
      final: { ...settled, scheduling: "paused" },
      controlUnchanged: true,
    });
  },
);

it.skipIf(!hostSupported)(
  "places held input only through a writer rebound after a person's Resume",
  async () => {
    using files = fixtureFiles();
    expect(await resumeAfterStop(files)).toEqual({
      promotion: {
        reason: "held",
        writes: [
          "submission:input:placed",
          "submission:input:done",
          "task:pi.generation:pending",
          "task:pi.generation:terminal",
        ],
        calls: ["A"],
      },
      settledTasks: 1,
      resolved: "resolved",
      resumed: "released",
      stale: { error: "PlacementRefusal" },
      staleRefusal: {
        reason: "generation-changed",
        writes: [
          "submission:continue:placed",
          "submission:input:placed",
          "task:pi.generation:pending",
        ],
        calls: [],
      },
      released: "released",
      rebound: {
        A: aborted(8, "A"),
        B: { id: 10, status: "done", entry: "B" },
        scheduling: "running",
        live: 0,
        calls: ["B"],
      },
      controlUnchanged: true,
    });
  },
);

it.skipIf(!hostSupported).each([
  {
    point: "inside" as const,
    expected: {
      lockAtBarrier: "busy",
      lockAfterExit: "free",
      reopened: { A: null, scheduling: "paused", live: 0, calls: [] },
      settled: { A: null, scheduling: "paused", live: 0, calls: [] },
    },
  },
  {
    point: "committed" as const,
    expected: {
      lockAtBarrier: "busy",
      lockAfterExit: "free",
      reopened: {
        A: { id: 8, status: "placed", entry: "A" },
        scheduling: "paused",
        live: 1,
        calls: [],
      },
      settled: { A: aborted(8, "A"), scheduling: "running", live: 0, calls: [] },
    },
  },
  {
    point: "native" as const,
    expected: {
      lockAtBarrier: "free",
      submitted: { error: "PlacementRefusal" },
      refused: {
        reason: "held",
        writes: ["submission:input:placed", "task:pi.generation:pending"],
        calls: [],
      },
      reopened: { A: null, scheduling: "paused", live: 0, calls: [] },
      settled: { A: null, scheduling: "paused", live: 0, calls: [] },
    },
  },
])("orders an idle submit paused at $point against Stop", async ({ point, expected }) => {
  using files = fixtureFiles();
  expect(await lockWindow(files, point)).toEqual({ ...expected, controlUnchanged: true });
});

it.skipIf(!hostSupported)(
  "refuses a running compaction's summary that would place held input",
  async () => {
    using files = fixtureFiles();
    const before = {
      seed: { id: 8, status: "done", entry: "seed" },
      A: { id: 12, status: "unanswered", reason: "model_error", entry: "A" },
      B: queued(14, "B"),
      scheduling: "running",
      live: 0,
    };
    expect(await compactionAfterStop(files)).toEqual({
      beforeStop: { ...before, calls: ["seed", "A"] },
      summary: {
        reason: "held",
        writes: [
          "submission:write:done",
          "submission:input:placed",
          "task:pi.generation:pending",
          "task:pi.compaction:terminal",
        ],
        calls: ["seed", "A", "compaction"],
      },
      settled: { ...before, calls: [] },
      controlUnchanged: true,
    });
  },
);

it.skipIf(!hostSupported).each(["model-error", "turn-limit", "unsafe-model-error"] as const)(
  "refuses a compaction finishing after a failed run from placing its kept queue (%s)",
  async (shape) => {
    using files = fixtureFiles();
    const reason = shape === "turn-limit" ? "turn_limit" : "model_error";
    const result = await compactionAfterFailure(files, shape);
    expect({
      siblingAdmits: result.siblingAdmits,
      summary: result.summary,
      beforeB: (result.before as { B: unknown }).B,
      beforeA: (result.before as { A: unknown }).A,
      settledB: (result.settled as { B: unknown }).B,
      settledA: (result.settled as { A: unknown }).A,
      siblingZ: (result.afterSibling as { Z: unknown }).Z,
    }).toEqual({
      siblingAdmits: true,
      summary: shape === "unsafe-model-error" ? "unsafe-context" : "storage-held",
      beforeB: queued(expect.any(Number) as unknown as number, "B"),
      beforeA: { id: expect.any(Number), status: "unanswered", reason, entry: "A" },
      settledB: queued(expect.any(Number) as unknown as number, "B"),
      settledA: { id: expect.any(Number), status: "unanswered", reason, entry: "A" },
      siblingZ: { id: expect.any(Number), status: "done", entry: "Z" },
    });
  },
);

const abortRun = (marked: boolean) => ({
  reopened: {
    A: { id: 8, status: "placed", entry: "A" },
    B: queued(10, "B"),
    C: queued(11, "C"),
    scheduling: "paused",
    live: 1,
    calls: [],
  },
  detail: { scheduling: "paused", tasks: [[9, "pending", marked]], edited: null },
});
const editRun = (edited: boolean) => ({
  settled: 1,
  reopened: {
    A: aborted(8, "A"),
    B: queued(10, edited ? "B-edited" : "B"),
    C: edited ? { id: 11, status: "unanswered", reason: "cancelled" } : queued(11, "C"),
    scheduling: "paused",
    live: 0,
    calls: [],
  },
  detail: { scheduling: "paused", tasks: [], edited: edited ? [10, 11] : null },
});
const applied = { outcome: "applied", locks: { taken: 1, calls: [] }, controlUnchanged: true };
const refusedWith = (reason: string, writes: string[], latched = { error: "SessionFailed" }) => ({
  outcome: { error: "PlacementRefusal" },
  refused: { reason, writes, calls: [] },
  latched,
  locks: { taken: reason === "lease-lost" ? 0 : 1, calls: [] },
  controlUnchanged: true,
});
const cancel = ["submission:input:unanswered"];

it.skipIf(!hostSupported).each([
  { kind: "abortOnNewerStop" as const, expected: { settled: 0, ...applied, ...abortRun(true) } },
  {
    kind: "abortAfterTakeover" as const,
    expected: {
      settled: 0,
      ...refusedWith("owner-changed", ["task:pi.generation:pending"]),
      ...abortRun(false),
    },
  },
  { kind: "editHeld" as const, expected: { ...applied, ...editRun(true) } },
  { kind: "editAfterResume" as const, expected: { ...applied, ...editRun(true) } },
  {
    kind: "editAfterLeaseLoss" as const,
    expected: { ...refusedWith("lease-lost", cancel), ...editRun(false) },
  },
  {
    kind: "editAfterTakeover" as const,
    expected: { ...refusedWith("owner-changed", cancel), ...editRun(false) },
  },
  {
    kind: "mixedHeld" as const,
    expected: { ...refusedWith("held", ["submission:write:done", ...cancel]), ...editRun(false) },
  },
  {
    kind: "adoptBeforeLock" as const,
    expected: {
      ...refusedWith("owner-changed", cancel),
      competing: ["adopted"],
      ...editRun(false),
    },
  },
  {
    kind: "adoptAtCommit" as const,
    expected: {
      ...applied,
      competing: [{ outcome: "failed", errcode: 5 }, "adopted"],
      ...editRun(true),
    },
  },
])(
  "lets only the exact current owner settle or edit passively under any Stop: $kind",
  async ({ kind, expected }) => {
    using files = fixtureFiles();
    expect(await passiveAfterStop(files, kind)).toEqual(expected);
  },
);

it.skipIf(!hostSupported)(
  "opens a handle only while the whole observed history is still T3's prefix",
  async () => {
    using files = fixtureFiles();
    const released = ["open", "settled", "placed"];
    const held = ["open", "settled", "held"];
    expect(await reopenMatrix(files)).toEqual({
      clean: [released, released],
      heldOriginal: [held, held],
      identicalReplay: [released, released],
      resolutionFork: [released, ["forked"]],
      sessionFork: [released, ["forked"]],
      actorFork: [released, ["forked"]],
      releaseFork: [released, ["forked"]],
      stopFork: [released, ["forked"]],
      swappedDuringLease: ["forked"],
      heldActorFork: [held, ["forked"]],
      heldIdFork: [held, ["forked"]],
      sameTail: true,
      lostStop: [held, ["regressed"]],
      lostHeldStop: ["forked"],
      placedOverLostStop: ["forked"],
      newInode: ["regressed"],
      reAdopted: [held, "adopted", ["forked"]],
      // A floor catches only counters a handle saw after its last observation; equal counters pass.
      floor: { unfloored: released, floored: ["regressed"] },
      appended: held,
      exhausted: ["history-unproven"],
      ownerMoved: ["owner-changed"],
      untouched: true,
    });
  },
);

it.skipIf(!hostSupported)(
  "keeps each handle's last observation and never reads history on a hot path",
  async () => {
    using files = fixtureFiles();
    const result = await observations(files);
    expect(result).toEqual({
      ownerLost: ["regressed", "regressed"],
      underStop: ["admitted", "held"],
      observed: {
        ...result.expected,
        highest: { generation: 1, releasedGeneration: 0, ownerOrdinal: 1, lastSequence: 3 },
        frozen: true,
        nested: "invalid-control",
        rowsUnchanged: true,
      },
      expected: result.expected,
      budget: ["admitted", "held", "history-unproven", "admitted", 5],
      rebind: ["generation-changed", "admitted", "admitted", ["rebound"]],
      fork: ["admits", "forked", "forked", "forked", "forked"],
    });
  },
);

// [outcome, callbacks, readiness reads] of check, admit, release and settle on one handle.
const placing = (outcome: string, settle = ["passed", 1, 0]) => [
  [outcome, 0, 1],
  [outcome, outcome === "passed" ? 1 : 0, 1],
  // The release claims a run T3 never recorded, checked only after everything else.
  [outcome === "passed" ? "run-unrecorded" : outcome, 0, 1],
  settle,
];

it.skipIf(!hostSupported)(
  "places only for the current owner's recorded store, read under each verdict's own lock",
  async () => {
    using files = fixtureFiles();
    expect(await readinessMatrix(files)).toEqual({
      unregistered: { left: placing("unready"), right: placing("unready") },
      unregisteredWrites: false,
      registered: ["ready", "wrong-store"],
      afterRegistration: { left: placing("passed"), right: placing("wrong-store") },
      advisoryThenLost: ["passed", "unready", "unready"],
      reRegistered: "ready",
      admitStatements: 11,
      plan: [
        "SEARCH factory_intake_readiness USING INDEX sqlite_autoindex_factory_intake_readiness_1 (instance_id=? AND owner_ordinal=?)",
      ],
      underStop: { left: placing("held"), right: placing("wrong-store") },
      afterResume: {
        left: placing("generation-changed"),
        rebound: placing("passed"),
        right: placing("wrong-store"),
      },
      afterTakeover: {
        previous: placing("owner-changed", ["owner-changed", 0, 0]),
        adopted: placing("unready"),
      },
      successorRegistered: "ready",
      successor: placing("passed"),
      passiveReads: 0,
      placementWrites: false,
    });
  },
);

it.skipIf(!hostSupported)(
  "reads T3's recorded runs only for a release or its target lookup, under the fenced store",
  async () => {
    using files = fixtureFiles();
    expect(await runReadScope(files)).toEqual({
      recorded: ["recorded", "recorded"],
      outcomes: {
        observe: "passed",
        check: "passed",
        checkClaims: "passed",
        reservation: "passed",
        admit: "passed",
        admitReserved: "passed",
        settle: "passed",
        releaseNone: "passed",
        release: "passed",
        checkRelease: "passed",
        crossStore: "run-unrecorded",
        crossStoreCheck: "run-unrecorded",
        recordedTarget: "found:null",
        crossStoreTarget: "run-unrecorded",
        callerStoreTarget: "run-unrecorded",
        invalidTarget: "release-unproven",
        // Its record still accounts for the conversation; only its own queue stays held.
        unsafeRelease: "unsafe-context",
        unsafeTarget: "found:null",
        failedRelease: "passed",
      },
      read: [
        "release",
        "checkRelease",
        "crossStore",
        "crossStoreCheck",
        "recordedTarget",
        "crossStoreTarget",
        "callerStoreTarget",
        "unsafeRelease",
        "unsafeTarget",
        "failedRelease",
      ],
    });
  },
);

it.skipIf(!hostSupported)(
  "binds one exact storage before any callback and opens no other store's file",
  async () => {
    using files = fixtureFiles();
    expect(await storageScope(files)).toEqual({
      exact: "admits",
      invalid: Array.from({ length: 11 }, () => "invalid-control"),
      embeddedNul: "wrong-store",
      padded: "wrong-store",
      readOnce: ["admits", 1, 2],
      mutatedAfterOpen: "admits",
      otherStorage: "wrong-store",
      otherStorageFile: false,
      sameStorage: "opened",
    });
    // No symbol selects another route: an unregistered owner places nowhere, and one control opens one storage.
    using other = fixtureFiles();
    expect(await symbolScope(other)).toEqual({
      bySymbol: Array.from({ length: 3 }, () => "invalid-control"),
      symbolStore: "invalid-control",
      left: "opened",
      right: "wrong-store",
      otherFiles: [],
      unready: "unready",
      reserved: "unready",
      placedBefore: 0,
      registered: "ready",
      after: "admitted",
      placed: 1,
    });
  },
);

it.skipIf(!hostSupported)(
  "refuses a real Harness commit that places work until its owner recorded that exact store",
  async () => {
    using files = fixtureFiles();
    const refused = (reason: string) => ({
      submitted: { error: "PlacementRefusal" },
      refused: {
        reason,
        writes: ["submission:input:placed", "task:pi.generation:pending"],
        calls: [],
      },
    });
    expect(await readinessAtCommit(files)).toEqual({
      unready: refused("unready"),
      otherStore: "ready",
      wrongStore: refused("wrong-store"),
      successor: refused("unready"),
      registered: "ready",
      placed: {
        state: {
          A: { id: 8, status: "done", entry: "A" },
          scheduling: "running",
          live: 0,
          calls: ["A"],
        },
      },
    });
  },
);

it.skipIf(!hostSupported)(
  "opens a fenced Harness only writable and keeping a failed run's queue, at open and at every later read",
  async () => {
    using files = fixtureFiles();
    const refused = ["invalid-control", "opened"];
    const kept = { began: true, bStarts: 0, B: "queued" };
    expect(await harnessPolicy(files)).toEqual({
      refused: {
        continue: refused,
        withdraw: refused,
        other: refused,
        nullPolicy: refused,
        continueFunction: refused,
        withdrawFunction: refused,
        nullSettings: refused,
        arraySettings: refused,
        textSettings: refused,
        readOnly: refused,
        readOnlyText: refused,
        nullOptions: refused,
        arrayOptions: refused,
        throwingSettings: ["settings unavailable", "opened"],
      },
      accepted: Array.from({ length: 7 }, () => "opened"),
      runtime: {
        keep: { ...kept, probe: [undefined, undefined] },
        mutatedContinue: { ...kept, probe: [undefined, undefined] },
        mutatedWithdraw: { ...kept, probe: [undefined, undefined] },
        // Read once per resolution from open on; every read after the flip refuses.
        getterContinue: {
          ...kept,
          probe: [
            [true, 2],
            [true, expect.any(Number)],
          ],
        },
        getterWithdraw: {
          ...kept,
          probe: [
            [true, 2],
            [true, expect.any(Number)],
          ],
        },
        dynamicContinue: { ...kept, probe: [undefined, undefined] },
        dynamicWithdraw: { ...kept, probe: [undefined, undefined] },
        optionsOnce: {
          ...kept,
          probe: [
            [1, 1],
            [1, 1],
          ],
        },
      },
      live: { object: true, function: true },
      reentrant: {
        settingsFn: ["opened", "Factory storage already claimed"],
        optionsGetter: ["opened", "Factory storage already claimed"],
        settingsGetter: ["opened", "Factory storage already claimed"],
        outerInvalid: ["invalid-control", "Factory storage already claimed", "opened"],
        outerCancelled: ["cancelled open", "Factory storage already claimed"],
      },
    });
  },
);

it.skipIf(!hostSupported)(
  "returns a closed storage facade whose only commit is the fenced one, while every read still works",
  async () => {
    using files = fixtureFiles();
    const replayed = (placement: string, submissions: number) => ({
      placement,
      submissions,
      afterDelete: [true, "undefined"],
    });
    expect(await storageFacade(files)).toEqual({
      facade: {
        db: "undefined",
        nextId: "undefined",
        native: false,
        plain: true,
        keys: [
          "close",
          "commit",
          "conversation",
          "document",
          "entry",
          "findDocument",
          "findLatestHeadMarker",
          "mintId",
          "scanConversations",
          "scanDocuments",
          "scanEntries",
          "scanSubmissions",
          "scanTasks",
          "submission",
          "submissionByRequest",
          "task",
        ],
        paired: true,
        entries: [true, true],
      },
      fenced: replayed("held", 0),
      prototype: replayed("rejected", 0),
      plainSubmissions: 1,
    });
  },
);

it.skipIf(!hostSupported)(
  "opens a fenced Harness without conversationCreated and with env reading only frozen document snapshots",
  async () => {
    using files = fixtureFiles();
    const refused = ["invalid-control", "opened"];
    const opened = ["opened", "Factory storage already claimed"];
    const result = await harnessHooks(files);
    expect(result).toEqual({
      refused: {
        conversationCreated: refused,
        inheritedConversationCreated: refused,
        textEnv: refused,
        objectEnv: refused,
        nullEnv: refused,
      },
      accepted: opened,
      onceEnv: [...opened, 1],
      envCalled: true,
      env: [
        {
          frozen: true,
          keys: ["snapshot", "snapshotAsOf"],
          exposed: [],
          snapshot: result.dir,
          snapshotAsOf: result.dir,
        },
      ],
      dir: expect.any(String),
    });
  },
);
