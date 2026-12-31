import { expect, it } from "@effect/vitest";

import { hostSupported } from "../paths.ts";
import {
  authorityMatrix,
  crashCuts,
  harnessDispatch,
  stopCuts,
} from "./dispatchScenarios.fixture.ts";
import { fixtureFiles } from "./placementScenarios.fixture.ts";

it.skipIf(!hostSupported)(
  "hands each attempt off once under T3's lock and only with its own current grant",
  () => {
    using files = fixtureFiles();
    expect(authorityMatrix(files)).toEqual({
      open: "started",
      repeated: "consumed",
      missing: "no-grant",
      revoked: "grant-revoked",
      expired: "grant-expired",
      otherReceipt: "wrong-attempt",
      otherKind: "wrong-attempt",
      otherTarget: "wrong-target",
      otherWorker: "wrong-owner",
      staleEpoch: "stale-epoch",
      otherStore: "wrong-store",
      laterGeneration: "generation-changed",
      leaseLost: "lease-lost",
      grantedLater: "started",
      handoffThrows: "error: transport refused",
      throwsRepeated: "consumed",
      starts: [
        { attempt: "open", lock: "busy" },
        { attempt: "missing", lock: "busy" },
        { attempt: "throws", lock: "busy" },
      ],
      consumed: ["open", "missing", "throws"],
      outcomes: ["uncertain", "uncertain", "unused", "uncertain", "unused"],
      lockAfter: "free",
      t3WritesByGate: 0,
    });
  },
);

it.skipIf(!hostSupported)("orders an independent F1 Stop at every cut around the handoff", () => {
  using files = fixtureFiles();
  const held = (cut: string, at: Record<string, unknown>) => ({
    first: "held",
    next: "held",
    at,
    starts: [],
    consumed: [],
    outcome: "unused",
  });
  const started = (cut: string, at: Record<string, unknown>) => ({
    first: "started",
    next: "held",
    at: { ...at, stop: 1 },
    starts: [{ attempt: `${cut}-1`, generation: 0, lock: "busy" }],
    consumed: [`${cut}-1`],
    outcome: "uncertain",
  });
  expect(stopCuts(files)).toEqual({
    "pre-reservation": held("pre-reservation", { stop: 1 }),
    staged: held("staged", { dispatchStore: "busy", stop: 1 }),
    inside: started("inside", { control: "busy" }),
    "dispatch-first": started("dispatch-first", {}),
    t3WritesByGate: 0,
  });
});

it.skipIf(!hostSupported)(
  "keeps a consumed attempt uncertain after a crash and never starts it twice",
  () => {
    using files = fixtureFiles();
    const crashed = { exit: 41, lock: "free" };
    expect(crashCuts(files)).toEqual({
      staged: {
        ...crashed,
        childStarted: false,
        before: "unused",
        retry: "started",
        after: "uncertain",
      },
      consumed: {
        ...crashed,
        childStarted: false,
        before: "uncertain",
        retry: "consumed",
        after: "uncertain",
      },
      started: {
        ...crashed,
        childStarted: true,
        before: "uncertain",
        retry: "consumed",
        after: "uncertain",
      },
      starts: ["staged"],
      t3WritesByGate: 0,
    });
  },
);

it.skipIf(!hostSupported)(
  "gates the pinned Harness's model, summary, tool and retry dispatches",
  async () => {
    using files = fixtureFiles();
    expect(await harnessDispatch(files)).toEqual({
      log: [
        ["A-model-1", "started"],
        ["A-tool-1", "started"],
        ["A-model-2", "started"],
        ["S-summary-1", "started"],
        ["B-model-1", "started"],
        ["B-model-2", "no-grant"],
        ["C-model-1", "started"],
        ["C-tool-1", "held"],
        ["C-model-2", "held"],
      ],
      ungated: Array(6).fill("ungated"),
      reads: true,
      toolStarts: 1,
      providerCalls: 5,
      consumed: ["A-model-1", "A-tool-1", "A-model-2", "S-summary-1", "B-model-1", "C-model-1"],
      lockWhilePending: "free",
      stop: 1,
      // A refused dispatch faults its run: no transparent retry, nothing repeated.
      submissions: { A: "done", B: "unanswered:faulted", C: "unanswered:faulted" },
      t3WritesByGate: 0,
    });
  },
);
