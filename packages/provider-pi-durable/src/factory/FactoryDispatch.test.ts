import { expect, it } from "@effect/vitest";

import { hostSupported } from "../paths.ts";
import {
  authorityMatrix,
  crashCuts,
  eligibilityAtDispatch,
  entryPoints,
  harnessDispatch,
  nativeSlots,
  reservedEntryPoints,
  stopCuts,
  toolSurface,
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
      invalidKind: "invalid-grant",
      otherTarget: "wrong-target",
      otherWorker: "wrong-owner",
      staleEpoch: "stale-epoch",
      otherStore: "wrong-store",
      otherInstance: [false, "wrong-instance"],
      laterGeneration: "generation-changed",
      unboundedExpiry: "invalid-grant",
      fractionalGeneration: "invalid-grant",
      emptyAttempt: "invalid-attempt",
      brokenClock: "invalid-clock",
      revokedLate: "grant-revoked",
      leaseLost: "lease-lost",
      grantedLater: "started",
      handoffThrows: "error: transport refused",
      throwsRepeated: "consumed",
      reentrantHandoff: "started",
      reentrantGrant: "started",
      // The commit's own failure stays first when the transaction it ended can no longer be rolled back.
      commitFails: "error: disk full + error: cannot rollback - no transaction is active",
      invalidOwner: Array(6).fill("invalid-owner"),
      invalidWorker: Array(4).fill("no-worker"),
      shiftingOwner: [
        ["stale-epoch", 0],
        ["stale-epoch", 1],
      ],
      afterResume: [1, "resolved", "released", "generation-changed"],
      rebound: ["started", ["rebound"]],
      // An owner and grant of the other epoch is refused before any grant read; a takeover after binding, under the lock.
      takeover: Object.fromEntries(
        ["stream", "complete", "tool"].flatMap((entry) => [
          [`${entry}-oldHandle`, ["owner-changed", 1, 1, 0, 0]],
          [`${entry}-oldAuthorization`, ["stale-epoch", 0, 0, 0, 0]],
          [`${entry}-nextAuthorization`, ["stale-epoch", 0, 0, 0, 0]],
          [`${entry}-current`, ["started", 2, 1, 1, 1, "busy"]],
        ]),
      ),
      inner: { "inner-handoff": "reentrant", "inner-grant": "reentrant" },
      starts: ["open", "missing", "throws", "reentrant-handoff", "reentrant-grant", "rebound"].map(
        (attempt) => ({ attempt, lock: "busy" }),
      ),
      // Only attempts whose grant passed before staging were staged; the late revocation was caught under the lock.
      staged: [
        "open",
        "revoked-late",
        "lease-lost",
        "missing",
        "throws",
        "reentrant-handoff",
        "reentrant-grant",
        "commit-fails",
        "after-resume",
      ],
      consumed: ["open", "missing", "throws", "reentrant-handoff", "reentrant-grant"],
      // A missing row alone is no evidence: none of these synthetic attempts has a native slot to observe.
      outcomes: Array(5).fill("uncertain"),
      lockAfter: "free",
      t3WritesByGate: 0,
    });
  },
);

