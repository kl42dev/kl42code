import type {
  ModelSelection,
  OrchestrationV2Run,
  ProviderInteractionMode,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
} from "@t3tools/contracts";
import {
  isClearComposerCommand,
  isSlashCommand,
  parseCaptainCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";

import type { ThreadStructure } from "./models.ts";
import { parseCodexFeedbackCommand } from "./threadFeedback.ts";
import { hasRunningProviderTurn, resolveActiveThreadRun } from "./threadWorkflows.ts";

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;
export type FollowUpBehavior = ActiveTurnComposerAction;

export const DEFAULT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = "steer";

export interface ComposerRunTarget {
  readonly runId: RunId;
  readonly attemptId: RunAttemptId | null;
}

export interface ComposerDeliverySubmission {
  readonly mode: ComposerDispatchMode;
  readonly activeRunTarget: ComposerRunTarget | null;
  readonly approvalIds: ReadonlyArray<RuntimeRequestId>;
}

function captureComposerRunTarget(
  run: Pick<OrchestrationV2Run, "id" | "activeAttemptId" | "status"> | null | undefined,
): ComposerRunTarget | null {
  return run?.status === "running" ? { runId: run.id, attemptId: run.activeAttemptId } : null;
}

export interface ComposerDeliveryTurnCapabilities {
  readonly supportsActiveSteering: boolean;
  readonly activeSteeringAcceptsAttachments?: boolean | undefined;
  readonly supportsInterrupt: boolean;
  readonly supportsSteeringByInterruptRestart: boolean;
  readonly supportsQueuedMessages: boolean;
}

export interface ComposerDeliveryOption {
  readonly mode: ActiveTurnComposerAction;
  readonly available: boolean;
}

export interface ComposerDeliveryRun {
  readonly turnCapabilities?: ComposerDeliveryTurnCapabilities | null | undefined;
  readonly activeRunIsMaintenance?: boolean;
  readonly activeRunStatus?: OrchestrationV2Run["status"] | null | undefined;
  readonly providerTurnRunning?: boolean;
  readonly activeModelSelection?: ModelSelection | undefined;
  readonly activeInteractionMode?: ProviderInteractionMode | undefined;
  readonly runtimeModeChangePending?: boolean;
  readonly activeRunTarget?: ComposerRunTarget | null;
}

function isMaintenanceCommand(text: string) {
  return /^\/(compact|logout)$/i.test(text.trim());
}

export function resolveComposerDeliveryRun(projection: ThreadStructure | null | undefined) {
  const run = projection == null ? null : resolveActiveThreadRun(projection);
  if (projection == null || run === null) return null;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  const session = projection.providerSessions.find(
    (session) => session.id === providerThread?.providerSessionId,
  );
  const userItem = projection.turnItems.find(
    (item) => item.type === "user_message" && item.messageId === run.userMessageId,
  );
  const message =
    projection.messages.find((message) => message.id === run.userMessageId) ??
    (userItem?.type === "user_message" ? userItem : undefined);
  const runtimeModeChange = projection.thread.runtimeModeChange;
  return {
    turnCapabilities: session?.capabilities.turns,
    activeRunIsMaintenance:
      message !== undefined &&
      message.attachments.length === 0 &&
      isMaintenanceCommand(message.text),
    activeRunStatus: run.status,
    providerTurnRunning: hasRunningProviderTurn(projection, run),
    activeModelSelection: run.modelSelection,
    activeInteractionMode: run.interactionMode ?? projection.thread.interactionMode,
    runtimeModeChangePending: runtimeModeChange != null && runtimeModeChange.status !== "applied",
    activeRunTarget: captureComposerRunTarget(run),
  } satisfies ComposerDeliveryRun;
}

export interface ComposerDeliveryStateInput extends ComposerDeliveryRun {
  readonly running: boolean;
  /** False while the active turn cannot take steering input, such as compaction blocking steer. */
  readonly canSteer?: boolean;
  readonly canInterrupt?: boolean;
  readonly draft?: ComposerDeliveryDraft;
  readonly pendingApproval?: "redirect" | "held";
  readonly pendingQuestion?: boolean;
  readonly holdsPendingQuestion?: boolean;
  readonly stopPending?: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  readonly threadOverride?: ActiveTurnComposerAction | null | undefined;
}

export interface ComposerDeliveryDraft {
  readonly commandKind: "plain" | "slash" | "maintenance";
  readonly hasAttachments: boolean;
  readonly freshContext?: boolean;
  readonly modelSelection?: ModelSelection | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

export function classifyComposerDeliveryCommand(
  text: string,
  hasAttachments: boolean,
): ComposerDeliveryDraft["commandKind"] {
  if (hasAttachments) return "plain";
  if (isMaintenanceCommand(text)) return "maintenance";
  return isSlashCommand({ text, attachments: [] }) ? "slash" : "plain";
}

export interface ComposerDeliveryState {
  readonly options: ReadonlyArray<ComposerDeliveryOption>;
  readonly availableOptions: ReadonlyArray<ActiveTurnComposerAction>;
  readonly primaryAction: ComposerDispatchMode;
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
function resolveComposerDeliveryOptions(input: ComposerDeliveryStateInput) {
  const { running, pendingApproval, pendingQuestion, draft, turnCapabilities } = input;
  const hasDelivery = running && pendingApproval === undefined && !pendingQuestion;
  const acceptsFollowUp =
    hasDelivery &&
    input.activeRunStatus === "running" &&
    input.providerTurnRunning === true &&
    !input.activeRunIsMaintenance &&
    !input.stopPending &&
    !input.runtimeModeChangePending &&
    !draft?.freshContext &&
    draft?.commandKind !== "maintenance" &&
    (draft?.interactionMode === undefined || draft.interactionMode === input.activeInteractionMode);
  const selectionChanged =
    draft?.modelSelection !== undefined &&
    (input.activeModelSelection === undefined ||
      !modelSelectionsEqual(input.activeModelSelection, draft.modelSelection));

  return [
    { mode: "queue", available: hasDelivery && turnCapabilities?.supportsQueuedMessages !== false },
    {
      mode: "steer",
      available:
        acceptsFollowUp &&
        input.canSteer !== false &&
        turnCapabilities?.supportsActiveSteering === true &&
        (!draft?.hasAttachments || turnCapabilities.activeSteeringAcceptsAttachments !== false) &&
        !selectionChanged &&
        draft?.commandKind !== "slash",
    },
    {
      mode: "restart",
      available:
        acceptsFollowUp &&
        input.canInterrupt !== false &&
        turnCapabilities?.supportsInterrupt === true &&
        (turnCapabilities.supportsSteeringByInterruptRestart ||
          turnCapabilities.supportsQueuedMessages),
    },
  ] satisfies ReadonlyArray<ComposerDeliveryOption>;
}

export function resolveComposerDeliveryState(
  input: ComposerDeliveryStateInput,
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
  let primaryAction: ComposerDispatchMode = "auto";
  if (!input.pendingQuestion) {
    if (input.pendingApproval === "redirect" && !input.stopPending) primaryAction = "steer";
    else if (input.running) primaryAction = isAvailable(desired) ? desired : "queue";
  } else if (input.holdsPendingQuestion && input.running) {
    primaryAction = "queue";
  }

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

export function selectComposerDispatchMode(
  state: ComposerDeliveryState,
  oneShotAction?: ActiveTurnComposerAction,
): ComposerDispatchMode | null {
  return oneShotAction === undefined
    ? state.primaryAction
    : state.availableOptions.includes(oneShotAction)
      ? oneShotAction
      : null;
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
  readonly captain?: boolean;
}): boolean {
  if (input.sideChat && parseSideChatCommand(input.text) !== null) return true;
  if (input.captain && parseCaptainCommand(input.text) !== null) return true;
  if (!input.holdsOnlyText) return false;
  return (
    (input.usageLimits && isUsageLimitsCommand(input.text)) ||
    (input.codexFeedback && parseCodexFeedbackCommand(input.text) !== null) ||
    (input.freshSession && isClearComposerCommand(input.text))
  );
}
