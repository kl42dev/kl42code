import {
  resolveComposerDeliveryState,
  type ActiveTurnComposerAction,
  type ComposerDeliveryTurnCapabilities,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

import type { FollowUpBehavior } from "../../lib/followUpBehavior";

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
    readonly running: boolean;
    readonly canSteer: boolean;
    readonly canInterrupt?: boolean;
    readonly turnCapabilities?: ComposerDeliveryTurnCapabilities | null;
    readonly activeRunIsMaintenance?: boolean;
    readonly activeRunStatus?: string | null;
    readonly followUpBehavior: FollowUpBehavior;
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
  if (!input.running) {
    return {
      label: input.deliveryDeferred
        ? resolve(ACTION_LABEL.queue)
        : resolve(msg("Send", { $context: "verb, sends the message" })),
      icon: input.deliveryDeferred ? "tray.and.arrow.up" : "arrow.up",
      action: null,
      alternate: null,
      availableActions: [],
      offersFollowUpChoice: false,
    };
  }
  const delivery = resolveComposerDeliveryState({
    activeTurnDefault: input.followUpBehavior,
    turnCapabilities: input.turnCapabilities ?? null,
    canSteer: input.canSteer,
    canInterrupt: input.canInterrupt ?? input.canSteer,
    activeRunIsMaintenance: input.activeRunIsMaintenance === true,
    activeRunStatus: input.activeRunStatus ?? null,
  });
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