it.skipIf(!hostSupported)(
  "refuses at every entry point before staging unless the live native slot, its assignment and its grant all match",
  async () => {
    using files = fixtureFiles();
    const refused = (reason: string) => [reason, 0, 0, 0];
    const started = ["started", 1, 1, 1, "busy"];
    const once = (reason: string) => [reason, 1, 1, 1, "busy"];
    expect(await entryPoints(files)).toEqual({
      results: {
        streamAsTool: refused("wrong-kind"),
        completeAsTool: refused("wrong-kind"),
        toolAsModel: refused("parked: wrong-kind"),
        streamLater: refused("generation-changed"),
        completeLater: refused("generation-changed"),
        toolLater: refused("parked: generation-changed"),
        stream: started,
        complete: started,
        tool: started,
        // The phase: this facade's own live, unused root span of the matching entry, its conversation bound.
        absent: refused("absent"),
        foreign: refused("foreign"),
        unbound: refused("unbound"),
        unhooked: refused("no-conversation"),
        reused: once("reused"),
        ended: refused("ended"),
        summaryAsStream: refused("wrong-phase"),
        streamAsSummary: refused("wrong-phase"),
        abortedSummary: refused("mismatch"),
        // The assignment: T3's attempt for exactly this store, storage, entry, conversation, task and attempt.
        unassigned: refused("unassigned"),
        malformed: refused("invalid-attempt"),
        rewriteSlot: refused("wrong-slot"),
        replaced: [false, false, false],
        otherTask: refused("wrong-slot"),
        otherAttempt: refused("wrong-slot"),
        otherConversation: refused("wrong-slot"),
        otherEntry: refused("wrong-slot"),
        otherStore: refused("wrong-slot"),
        otherStorage: refused("wrong-slot"),
        otherReceipt: refused("wrong-attempt"),
        noGrant: refused("no-grant"),
        sharedAttempt: once("wrong-target"),
        shifting: refused("wrong-target"),
        // A Stop committed while the summary read its task: staged, rolled back under the lock, never started.
        lateStop: ["held", 1, 0, 0],
        streamTakeover: ["owner-changed", 1, 0, 0],
        completeTakeover: ["owner-changed", 1, 0, 0],
        toolTakeover: ["parked: owner-changed", 1, 0, 0],
      },
      beforeHandoff: { refused: "error", refusals: 1 },
      afterHandoff: {
        refused: "error",
        refusals: 1,
        attemptId: "tool-throws",
        outcome: "uncertain",
      },
      repeated: {
        refused: "consumed",
        refusals: 1,
        attemptId: "tool-throws",
        outcome: "uncertain",
      },
      outcome: "uncertain",
      lockAfter: "free",
      t3WritesByGate: 0,
    });
  },
);

it.skipIf(!hostSupported)(
  "starts a model only on T3's reservation, proven again with its seal on the placement lock's own connection",
  async () => {
    using files = fixtureFiles();
    const started = ["started", "proven", 1, 1, 1, "busy", "busy", true, "consumed", 0];
    // Staged, then T3 changed it before the lock: rolled back with no consumption or start.
    const late = (reason: string, current: string) => [reason, current, 1, 0, 0];
    // Refused before staging.
    const early = (reason: string) => [reason, "proven", 0, 0, 0];
    const rows = {
      valid: started,
      revoked: late("unreserved: attempt-closed", "attempt-closed"),
      policy: late("unreserved: policy-changed", "policy-changed"),
      held: late("held", "held"),
      resumed: late("generation-changed", "stale-generation"),
      owner: late("owner-changed", "stale-epoch"),
      refused: late("unreserved: delivery-refused", "delivery-refused"),
      ack: started,
      "wrong-store": late("unreserved: delivery-mismatch", "delivery-mismatch"),
      "wrong-conversation": late("unreserved: delivery-mismatch", "delivery-mismatch"),
      expired: late("unreserved: expired", "expired"),
      "clock-behind": late("unreserved: clock-behind", "clock-behind"),
      // T3's proof still holds, but no longer for the assignment the consumption was staged with.
      seal: late("wrong-seal", "proven"),
      "unknown-attempt": early("unreserved: unknown-attempt"),
      "wrong-target": early("wrong-target"),
      "no-worker": early("no-worker"),
      "other-worker": early("wrong-owner"),
      "lost-worker": late("no-worker", "proven"),
      "changed-worker": late("wrong-owner", "proven"),
      "wrong-entry": early("wrong-target"),
      "shifting-kind": early("wrong-kind"),
      // A model attempt T3 never reserved is not started on a synthetic grant.
      "synthetic-only": early("unreserved: unknown-attempt"),
      // A tool cannot consume a model reservation.
      tool: early("wrong-attempt"),
      // The gate's attempt, control and owner must be the reservation's own.
      "other-receipt": early("wrong-attempt"),
      "other-instance": early("wrong-instance"),
      "other-epoch": early("stale-epoch"),
      // A successor holding the first owner's claim, whose advisory proof passes before the locked verdict.
      "inherited-unready": late("unready", "proven"),
      inherited: started,
      "registered-elsewhere": late("wrong-store", "proven"),
      // The locked proof names another storage than the control's, though that control is ready.
      "slot-elsewhere": late("wrong-store", "proven"),
      "control-elsewhere": late("wrong-store", "proven"),
      "control-and-slot-elsewhere": late("wrong-store", "proven"),
    };
    expect(await reservedEntryPoints(files)).toEqual({
      results: Object.fromEntries(
        ["stream", "complete"].flatMap((op) =>
          Object.entries(rows).map(([mode, row]) => [`${op}-${mode}`, row]),
        ),
      ),
      // Only the two tool calls read a caller's grant.
      grantReads: 2,
      gateWrites: 0,
      // Staged with T3's exact seal while T3's control was free.
      stagedSeals: Array(42).fill(true),
      whileStaged: Array(42).fill("free"),
      // T3 replays the inherited claim only to a successor that recorded its comparison.
      inheritedReplays: Object.fromEntries(
        ["stream", "complete"].flatMap((op) => [
          [`${op}-inherited-unready`, "unready"],
          ...[
            "inherited",
            "registered-elsewhere",
            "slot-elsewhere",
            "control-elsewhere",
            "control-and-slot-elsewhere",
          ].map((mode) => [`${op}-${mode}`, "replayed"]),
        ]),
      ),
    });
  },
);

