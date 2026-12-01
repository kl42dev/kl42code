import {
  memo,
  useEffect,
  useState,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from "react";
import { msg, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  Minimize2Icon,
  PlayIcon,
  CornerUpRightIcon,
  ListPlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useEnvironmentIdentificationMode } from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn, isMacPlatform } from "~/lib/utils";
import { useShortcutModifierState } from "../../shortcutModifierState";
import { StageBackdropButtonArt, useSidebarStageBackdropVariant } from "../SidebarStageBackdrop";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  isActiveTurnComposerAction,
  type ActiveTurnComposerAction,
  type ComposerDeliveryState,
  type ComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { useComposerMenuProps } from "./composerEventScope";

interface PendingActionState {
  questionIndex: number;
  isLastQuestion: boolean;
  canAdvance: boolean;
  isResponding: boolean;
  isComplete: boolean;
}

interface ComposerPrimaryActionsProps {
  /** Footer controls (dictation) that always sit right before the primary button. */
  children?: ReactNode;
  compact: boolean;
  canOperateThread: boolean;
  pendingAction: PendingActionState | null;
  deliveryState?: ComposerDeliveryState;
  canInterrupt: boolean;
  modelHandlesStop?: boolean;
  stopPhase: StopPhase;
  approvalSubmitLabel?: string | null;
  alternateShortcutLabel?: string | null;
  deliveryShortcutLabel?: string | null;
  onSelectDeliveryMode?: (mode: ActiveTurnComposerAction) => void;
  /** Dictation is running; Send finishes it and submits once the transcript lands. */
  voiceInputActive?: boolean;
  isSendBusy: boolean;
  sendDisabledReason: string | null;
  isEnvironmentUnavailable: boolean;
  isPreparingWorktree: boolean;
  hasSendableContent: boolean;
  canResume?: boolean;
  resumeBlockedReason?: string | null;
  preserveComposerFocusOnPointerDown?: boolean;
  isEditingQueuedMessage?: boolean;
  onSubmitMessage?: MouseEventHandler<HTMLButtonElement>;
  onResume?: () => void;
  onPreviousPendingQuestion: () => void;
  onInterrupt: () => void;
  compactBeforeSendTokens?: number | null;
  hideCompactToggle?: boolean;
  keepFullHistory?: boolean;
  onToggleKeepFullHistory?: () => void;
}

const formatPendingPrimaryActionLabel = (
  input: {
    compact: boolean;
    isLastQuestion: boolean;
    isResponding: boolean;
    questionIndex: number;
  },
  resolve: MessageResolver,
) => {
  if (input.isResponding) {
    return resolve(msg("Submitting..."));
  }
  if (input.compact) {
    return input.isLastQuestion
      ? resolve(msg("Submit", { $context: "verb, submits answers" }))
      : resolve(msg("Next", { $context: "button that goes to the next question" }));
  }
  if (!input.isLastQuestion) {
    return resolve(msg("Next question"));
  }
  return input.questionIndex > 0 ? resolve(msg("Submit answers")) : resolve(msg("Submit answer"));
};

const STOP_PENDING_MAX_MS = 10_000;
// The action that takes Stop's place ignores clicks this long, so repeat Stop clicks can't resume.
const STOP_LANDED_CLICK_GUARD_MS = 500;

const messageActionPillClassName =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-message-action font-medium text-base text-message-action-foreground shadow-xs shadow-message-action/24 outline-none hover:bg-message-action-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 disabled:shadow-none sm:text-sm";

const preventPointerFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault();
};

type StopPhase = "pending" | "timedOut" | "landed" | null;

interface StopRequest {
  readonly phase: NonNullable<StopPhase>;
  readonly id: symbol;
}

