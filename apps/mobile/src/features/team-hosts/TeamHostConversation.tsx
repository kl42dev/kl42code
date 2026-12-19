import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  type TeamHostWorkspaceView,
  type ToolkitPolicySummaryObservation,
} from "@t3tools/client-runtime/relay/team-host-settings";
import type { OrchestrationV2ThreadProjection, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { AgentToolsSection } from "../threads/AgentToolsSection";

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

export function TeamHostMessageRow({ message }: { readonly message: Message }) {
  const gt = useGT();
  return (
    <View className="gap-1 rounded-lg border border-border-subtle p-2">
      <Text className="text-xs text-foreground-muted">
        {message.role === "assistant"
          ? gt("Assistant")
          : message.role === "user"
            ? gt("User")
            : gt("System")}
      </Text>
      <Text selectable className="text-sm text-foreground">
        {message.text}
      </Text>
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
  const submit = async () => {
    if (!thread || sending || !message.trim()) return;
    setSending(true);
    setResult(null);
    const outcome = await send(thread, message.trim());
    if (outcome === "sent") setMessage("");
    setResult(outcome);
    setSending(false);
  };
  return (
    <View className="gap-2">
      <Text className="text-sm text-foreground">{gt("Message")}</Text>
      <AppTextInput
        accessibilityLabel={gt("Message")}
        multiline
        className="max-h-36 min-h-20 rounded-xl bg-card px-3 py-2 text-base text-foreground"
        value={message}
        onChangeText={setMessage}
        editable={!sending}
      />
      {result === "unconfirmed" ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {gt("Could not confirm the message. Check the thread before retrying.")}
        </Text>
      ) : result === "unavailable" && thread ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {gt("Try again")}
        </Text>
      ) : null}
      <Button
        size="compact"
        tone="primary"
        disabled={!thread || sending || !message.trim()}
        label={gt("Send")}
        onPress={() => void submit()}
      />
    </View>
  );
}
