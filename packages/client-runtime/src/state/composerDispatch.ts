import type { OrchestrationV2Run, RunAttemptId, RunId } from "@t3tools/contracts";
import { isClearComposerCommand, parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";

import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;
export type FollowUpBehavior = ActiveTurnComposerAction;

export const DEFAULT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = "steer";

export interface ComposerRestartTarget {
  readonly runId: RunId;
  readonly attemptId: RunAttemptId | null;
}

export function captureComposerRestartTarget(
  run: Pick<OrchestrationV2Run, "id" | "activeAttemptId" | "status"> | null | undefined,
): ComposerRestartTarget | null {
  return run?.status === "running" ? { runId: run.id, attemptId: run.activeAttemptId } : null;
}

export interface ComposerDeliveryTurnCapabilities {
  readonly supportsActiveSteering: boolean;
  readonly supportsInterrupt: boolean;
  readonly supportsSteeringByInterruptRestart: boolean;
  readonly supportsQueuedMessages: boolean;
}

export interface ComposerDeliveryOption {
  readonly mode: ActiveTurnComposerAction;
  readonly available: boolean;
}

export interface ComposerDeliveryOptionsInput {
  readonly turnCapabilities?: ComposerDeliveryTurnCapabilities | null | undefined;
  /** False while the active turn cannot take steering input, such as compaction blocking steer. */
  readonly canSteer?: boolean;
  /** False while the active run cannot be interrupted. */
  readonly canInterrupt?: boolean;
  /** True while an explicit maintenance command (such as /compact) owns the active run. */
  readonly activeRunIsMaintenance?: boolean;
  /** Active run status when known; restart only applies while a turn is actively running. */
  readonly activeRunStatus?: string | null | undefined;
}

export interface ComposerDeliveryStateInput extends ComposerDeliveryOptionsInput {
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  readonly threadOverride?: ActiveTurnComposerAction | null | undefined;
}

export interface ComposerDeliveryState {
  readonly options: ReadonlyArray<ComposerDeliveryOption>;
  readonly availableOptions: ReadonlyArray<ActiveTurnComposerAction>;
  readonly primaryAction: ActiveTurnComposerAction;
  readonly alternateAction: ActiveTurnComposerAction | null;
  readonly hasOverride: boolean;
}

export function isActiveTurnComposerAction(value: unknown): value is ActiveTurnComposerAction {
  return value === "queue" || value === "steer" || value === "restart";
}

/** Normalizes a per-thread override; matching the default clears the override. */
export function resolveComposerDeliveryOverride(
  mode: ActiveTurnComposerAction | null | undefined,
  defaultBehavior: FollowUpBehavior,
): ActiveTurnComposerAction | null {
  return !isActiveTurnComposerAction(mode) || mode === defaultBehavior ? null : mode;
}

/**
 * Returns every delivery option with its availability for the thread's provider and turn state.
 * Steer requires native steering; restart uses native interrupt-restart or stop-and-queue-first.
 */
function resolveComposerDeliveryOptions(
  input: ComposerDeliveryOptionsInput = {},
): ReadonlyArray<ComposerDeliveryOption> {
  const capabilities = input.turnCapabilities;
  const maintenance = input.activeRunIsMaintenance === true;
  const canQueue = capabilities == null ? true : capabilities.supportsQueuedMessages;
  const canSteer =
    input.canSteer !== false &&
    !maintenance &&
    (capabilities == null ? true : capabilities.supportsActiveSteering);
  const runAcceptsRestart = input.activeRunStatus == null || input.activeRunStatus === "running";
  const canRestart =
    input.canInterrupt !== false &&
    !maintenance &&
    runAcceptsRestart &&
    (capabilities == null
      ? true
      : capabilities.supportsInterrupt &&
        (capabilities.supportsSteeringByInterruptRestart || capabilities.supportsQueuedMessages));

  return [
    { mode: "queue", available: canQueue },
    { mode: "steer", available: canSteer },
    { mode: "restart", available: canRestart },
  ];
}

export function resolveComposerDeliveryState(
  input: ComposerDeliveryStateInput = {},
): ComposerDeliveryState {
  const options = resolveComposerDeliveryOptions(input);
  const isAvailable = (mode: ActiveTurnComposerAction) =>
    options.some((option) => option.mode === mode && option.available);
  const availableOptions = options
    .filter((option) => option.available)
    .map((option) => option.mode);

  const defaultAction = input.activeTurnDefault ?? DEFAULT_FOLLOW_UP_BEHAVIOR;
  const override = isActiveTurnComposerAction(input.threadOverride) ? input.threadOverride : null;
  const desired = override ?? defaultAction;
  const primaryAction = isAvailable(desired)
    ? desired
    : isAvailable("queue")
      ? "queue"
      : (availableOptions[0] ?? "queue");

  const alternateCandidate: ActiveTurnComposerAction =
    primaryAction === "queue" ? "steer" : "queue";
  const alternateAction =
    alternateCandidate !== primaryAction && isAvailable(alternateCandidate)
      ? alternateCandidate
      : null;

  return {
    options,
    availableOptions,
    primaryAction,
    alternateAction,
    hasOverride: override !== null && override !== defaultAction,
  };
}

export function resolveComposerDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  readonly threadOverride?: ActiveTurnComposerAction | null | undefined;
  readonly turnCapabilities?: ComposerDeliveryTurnCapabilities | null | undefined;
  /** False while the active turn cannot take steering input, such as an explicit /compact. */
  readonly canSteer?: boolean;
  readonly canInterrupt?: boolean;
  readonly activeRunIsMaintenance?: boolean;
  readonly activeRunStatus?: string | null | undefined;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  const state = resolveComposerDeliveryState(input);
  if (input.alternateModifier && state.alternateAction !== null) {
    return state.alternateAction;
  }
  return state.primaryAction;
}

// Automatic compaction takes steers only where the provider says a steer leaves it running.
export function compactionBlocksSteering(input: {
  readonly compactCommandIsActive: boolean;
  readonly compactionRunning: boolean;
  readonly steersDuringCompaction: boolean;
  readonly run: { readonly userMessageId: string } | undefined;
  readonly messages:
    | ReadonlyArray<{
        readonly id: string;
        readonly text: string;
        readonly attachments?: ReadonlyArray<unknown>;
      }>
    | undefined;
}): boolean {
  if (input.compactCommandIsActive) return true;
  if (!input.compactionRunning) return false;
  if (!input.steersDuringCompaction) return true;
  if (input.run === undefined) return false;
  const message = input.messages?.find((message) => message.id === input.run?.userMessageId);
  return (
    (message?.attachments?.length ?? 0) === 0 &&
    /^\/compact(?:\s|$)/i.test(message?.text.trim() ?? "")
  );
}

/** The composer runs these drafts itself, so they never queue for or steer a running turn. */
export function composerRunsDraftLocally(input: {
  readonly text: string;
  readonly holdsOnlyText: boolean;
  readonly sideChat: boolean;
  readonly usageLimits: boolean;
  readonly codexFeedback: boolean;
  readonly freshSession: boolean;
}): boolean {
  if (input.sideChat && parseSideChatCommand(input.text) !== null) return true;
  if (!input.holdsOnlyText) return false;
  return (
    (input.usageLimits && isUsageLimitsCommand(input.text)) ||
    (input.codexFeedback && parseCodexFeedbackCommand(input.text) !== null) ||
    (input.freshSession && isClearComposerCommand(input.text))
  );
}
