import { useAtomValue } from "@effect/atom-react";
import {
  classifyThreadTaskStopSummary,
  resolveExactSubagentTaskAction,
  resolveLatestThreadTaskReceipt,
  resolveThreadTaskRetryAction,
  threadTasksReadAuthorityKey,
  threadTaskSelectionPendingKey,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type NodeId,
  type OrchestrationV2GetNativeChildWorkResult,
  type OrchestrationV2NativeChildWork,
  type ThreadId,
  type ThreadTaskGeneration,
  type ThreadTaskRequestId,
  type ThreadTaskRowSelectionV1,
  type ThreadTasksRowV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useAccessibilityAnnouncement } from "../../components/ui/useAccessibilityAnnouncement";
import { useEnvironmentServerConfig } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import {
  useApplyThreadTaskAction,
  useTargetedThreadTasks,
  useThreadTaskActionFeedback,
  useThreadTaskActionPending,
  useThreadTaskActionPermission,
} from "../../state/threadTasks";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  threadTaskActionBusyLabel,
  threadTaskActionLabel,
  threadTaskFeedbackMessage,
  threadTaskNativeDisposesNestedWorkNote,
  threadTaskOutcomeLabel,
} from "./threadTasksPresentation";

const stepLabel = (type: string) => {
  const words = type.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Mount only while open so hidden child transcripts and targeted Tasks cuts do not load. */
export function NativeChildWorkSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId?: NodeId;
  /** Same-observation generation proved by the transcript query; absent until WP1b/WP2b. */
  readonly provenGeneration?: ThreadTaskGeneration | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const config = useEnvironmentServerConfig(props.environmentId);
  const supportsTaskActions = config?.environment.capabilities.threadTaskActionsV1 === true;
  const useExactStop =
    supportsTaskActions && props.subagentId !== undefined && props.provenGeneration != null;

  const query = useEnvironmentQuery<OrchestrationV2GetNativeChildWorkResult, unknown>(
    orchestrationEnvironment.nativeChildWork({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        ...(props.subagentId === undefined ? {} : { subagentId: props.subagentId }),
      },
    }),
  );
  const tasks = useTargetedThreadTasks(
    useExactStop && props.subagentId !== undefined
      ? {
          environmentId: props.environmentId,
          threadId: props.threadId,
          targets: [{ kind: "subagent", taskId: props.subagentId }],
        }
      : null,
  );
  const taskAction =
    useExactStop && props.subagentId !== undefined
      ? resolveExactSubagentTaskAction(tasks.state, {
          environmentId: props.environmentId,
          threadId: props.threadId,
          taskId: props.subagentId,
          subtype: { kind: "native", work: "subagent" },
          provenGeneration: props.provenGeneration,
        })
      : null;
  const taskRow = taskAction?.row ?? null;
  const readAuthorityKey = useExactStop ? threadTasksReadAuthorityKey(tasks.state) : null;

  const children = query.data?.children;
  const canSteerAny = children?.some((child) => child.canSteer) === true;

  return (
    <Sheet title={gt("Subagent work")} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          gap: 16,
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: Math.max(20, insets.bottom),
        }}
      >
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>Inspect the provider’s recorded work.</T>
        </Text>
        {query.error !== null ? (
          <Text selectable className="font-sans text-sm text-danger-foreground">
            {query.error}
          </Text>
        ) : children === undefined ? (
          <Text className="font-sans text-sm text-foreground-secondary">
            <T>Loading…</T>
          </Text>
        ) : children.length === 0 ? (
          <Text className="font-sans text-sm text-foreground-secondary">
            <T>The provider has no record of which subagents this call started.</T>
          </Text>
        ) : (
          children.map((child) => <NativeChild key={child.conversationId} child={child} />)
        )}
        {props.subagentId !== undefined && canSteerAny ? (
          <NativeChildSteering
            key={`steer:${props.threadId}:${props.subagentId}`}
            environmentId={props.environmentId}
            threadId={props.threadId}
            subagentId={props.subagentId}
            onSent={query.refresh}
          />
        ) : null}
        {props.subagentId !== undefined ? (
          <NativeChildStopControl
            key={`stop:${props.threadId}:${props.subagentId}`}
            environmentId={props.environmentId}
            threadId={props.threadId}
            subagentId={props.subagentId}
            supportsTaskActions={useExactStop}
            authorityKey={readAuthorityKey}
            receipts={tasks.view.receipts}
            taskRow={taskRow}
            taskSelection={taskAction?.selection ?? null}
            disposesNestedWork={taskAction?.disposesNestedWork === true}
            legacyStoppable={canSteerAny}
            onRefreshTranscript={query.refresh}
          />
        ) : null}
        <View className="flex-row justify-end">
          <Button
            label={gt("Refresh")}
            tone="secondary"
            disabled={query.isPending}
            onPress={query.refresh}
          />
        </View>
      </ScrollView>
    </Sheet>
  );
}

