import {
  type ActiveTurnComposerAction,
  type ComposerDeliveryState,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export interface ComposerSendPresentation {
  readonly label: string;
  readonly icon:
    | "arrow.up"
    | "tray.and.arrow.up"
    | "checkmark"
    | "list.number"
    | "arrow.turn.left.up"
    | "arrow.clockwise";
  readonly action: ActiveTurnComposerAction | null;
  readonly alternate: ActiveTurnComposerAction | null;
  readonly availableActions: ReadonlyArray<ActiveTurnComposerAction>;
  readonly offersFollowUpChoice: boolean;
}

const ACTION_LABEL: Record<ActiveTurnComposerAction, string> = {
  queue: msg("Queue", { $context: "verb, sends the message after the current turn" }),
  steer: msg("Steer", { $context: "verb, sends the message into the running turn" }),
  restart: msg("Restart", { $context: "verb, restarts the turn with the message" }),
};

export function resolveComposerSendPresentation(
  input: {
    readonly editingQueuedMessage: boolean;
    readonly delivery: ComposerDeliveryState;
    readonly approvalSubmitLabel?: string | undefined;
    readonly deliveryDeferred: boolean;
  },
  resolve: MessageResolver = m,
): ComposerSendPresentation {
  if (input.editingQueuedMessage) {
    return {
      label: resolve(msg("Update queued message")),
      icon: "checkmark",
      action: null,
      alternate: null,
      availableActions: [],
      offersFollowUpChoice: false,
    };
  }
  const { delivery } = input;
  if (delivery.primaryAction === "auto" || input.approvalSubmitLabel !== undefined) {
    return {
      label:
        input.approvalSubmitLabel ??
        (input.deliveryDeferred
          ? resolve(ACTION_LABEL.queue)
          : resolve(msg("Send", { $context: "verb, sends the message" }))),
      icon: input.deliveryDeferred ? "tray.and.arrow.up" : "arrow.up",
      action: null,
      alternate: null,
      availableActions: [],
      offersFollowUpChoice: false,
    };
  }
  const action = delivery.primaryAction;
  return {
    label: resolve(ACTION_LABEL[action]),
    icon:
      action === "steer"
        ? "arrow.turn.left.up"
        : action === "restart"
          ? "arrow.clockwise"
          : "list.number",
    action,
    alternate: delivery.alternateAction,
    availableActions: delivery.availableOptions,
    offersFollowUpChoice: delivery.availableOptions.length > 1,
  };
}

export interface MobileComposerActions {
  readonly showStopAction: boolean;
  readonly showStopBesideSend: boolean;
  readonly showResumeAction: boolean;
  readonly resumeDisabled: boolean;
  readonly resumeBlockedReason: string | null;
}

export function resolveMobileComposerActions(input: {
  readonly hasContent: boolean;
  readonly canStopThread: boolean;
  readonly isEditingQueuedMessage: boolean;
  readonly canOperateThread: boolean;
  readonly resumingQueue: boolean;
  readonly hasResumeHandler: boolean;
  readonly resumeBlockedReason?: string | null;
  readonly hasInterruptibleRecovery?: boolean;
  readonly guardedStopHandlesPress?: boolean;
}): MobileComposerActions {
  const showStopAction = !input.hasContent && input.canStopThread && !input.isEditingQueuedMessage;
  const showStopBesideSend =
    input.canStopThread &&
    (input.hasInterruptibleRecovery === true || input.guardedStopHandlesPress === true) &&
    !showStopAction;
  const blockedReason = input.resumeBlockedReason ?? null;
  const showResumeAction =
    !input.hasContent &&
    !showStopAction &&
    !input.isEditingQueuedMessage &&
    (input.hasResumeHandler || blockedReason !== null);
  const resumeDisabled =
    !input.canOperateThread ||
    input.resumingQueue ||
    !input.hasResumeHandler ||
    blockedReason !== null;
  return {
    showStopAction,
    showStopBesideSend,
    showResumeAction,
    resumeDisabled,
    resumeBlockedReason: showResumeAction && !input.hasResumeHandler ? blockedReason : null,
  };
}

export function resolveComposerStopAccessibilityLabel(
  input: {
    readonly cancellingWorktreeSetup: boolean;
    readonly supportsThreadStop: boolean;
  },
  resolve: MessageResolver = m,
): string {
  if (input.cancellingWorktreeSetup) {
    return resolve(msg("Cancel worktree setup"));
  }
  return input.supportsThreadStop ? resolve(msg("Stop thread")) : resolve(msg("Stop agent"));
}

export interface ComposerStopControlState {
  readonly disabled: boolean;
  readonly accessibilityHint: string | undefined;
}

export function resolveComposerStopControlState(
  input: {
    readonly canOperateThread: boolean;
    readonly guardedStopHandlesPress: boolean;
    readonly stopPending: boolean;
  },
  resolve: MessageResolver = m,
): ComposerStopControlState {
  if (!input.guardedStopHandlesPress) {
    return {
      disabled: !input.canOperateThread,
      accessibilityHint: undefined,
    };
  }
  return {
    disabled: input.stopPending,
    accessibilityHint: input.stopPending ? resolve(msg("Stopping...")) : undefined,
  };
}
