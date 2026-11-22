import { describe, expect, it } from "vite-plus/test";

import { resolveComposerSendPresentation } from "./composerSendPresentation";

const idle = {
  editingQueuedMessage: false,
  running: false,
  canSteer: false,
  followUpBehavior: "queue",
  deliveryDeferred: false,
} as const;

describe("resolveComposerSendPresentation", () => {
  it("shows the outbox action when delivery is deferred", () => {
    const presentation = resolveComposerSendPresentation({ ...idle, deliveryDeferred: true });
    expect(presentation.label).toBe("Queue");
    expect(presentation.icon).toBe("tray.and.arrow.up");
    expect(resolveComposerSendPresentation(idle).icon).toBe("arrow.up");
  });

  it("never promises steering the provider cannot do", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: false,
      followUpBehavior: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.availableActions).toEqual(["queue"]);
    expect(presentation.offersFollowUpChoice).toBe(false);
  });

  it("offers Queue and Restart without Steer when steering is not native", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: true,
      canInterrupt: true,
      activeRunStatus: "running",
      turnCapabilities: {
        supportsActiveSteering: false,
        supportsInterrupt: true,
        supportsSteeringByInterruptRestart: true,
        supportsQueuedMessages: true,
      },
      followUpBehavior: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.availableActions).toEqual(["queue", "restart"]);
    expect(presentation.offersFollowUpChoice).toBe(true);
  });

  it("shows Restart icon and queue alternate when restart is selected", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: true,
      canInterrupt: true,
      activeRunStatus: "running",
      turnCapabilities: {
        supportsActiveSteering: true,
        supportsInterrupt: true,
        supportsSteeringByInterruptRestart: false,
        supportsQueuedMessages: true,
      },
      followUpBehavior: "restart",
    });

    expect(presentation.label).toBe("Restart");
    expect(presentation.icon).toBe("arrow.clockwise");
    expect(presentation.action).toBe("restart");
    expect(presentation.alternate).toBe("queue");
    expect(presentation.availableActions).toEqual(["queue", "steer", "restart"]);
    expect(presentation.offersFollowUpChoice).toBe(true);
  });
});
