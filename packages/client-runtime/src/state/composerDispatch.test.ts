import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts";

import {
  classifyComposerDeliveryCommand,
  compactionBlocksSteering,
  composerRunsDraftLocally,
  isActiveTurnComposerAction,
  resolveComposerDeliveryOverride,
  resolveComposerDeliveryState,
  selectComposerDispatchMode,
  type ComposerDeliveryTurnCapabilities,
} from "./composerDispatch.ts";

const FULL_NATIVE: ComposerDeliveryTurnCapabilities = {
  supportsActiveSteering: true,
  supportsInterrupt: true,
  supportsSteeringByInterruptRestart: true,
  supportsQueuedMessages: true,
};

const STEER_AND_STOP_QUEUE: ComposerDeliveryTurnCapabilities = {
  supportsActiveSteering: true,
  supportsInterrupt: true,
  supportsSteeringByInterruptRestart: false,
  supportsQueuedMessages: true,
};

const INTERRUPT_RESTART_ONLY: ComposerDeliveryTurnCapabilities = {
  supportsActiveSteering: false,
  supportsInterrupt: true,
  supportsSteeringByInterruptRestart: true,
  supportsQueuedMessages: true,
};

const STOP_QUEUE_ONLY: ComposerDeliveryTurnCapabilities = {
  supportsActiveSteering: false,
  supportsInterrupt: true,
  supportsSteeringByInterruptRestart: false,
  supportsQueuedMessages: true,
};

const QUEUE_ONLY: ComposerDeliveryTurnCapabilities = {
  supportsActiveSteering: false,
  supportsInterrupt: false,
  supportsSteeringByInterruptRestart: false,
  supportsQueuedMessages: true,
};

