import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  type TeamHostWorkspaceView,
  type ToolkitPolicySummaryObservation,
} from "@t3tools/client-runtime/relay/team-host-settings";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { resolveThreadToolsTarget } from "@t3tools/client-runtime/state/thread-tools";
import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { AgentToolsSection } from "../../threads/AgentToolsSection";

const EMPTY_TEAM_HOST_TOOLS_SUMMARY_ATOM = Atom.make<ToolkitPolicySummaryObservation>(
  EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
).pipe(Atom.withLabel("team-host-tools-summary:empty"));

export function TeamHostWorkspace({
  workspace,
  close,
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly close: () => void;
}) {
  const gt = useGT();
  const [threadId, setThreadId] = useState<ThreadId | null>(null);
  const state = useAtomValue(workspace.shell);
  const shell = state._tag === "Success" ? state.value : null;
  const connected = workspace.phase === "connected";
  const status = {
    available: gt("Disconnected"),
    connecting: gt("Connecting…"),
    offline: gt("This device is offline."),
    retrying: gt("Cannot reach the host. Check your LAN or NetBird connection."),
    denied: gt("Team access was denied. Refresh your grants or contact an administrator."),
    "proof-invalid": gt(
      "Device proof was rejected. Refresh team servers and reconnect to try again.",
    ),
    "relay-internal": gt(
      "The relay reported an internal error. Refresh team servers and try again.",
    ),
    unavailable: gt("The host could not be verified or reached. Check the approved HTTPS route."),
  };

  return (
    <View className="gap-3 border-t border-border-subtle pt-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-sm font-t3-semibold text-foreground">
          {workspace.teamLabel ? `${workspace.label} · ${workspace.teamLabel}` : workspace.label}
        </Text>
        <Button size="compact" onPress={close} label={gt("Back to team servers")} />
      </View>
      {workspace.send === null ? (
        <Text className="text-xs text-foreground-muted">{gt("Viewer · Read only")}</Text>
      ) : null}
      {!connected ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {status[workspace.phase]}
        </Text>
      ) : null}
      {threadId ? (
        <>
          <Button size="compact" onPress={() => setThreadId(null)} label={gt("Back to threads")} />
          <ThreadConversation
            key={threadId}
            threadId={threadId}
            workspace={workspace}
            shell={shell}
          />
        </>
      ) : !connected ? null : shell ? (
        shell.threads.length > 0 ? (
          shell.threads.map((thread) => (
            <Button
              key={thread.id}
              size="compact"
              tone="text"
              onPress={() => setThreadId(thread.id)}
              label={thread.title || gt("Untitled thread")}
            />
          ))
        ) : (
          <Text className="text-sm text-foreground-muted">
            {gt("This team server has no active threads.")}
          </Text>
        )
      ) : (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {state._tag === "Failure"
            ? gt("Could not load the workspace. Reopen it to try again.")
            : gt("Loading threads…")}
        </Text>
      )}
    </View>
  );
}

function ThreadConversation({
  workspace,
  threadId,
  shell,
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly threadId: ThreadId;
  readonly shell: OrchestrationV2ShellSnapshot | null;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const result = useAtomValue(workspace.thread(threadId));
  const connected = workspace.phase === "connected";
  const projection = connected && result._tag === "Success" ? result.value : null;
  const lookupShellThread = (id: ThreadId) =>
    shell?.threads.find((candidate) => candidate.id === id) ??
    shell?.archivedThreads.find((candidate) => candidate.id === id);
  const shellThread = lookupShellThread(threadId) ?? null;
  const toolsTarget = resolveThreadToolsTarget(threadId, (id) =>
    id === threadId ? (projection?.thread ?? shellThread) : lookupShellThread(id),
  );
  const attributionUnavailable = toolsTarget.kind === "unattributable";
  const isNativeChild = toolsTarget.kind !== "self";
  const targetThreadId =
    toolsTarget.kind === "unattributable" ? threadId : toolsTarget.targetThreadId;
  const toolsKey = `${workspace.key}:${threadId}:${attributionUnavailable ? "unknown" : targetThreadId}`;
  const [expandedToolsKey, setExpandedToolsKey] = useState<string | null>(null);
  const toolsExpanded = expandedToolsKey === toolsKey;
  const toolsAtom = workspace.tools(
    targetThreadId,
    connected && !attributionUnavailable && toolsExpanded,
  );
  const toolsState = useAtomValue(toolsAtom);
  const toolsSummaryAtom =
    !connected || attributionUnavailable
      ? EMPTY_TEAM_HOST_TOOLS_SUMMARY_ATOM
      : workspace.toolsSummary(targetThreadId);
  const collapsedToolsSummary = useAtomValue(toolsSummaryAtom).summary;

  return (
    <View className="gap-3">
      {projection ? (
        <>
          <Text className="text-sm font-t3-semibold text-foreground">
            {projection.thread.title}
          </Text>
          {projection.messages.length > 0 ? (
            projection.messages.map((message) => (
              <View key={message.id} className="gap-1 rounded-lg border border-border-subtle p-2">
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
            ))
          ) : (
            <Text className="text-sm text-foreground-muted">{gt("No messages yet.")}</Text>
          )}
        </>
      ) : connected ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {result._tag === "Failure"
            ? gt("Could not load the thread. Reopen it to try again.")
            : gt("Loading thread…")}
        </Text>
      ) : null}
      {connected ? (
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
      ) : null}
      {workspace.send ? (
        <Reply
          send={workspace.send}
          thread={workspace.canSend ? (projection?.thread ?? null) : null}
        />
      ) : null}
    </View>
  );
}

function Reply({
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
        className="min-h-20 rounded-xl bg-card px-3 py-2 text-base text-foreground"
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
