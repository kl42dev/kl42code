import { describe, expect, it } from "vite-plus/test";
import {
  resolveComposerDeliveryState,
  selectComposerDispatchMode,
  type ComposerDeliveryStateInput,
} from "@t3tools/client-runtime/state/composer-dispatch";

import {
  resolveComposerSendPresentation,
  resolveComposerStopAccessibilityLabel,
  resolveComposerStopControlState,
  resolveMobileComposerActions,
} from "./composerSendPresentation";

function present(input: Partial<ComposerDeliveryStateInput>, deliveryDeferred = false) {
  return resolveComposerSendPresentation({
    editingQueuedMessage: false,
    delivery: resolveComposerDeliveryState({ running: false, ...input }),
    deliveryDeferred,
  });
}

describe("resolveComposerSendPresentation", () => {
  it("shows the outbox action when delivery is deferred", () => {
    const presentation = present({}, true);
    expect(presentation.label).toBe("Queue");
    expect(presentation.icon).toBe("tray.and.arrow.up");
    expect(present({}).icon).toBe("arrow.up");
  });

  it("never promises steering the provider cannot do", () => {
    const presentation = present({
      running: true,
      canSteer: false,
      activeTurnDefault: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.availableActions).toEqual(["queue"]);
    expect(presentation.offersFollowUpChoice).toBe(false);
  });

  it("offers Queue and Restart without Steer when steering is not native", () => {
    const presentation = present({
      running: true,
      canSteer: true,
      canInterrupt: true,
      activeRunStatus: "running",
      providerTurnRunning: true,
      turnCapabilities: {
        supportsActiveSteering: false,
        supportsInterrupt: true,
        supportsSteeringByInterruptRestart: true,
        supportsQueuedMessages: true,
      },
      activeTurnDefault: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.availableActions).toEqual(["queue", "restart"]);
    expect(presentation.offersFollowUpChoice).toBe(true);
  });

  it("shows Restart and applies a one-shot Queue without changing the next send", () => {
    const delivery = resolveComposerDeliveryState({
      running: true,
      canSteer: true,
      canInterrupt: true,
      activeRunStatus: "running",
      providerTurnRunning: true,
      turnCapabilities: {
        supportsActiveSteering: true,
        supportsInterrupt: true,
        supportsSteeringByInterruptRestart: false,
        supportsQueuedMessages: true,
      },
      activeTurnDefault: "restart",
    });

    const presentation = resolveComposerSendPresentation({
      editingQueuedMessage: false,
      delivery,
      deliveryDeferred: false,
    });
    expect(selectComposerDispatchMode(delivery, "queue")).toBe("queue");
    expect(selectComposerDispatchMode(delivery)).toBe("restart");
    expect(
      selectComposerDispatchMode(resolveComposerDeliveryState({ running: false }), "restart"),
    ).toBeNull();
    expect(presentation.label).toBe("Restart");
    expect(presentation.icon).toBe("arrow.clockwise");
    expect(presentation.action).toBe("restart");
    expect(presentation.alternate).toBe("queue");
    expect(presentation.availableActions).toEqual(["queue", "steer", "restart"]);
    expect(presentation.offersFollowUpChoice).toBe(true);
  });
});

describe("resolveMobileComposerActions", () => {
  it("keeps Resume visible and disabled with its localized reason while keeping Stop primary", () => {
    const reason = "The saved secret reference did not return a usable API key.";
    expect(
      resolveMobileComposerActions({
        hasContent: false,
        canStopThread: false,
        isEditingQueuedMessage: false,
        canOperateThread: true,
        resumingQueue: false,
        hasResumeHandler: false,
        resumeBlockedReason: reason,
      }),
    ).toEqual({
      showStopAction: false,
      showStopBesideSend: false,
      showResumeAction: true,
      resumeDisabled: true,
      resumeBlockedReason: reason,
    });

    expect(
      resolveMobileComposerActions({
        hasContent: false,
        canStopThread: true,
        isEditingQueuedMessage: false,
        canOperateThread: true,
        resumingQueue: false,
        hasResumeHandler: false,
        resumeBlockedReason: reason,
      }),
    ).toEqual({
      showStopAction: true,
      showStopBesideSend: false,
      showResumeAction: false,
      resumeDisabled: true,
      resumeBlockedReason: null,
    });
  });

  it("keeps a targeted Stop reachable beside a draft or queued edit while recovery is interruptible", () => {
    const withDraft = resolveMobileComposerActions({
      hasContent: true,
      canStopThread: true,
      isEditingQueuedMessage: false,
      canOperateThread: true,
      resumingQueue: false,
      hasResumeHandler: false,
      hasInterruptibleRecovery: true,
    });
    expect(withDraft).toMatchObject({
      showStopAction: false,
      showStopBesideSend: true,
    });

    const withQueuedEdit = resolveMobileComposerActions({
      hasContent: false,
      canStopThread: true,
      isEditingQueuedMessage: true,
      canOperateThread: true,
      resumingQueue: false,
      hasResumeHandler: false,
      hasInterruptibleRecovery: true,
    });
    expect(withQueuedEdit).toMatchObject({
      showStopAction: false,
      showStopBesideSend: true,
    });

    const emptyRecovery = resolveMobileComposerActions({
      hasContent: false,
      canStopThread: true,
      isEditingQueuedMessage: false,
      canOperateThread: true,
      resumingQueue: false,
      hasResumeHandler: false,
      hasInterruptibleRecovery: true,
    });
    expect(emptyRecovery).toMatchObject({
      showStopAction: true,
      showStopBesideSend: false,
    });

    const ordinaryDraft = resolveMobileComposerActions({
      hasContent: true,
      canStopThread: true,
      isEditingQueuedMessage: false,
      canOperateThread: true,
      resumingQueue: false,
      hasResumeHandler: false,
      hasInterruptibleRecovery: false,
    });
    expect(ordinaryDraft).toMatchObject({
      showStopAction: false,
      showStopBesideSend: false,
    });
  });

  it("keeps a model-owned Stop beside Send when drafting or editing a queued message, without altering gate-off draft behaviour", () => {
    const withDraft = resolveMobileComposerActions({
      hasContent: true,
      canStopThread: true,
      isEditingQueuedMessage: false,
      canOperateThread: true,
      resumingQueue: false,
      hasResumeHandler: false,
      guardedStopHandlesPress: true,
    });
    expect(withDraft).toMatchObject({
      showStopAction: false,
      showStopBesideSend: true,
    });

    const withQueuedEdit = resolveMobileComposerActions({
      hasContent: false,
      canStopThread: true,
      isEditingQueuedMessage: true,
      canOperateThread: true,
      resumingQueue: false,
      hasResumeHandler: false,
      guardedStopHandlesPress: true,
    });
    expect(withQueuedEdit).toMatchObject({
      showStopAction: false,
      showStopBesideSend: true,
    });

    const emptyGuarded = resolveMobileComposerActions({
      hasContent: false,
      canStopThread: true,
      isEditingQueuedMessage: false,
      canOperateThread: true,
      resumingQueue: false,
      hasResumeHandler: false,
      guardedStopHandlesPress: true,
    });
    expect(emptyGuarded).toMatchObject({
      showStopAction: true,
      showStopBesideSend: false,
    });

    const gateOffDraft = resolveMobileComposerActions({
      hasContent: true,
      canStopThread: true,
      isEditingQueuedMessage: false,
      canOperateThread: true,
      resumingQueue: false,
      hasResumeHandler: false,
      guardedStopHandlesPress: false,
    });
    expect(gateOffDraft).toMatchObject({
      showStopAction: false,
      showStopBesideSend: false,
    });
  });
});

describe("resolveComposerStopAccessibilityLabel", () => {
  it("announces Cancel worktree setup while awaiting bootstrap regardless of threadStop capability", () => {
    expect(
      resolveComposerStopAccessibilityLabel({
        cancellingWorktreeSetup: true,
        supportsThreadStop: true,
      }),
    ).toBe("Cancel worktree setup");
    expect(
      resolveComposerStopAccessibilityLabel({
        cancellingWorktreeSetup: true,
        supportsThreadStop: false,
      }),
    ).toBe("Cancel worktree setup");
  });

  it("keeps Stop thread on servers with threadStop and Stop agent on older servers", () => {
    expect(
      resolveComposerStopAccessibilityLabel({
        cancellingWorktreeSetup: false,
        supportsThreadStop: true,
      }),
    ).toBe("Stop thread");
    expect(
      resolveComposerStopAccessibilityLabel({
        cancellingWorktreeSetup: false,
        supportsThreadStop: false,
      }),
    ).toBe("Stop agent");
  });
});

describe("resolveComposerStopControlState", () => {
  it("disables model-owned composer Stop with a pending hint while pending and leaves legacy behavior untouched", () => {
    // Model-owned pending disables the control and exposes "Stopping..." to accessibility.
    expect(
      resolveComposerStopControlState({
        canOperateThread: true,
        guardedStopHandlesPress: true,
        stopPending: true,
      }),
    ).toEqual({
      disabled: true,
      accessibilityHint: "Stopping...",
    });

    // Model-owned idle/settled is enabled (even for Team Host trusted operator without legacy operate scope).
    expect(
      resolveComposerStopControlState({
        canOperateThread: false,
        guardedStopHandlesPress: true,
        stopPending: false,
      }),
    ).toEqual({
      disabled: false,
      accessibilityHint: undefined,
    });

    // Legacy (handlesPress false) stays byte-identical: only !canOperateThread disables it and no hint is added.
    expect(
      resolveComposerStopControlState({
        canOperateThread: true,
        guardedStopHandlesPress: false,
        stopPending: true,
      }),
    ).toEqual({
      disabled: false,
      accessibilityHint: undefined,
    });
    expect(
      resolveComposerStopControlState({
        canOperateThread: false,
        guardedStopHandlesPress: false,
        stopPending: false,
      }),
    ).toEqual({
      disabled: true,
      accessibilityHint: undefined,
    });
  });
});
