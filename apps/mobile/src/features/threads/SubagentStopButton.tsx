import { useAtomValue } from "@effect/atom-react";
import { isActiveSubagentStatus } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  classifyThreadTaskStopSummary,
  findThreadTaskRowForSubagent,
  selectThreadTaskAction,
  threadTaskSelectionPendingKey,
} from "@t3tools/client-runtime/state/thread-tasks";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2Subagent,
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
  threadTaskReceiptSummaryLabel,
} from "./threadTasksPresentation";

export function SubagentStopButton(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly className?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const config = useEnvironmentServerConfig(props.environmentId);
  const supportsTaskActions = config?.environment.capabilities.threadTaskActionsV1 === true;
  const active = isActiveSubagentStatus(props.subagent.status);

  // Mount a narrow targeted Tasks subscription only while an active subagent row is rendered.
  const tasks = useTargetedThreadTasks(
    supportsTaskActions && active
      ? {
          environmentId: props.environmentId,
          threadId: props.subagent.threadId,
          targets: [{ kind: "subagent", taskId: props.subagent.id }],
        }
      : null,
  );
  const taskRow =
    supportsTaskActions && active
      ? findThreadTaskRowForSubagent(tasks.view, props.subagent.id)
      : null;
  const taskAction = taskRow === null ? null : selectThreadTaskAction(tasks.state, taskRow.key);
  const taskSelection = taskAction?.selection ?? null;
  const canApplyTaskAction = useThreadTaskActionPermission(
    supportsTaskActions ? props.environmentId : null,
    taskSelection,
  );
  const taskPendingKey =
    taskSelection === null
      ? null
      : threadTaskSelectionPendingKey(props.environmentId, taskSelection);
  const taskPending = useThreadTaskActionPending(taskPendingKey);
  const applyTaskAction = useApplyThreadTaskAction();

  // Legacy path (older servers without threadTaskActionsV1): separate workflow vs subagent permissions.
  const legacyTarget = supportsTaskActions ? null : resolveSubagentStopTarget(props.subagent);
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

  if (supportsTaskActions) {
    if (taskSelection === null || !canApplyTaskAction) return null;
  } else {
    const canStopLegacy =
      legacyTarget !== null &&
      (legacyTarget.kind === "workflow" ? canStopWorkflowLegacy : canInterruptSubagentLegacy);
    if (legacyTarget === null || !canStopLegacy) return null;
  }

  const workflow = supportsTaskActions
    ? taskSelection?.action === "stopWorkflow" || props.subagent.workflow !== undefined
    : legacyTarget?.kind === "workflow";
  const stopping = supportsTaskActions ? taskPending : legacyStopping;
  const label =
    props.subagent.workflow?.name ??
    resolveSubagentRowPresentation(props.subagent, false, messages).title;

  const stop = async () => {
    if (supportsTaskActions) {
      if (taskSelection === null || taskPending) return;
      const outcome = await applyTaskAction({
        environmentId: props.environmentId,
        threadId: props.subagent.threadId,
        selection: taskSelection,
      });
      if (outcome.kind === "error") {
        Dialog.alert(
          workflow ? gt("Could not stop workflow") : gt("Could not stop agent"),
          threadTaskFeedbackMessage({ kind: "error", reason: outcome.reason }, messages),
        );
      } else if (outcome.kind === "receipt") {
        const status = classifyThreadTaskStopSummary(outcome.receipt);
        if (status !== "confirmed" && status !== "accepted") {
          Dialog.alert(
            workflow ? gt("Workflow stop update") : gt("Agent stop update"),
            threadTaskReceiptSummaryLabel(outcome.receipt, messages),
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

  return (
    <View className={props.className}>
      <IconButton
        icon="stop.fill"
        variant="danger"
        accessibilityLabel={
          workflow
            ? stopping
              ? gt("Stopping workflow {label}", { label })
              : gt("Stop workflow {label}", { label })
            : stopping
              ? gt("Stopping agent {label}", { label })
              : gt("Stop agent {label}", { label })
        }
        disabled={stopping}
        onPress={() => void stop()}
      />
    </View>
  );
}
