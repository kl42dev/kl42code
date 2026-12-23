import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  teamHostApprovalChoices,
  teamHostLiveApprovals,
  teamHostStoppableRun,
  type TeamHostActionResult,
  type TeamHostWorkspaceView,
  type ToolkitPolicySummaryObservation,
} from "@t3tools/client-runtime/relay/team-host-settings";
import type {
  OrchestrationV2ThreadProjection,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { managedRecoveryPresentation } from "@t3tools/client-runtime/managed-provider-host";
import {
  presentRunStop,
  type RunStopPresentation,
} from "@t3tools/client-runtime/state/thread-execution";
import { THREAD_STATUS_TEXT } from "@t3tools/client-runtime/state/thread-activity-announcement";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { memo, useContext, useMemo, useRef, useState } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { useAccessibilityAnnouncement } from "../../components/ui/useAccessibilityAnnouncement";
import { cn } from "../../lib/cn";
import { AgentToolsSection } from "../threads/AgentToolsSection";
import { PendingApprovalCard } from "../threads/PendingApprovalCard";
import { teamHostRunStatus } from "./teamHostRunStatus";

type Message = OrchestrationV2ThreadProjection["messages"][number];

const EMPTY_TEAM_HOST_TOOLS_SUMMARY_ATOM = Atom.make<ToolkitPolicySummaryObservation>(
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
).pipe(Atom.withLabel("team-host-tools-summary:empty"));

/** The open thread's projection, only while the host is connected so a dropped lease shows nothing stale. */
export function useTeamHostThread(workspace: TeamHostWorkspaceView, threadId: ThreadId) {
  const result = useAtomValue(workspace.thread(threadId));
  const connected = workspace.phase === "connected";
  return {
    connected,
    failed: result._tag === "Failure",
    projection: connected && result._tag === "Success" ? result.value : null,
  };
}

// Native markdown may load remote images and device files embedded in host replies.
export const TeamHostMessageRow = memo(function TeamHostMessageRow({
  message,
}: {
  readonly message: Message;
}) {
  const gt = useGT();
  const body = message.text.trim() ? message.text : gt("Attachment");
  if (message.role === "user") {
    return (
      <View className="max-w-[88%] self-end rounded-2xl bg-user-bubble px-3.5 py-2.5">
        <Text
          selectable
          accessibilityLabel={`${gt("User")}, ${body}`}
          className="text-base text-user-bubble-foreground"
        >
          {body}
        </Text>
      </View>
    );
  }
  if (message.role === "system") {
    return (
      <Text
        selectable
        accessibilityLabel={`${gt("System")}, ${body}`}
        className="px-2 text-center text-xs text-foreground-muted"
      >
        {body}
      </Text>
    );
  }
  return (
    <View className="gap-1">
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {gt("Assistant")}
      </Text>
      <Text selectable className="text-base leading-6 text-foreground">
        {body}
      </Text>
    </View>
  );
});

export function visibleTeamHostMessages(messages: ReadonlyArray<Message>) {
  return messages.filter((message) => message.text.trim() !== "" || message.attachments.length > 0);
}

/** The agent's current state as the host reports it. Nothing shows when no run needs attention. */
function TeamHostRunStatusLine({
  projection,
  reviewingApproval,
}: {
  readonly reviewingApproval: boolean;
  readonly projection: OrchestrationV2ThreadProjection;
}) {
  const gt = useGT();
  const m = useMessages();
  const status = useMemo(() => teamHostRunStatus(projection), [projection]);
  const recovery =
    status?.kind === "recovery" ? managedRecoveryPresentation(status.recovery, m) : null;
  const label =
    status === null
      ? null
      : status.kind === "queued"
        ? gt("Queued", { $context: "Tasks delegate status" })
        : status.kind === "starting"
          ? gt("Starting…")
          : status.kind === "working"
            ? m(THREAD_STATUS_TEXT.working)
            : status.kind === "waiting"
              ? gt("Waiting")
              : status.kind === "approval"
                ? reviewingApproval
                  ? m(THREAD_STATUS_TEXT.approval)
                  : gt("Waiting for approval on the host")
                : status.kind === "input"
                  ? m(THREAD_STATUS_TEXT.input)
                  : status.kind === "failed"
                    ? m(THREAD_STATUS_TEXT.failed)
                    : (recovery?.status ?? null);
  useAccessibilityAnnouncement(label, { skipInitial: true });
  if (status === null || label === null) return null;
  const detail =
    status.kind === "failed" ? status.detail : status.kind === "recovery" ? recovery?.reason : null;
  return (
    <View accessibilityLiveRegion="polite" className="gap-0.5 px-1">
      <View className="flex-row items-center gap-2">
        <View
          className={cn(
            "size-2 shrink-0 rounded-full",
            status.kind === "failed"
              ? "bg-danger-foreground"
              : status.kind === "approval" ||
                  status.kind === "input" ||
                  status.kind === "waiting" ||
                  status.kind === "recovery"
                ? "bg-warning-foreground"
                : "bg-adaptive-indigo-600-300",
          )}
        />
        <Text
          className={cn(
            "min-w-0 shrink text-sm font-t3-medium",
            status.kind === "failed" ? "text-danger-foreground" : "text-foreground",
          )}
        >
          {label}
        </Text>
      </View>
      {detail ? (
        <Text selectable numberOfLines={3} className="pl-4 text-xs text-foreground-muted">
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

type Respond = NonNullable<TeamHostWorkspaceView["respond"]>;
type Stop = NonNullable<TeamHostWorkspaceView["stop"]>;

/**
 * Live approval review and Stop for a trusted operator. Viewers and lost leases get no controls;
 * each action is re-checked against the host's latest projection before it is sent.
 */
export function TeamHostRunControls({
  keyboardHeight = 0,
  workspace,
  projection,
}: {
  readonly keyboardHeight?: number;
  readonly workspace: TeamHostWorkspaceView;
  readonly projection: OrchestrationV2ThreadProjection;
}) {
  const runStop = useMemo(() => presentRunStop(projection), [projection]);
  const approvals = useMemo(() => teamHostLiveApprovals(projection), [projection]);
  const runId = useMemo(() => teamHostStoppableRun(projection), [projection]);
  const canOperate = workspace.phase === "connected" && workspace.canSend;
  const { respond, stop } = workspace;
  const threadId = projection.thread.id;
  return (
    <>
      <TeamHostRunStatusLine
        projection={projection}
        reviewingApproval={canOperate && !!respond && approvals.length > 0}
      />
      {respond && approvals.length > 0 ? (
        <TeamHostApprovals
          approvals={approvals}
          keyboardHeight={keyboardHeight}
          canOperate={canOperate}
          respond={respond}
          threadId={threadId}
        />
      ) : null}
      {stop && runId !== null ? (
        <TeamHostStopRun
          key={runId}
          hostState={runStop?.runId === runId ? runStop.state : null}
          canOperate={canOperate}
          runId={runId}
          stop={stop}
          threadId={threadId}
        />
      ) : null}
    </>
  );
}

function TeamHostApprovals({
  keyboardHeight,
  approvals,
  canOperate,
  respond,
  threadId,
}: {
  readonly keyboardHeight: number;
  readonly approvals: ReturnType<typeof teamHostLiveApprovals>;
  readonly canOperate: boolean;
  readonly respond: Respond;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const { height } = useWindowDimensions();
  const [selectedId, setSelectedId] = useState<RuntimeRequestId | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<{
    readonly requestId: RuntimeRequestId;
    readonly result: TeamHostActionResult;
  } | null>(null);
  const responding = useRef(false);
  const index = Math.max(
    0,
    approvals.findIndex((approval) => approval.requestId === selectedId),
  );
  const approval = approvals[index]!;
  const choices = teamHostApprovalChoices(approval);
  const result = outcome?.requestId === approval.requestId ? outcome.result : null;
  // The host can replace the card before acknowledging its answer.
  const respondingId = submitting || result === "sent" ? approval.requestId : null;
  const error =
    result === "stale"
      ? gt("This request changed on the host. Review it again.")
      : result === "rejected"
        ? gt("The host did not accept this answer.")
        : result === "unconfirmed"
          ? gt("Could not confirm the answer. Check the thread before retrying.")
          : result === "unavailable"
            ? gt("Could not send the answer.")
            : null;
  useAccessibilityAnnouncement(error);
  const select = (next: number) => {
    setSelectedId(approvals[next]?.requestId ?? null);
  };
  return (
    <View className="gap-2">
      {approvals.length > 1 ? (
        <View className="flex-row items-center justify-between gap-2">
          <IconButton
            icon="chevron.left"
            accessibilityLabel={gt("Previous approval")}
            disabled={respondingId !== null || index === 0}
            onPress={() => select(index - 1)}
          />
          <Text
            accessibilityLiveRegion="polite"
            className="min-w-0 shrink text-center text-sm font-t3-medium text-foreground"
          >
            {gt("Approval {current} of {total}", {
              current: index + 1,
              total: approvals.length,
            })}
          </Text>
          <IconButton
            icon="chevron.right"
            accessibilityLabel={gt("Next approval")}
            disabled={respondingId !== null || index === approvals.length - 1}
            onPress={() => select(index + 1)}
          />
        </View>
      ) : null}
      <ScrollView
        key={approval.requestId}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        style={{ maxHeight: Math.min(360, Math.max(100, (height - keyboardHeight) * 0.4)) }}
      >
        <PendingApprovalCard
          canOperateThread={canOperate}
          approval={{
            ...approval,
            options: choices.map((choice) => ({
              decision: choice.decision,
              label:
                choice.label ??
                (choice.decision === "accept"
                  ? gt("Allow once")
                  : choice.decision === "cancel"
                    ? gt("Cancel")
                    : gt("Deny")),
              ...(choice.warning === undefined ? {} : { warning: choice.warning }),
            })),
          }}
          respondingApprovalId={respondingId}
          onRespond={async (requestId, decision) => {
            if (
              responding.current ||
              (decision !== "accept" && decision !== "decline" && decision !== "cancel")
            )
              return;
            responding.current = true;
            setSubmitting(true);
            setOutcome(null);
            let next: TeamHostActionResult;
            try {
              next = await respond(threadId, requestId, decision);
            } catch {
              next = "unconfirmed";
            }
            responding.current = false;
            setSubmitting(false);
            setOutcome({ requestId, result: next });
          }}
        />
      </ScrollView>
      {error ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="px-1 text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function TeamHostStopRun({
  hostState,
  canOperate,
  runId,
  stop,
  threadId,
}: {
  readonly hostState: RunStopPresentation["state"] | null;
  readonly canOperate: boolean;
  readonly runId: RunId;
  readonly stop: Stop;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const stopping = useRef(false);
  const [state, setState] = useState<"idle" | "stopping" | TeamHostActionResult>("idle");
  const error =
    hostState === "unresponsive" || state === "rejected"
      ? gt("The host could not stop this run.")
      : state === "stale"
        ? gt("The run already changed on the host.")
        : state === "unconfirmed"
          ? gt("Could not confirm the stop. Check the thread before retrying.")
          : state === "unavailable"
            ? gt("Could not stop the run.")
            : null;
  useAccessibilityAnnouncement(error);
  const submit = async () => {
    if (stopping.current) return;
    stopping.current = true;
    setState("stopping");
    try {
      setState(await stop(threadId, runId));
    } catch {
      setState("unconfirmed");
    }
    stopping.current = false;
  };
  // A sent stop stays disabled until the run settles and this control unmounts.
  const busy =
    hostState === "stopping" || (hostState === null && (state === "stopping" || state === "sent"));
  return (
    <View className="gap-1">
      <Button
        tone="danger"
        label={busy ? gt("Stopping…") : gt("Stop")}
        accessibilityLabel={busy ? gt("Stopping…") : gt("Stop the current run")}
        disabled={!canOperate || busy || hostState === "unresponsive"}
        onPress={() => void submit()}
      />
      {error ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="px-1 text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export function TeamHostThreadTools({
  workspace,
  threadId,
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly threadId: ThreadId;
}) {
  const registry = useContext(RegistryContext);
  const connected = workspace.phase === "connected";
  const toolsTarget = useAtomValue(workspace.toolsTarget(threadId));
  const attributionUnavailable = toolsTarget.kind === "unattributable";
  const isNativeChild = toolsTarget.kind !== "self";
  const targetThreadId =
    toolsTarget.kind === "unattributable" ? threadId : toolsTarget.targetThreadId;
  const toolsKey = `${workspace.key}:${threadId}:${attributionUnavailable ? "unknown" : targetThreadId}`;
  const [expandedToolsKey, setExpandedToolsKey] = useState<string | null>(null);
  const toolsExpanded = expandedToolsKey === toolsKey;
  const toolsAtom = workspace.tools(
    threadId,
    connected && !attributionUnavailable && toolsExpanded,
  );
  const toolsState = useAtomValue(toolsAtom);
  const toolsSummaryAtom = connected
    ? workspace.toolsSummary(threadId)
    : EMPTY_TEAM_HOST_TOOLS_SUMMARY_ATOM;
  const collapsedToolsSummary = useAtomValue(toolsSummaryAtom).summary;
  if (!connected) return null;
  return (
    <AgentToolsSection
      key={toolsKey}
      state={toolsState}
      expanded={toolsExpanded}
      onToggleExpanded={() =>
        setExpandedToolsKey((current) => (current === toolsKey ? null : toolsKey))
      }
      onRefresh={attributionUnavailable ? undefined : () => registry.refresh(toolsAtom)}
      collapsedSummary={collapsedToolsSummary}
      environmentLabel={workspace.label}
      isNativeChild={isNativeChild}
      attributionUnavailable={attributionUnavailable}
    />
  );
}

export function TeamHostReply({
  send,
  thread,
}: {
  readonly send: NonNullable<TeamHostWorkspaceView["send"]>;
  readonly thread: OrchestrationV2ThreadProjection["thread"] | null;
}) {
  const gt = useGT();
  const [message, setMessage] = useState("");
  const submitting = useRef(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof send>> | null>(null);
  const canSubmit = thread !== null && !sending && message.trim() !== "";
  const submit = async () => {
    if (!thread || submitting.current || !message.trim()) return;
    submitting.current = true;
    setSending(true);
    setResult(null);
    try {
      const outcome = await send(thread, message.trim());
      if (outcome === "sent") setMessage("");
      setResult(outcome);
    } catch {
      setResult("unconfirmed");
    }
    submitting.current = false;
    setSending(false);
  };
  const error =
    result === "unconfirmed"
      ? gt("Could not confirm the message. Check the thread before retrying.")
      : result === "unavailable"
        ? gt("Could not send the message.")
        : null;
  useAccessibilityAnnouncement(error);
  return (
    <View className="gap-2">
      {error ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="px-1 text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      <View className="flex-row items-end gap-2">
        <AppTextInput
          accessibilityLabel={gt("Message")}
          placeholder={gt("Message")}
          multiline
          className="max-h-36 min-h-12 min-w-0 flex-1 py-2.5"
          value={message}
          onChangeText={(text) => {
            setMessage(text);
            setResult(null);
          }}
          editable={!sending}
        />
        <IconButton
          variant="primary"
          icon="arrow.up"
          accessibilityLabel={sending ? gt("Sending…") : gt("Send message")}
          disabled={!canSubmit}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}