export function useStopPhase(input: {
  threadKey: string;
  runId: string | null;
  canInterrupt: boolean;
  canOperateThread: boolean;
  onInterrupt: () => Promise<boolean>;
}) {
  const { threadKey, runId, canInterrupt, canOperateThread, onInterrupt } = input;
  const [stop, setStop] = useState<StopRequest | null>(null);
  const stopPhase = stop?.phase ?? null;
  const [stopRunId, setStopRunId] = useState(runId);
  const [stopThreadKey, setStopThreadKey] = useState(threadKey);
  if (stopThreadKey !== threadKey || (runId !== null && stopRunId !== runId)) {
    setStopThreadKey(threadKey);
    setStopRunId(runId);
    setStop(null);
  } else if (canOperateThread && stop !== null) {
    // Losing permission also clears canInterrupt; it does not acknowledge the stop.
    if (stop.phase !== "landed" && !canInterrupt) setStop({ ...stop, phase: "landed" });
    else if (stop.phase === "landed" && canInterrupt) setStop(null);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timers that re-enable an unsettled Stop and end the landed click guard
  useEffect(() => {
    if (stop === null || stop.phase === "timedOut") return;
    const pending = stop.phase === "pending";
    const next: StopRequest | null = pending ? { ...stop, phase: "timedOut" } : null;
    const timeout = setTimeout(
      () => setStop((current) => (current === stop ? next : current)),
      pending ? STOP_PENDING_MAX_MS : STOP_LANDED_CLICK_GUARD_MS,
    );
    return () => clearTimeout(timeout);
  }, [stop]);

  const requestStop = () => {
    if (!canInterrupt || stopPhase === "pending") return;
    const id = Symbol();
    setStop({ id, phase: "pending" });
    const clearFailedStop = () =>
      setStop((current) => (current?.id === id && current.phase !== "landed" ? null : current));
    void onInterrupt().then((succeeded) => {
      if (!succeeded) clearFailedStop();
    }, clearFailedStop);
  };
  return [stopPhase, requestStop] as const;
}

function StopGenerationButton({
  stopPhase,
  canOperateThread,
  insidePendingAction,
  preserveComposerFocusOnPointerDown,
  onInterrupt,
}: {
  stopPhase: StopPhase;
  canOperateThread: boolean;
  insidePendingAction: boolean;
  preserveComposerFocusOnPointerDown: boolean;
  onInterrupt: () => void;
}) {
  const gt = useGT();
  const isStopDisabled = stopPhase === "pending";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn(
              "flex shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 inset-shadow-control-highlight transition-colors duration-150 hover:bg-destructive active:inset-shadow-control-pressed active:shadow-none disabled:cursor-default disabled:opacity-64 disabled:hover:bg-destructive/90 [&_svg]:pointer-events-none",
              insidePendingAction ? "size-8 sm:size-7" : "size-8 sm:h-8 sm:w-8",
            )}
            onPointerDown={preserveComposerFocusOnPointerDown ? preventPointerFocus : undefined}
            disabled={!canOperateThread || isStopDisabled}
            onClick={() => {
              if (!canOperateThread || isStopDisabled) return;
              onInterrupt();
            }}
            aria-label={stopPhase === "pending" ? gt("Stopping") : gt("Stop generation")}
          />
        }
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <rect x="2" y="2" width="8" height="8" rx="1.5" />
        </svg>
      </TooltipTrigger>
      <TooltipPopup>
        {stopPhase === "pending"
          ? gt("Stopping…")
          : gt("Interrupt", { $context: "verb, stops the running agent" })}
      </TooltipPopup>
    </Tooltip>
  );
}

function deliveryOptionCopy(mode: ActiveTurnComposerAction, resolve: MessageResolver) {
  switch (mode) {
    case "queue":
      return {
        label: resolve(msg("Queue", { $context: "verb, follow-up delivery mode" })),
        description: resolve(msg("Send after the current turn finishes")),
      };
    case "steer":
      return {
        label: resolve(msg("Steer", { $context: "verb, follow-up delivery mode" })),
        description: resolve(msg("Send into the running turn")),
      };
    case "restart":
      return {
        label: resolve(msg("Interrupt and send")),
        description: resolve(
          msg(
            "Stop the agent's current work, including work running in the background, and send now",
          ),
        ),
      };
  }
}