it.skipIf(!hostSupported)(
  "asks Accounts before staging and again under T3's lock, and starts only on an eligible verdict naming T3's proof",
  () => {
    using files = fixtureFiles();
    // Refused before staging: nothing staged, consumed or started.
    const early = (reason: string) => [`ineligible: ${reason}`, ["free"], 0, 0, 0];
    // Staged, refused under T3's lock and rolled back: nothing consumed or started.
    const late = (reason: string) => [`ineligible: ${reason}`, ["free", "busy"], 1, 0, 0];
    expect(eligibilityAtDispatch(files)).toEqual({
      invalid: "ineligible: invalid-eligibility",
      results: {
        eligible: ["started", ["free", "busy"], 1, 1, 1],
        "early-revoked": early("grant-revoked"),
        "early-quota": early("quota-exhausted"),
        "early-throws": early("evidence-unavailable"),
        "late-revoked": late("grant-revoked"),
        "late-sign-in": late("sign-in-required"),
        "late-quota": late("quota-exhausted"),
        "late-expired": late("eligibility-mismatch"),
        "late-malformed": late("invalid-evidence"),
        "late-unknown-kind": late("invalid-evidence"),
        "late-attempt": late("eligibility-mismatch"),
        "late-payer": late("eligibility-mismatch"),
        "late-grant": late("eligibility-mismatch"),
        "late-route": late("eligibility-mismatch"),
        "late-generation": late("eligibility-mismatch"),
        "late-epoch": late("eligibility-mismatch"),
        "late-store": late("eligibility-mismatch"),
      },
      // Each verdict is asked at the very instant its reservation proof was read, the second under T3's lock.
      instants: { clock: [1_001, 1_002], asked: [1_001, 1_002], frozen: true, own: true },
      lockAfter: "free",
    });
  },
);

it.skipIf(!hostSupported)(
  "orders an independent F1 Stop at every cut around the provider's own start",
  async () => {
    using files = fixtureFiles();
    const held = (at: Record<string, unknown>) => ({
      first: "held",
      next: "held",
      at,
      starts: [],
      consumed: [],
      outcome: "uncertain",
      providerCalls: 0,
    });
    const started = (cut: string, at: Record<string, unknown>) => ({
      first: "started",
      next: "held",
      at: { ...at, stop: 1, providerCallsAtStop: 1 },
      starts: [{ attempt: `${cut}-1`, generation: 0, providerCalls: 1, lock: "busy" }],
      consumed: [`${cut}-1`],
      outcome: "uncertain",
      providerCalls: 1,
    });
    expect(await stopCuts(files)).toEqual({
      "pre-reservation": held({ stop: 1 }),
      staged: held({ dispatchStore: "busy", stop: 1 }),
      inside: started("inside", { control: "busy", providerCalls: 0 }),
      "dispatch-first": started("dispatch-first", {}),
      t3WritesByGate: 0,
    });
  },
);