describe("composer delivery options and dispatch resolution", () => {
  it.each([
    {
      label: "native steer + interrupt-restart (Codex, Cursor, OpenCode, Kiro, Antigravity >= 1.5)",
      input: { turnCapabilities: FULL_NATIVE, activeRunStatus: "running" },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: true },
        { mode: "restart", available: true },
      ],
    },
    {
      label: "native steer + stop-and-queue restart (Claude, oMLX, Grok, Pi, OMP, Muse)",
      input: { turnCapabilities: STEER_AND_STOP_QUEUE, activeRunStatus: "running" },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: true },
        { mode: "restart", available: true },
      ],
    },
    {
      label: "no native steer, interrupt-restart (fx, ACP Registry default, Antigravity < 1.5)",
      input: { turnCapabilities: INTERRUPT_RESTART_ONLY, activeRunStatus: "running" },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: false },
        { mode: "restart", available: true },
      ],
    },
    {
      label: "no native steer, stop-and-queue restart (ACP Registry Copilot)",
      input: { turnCapabilities: STOP_QUEUE_ONLY, activeRunStatus: "running" },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: false },
        { mode: "restart", available: true },
      ],
    },
    {
      label: "non-interruptible provider",
      input: { turnCapabilities: QUEUE_ONLY, activeRunStatus: "running" },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: false },
        { mode: "restart", available: false },
      ],
    },
    {
      label: "explicit /compact maintenance turn blocks both steer and restart",
      input: {
        turnCapabilities: FULL_NATIVE,
        activeRunStatus: "running",
        activeRunIsMaintenance: true,
      },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: false },
        { mode: "restart", available: false },
      ],
    },
    {
      label:
        "automatic compaction blocks steer when provider cannot steer during compaction, but allows restart",
      input: {
        turnCapabilities: STEER_AND_STOP_QUEUE,
        activeRunStatus: "running",
        canSteer: false,
      },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: false },
        { mode: "restart", available: true },
      ],
    },
    {
      label: "a starting run with no provider turn only offers Queue",
      input: { turnCapabilities: FULL_NATIVE, activeRunStatus: "starting" },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: false },
        { mode: "restart", available: false },
      ],
    },
    {
      label: "a waiting run with a finished provider turn only offers Queue",
      input: { turnCapabilities: STEER_AND_STOP_QUEUE, activeRunStatus: "waiting" },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: false },
        { mode: "restart", available: false },
      ],
    },
    {
      label: "canInterrupt false disables restart",
      input: { turnCapabilities: FULL_NATIVE, activeRunStatus: "running", canInterrupt: false },
      expected: [
        { mode: "queue", available: true },
        { mode: "steer", available: true },
        { mode: "restart", available: false },
      ],
    },
  ] as const)("derives availability for $label", ({ input, expected }) => {
    expect(
      resolveComposerDeliveryState({
        ...input,
        running: true,
        providerTurnRunning: input.activeRunStatus === "running",
      }).options,
    ).toEqual(expected);
  });

  const working = {
    running: true,
    activeRunStatus: "running",
    providerTurnRunning: true,
    turnCapabilities: FULL_NATIVE,
  } as const;
  const selection = { instanceId: ProviderInstanceId.make("cursor"), model: "model-a" };
  const plainDraft = { commandKind: "plain", hasAttachments: false } as const;

  it.each([
    [
      "text-only steering with an attachment",
      {
        turnCapabilities: { ...FULL_NATIVE, activeSteeringAcceptsAttachments: false },
        draft: { ...plainDraft, hasAttachments: true },
      },
    ],
    [
      "an immediate provider switch",
      {
        activeModelSelection: selection,
        draft: {
          ...plainDraft,
          modelSelection: {
            ...selection,
            instanceId: ProviderInstanceId.make("other"),
          },
        },
      },
    ],
    [
      "a different model selection",
      {
        activeModelSelection: selection,
        draft: {
          ...plainDraft,
          modelSelection: { ...selection, model: "model-b" },
        },
      },
    ],
    [
      "a non-maintenance slash command",
      { draft: { ...plainDraft, commandKind: classifyComposerDeliveryCommand("/context", false) } },
    ],
  ] as const)("keeps Steer from interrupting or queueing for %s", (_label, overrides) => {
    const state = resolveComposerDeliveryState({ ...working, ...overrides });
    expect(state.availableOptions).toEqual(["queue", "restart"]);
    expect(state.primaryAction).toBe("queue");
    expect(state.alternateAction).toBeNull();
  });

  it.each([
    { draft: { ...plainDraft, commandKind: classifyComposerDeliveryCommand("/compact", false) } },
    { draft: { ...plainDraft, commandKind: classifyComposerDeliveryCommand(" /LOGOUT ", false) } },
    { draft: { ...plainDraft, freshContext: true } },
    {
      activeInteractionMode: "default" as const,
      draft: { ...plainDraft, interactionMode: "plan" as const },
    },
    { stopPending: true },
    { providerTurnRunning: false },
    { turnCapabilities: undefined },
  ])("offers Queue alone when the available turn cannot take this draft (%j)", (overrides) => {
    const state = resolveComposerDeliveryState({
      ...working,
      threadOverride: "restart",
      ...overrides,
    });
    expect(state.availableOptions).toEqual(["queue"]);
    expect(state.primaryAction).toBe("queue");
    expect(state.alternateAction).toBeNull();
  });

  it("keeps every delivery mode available for command text with an attachment", () => {
    const state = resolveComposerDeliveryState({
      ...working,
      draft: {
        commandKind: classifyComposerDeliveryCommand("/compact", true),
        hasAttachments: true,
      },
    });
    expect(state.availableOptions).toEqual(["queue", "steer", "restart"]);
  });

  it.each([
    { pendingApproval: "redirect" as const, expected: "steer" },
    { pendingApproval: "held" as const, expected: "queue" },
    { pendingQuestion: true, expected: "auto" },
    { running: false, expected: "auto" },
  ])(
    "keeps delivery choices out of idle and request-owned composers (%j)",
    ({ expected, ...overrides }) => {
      const state = resolveComposerDeliveryState({
        ...working,
        threadOverride: "restart",
        ...overrides,
      });
      expect(state.availableOptions).toEqual([]);
      expect(state.primaryAction).toBe(expected);
      expect(state.alternateAction).toBeNull();
    },
  );

  it.each([
    {
      label: "idle thread always resolves to auto",
      input: { running: false, alternateModifier: false, activeTurnDefault: "restart" as const },
      expected: "auto",
    },
    {
      label: "default steer on steering provider",
      input: {
        running: true,
        alternateModifier: false,
        activeTurnDefault: "steer" as const,
        turnCapabilities: FULL_NATIVE,
      },
      expected: "steer",
    },
    {
      label: "default steer with modifier switches to queue",
      input: {
        running: true,
        alternateModifier: true,
        activeTurnDefault: "steer" as const,
        turnCapabilities: FULL_NATIVE,
      },
      expected: "queue",
    },
    {
      label: "default queue with modifier switches to steer when native steering is available",
      input: {
        running: true,
        alternateModifier: true,
        activeTurnDefault: "queue" as const,
        turnCapabilities: FULL_NATIVE,
      },
      expected: "steer",
    },
    {
      label: "default restart sends restart, modifier switches to queue",
      input: {
        running: true,
        alternateModifier: false,
        activeTurnDefault: "restart" as const,
        turnCapabilities: STEER_AND_STOP_QUEUE,
      },
      expected: "restart",
    },
    {
      label: "default restart with modifier switches to queue",
      input: {
        running: true,
        alternateModifier: true,
        activeTurnDefault: "restart" as const,
        turnCapabilities: STEER_AND_STOP_QUEUE,
      },
      expected: "queue",
    },
    {
      label:
        "default steer falls back to queue on non-steering provider (never silently interrupts)",
      input: {
        running: true,
        alternateModifier: false,
        activeTurnDefault: "steer" as const,
        turnCapabilities: INTERRUPT_RESTART_ONLY,
      },
      expected: "queue",
    },
    {
      label: "modifier on non-steering provider stays queue instead of unexpectedly interrupting",
      input: {
        running: true,
        alternateModifier: true,
        activeTurnDefault: "queue" as const,
        turnCapabilities: INTERRUPT_RESTART_ONLY,
      },
      expected: "queue",
    },
    {
      label: "per-thread override restart wins over default queue",
      input: {
        running: true,
        alternateModifier: false,
        activeTurnDefault: "queue" as const,
        threadOverride: "restart" as const,
        turnCapabilities: INTERRUPT_RESTART_ONLY,
      },
      expected: "restart",
    },
    {
      label: "per-thread override restart with modifier switches to queue",
      input: {
        running: true,
        alternateModifier: true,
        activeTurnDefault: "queue" as const,
        threadOverride: "restart" as const,
        turnCapabilities: INTERRUPT_RESTART_ONLY,
      },
      expected: "queue",
    },
    {
      label: "per-thread override steer falls back to queue when compaction blocks steering",
      input: {
        running: true,
        alternateModifier: false,
        activeTurnDefault: "restart" as const,
        threadOverride: "steer" as const,
        turnCapabilities: FULL_NATIVE,
        canSteer: false,
      },
      expected: "queue",
    },
    {
      label: "explicit /compact falls back to queue even when restart is selected",
      input: {
        running: true,
        alternateModifier: false,
        activeTurnDefault: "restart" as const,
        turnCapabilities: FULL_NATIVE,
        activeRunIsMaintenance: true,
      },
      expected: "queue",
    },
  ])("resolves dispatch mode: $label", ({ input, expected }) => {
    const state = resolveComposerDeliveryState({ ...working, ...input });
    expect(
      selectComposerDispatchMode(
        state,
        input.alternateModifier ? (state.alternateAction ?? undefined) : undefined,
      ),
    ).toBe(expected);
  });

  it("reports available options, primary/alternate actions, and override status", () => {
    const state = resolveComposerDeliveryState({
      ...working,
      activeTurnDefault: "queue",
      threadOverride: "restart",
      turnCapabilities: INTERRUPT_RESTART_ONLY,
      activeRunStatus: "running",
    });
    expect(state.availableOptions).toEqual(["queue", "restart"]);
    expect(state.primaryAction).toBe("restart");
    expect(state.alternateAction).toBe("queue");
    expect(state.hasOverride).toBe(true);
  });

  it("normalizes per-thread delivery overrides and validates actions", () => {
    expect(resolveComposerDeliveryOverride("restart", "steer")).toBe("restart");
    expect(resolveComposerDeliveryOverride("steer", "steer")).toBeNull();
    expect(resolveComposerDeliveryOverride(null, "steer")).toBeNull();
    expect(isActiveTurnComposerAction("queue")).toBe(true);
    expect(isActiveTurnComposerAction("steer")).toBe(true);
    expect(isActiveTurnComposerAction("restart")).toBe(true);
    expect(isActiveTurnComposerAction("reject")).toBe(false);
    expect(isActiveTurnComposerAction(undefined)).toBe(false);
  });
});

