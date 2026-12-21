import { useAtomValue } from "@effect/atom-react";
import type { TeamHostWorkspaceView } from "@t3tools/client-runtime/relay/team-host-settings";
import type { ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import {
  TeamHostMessageRow,
  TeamHostReply,
  TeamHostRunControls,
  TeamHostThreadTools,
  useTeamHostThread,
  visibleTeamHostMessages,
} from "../../team-hosts/TeamHostConversation";
import { TeamHostListRow } from "../../team-hosts/TeamHostListRow";
import { groupTeamHostThreads, teamHostListItems } from "../../team-hosts/teamHostProjects";

export function TeamHostWorkspace({
  workspace,
  openProject,
  close,
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly openProject: (key: string) => void;
  readonly close: () => void;
}) {
  const gt = useGT();
  const [threadId, setThreadId] = useState<ThreadId | null>(null);
  const state = useAtomValue(workspace.shell);
  const shell = state._tag === "Success" ? state.value : null;
  const items = useMemo(
    () => (shell ? teamHostListItems(groupTeamHostThreads(shell), { projectId: null }) : []),
    [shell],
  );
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
          <ThreadConversation key={threadId} threadId={threadId} workspace={workspace} />
        </>
      ) : !connected ? null : shell ? (
        items.length > 0 ? (
          items.map((item) => (
            <TeamHostListRow
              key={item.key}
              item={item}
              onOpenProject={(group) => openProject(group.key)}
              onOpenThread={(thread) => setThreadId(thread.id)}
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
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const { connected, failed, projection } = useTeamHostThread(workspace, threadId);
  const allMessages = projection?.messages;
  const messages = useMemo(() => visibleTeamHostMessages(allMessages ?? []), [allMessages]);
  return (
    <View className="gap-3">
      {projection ? (
        <>
          <Text className="text-sm font-t3-semibold text-foreground">
            {projection.thread.title}
          </Text>
          {messages.length > 0 ? (
            messages.map((message) => <TeamHostMessageRow key={message.id} message={message} />)
          ) : (
            <Text className="text-sm text-foreground-muted">{gt("No messages yet.")}</Text>
          )}
        </>
      ) : connected ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {failed
            ? gt("Could not load the thread. Reopen it to try again.")
            : gt("Loading thread…")}
        </Text>
      ) : null}
      <TeamHostThreadTools workspace={workspace} threadId={threadId} />
      {projection &&
      workspace.respond &&
      projection.runtimeRequests.some((request) => request.status === "pending") ? (
        <Text className="text-sm font-t3-semibold text-foreground">
          {[workspace.label, workspace.teamLabel, projection.thread.title]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      ) : null}
      {projection ? <TeamHostRunControls workspace={workspace} projection={projection} /> : null}
      {workspace.send ? (
        <TeamHostReply
          send={workspace.send}
          thread={workspace.canSend ? (projection?.thread ?? null) : null}
        />
      ) : null}
    </View>
  );
}
