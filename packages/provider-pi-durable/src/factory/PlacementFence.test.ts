import { expect, it } from "@effect/vitest";

import { hostSupported } from "../paths.ts";
import {
  compactionAfterStop,
  controlMatrix,
  fixtureFiles,
  lockWindow,
  promotionBeforeStop,
  stopBeforePromotion,
  storageBinding,
} from "./placementScenarios.fixture.ts";

const queued = (id: number, content: string) => ({ id, status: "queued", queued: content });
const aborted = (id: number, content: string) => ({
  id,
  status: "unanswered",
  reason: "aborted",
  entry: content,
});

it.skipIf(!hostSupported)(
  "admits only an established, open instance and never writes T3's file",
  async () => {
    using files = fixtureFiles();
    expect(await controlMatrix(files)).toEqual({
      open: "admitted",
      leaseLost: "lease-lost",
      leaseThrows: "lease-lost",
      notEstablished: "not-established",
      boundAhead: "regressed",
      invalidGeneration: ["invalid-control", "invalid-control", "invalid-control"],
      aliasedInstance: "invalid-control",
      checkLost: "lease-lost",
      checkThrows: "lease-lost",
      corruptGeneration: ["invalid-control", "invalid-control", "invalid-control"],
      partialSchema: "invalid-control",
      watcherAfterSchemaLoss: "invalid-control",
      watcherAfterReplace: "control-unavailable",
      unchangedByChecks: true,
      watcherBeforeStop: "admits",
      watcherAfterStop: "held",
      staleBinding: "held",
      currentBinding: "held",
      unknownStatus: "invalid-control",
      missingStop: "invalid-control",
      watcherAfterRestore: "regressed",
      restoredForWriterBoundAtStop: "regressed",
      watcherAfterDelete: "control-unavailable",
      absent: "ENOENT",
      absentStillAbsent: true,
      foreign: "invalid-control",
      foreignUnchanged: true,
      admitted: ["open"],
    });
  },
);

it.skipIf(!hostSupported)(
  "binds the hold to the commit's own transaction and types each failure",
  async () => {
    using files = fixtureFiles();
    const reads = ["fulfilled", "fulfilled"];
    const refused = {
      reads,
      stored: 0,
      refused: "held",
      received: [],
      leaseChecks: 1,
      submissions: 0,
    };
    expect(await storageBinding(files)).toEqual({
      held: refused,
      idleWrite: refused,
      queuedOnly: refused,
      continuation: refused,
      mixed: refused,
      prefixThenNativeRefusal: {
        reads,
        stored: 1,
        refused: "native",
        received: [0],
        leaseChecks: 1,
        submissions: 1,
      },
      stagingFailure: {
        reads,
        stored: null,
        refused: "rejected: Error: synthetic I/O",
        received: [],
        leaseChecks: 0,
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
