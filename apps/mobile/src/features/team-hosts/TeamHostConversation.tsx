import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  type TeamHostWorkspaceView,
  type ToolkitPolicySummaryObservation,
} from "@t3tools/client-runtime/relay/team-host-settings";
import type { OrchestrationV2ThreadProjection, ThreadId } from "@t3tools/contracts";
import { managedRecoveryPresentation } from "@t3tools/client-runtime/managed-provider-host";
import { THREAD_STATUS_TEXT } from "@t3tools/client-runtime/state/thread-activity-announcement";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { memo, useContext, useMemo, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { useAccessibilityAnnouncement } from "../../components/ui/useAccessibilityAnnouncement";
import { cn } from "../../lib/cn";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { AgentToolsSection } from "../threads/AgentToolsSection";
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

/**
 * The user's words sit in a bubble on the right; the agent's read as markdown. Links and files stay
 * inert because they would resolve against the host's environment, not this device.
 */
export const TeamHostMessageRow = memo(function TeamHostMessageRow({
  message,
}: {
  readonly message: Message;
}) {
  const gt = useGT();
  const styles = useMarkdownPreviewStyles();
  if (message.role === "user") {
    return (
      <View className="max-w-[88%] self-end rounded-2xl bg-user-bubble px-3.5 py-2.5">
        <Text
          selectable
          accessibilityLabel={`${gt("User")}, ${message.text}`}
          className="text-base text-user-bubble-foreground"
        >
          {message.text}
        </Text>
      </View>
    );
  }
  if (message.role === "system") {
    return (
      <Text
        selectable
        accessibilityLabel={`${gt("System")}, ${message.text}`}
        className="px-2 text-center text-xs text-foreground-muted"
      >
        {message.text}
      </Text>
    );
  }
  return (
    <View className="gap-1">
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {gt("Assistant")}
      </Text>
      <SelectableMarkdownText markdown={message.text} textStyle={styles.nativeTextStyle} />
    </View>
  );
});

/** Messages with words to show; an empty streaming placeholder is covered by the run status. */
export function visibleTeamHostMessages(messages: ReadonlyArray<Message>) {
  return messages.filter((message) => message.text.trim() !== "");
}

/** The agent's current state as the host reports it. Nothing shows when no run needs attention. */
export function TeamHostRunStatusLine({
  projection,
}: {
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
                ? gt("Waiting for approval on the host")
                : status.kind === "input"
                  ? m(THREAD_STATUS_TEXT.input)
                  : status.kind === "failed"
                    ? m(THREAD_STATUS_TEXT.failed)
                    : (recovery?.status ?? null);
  useAccessibilityAnnouncement(label);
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
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof send>> | null>(null);
  const canSubmit = thread !== null && !sending && message.trim() !== "";
  const submit = async () => {
    if (!thread || sending || !message.trim()) return;
    setSending(true);
    setResult(null);
    try {
      const outcome = await send(thread, message.trim());
      if (outcome === "sent") setMessage("");
      setResult(outcome);
    } catch {
      setResult("unconfirmed");
    } finally {
      setSending(false);
    }
  };
  const error =
    result === "unconfirmed"
      ? gt("Could not confirm the message. Check the thread before retrying.")
      : result === "unavailable" && thread
        ? gt("Could not send the message.")
        : null;
  useAccessibilityAnnouncement(error);
  return (
    <View className="gap-2">
      {error ? (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row items-end gap-2">
        <AppTextInput
          accessibilityLabel={gt("Message")}
          placeholder={gt("Message")}
          multiline
          className="max-h-36 min-h-12 flex-1 py-2.5"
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