function DeliveryActionIcon({ mode }: { readonly mode: ActiveTurnComposerAction }) {
  switch (mode) {
    case "queue":
      return <ListPlusIcon className="size-4" aria-hidden="true" />;
    case "steer":
      return <CornerUpRightIcon className="size-4" aria-hidden="true" />;
    case "restart":
      return <RotateCcwIcon className="size-4" aria-hidden="true" />;
  }
}

export const ComposerPrimaryActions = memo(function ComposerPrimaryActions({
  children,
  compact,
  canOperateThread,
  pendingAction,
  deliveryState,
  canInterrupt,
  modelHandlesStop = false,
  stopPhase,
  approvalSubmitLabel = null,
  alternateShortcutLabel = null,
  deliveryShortcutLabel = null,
  onSelectDeliveryMode,
  voiceInputActive = false,
  isSendBusy,
  sendDisabledReason,
  isEnvironmentUnavailable,
  isPreparingWorktree,
  hasSendableContent,
  canResume = false,
  resumeBlockedReason = null,
  preserveComposerFocusOnPointerDown = false,
  isEditingQueuedMessage = false,
  onSubmitMessage,
  onResume,
  onPreviousPendingQuestion,
  onInterrupt,
  compactBeforeSendTokens = null,
  hideCompactToggle = false,
  keepFullHistory = false,
  onToggleKeepFullHistory,
}: ComposerPrimaryActionsProps) {
  const gt = useGT();
  const m = useMessages();
  const composerMenuProps = useComposerMenuProps();
  const pointerFocusProps = preserveComposerFocusOnPointerDown
    ? { onPointerDown: preventPointerFocus }
    : undefined;
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const shortcutModifiers = useShortcutModifierState();
  const primaryAction = deliveryState?.primaryAction ?? "auto";
  const alternateAction = deliveryState?.alternateAction ?? null;
  const previewDispatchMode: ComposerDispatchMode =
    (shortcutModifiers.metaKey || shortcutModifiers.ctrlKey ? alternateAction : null) ??
    primaryAction;
  const isSendDisabled = !canOperateThread || sendDisabledReason !== null;
  const stageBackdropVariant = useSidebarStageBackdropVariant(environmentIdentificationMode);
  const showStopButton =
    canInterrupt || modelHandlesStop || stopPhase === "pending" || stopPhase === "timedOut";

  const renderStopGenerationButton = (insidePendingAction: boolean) => (
    <StopGenerationButton
      key="interrupt"
      stopPhase={stopPhase}
      canOperateThread={canOperateThread || modelHandlesStop}
      insidePendingAction={insidePendingAction}
      preserveComposerFocusOnPointerDown={preserveComposerFocusOnPointerDown}
      onInterrupt={onInterrupt}
    />
  );

  // Stop stays visible at the right edge while a run is active, even while composing a follow-up.
  const withStopButton = (action: ReactNode) => (
    <>
      {action}
      {showStopButton ? renderStopGenerationButton(false) : null}
    </>
  );

  if (pendingAction) {
    return (
      <div className={cn("flex items-center justify-end", compact ? "gap-1.5" : "gap-2")}>
        {pendingAction.questionIndex > 0 ? (
          compact ? (
            <Button
              size="icon-sm"
              variant="outline"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
              aria-label={gt("Previous question")}
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
            >
              {gt("Previous", { $context: "button that goes to the previous question" })}
            </Button>
          )
        ) : null}
        {children}
        <button
          type="submit"
          className={cn(messageActionPillClassName, "h-8 sm:h-7", compact ? "px-3" : "px-4")}
          {...pointerFocusProps}
          onClick={(event) => {
            if (stopPhase === "landed") event.preventDefault();
          }}
          disabled={
            !canOperateThread ||
            isEnvironmentUnavailable ||
            isSendDisabled ||
            pendingAction.isResponding ||
            stopPhase === "pending" ||
            (!voiceInputActive &&
              (pendingAction.isLastQuestion
                ? !pendingAction.isComplete
                : !pendingAction.canAdvance))
          }
        >
          {formatPendingPrimaryActionLabel(
            {
              compact,
              isLastQuestion: pendingAction.isLastQuestion,
              isResponding: pendingAction.isResponding,
              questionIndex: pendingAction.questionIndex,
            },
            m,
          )}
        </button>
        {showStopButton ? renderStopGenerationButton(true) : null}
      </div>
    );
  }

  const showResume =
    (canResume || resumeBlockedReason !== null) && !hasSendableContent && !isEditingQueuedMessage;
  const resumeDisabledReason = showResume && !canResume ? resumeBlockedReason : null;
  const showDeliveryMenu =
    deliveryState !== undefined &&
    isActiveTurnComposerAction(primaryAction) &&
    onSelectDeliveryMode !== undefined &&
    deliveryState.availableOptions.length > 1;

  if (showStopButton && !hasSendableContent && !isEditingQueuedMessage && !showDeliveryMenu) {
    return (
      <>
        {children}
        {renderStopGenerationButton(false)}
      </>
    );
  }

  const compactTokens =
    compactBeforeSendTokens !== null && !showResume && !isEditingQueuedMessage
      ? formatContextWindowTokens(compactBeforeSendTokens)
      : null;
  const compactsBeforeSend = compactTokens !== null && !keepFullHistory;

  const submitLabel = showResume
    ? gt("Resume thread")
    : isEditingQueuedMessage
      ? gt("Update queued message")
      : approvalSubmitLabel !== null
        ? approvalSubmitLabel
        : compactsBeforeSend
          ? gt("Compact and send")
          : previewDispatchMode === "queue"
            ? gt("Queue message")
            : previewDispatchMode === "restart"
              ? gt("Interrupt and send")
              : previewDispatchMode === "steer"
                ? gt("Steer message")
                : gt("Submit message");
  const submitStatus = isEnvironmentUnavailable
    ? gt("Environment disconnected")
    : (resumeDisabledReason ??
      sendDisabledReason ??
      (isPreparingWorktree
        ? gt("Preparing worktree")
        : isSendBusy
          ? isEditingQueuedMessage
            ? gt("Updating queued message")
            : gt("Submitting message")
          : null));
  const modifier = isMacPlatform(navigator.platform) ? "⌘" : "Ctrl";
  const dispatchTooltip = (() => {
    if (alternateAction === null) return submitLabel;
    if (primaryAction === "steer") {
      return alternateShortcutLabel
        ? gt("Click to steer, {modifier}-click or {shortcut} to queue", {
            modifier,
            shortcut: alternateShortcutLabel,
          })
        : gt("Click to steer, {modifier}-click to queue", { modifier });
    }
    if (primaryAction === "restart") {
      return alternateShortcutLabel
        ? gt("Click to interrupt and send, {modifier}-click or {shortcut} to queue", {
            modifier,
            shortcut: alternateShortcutLabel,
          })
        : gt("Click to interrupt and send, {modifier}-click to queue", { modifier });
    }
    return alternateShortcutLabel
      ? gt("Click to queue, {modifier}-click or {shortcut} to steer", {
          modifier,
          shortcut: alternateShortcutLabel,
        })
      : gt("Click to queue, {modifier}-click to steer", { modifier });
  })();
  const submitTooltip =
    submitStatus ??
    (compactsBeforeSend
      ? gt("Summarize {tokens} tokens of history, then send", { tokens: compactTokens })
      : alternateAction !== null
        ? dispatchTooltip
        : submitLabel);
  const sendActionDisabled =
    isSendBusy ||
    isSendDisabled ||
    isEnvironmentUnavailable ||
    stopPhase === "pending" ||
    resumeDisabledReason !== null ||
    (!hasSendableContent && !showResume);
  const sendIcon = isSendBusy ? (
    <Spinner size="sm" aria-hidden="true" />
  ) : showResume ? (
    <PlayIcon className="size-4 fill-current" aria-hidden="true" />
  ) : isEditingQueuedMessage ? (
    <CheckIcon className="size-4" aria-hidden="true" />
  ) : previewDispatchMode !== "auto" ? (
    <DeliveryActionIcon mode={previewDispatchMode} />
  ) : (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );

  const deliveryMenuTriggerDisabled = !canOperateThread || isEnvironmentUnavailable;

  const submit = showDeliveryMenu ? (
    <div
      key="submit"
      data-composer-delivery-control="true"
      className={cn(
        "relative isolate inline-flex h-9 shrink-0 items-center overflow-hidden rounded-full shadow-xs transition-colors duration-150 sm:h-8",
        stageBackdropVariant
          ? "bg-transparent text-white shadow-black/24"
          : sendActionDisabled
            ? "bg-foreground/12 text-muted-foreground shadow-none"
            : "bg-message-action text-message-action-foreground shadow-message-action/24",
      )}
    >
      {stageBackdropVariant ? (
        <span className="pointer-events-none absolute inset-0 -z-10" aria-hidden="true">
          <StageBackdropButtonArt variant={stageBackdropVariant} />
        </span>
      ) : null}
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex h-full" />}>
          <button
            type="submit"
            className={cn(
              "flex h-full items-center justify-center ps-2.5 pe-1.5 outline-none transition-colors enabled:cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 [&_svg]:pointer-events-none",
              stageBackdropVariant
                ? "enabled:hover:brightness-110"
                : "enabled:hover:bg-message-action-hover",
            )}
            {...pointerFocusProps}
            onClick={(event) => {
              if (stopPhase === "landed") {
                event.preventDefault();
                return;
              }
              onSubmitMessage?.(event);
            }}
            disabled={sendActionDisabled}
            aria-label={submitStatus ?? submitLabel}
          >
            {sendIcon}
          </button>
        </TooltipTrigger>
        <TooltipPopup>{submitTooltip}</TooltipPopup>
      </Tooltip>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-current/20" />
      <Menu>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <button
                    type="button"
                    data-composer-shortcut="composer.delivery"
                    className={cn(
                      "flex h-full items-center justify-center ps-1 pe-2 outline-none transition-colors enabled:cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none",
                      stageBackdropVariant
                        ? "enabled:hover:brightness-110"
                        : sendActionDisabled
                          ? "enabled:hover:bg-foreground/16 enabled:hover:text-foreground"
                          : "enabled:hover:bg-message-action-hover",
                    )}
                    {...pointerFocusProps}
                    disabled={deliveryMenuTriggerDisabled}
                    aria-label={gt("Delivery mode: {mode}", {
                      mode: deliveryOptionCopy(primaryAction, m).label,
                    })}
                  />
                }
              />
            }
          >
            <ChevronDownIcon className="size-3.5" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {deliveryShortcutLabel
              ? gt("Delivery mode ({shortcut})", { shortcut: deliveryShortcutLabel })
              : gt("Delivery mode")}
          </TooltipPopup>
        </Tooltip>
        <MenuPopup align="end" side="top" {...composerMenuProps}>
          <MenuGroup>
            <MenuGroupLabel>{gt("While the agent is working")}</MenuGroupLabel>
            <MenuRadioGroup
              value={primaryAction}
              onValueChange={(value) => {
                if (isActiveTurnComposerAction(value)) {
                  onSelectDeliveryMode(value);
                }
              }}
            >
              {deliveryState.availableOptions.map((mode) => {
                const copy = deliveryOptionCopy(mode, m);
                return (
                  <MenuRadioItem key={mode} value={mode} closeOnClick>
                    <span className="flex items-start gap-2 py-0.5">
                      <span className="mt-0.5 shrink-0 text-muted-foreground">
                        <DeliveryActionIcon mode={mode} />
                      </span>
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className="truncate font-medium text-foreground text-sm leading-tight">
                          {copy.label}
                        </span>
                        <span className="text-muted-foreground text-xs leading-tight">
                          {copy.description}
                        </span>
                      </span>
                      <MenuRadioItemIndicator className="mt-0.5 ms-2" />
                    </span>
                  </MenuRadioItem>
                );
              })}
            </MenuRadioGroup>
          </MenuGroup>
        </MenuPopup>
      </Menu>
    </div>
  ) : (
    <Tooltip key="submit">
      <TooltipTrigger render={<span className="inline-flex" />}>
        <button
          type={showResume ? "button" : "submit"}
          className={cn(
            "relative isolate flex h-9 w-9 items-center justify-center overflow-hidden rounded-full shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:inset-shadow-control-highlight hover:scale-105 active:inset-shadow-control-pressed active:shadow-none disabled:pointer-events-none disabled:shadow-none disabled:hover:scale-100 sm:h-8 sm:w-8 [&_svg]:pointer-events-none",
            stageBackdropVariant
              ? "bg-transparent text-white enabled:shadow-black/24 enabled:hover:brightness-110 disabled:opacity-64"
              : "bg-message-action text-message-action-foreground enabled:shadow-message-action/24 hover:bg-message-action-hover disabled:bg-foreground/12 disabled:text-muted-foreground",
          )}
          {...pointerFocusProps}
          onClick={(event) => {
            if (stopPhase === "landed") {
              event.preventDefault();
              return;
            }
            if (showResume) {
              if (canResume && resumeDisabledReason === null) onResume?.();
            } else onSubmitMessage?.(event);
          }}
          disabled={sendActionDisabled}
          aria-label={
            resumeDisabledReason !== null
              ? `${submitLabel}: ${resumeDisabledReason}`
              : (submitStatus ?? submitLabel)
          }
        >
          {stageBackdropVariant ? (
            <span className="pointer-events-none absolute inset-0 -z-10" aria-hidden="true">
              <StageBackdropButtonArt variant={stageBackdropVariant} />
            </span>
          ) : null}
          {sendIcon}
        </button>
      </TooltipTrigger>
      <TooltipPopup>{submitTooltip}</TooltipPopup>
    </Tooltip>
  );
  if (compactTokens === null || hideCompactToggle) {
    return withStopButton(
      <>
        {children}
        {submit}
      </>,
    );
  }

  return withStopButton(
    <div data-chat-composer-compact-send="true" className="flex items-center gap-2">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2 font-medium text-base text-foreground/80 tabular-nums outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 sm:text-sm aria-pressed:bg-accent/60 aria-pressed:text-foreground [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:text-muted-foreground"
              {...pointerFocusProps}
              aria-pressed={!keepFullHistory}
              aria-label={gt("Compact {tokens} tokens of history before sending", {
                tokens: compactTokens,
              })}
              disabled={!canOperateThread}
              onClick={onToggleKeepFullHistory}
            />
          }
        >
          <Minimize2Icon aria-hidden="true" />
          <span className="@max-[480px]/composer-surface:hidden">
            {keepFullHistory
              ? gt("Keep", { $context: "keep full history instead of compacting" })
              : gt("Compact", { $context: "verb, compact history before sending" })}
          </span>
          <span className="text-muted-foreground">{compactTokens}</span>
        </TooltipTrigger>
        <TooltipPopup>
          <div>
            {keepFullHistory
              ? gt("Next send keeps all {tokens} tokens.", { tokens: compactTokens })
              : gt("Next send compacts {tokens} tokens first.", { tokens: compactTokens })}
          </div>
          <div>
            {keepFullHistory ? gt("Click to compact first") : gt("Click to keep full history")}
          </div>
        </TooltipPopup>
      </Tooltip>
      {children}
      {submit}
    </div>,
  );
});