it.skipIf(!hostSupported)(
  "keeps a consumed attempt uncertain after a crash and never starts it twice",
  () => {
    using files = fixtureFiles();
    const crashed = { exit: 41, lock: "free" };
    expect(crashCuts(files)).toEqual({
      staged: {
        ...crashed,
        childStarted: false,
        before: "uncertain",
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
  "gates the pinned Harness's model, summary, tool and retry dispatches and parks a refused tool call",
  async () => {
    using files = fixtureFiles();
    const parked = (attemptId: string, refused: string) => [{ refused, attemptId, refusals: 1 }];
    expect(await harnessDispatch(files)).toEqual({
      log: [
        ["A-model-1", "started"],
        ["A-tool-1", "started"],
        ["A-model-2", "started"],
        ["S-summary-1", "started"],
        ["B-model-1", "started"],
        ["B-model-2", "no-grant"],
        ["D-model-1", "started"],
        ["D-tool-1", "no-grant"],
        ["E-model-1", "started"],
        ["C-model-1", "started"],
        ["C-tool-1", "held"],
      ],
      // Every model and summary start was the offline provider's own call, made while T3's lock was held.
      inLock: Array.from({ length: 7 }, () => ({ providerCalls: 1, lock: "busy" })),
      // D's model request after the refused tool already had its grant; the parked call never let the run reach it.
      refused: {
        settled: "parked",
        providerCalls: 5,
        parkedTools: parked("D-tool-1", "no-grant"),
        status: "placed",
      },
      unrelated: "done",
      aborted: { status: "unanswered:aborted", providerCalls: 6 },
      held: {
        settled: "parked",
        parkedTools: parked("C-tool-1", "held"),
        status: "placed",
      },
      ungated: Array(21).fill("ungated"),
      raw: [],
      reads: true,
      tool: { keys: ["description", "execute", "name", "parameters", "replay"], replay: "unsafe" },
      toolApiModels: ["absent", "absent"],
      toolStarts: 1,
      providerCalls: 7,
      consumed: [
        "A-model-1",
        "A-tool-1",
        "A-model-2",
        "S-summary-1",
        "B-model-1",
        "D-model-1",
        "E-model-1",
        "C-model-1",
      ],
      lockWhilePending: "free",
      stop: 1,
      // A refused model or summary dispatch faults its run: no transparent retry, nothing repeated.
      submissions: { A: "done", B: "unanswered:faulted" },
      restarted: {
        tasks: [
          ["pi.generation", "waiting"],
          ["pi.tool", "sleeping"],
        ],
        parkedTools: parked("C-tool-1", "held"),
        providerCalls: 7,
      },
      t3WritesByGate: 0,
    });
  },
);

it.skipIf(!hostSupported)(
  "gives each real native slot one start, across overlap, stores, overflow and a crashed process",
  async () => {
    using files = fixtureFiles();
    const inLock = { providerCalls: 1, lock: "busy" };
    // A child exits in its second call; a new owner classifies the target and a reserved later attempt, then wakes.
    const restarted = (
      task: unknown[],
      [seed, target]: [string, string],
      [same, wake]: [Array<[string, string]>, Array<[string, string]>],
    ) => {
      // T3 itself adopted epoch-2 after the same-owner restart; the grants stay epoch-1's.
      const row = (childStarts: number, consumed: string[], change: object = {}) => ({
        exit: 41,
        childStarts,
        owner: ["epoch-2", 2],
        task,
        consumed,
        before: "uncertain",
        ahead: "unused",
        unchanged: true,
        log: wake,
        starts: 0,
        ...change,
      });
      return {
        mismatches: {
          own: "unused",
          ...Object.fromEntries(
            [
              "consumed",
              "otherAttempt",
              "toolKind",
              "otherStore",
              "otherStorage",
              "otherTask",
              "otherConversation",
              "otherEntry",
              "aborted",
              "running",
              "terminal",
              "otherPhase",
              "current",
              "later",
              "malformedAttempt",
              "malformedTarget",
              "unknownKind",
              "emptyStorage",
              "emptyAttempt",
              "emptyReceipt",
              "arrayAttempt",
              "arrayTask",
              "arrayState",
              "arrayCheckpoint",
              "missing",
              "malformed",
              "none",
            ].map((name) => [name, "uncertain"]),
          ),
        },
        sameOwner: row(2, [seed, target], { owner: ["epoch-1", 1], log: same }),
        intact: row(2, [seed, target]),
        // Only consumption rolled back after one start: the paused task still holds the target.
        empty: row(2, []),
        seed: row(2, [seed]),
        // Committed before transport, or exited at the commit inside T3's lock: never started, still uncertain.
        committed: row(1, [seed, target]),
        gate: row(1, [seed]),
        // Only native rolled back: consumption still wins, and no task is left to observe or wake.
        native: row(2, [seed, target], { task: null, ahead: "uncertain", log: [] }),
      };
    };
    expect(await nativeSlots(files)).toEqual({
      // Conversation 11's generation and conversation 1's summary were both in flight.
      concurrent: {
        inFlight: 3,
        log: [
          ["A-seed", "started"],
          ["A-hold", "started"],
          ["A-summary", "started"],
        ],
        seen: [
          ["streamSimple", 1, 9, 1],
          ["streamSimple", 11, 19, 1],
          ["completeSimple", 1, 20, 1],
        ],
        inLock: [inLock, inLock, inLock],
      },
      // Store B reaches the same native task as A's seed; an attempt assigned to A's slot never reaches B's gate.
      otherStore: {
        seen: [["streamSimple", 1, 9, 1]],
        refusals: ["wrong-slot"],
        staged: 0,
        starts: 0,
      },
      // The resend after compaction is the same native slot, already consumed.
      overflow: {
        log: [
          ["O-warm", "started"],
          ["O-overflow", "started"],
          ["O-summary", "started"],
          ["O-overflow", "consumed"],
        ],
        starts: 3,
      },
      // A resumed summary keeps its slot; a restarted generation moves to attempt 2, which has no grant.
      summary: restarted(
        ["pi.compaction", "pending", "summarize", 1, 1],
        ["S-seed", "S-summary"],
        [[["S-summary", "consumed"]], [["S-summary", "stale-epoch"]]],
      ),
      generation: restarted(
        ["pi.generation", "pending", "request", 1, 1],
        ["G-seed", "G-crash"],
        [[["G-retry", "no-grant"]], [["G-retry", "no-grant"]]],
      ),
      t3WritesByGate: 0,
    });
  },
);

it.skipIf(!hostSupported)(
  "hands a gated tool's transport only its call's own api and refuses a result that parks or steers the run",
  async () => {
    using files = fixtureFiles();
    const rejected = (message: string) => ({
      settled: "idle",
      parked: [],
      transports: 1,
      observed: [{ isError: true, text: expect.stringContaining(message) }],
      status: "done",
    });
    const control = rejected("Factory tool transport cannot park or issue tool control");
    const record = rejected("Factory tool transport must return a result record");
    expect(await toolSurface(files)).toEqual({
      surface: {
        frozen: true,
        keys: [
          "callId",
          "checkpoint",
          "conversationId",
          "details",
          "diagnostic",
          "env",
          "now",
          "output",
          "outputWindow",
          "retainedOutput",
          "taskId",
          "wake",
        ],
        hidden: [],
        now: "number",
        retained: "streamed",
      },
      cases: {
        surface: {
          settled: "idle",
          parked: [],
          transports: 1,
          observed: [{ isError: false, text: expect.stringContaining("streamed") }],
          status: "done",
        },
        handoff: control,
        addTools: control,
        terminate: control,
        getterControl: control,
        // Read once: the copy Pi Durable sees carries no control.
        flippingControl: {
          settled: "idle",
          parked: [],
          transports: 1,
          observed: [{ isError: false, text: "" }],
          status: "done",
        },
        sleep: control,
        wait: control,
        nullResult: record,
        arrayResult: record,
        // A refused dispatch parks before the transport runs, as before.
        refused: {
          settled: "parked",
          parked: [{ refused: "no-grant", attemptId: "refused-1", refusals: 1 }],
          transports: 0,
          observed: [],
          status: "placed",
        },
        subclassPromiseHandoff: control,
        subclassPromiseClean: {
          settled: "idle",
          parked: [],
          transports: 1,
          observed: [{ isError: false, text: "clean" }],
          status: "done",
        },
        shadowedThenHandoff: {
          settled: "idle",
          parked: [],
          transports: 1,
          observed: [{ isError: false, text: "clean" }],
          status: "done",
        },
        customThenableHandoff: control,
        customThenableSleep: control,
        customThenableTerminate: control,
        nestedThenableHandoff: control,
        throwingThenable: rejected("then-boom"),
        syncNonThenableOk: {
          settled: "idle",
          parked: [],
          transports: 1,
          observed: [{ isError: false, text: "sync" }],
          status: "done",
        },
        syncNonThenableControl: control,
        syncNonThenableNull: record,
      },
    });
  },
);
