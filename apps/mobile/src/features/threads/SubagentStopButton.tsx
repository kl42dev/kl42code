import { useAtomValue } from "@effect/atom-react";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  classifyThreadTaskStopSummary,
  resolveExactSubagentTaskAction,
  subagentTaskTargetSubtype,
  threadTaskSelectionPendingKey,
  type ThreadTasksState,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type ThreadTaskAction,
  type ThreadTaskGeneration,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { useEnvironmentServerConfig } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import {
  useApplyThreadTaskAction,
  useResolveThreadTaskReceiptOutcome,
  useTargetedThreadTasks,
  useThreadTaskActionPending,
  useThreadTaskActionPermission,
} from "../../state/threadTasks";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  resolveSubagentRowPresentation,
  resolveSubagentStopTarget,
} from "./threadAgentsPresentation";
import {
  threadTaskFeedbackMessage,
  threadTaskOutcomeLabel,
  threadTaskReceiptSummaryLabel,
} from "./threadTasksPresentation";

function exactActionAccessibilityLabel(
  action: ThreadTaskAction,
  label: string,
  stopping: boolean,
  gt: ReturnType<typeof useGT>,
): string {
  switch (action) {
    case "removeQueuedDelegate":
    case "removeQueuedRemoteDelegate":
      return stopping ? gt("Removing {label}", { label }) : gt("Remove {label}", { label });
    case "cancelDelegateStart":
    case "cancelRemoteDelegateStart":
      return stopping ? gt("Cancelling {label}", { label }) : gt("Cancel {label}", { label });
    case "stopWorkflow":
      return stopping
        ? gt("Stopping workflow {label}", { label })
        : gt("Stop workflow {label}", { label });
    default:
      return stopping
        ? gt("Stopping agent {label}", { label })
        : gt("Stop agent {label}", { label });
  }
}

