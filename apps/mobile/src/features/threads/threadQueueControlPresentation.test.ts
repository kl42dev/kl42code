import { ComposerContextId } from "@t3tools/contracts";
import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadQueueRowControls } from "./threadQueueControlPresentation";

describe("threadQueueControlPresentation", () => {
  it.each([
    { busy: false, isEditing: false, expected: true },
    { busy: true, isEditing: false, expected: false },
    { busy: false, isEditing: true, expected: false },
  ])(
    "gates sending a stopped thread's queued message with $busy busy and $isEditing editing",
    ({ busy, isEditing, expected }) => {
      const controls = resolveThreadQueueRowControls({
        busy,
        isEditing,
        canPromoteToSteer: false,
        canSendNow: true,
        text: "Queued message",
      });

      expect(controls.canSend).toBe(expected);
    },
  );

  it("shows an assistant quote as its quoted text", () => {
    const href = formatAssistantCitationHref({
      version: 1,
      environmentId: "environment:test" as never,
      threadId: "thread:test" as never,
      messageId: "message:assistant" as never,
      text: "Retry the sync after the lock clears.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
    });
    const controls = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      text: `[Assistant quote](${href}) Can we add a backoff here?`,
    });

    expect(controls.displayText).toBe(
      "Retry the sync after the lock clears. Can we add a backoff here?",
    );
  });

  it("shows context chips by their labels", () => {
    const environment = formatComposerContextReference({
      kind: "environment",
      contextId: ComposerContextId.make("environment_mac"),
      label: "MacBook",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: ComposerContextId.make("report"),
      label: "report.pdf",
    });
    const image = formatComposerContextReference({
      kind: "image",
      contextId: ComposerContextId.make("screenshot"),
      label: "screenshot.png",
    });

    expect(
      resolveThreadQueueRowControls({
        busy: false,
        canPromoteToSteer: true,
        canSendNow: false,
        text: `Check ${environment} for ${file} ${image} `,
      }).displayText,
    ).toBe("Check MacBook for report.pdf screenshot.png");
  });

  it("keeps the row already open in the composer from being reopened or steered", () => {
    const editing = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isEditing: true,
      text: "Being edited",
    });

    expect(editing.isEditing).toBe(true);
    expect(editing.canEdit).toBe(false);
    expect(editing.canSend).toBe(false);
    expect(editing.canDismiss).toBe(true);
  });

  it("lets the owner cancel a guest's queued message but not rewrite it", () => {
    const guest = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isGuestMessage: true,
      text: "Why?",
    });

    expect(guest.canEdit).toBe(false);
    expect(guest.canDismiss).toBe(true);
  });

  it.each([
    {
      name: "ordinary fresh-context follow-up while steering is available",
      canPromoteToSteer: true,
      canSendNow: false,
      freshContext: true,
      promoteSkipsCompaction: false,
      queueBlockedReason: null,
      showSendAction: true,
      canSend: false,
    },
    {
      name: "ordinary fresh-context follow-up while skipping compaction",
      canPromoteToSteer: true,
      canSendNow: false,
      freshContext: true,
      promoteSkipsCompaction: true,
      queueBlockedReason: null,
      showSendAction: true,
      canSend: true,
    },
    {
      name: "ordinary fresh-context follow-up while idle",
      canPromoteToSteer: false,
      canSendNow: true,
      freshContext: true,
      promoteSkipsCompaction: false,
      queueBlockedReason: null,
      showSendAction: true,
      canSend: true,
    },
    {
      name: "ordinary non-steerable active turn",
      canPromoteToSteer: false,
      canSendNow: false,
      freshContext: false,
      promoteSkipsCompaction: false,
      queueBlockedReason: null,
      showSendAction: false,
      canSend: false,
    },
    {
      name: "recovery-blocked queue dispatch",
      canPromoteToSteer: false,
      canSendNow: false,
      freshContext: false,
      promoteSkipsCompaction: false,
      queueBlockedReason: "The host has not finished stopping.",
      showSendAction: true,
      canSend: false,
    },
  ])(
    "preserves Send now visibility and enabled state for $name",
    ({
      canPromoteToSteer,
      canSendNow,
      freshContext,
      promoteSkipsCompaction,
      queueBlockedReason,
      showSendAction,
      canSend,
    }) => {
      const controls = resolveThreadQueueRowControls({
        busy: false,
        canPromoteToSteer,
        canSendNow,
        freshContext,
        promoteSkipsCompaction,
        queueBlockedReason,
        text: "Follow up",
      });

      expect(controls.showSendAction).toBe(showSendAction);
      expect(controls.canSend).toBe(canSend);
      expect(controls.canDismiss).toBe(true);
    },
  );
});