function NativeChild(props: { readonly child: OrchestrationV2NativeChildWork }) {
  const gt = useGT();
  const { child } = props;
  return (
    <View className="gap-2">
      <Text className="font-t3-bold text-sm text-foreground">{child.role || gt("Subagent")}</Text>
      <Text selectable className="font-sans text-sm text-foreground-secondary">
        {child.prompt}
      </Text>
      {child.truncated ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>Earlier steps are not shown.</T>
        </Text>
      ) : null}
      {child.steps === null ? (
        <Text className="font-sans text-xs text-foreground-secondary">
          <T>No transcript yet.</T>
        </Text>
      ) : (
        <View className="gap-2 border-l border-border ps-3">
          {child.steps.map((step) => (
            <View key={step.index} className="gap-1">
              <Text className="font-t3-bold text-xs text-foreground-secondary">
                {stepLabel(step.type)}
                {step.status !== null && step.status !== "DONE"
                  ? ` · ${stepLabel(step.status)}`
                  : ""}
              </Text>
              {step.toolCalls.length === 0 ? null : (
                <Text selectable className="font-mono text-xs text-foreground">
                  {step.toolCalls.map((call) => `${call.name} ${call.input}`).join("\n")}
                </Text>
              )}
              {step.text === null ? null : (
                <Text selectable className="font-mono text-xs text-foreground">
                  {step.text}
                </Text>
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

function NativeChildSteering(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId: NodeId;
  readonly onSent: () => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(
    orchestrationEnvironment.steerNativeChild.permissionAtom(props.environmentId),
  );
  const steer = useAtomCommand(orchestrationEnvironment.steerNativeChild);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);

  const send = async () => {
    if (!allowed || sending || !message.trim()) return;
    setSending(true);
    setError(null);
    const result = await steer({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: props.subagentId, message: message.trim() },
    });
    setSending(false);
    if (result._tag === "Success") {
      setMessage("");
      props.onSent();
    } else if (result._tag === "Failure") {
      setError(gt("Could not send the message."));
    }
  };

  return (
    <View className="gap-2">
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <TextInput
        accessibilityLabel={gt("Message subagent")}
        placeholder={gt("Message this subagent…")}
        value={message}
        maxLength={16384}
        multiline
        editable={allowed && !sending}
        onChangeText={setMessage}
        className="rounded-lg border border-border p-3 font-sans text-sm text-foreground"
      />
      <Button
        label={sending ? gt("Working…") : gt("Send message")}
        tone="secondary"
        disabled={!allowed || sending || !message.trim()}
        onPress={() => void send()}
      />
    </View>
  );
}

function NativeChildStopControl(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId: NodeId;
  readonly supportsTaskActions: boolean;
  readonly authorityKey: string | null;
  readonly receipts: ReadonlyMap<ThreadTaskRequestId, ThreadTaskStopSummaryV1>;
  readonly taskRow: ThreadTasksRowV1 | null;
  readonly taskSelection: ThreadTaskRowSelectionV1 | null;
  readonly disposesNestedWork: boolean;
  readonly legacyStoppable: boolean;
  readonly onRefreshTranscript: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canApplyTaskAction = useThreadTaskActionPermission(
    props.supportsTaskActions ? props.environmentId : null,
    props.taskSelection,
  );
  const currentPendingKey =
    props.taskSelection === null
      ? null
      : threadTaskSelectionPendingKey(props.environmentId, props.threadId, props.taskSelection);
  const [lastSubmitted, setLastSubmitted] = useState<{
    readonly authorityKey: string;
    readonly pendingKey: string;
    readonly selection: ThreadTaskRowSelectionV1;
  } | null>(null);
  const lastSubmittedMatchesAuthority =
    props.authorityKey !== null && lastSubmitted?.authorityKey === props.authorityKey;
  const currentFeedback = useThreadTaskActionFeedback(
    props.authorityKey === null ? null : currentPendingKey,
  );
  const lastFeedback = useThreadTaskActionFeedback(
    lastSubmittedMatchesAuthority ? lastSubmitted.pendingKey : null,
  );
  const rawTaskFeedback = currentFeedback ?? lastFeedback;
  const taskFeedback =
    rawTaskFeedback?.kind === "receipt"
      ? {
          ...rawTaskFeedback,
          receipt: resolveLatestThreadTaskReceipt(props.receipts, rawTaskFeedback.receipt),
        }
      : rawTaskFeedback;
  const taskPending = useThreadTaskActionPending(
    currentPendingKey ?? (lastSubmittedMatchesAuthority ? lastSubmitted.pendingKey : null),
  );
  const applyTaskAction = useApplyThreadTaskAction();

  // Older servers check orchestration operate scope independently of steerNativeChild.
  const canInterruptLegacy = useEnvironmentScope(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn);
  const [legacyStopping, setLegacyStopping] = useState(false);
  const [legacyError, setLegacyError] = useState<string | null>(null);

  const disposesNestedWork = props.disposesNestedWork;
  const showTaskStopButton =
    props.supportsTaskActions && props.taskSelection !== null && canApplyTaskAction;
  const showLegacyStopButton =
    !props.supportsTaskActions && props.legacyStoppable && canInterruptLegacy;

  const rowOutcome = props.taskRow?.stop?.outcome ?? null;
  const retryAction = props.supportsTaskActions
    ? resolveThreadTaskRetryAction({
        capturedSelection: lastSubmittedMatchesAuthority
          ? lastSubmitted.selection
          : props.taskSelection,
        feedback: taskFeedback,
        rowOutcome,
      })
    : null;
  const canRetryTaskAction = useThreadTaskActionPermission(
    props.supportsTaskActions ? props.environmentId : null,
    retryAction?.selection ?? null,
  );
  const showRetryButton =
    props.supportsTaskActions &&
    props.authorityKey !== null &&
    retryAction !== null &&
    canRetryTaskAction &&
    !taskPending;
  const feedbackNotice =
    rowOutcome !== null
      ? {
          text: threadTaskOutcomeLabel(rowOutcome, messages),
          danger:
            rowOutcome.state === "failed" ||
            rowOutcome.state === "refused" ||
            rowOutcome.state === "unsupported",
        }
      : taskFeedback !== null
        ? {
            text: threadTaskFeedbackMessage(taskFeedback, messages),
            danger:
              taskFeedback.kind === "error" ||
              (taskFeedback.kind === "receipt" &&
                (classifyThreadTaskStopSummary(taskFeedback.receipt) === "failed" ||
                  classifyThreadTaskStopSummary(taskFeedback.receipt) === "refused" ||
                  classifyThreadTaskStopSummary(taskFeedback.receipt) === "unsupported")),
          }
        : legacyError !== null
          ? { text: legacyError, danger: true }
          : null;
  const userSubmittedStop =
    lastSubmittedMatchesAuthority || taskFeedback !== null || legacyError !== null;
  useAccessibilityAnnouncement(userSubmittedStop ? (feedbackNotice?.text ?? null) : null);

  if (!showTaskStopButton && !showLegacyStopButton && !showRetryButton && feedbackNotice === null) {
    return null;
  }

  const stop = async () => {
    if (props.supportsTaskActions) {
      const selection = props.taskSelection;
      if (selection === null || props.authorityKey === null || taskPending) return;
      setLastSubmitted({
        authorityKey: props.authorityKey,
        pendingKey: threadTaskSelectionPendingKey(props.environmentId, props.threadId, selection),
        selection,
      });
      const outcome = await applyTaskAction({
        environmentId: props.environmentId,
        threadId: props.threadId,
        selection,
      });
      if (outcome.kind === "receipt") {
        props.onRefreshTranscript();
      }
      return;
    }
    if (!showLegacyStopButton || legacyStopping) return;
    setLegacyStopping(true);
    setLegacyError(null);
    const result = await interrupt({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: props.subagentId },
    });
    setLegacyStopping(false);
    if (result._tag === "Failure") {
      setLegacyError(gt("Could not stop the subagent."));
    } else {
      props.onRefreshTranscript();
    }
  };

  const retryStop = async () => {
    if (
      !props.supportsTaskActions ||
      props.authorityKey === null ||
      retryAction === null ||
      retryAction.selection.kind !== "row" ||
      !canRetryTaskAction ||
      taskPending
    )
      return;
    setLastSubmitted({
      authorityKey: props.authorityKey,
      pendingKey: threadTaskSelectionPendingKey(
        props.environmentId,
        props.threadId,
        retryAction.selection,
      ),
      selection: retryAction.selection,
    });
    const outcome = await applyTaskAction({
      environmentId: props.environmentId,
      threadId: props.threadId,
      selection: retryAction.selection,
      ...(retryAction.mode === "replay" ? { requestId: retryAction.requestId } : {}),
    });
    if (outcome.kind === "receipt") {
      props.onRefreshTranscript();
    }
  };

  const buttonLabel =
    props.supportsTaskActions && props.taskSelection !== null
      ? taskPending
        ? threadTaskActionBusyLabel(props.taskSelection.action, messages)
        : props.taskSelection.action === "stopNativeChild"
          ? gt("Stop subagent")
          : threadTaskActionLabel(props.taskSelection.action, messages)
      : legacyStopping
        ? gt("Stopping…")
        : gt("Stop subagent");

  const disposesNote = disposesNestedWork ? threadTaskNativeDisposesNestedWorkNote(messages) : null;

  return (
    <View className="gap-2">
      {feedbackNotice !== null ? (
        <Text
          accessibilityRole={feedbackNotice.danger ? "alert" : undefined}
          accessibilityLiveRegion="polite"
          className={
            feedbackNotice.danger
              ? "text-sm text-danger-foreground"
              : "text-sm text-foreground-secondary"
          }
        >
          {feedbackNotice.text}
        </Text>
      ) : null}
      {showTaskStopButton && disposesNote !== null ? (
        <Text className="text-xs text-foreground-secondary">{disposesNote}</Text>
      ) : null}
      {showTaskStopButton || showLegacyStopButton ? (
        <Button
          label={buttonLabel}
          tone="danger"
          disabled={props.supportsTaskActions ? taskPending : legacyStopping}
          onPress={() => void stop()}
        />
      ) : null}
      {showRetryButton ? (
        <Button label={gt("Try again")} tone="secondary" onPress={() => void retryStop()} />
      ) : null}
    </View>
  );
}