it("blocks steering for explicit compaction, and for automatic compaction unless the provider takes steers then", () => {
  const during = (
    text: string | undefined,
    attachments: ReadonlyArray<unknown> = [],
    steersDuringCompaction = true,
  ) =>
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: true,
      steersDuringCompaction,
      run: { userMessageId: "user" },
      messages: [
        ...(text === undefined ? [] : [{ id: "user", text, attachments }]),
        { id: "later", text: "/compact" },
      ],
    });

  for (const text of ["/compact", "  /COMPACT  ", "/compact keep the debugging notes"]) {
    expect(during(text)).toBe(true);
  }
  for (const text of ["Read the code", "/compactify", "please /compact", undefined]) {
    expect(during(text)).toBe(false);
  }
  expect(during("/compact", [{}])).toBe(false);
  expect(during("Read the code", [], false)).toBe(true);

  expect(
    compactionBlocksSteering({
      compactCommandIsActive: true,
      compactionRunning: false,
      steersDuringCompaction: true,
      run: undefined,
      messages: undefined,
    }),
  ).toBe(true);
  expect(
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: false,
      steersDuringCompaction: false,
      run: { userMessageId: "user" },
      messages: [{ id: "user", text: "/compact" }],
    }),
  ).toBe(false);
});

it("treats only the commands the composer runs itself as local", () => {
  const none = {
    holdsOnlyText: true,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
  };
  const all = {
    ...none,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
    captain: true,
  };
  for (const text of [
    "/btw why?",
    "/usage-limits",
    "/feedback slow",
    "/clear",
    "/captain ship it",
  ]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/side why?" })).toBe(true);
});