export function SubagentStopButton(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  /** Same-observation generation proved by the subagent projection; absent until WP1b/WP2b. */
  readonly provenGeneration?: ThreadTaskGeneration | null;
  /** Batched Tasks state provided by a windowed list owner so rows do not fan out per-agent RPCs. */
  readonly batchedTasksState?: ThreadTasksState;
  readonly className?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const config = useEnvironmentServerConfig(props.environmentId);
  const supportsTaskActions = config?.environment.capabilities.threadTaskActionsV1 === true;
  const active = isActiveSubagentStatus(props.subagent.status);
  // Exact Stop requires generation proof from the same observation as the rendered row.
  const useExactStop = supportsTaskActions && props.provenGeneration != null;

  const ownTasks = useTargetedThreadTasks(
    props.batchedTasksState === undefined && useExactStop && active
      ? {
          environmentId: props.environmentId,
          threadId: props.subagent.threadId,
          targets: [{ kind: "subagent", taskId: props.subagent.id }],
        }
      : null,
  );
  const tasksState = props.batchedTasksState ?? ownTasks.state;
  const taskAction =
    useExactStop && active
      ? resolveExactSubagentTaskAction(tasksState, {
          environmentId: props.environmentId,
          threadId: props.subagent.threadId,
          taskId: props.subagent.id,
          subtype: subagentTaskTargetSubtype(props.subagent),
          provenGeneration: props.provenGeneration,
          status: props.subagent.status,
          runId: props.subagent.runId,
          driver: props.subagent.driver,
        })
      : null;
  const taskSelection = taskAction?.selection ?? null;
  const canApplyTaskAction = useThreadTaskActionPermission(
    useExactStop ? props.environmentId : null,
    taskSelection,
  );
  const taskPendingKey =
    taskSelection === null
      ? null
      : threadTaskSelectionPendingKey(props.environmentId, props.subagent.threadId, taskSelection);
  const taskPending = useThreadTaskActionPending(taskPendingKey);
  const applyTaskAction = useApplyThreadTaskAction();
  const resolveReceiptOutcome = useResolveThreadTaskReceiptOutcome();

  // Legacy path when exact Stop is unavailable or lacks generation proof.
  const legacyTarget = useExactStop ? null : resolveSubagentStopTarget(props.subagent);
  const canStopWorkflowLegacy = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const canInterruptSubagentLegacy = useEnvironmentScope(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const [legacyStopping, setLegacyStopping] = useState(false);

  if (useExactStop) {
    if (taskSelection === null || !canApplyTaskAction) return null;
  } else {
    const canStopLegacy =
      legacyTarget !== null &&
      (legacyTarget.kind === "workflow" ? canStopWorkflowLegacy : canInterruptSubagentLegacy);
    if (legacyTarget === null || !canStopLegacy) return null;
  }

  const workflow = useExactStop
    ? taskSelection?.action === "stopWorkflow"
    : legacyTarget?.kind === "workflow";
  const stopping = useExactStop ? taskPending : legacyStopping;
  const label =
    props.subagent.workflow?.name ??
    resolveSubagentRowPresentation(props.subagent, false, messages).title;

  const stop = async () => {
    if (useExactStop) {
      if (taskSelection === null || taskPending) return;
      const outcome = await applyTaskAction({
        environmentId: props.environmentId,
        threadId: props.subagent.threadId,
        selection: taskSelection,
        expectedAccessKey: taskAction?.expectedAccessKey ?? null,
        ...(taskAction?.row.sourceKey === undefined ? {} : { sourceKey: taskAction.row.sourceKey }),
      });
      if (outcome.kind === "ambiguous") {
        Dialog.alert(
          workflow ? gt("Workflow stop update") : gt("Agent stop update"),
          threadTaskFeedbackMessage(
            { kind: "ambiguous", request: outcome.request, reason: outcome.reason },
            messages,
          ),
        );
      } else if (outcome.kind === "error") {
        const errorTitle =
          taskSelection.action === "removeQueuedDelegate" ||
          taskSelection.action === "removeQueuedRemoteDelegate"
            ? gt("Could not remove agent")
            : taskSelection.action === "cancelDelegateStart" ||
                taskSelection.action === "cancelRemoteDelegateStart"
              ? gt("Could not cancel agent")
              : workflow
                ? gt("Could not stop workflow")
                : gt("Could not stop agent");
        Dialog.alert(
          errorTitle,
          threadTaskFeedbackMessage({ kind: "error", reason: outcome.reason }, messages),
        );
      } else if (outcome.kind === "receipt") {
        const status = classifyThreadTaskStopSummary(outcome.receipt);
        if (status !== "confirmed" && status !== "accepted") {
          const resolved = await resolveReceiptOutcome({
            environmentId: props.environmentId,
            threadId: props.subagent.threadId,
            receipt: outcome.receipt,
            row: taskAction?.row ?? null,
            selection: taskSelection,
            expectedAccessKey: outcome.authorityKey,
          });
          if (resolved.kind === "discarded") return;
          Dialog.alert(
            workflow ? gt("Workflow stop update") : gt("Agent stop update"),
            resolved.kind === "outcome"
              ? threadTaskOutcomeLabel(resolved.outcome, messages)
              : threadTaskReceiptSummaryLabel(outcome.receipt, messages, {
                  action: taskSelection.action,
                }),
          );
        }
      }
      return;
    }
    if (legacyTarget === null || legacyStopping) return;
    setLegacyStopping(true);
    const result = await (legacyTarget.kind === "workflow"
      ? stopWorkflow({ environmentId: props.environmentId, input: legacyTarget.input })
      : interruptTurn({ environmentId: props.environmentId, input: legacyTarget.input }));
    setLegacyStopping(false);
    if (result._tag === "Failure") {
      Dialog.alert(workflow ? gt("Could not stop workflow") : gt("Could not stop agent"));
    }
  };

  const accessibilityLabel =
    useExactStop && taskSelection !== null
      ? exactActionAccessibilityLabel(taskSelection.action, label, stopping, gt)
      : workflow
        ? stopping
          ? gt("Stopping workflow {label}", { label })
          : gt("Stop workflow {label}", { label })
        : stopping
          ? gt("Stopping agent {label}", { label })
          : gt("Stop agent {label}", { label });

  return (
    <View className={props.className}>
      <IconButton
        icon="stop.fill"
        variant="danger"
        accessibilityLabel={accessibilityLabel}
        disabled={stopping}
        onPress={() => void stop()}
      />
    </View>
  );
}
