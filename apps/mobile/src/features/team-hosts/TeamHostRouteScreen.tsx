import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  teamHostPhaseText,
  type TeamHostWorkspaceView,
} from "@t3tools/client-runtime/relay/team-host-settings";
import { ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useMemo, useRef } from "react";
import { Platform, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { teamHosts } from "../../connection/teamHosts";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { openSettings } from "../settings/settings-navigation";
import {
  TeamHostMessageRow,
  TeamHostReply,
  TeamHostRunControls,
  TeamHostRunStatusLine,
  TeamHostThreadTools,
  useTeamHostThread,
  visibleTeamHostMessages,
} from "./TeamHostConversation";
import { TeamHostListRow } from "./TeamHostListRow";
import { groupTeamHostThreads, teamHostListItems, teamHostRowLabel } from "./teamHostProjects";

type TeamHostRouteParams = {
  readonly hostKey: string;
  readonly projectKey?: string;
};

type TeamHostThreadRouteParams = {
  readonly hostKey: string;
  readonly threadId: string;
};

/** The live directory row and workspace for `hostKey`; both vanish on sign-out or a lost grant. */
function useTeamHostWorkspace(hostKey: string) {
  const registry = useContext(RegistryContext);
  const directory = useAtomValue(teamHosts.view);
  const row = directory?.rows.find((candidate) => candidate.key === hostKey) ?? null;
  return {
    row,
    status: directory?.status,
    workspace: row ? teamHosts.workspace(registry, row) : null,
  };
}

type HostRow = NonNullable<ReturnType<typeof useTeamHostWorkspace>["row"]>;

function useBack() {
  const navigation = useNavigation();
  return navigation.canGoBack() ? () => navigation.goBack() : undefined;
}

export function TeamHostRouteScreen({ route }: StaticScreenProps<TeamHostRouteParams>) {
  const gt = useGT();
  const onBack = useBack();
  const { row, status, workspace } = useTeamHostWorkspace(route.params.hostKey);
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar
        title={row ? teamHostRowLabel(row) : gt("Team server")}
        {...(route.params.projectKey ? { onBack } : { onBackToList: onBack })}
      />
      {row && workspace && workspace.phase === "connected" ? (
        <HostThreads
          key={workspace.key}
          hostKey={route.params.hostKey}
          projectKey={route.params.projectKey ?? null}
          workspace={workspace}
        />
      ) : (
        <HostStatus row={row} status={status} />
      )}
    </View>
  );
}

/** Why a team host shows no data, and the way back in: connect, retry or sign in again. */
function HostStatus({
  row,
  status,
}: {
  readonly row: HostRow | null;
  readonly status: ReturnType<typeof useTeamHostWorkspace>["status"];
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  if ((!row && status === "loading") || row?.phase === "connected") {
    return (
      <View className="flex-1 items-center justify-center gap-4">
        <AppActivityIndicator colorClassName="accent-icon-muted" />
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
          {row ? gt("Loading threads…") : gt("Loading team servers…")}
        </Text>
      </View>
    );
  }
  if (!row && status === "failed") {
    return (
      <View className="flex-1 items-center justify-center gap-4 px-8">
        <Text
          accessibilityLiveRegion="polite"
          className="text-center text-sm text-foreground-muted"
        >
          {gt("Could not load team servers. Refresh to try again.")}
        </Text>
        <Button label={gt("Refresh team servers")} onPress={() => teamHosts.refresh(registry)} />
      </View>
    );
  }
  if (!row) {
    return (
      <View className="flex-1 justify-center">
        <EmptyState
          variant="plain"
          title={gt("Team server unavailable")}
          detail={gt("Sign in to WS Connect and check that this team server is still assigned.")}
          actionLabel={gt("Open WS Connect")}
          onAction={() => openSettings(navigation, "SettingsWsConnect")}
        />
      </View>
    );
  }
  const canAttempt = row.phase !== "connecting" && row.phase !== "offline";

  return (
    <View className="flex-1 items-center justify-center gap-4 px-8">
      <Text accessibilityLiveRegion="polite" className="text-center text-sm text-foreground-muted">
        {teamHostPhaseText(row.phase, m)}
      </Text>
      {row.phase === "connecting" ? (
        <AppActivityIndicator colorClassName="accent-icon-muted" />
      ) : null}
      {row.phase === "proof-invalid" || row.phase === "relay-internal" || row.phase === "denied" ? (
        <Button label={gt("Refresh team servers")} onPress={() => teamHosts.refresh(registry)} />
      ) : null}
      {canAttempt ? (
        <Button
          tone="primary"
          label={row.phase === "available" ? gt("Connect") : gt("Try again")}
          onPress={() => void teamHosts.connect(registry, row.target)}
        />
      ) : null}
    </View>
  );
}

function HostThreads({
  hostKey,
  projectKey,
  workspace,
}: {
  readonly hostKey: string;
  readonly projectKey: string | null;
  readonly workspace: TeamHostWorkspaceView;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const state = useAtomValue(workspace.shell);
  const shell = state._tag === "Success" ? state.value : null;
  const groups = useMemo(() => (shell ? groupTeamHostThreads(shell) : []), [shell]);
  const items = useMemo(
    () => teamHostListItems(groups, { projectId: projectKey }),
    [groups, projectKey],
  );
  const project = projectKey ? groups.find((group) => group.key === projectKey) : undefined;

  if (!shell) {
    return (
      <View className="flex-1 items-center justify-center gap-4 px-8">
        <Text
          accessibilityLiveRegion="polite"
          className="text-center text-sm text-foreground-muted"
        >
          {state._tag === "Failure"
            ? gt("Could not load the workspace. Reopen it to try again.")
            : gt("Loading threads…")}
        </Text>
      </View>
    );
  }
  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      data={items}
      keyExtractor={(item) => item.key}
      getItemType={(item) => item.type}
      itemsAreEqual={(prev, next) =>
        prev.type === "thread" && next.type === "thread" && prev.thread === next.thread
      }
      estimatedItemSize={56}
      recycleItems
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        paddingHorizontal: 12,
        paddingTop: 8,
        paddingBottom: Math.max(insets.bottom, 16) + 16,
      }}
      ListHeaderComponent={
        <View className="gap-1 px-2 pb-2">
          {project ? (
            <Text className="text-sm font-t3-semibold text-foreground">
              {project.title ?? gt("Other project")}
            </Text>
          ) : null}
          {workspace.teamLabel ? (
            <Text className="text-xs text-foreground-muted">{workspace.teamLabel}</Text>
          ) : null}
          {workspace.send === null ? (
            <Text className="text-xs text-foreground-muted">{gt("Viewer · Read only")}</Text>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        <EmptyState
          variant="plain"
          title={project === undefined && projectKey ? gt("Project unavailable") : gt("No threads")}
          detail={projectKey ? gt("No threads") : gt("This team server has no active threads.")}
        />
      }
      renderItem={({ item }) => (
        <TeamHostListRow
          item={item}
          onOpenProject={(group) =>
            navigation.dispatch(StackActions.push("TeamHost", { hostKey, projectKey: group.key }))
          }
          onOpenThread={(thread) =>
            navigation.dispatch(
              StackActions.push("TeamHostThread", { hostKey, threadId: thread.id }),
            )
          }
        />
      )}
    />
  );
}

export function TeamHostThreadRouteScreen({ route }: StaticScreenProps<TeamHostThreadRouteParams>) {
  const gt = useGT();
  const onBack = useBack();
  const { row, status, workspace } = useTeamHostWorkspace(route.params.hostKey);
  const threadId = ThreadId.make(route.params.threadId);
  const connected = row && workspace && workspace.phase === "connected";
  return (
    <KeyboardAvoidingView automaticOffset behavior="height" className="flex-1 bg-screen">
      {connected ? (
        <Conversation
          key={workspace.key}
          workspace={workspace}
          threadId={threadId}
          onBack={onBack}
        />
      ) : (
        <>
          <AppBar
            title={gt("Thread")}
            subtitle={row ? teamHostRowLabel(row) : undefined}
            onBack={onBack}
          />
          <HostStatus row={row} status={status} />
        </>
      )}
    </KeyboardAvoidingView>
  );
}

function Conversation({
  workspace,
  threadId,
  onBack,
}: {
  readonly workspace: TeamHostWorkspaceView;
  readonly threadId: ThreadId;
  readonly onBack: (() => void) | undefined;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { projection, failed } = useTeamHostThread(workspace, threadId);
  const allMessages = projection?.messages;
  const messages = useMemo(() => visibleTeamHostMessages(allMessages ?? []), [allMessages]);
  const listRef = useRef<LegendListRef>(null);
  const listHeights = useRef({ content: 0, viewport: 0 });
  // iOS keeps an offset past the end when the viewport outgrows the content (keyboard closing,
  // the header settling after the end scroll), clipping a short thread until it is dragged.
  const showStartWhenThreadFits = () => {
    const { content, viewport } = listHeights.current;
    const list = listRef.current;
    if (!list || viewport === 0 || content > viewport || list.getState().scroll <= 1) return;
    void list.scrollToOffset({ offset: 0, animated: false });
  };
  return (
    <>
      <AppBar
        title={projection?.thread.title || gt("Thread")}
        subtitle={workspace.label}
        onBack={onBack}
      />
      <LegendList
        // Remount once loaded so the list opens at the latest message.
        key={projection ? "loaded" : "loading"}
        ref={listRef}
        renderScrollComponent={NativeScrollView}
        data={messages}
        keyExtractor={(message) => message.id}
        getItemType={(message) => message.role}
        estimatedItemSize={96}
        // Following holds only while the reader is at the end, so reading history is never interrupted.
        maintainScrollAtEnd
        initialScrollAtEnd
        onLayout={(event) => {
          listHeights.current.viewport = event.nativeEvent.layout.height;
          showStartWhenThreadFits();
        }}
        onContentSizeChange={(_width, height) => {
          listHeights.current.content = height;
          showStartWhenThreadFits();
        }}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        scrollsChildToFocus={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 16, gap: 12 }}
        ListHeaderComponent={
          <View className="pb-2">
            <TeamHostThreadTools workspace={workspace} threadId={threadId} />
          </View>
        }
        ListEmptyComponent={
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {projection
              ? gt("No messages yet.")
              : failed
                ? gt("Could not load the thread. Reopen it to try again.")
                : gt("Loading thread…")}
          </Text>
        }
        renderItem={({ item }) => <TeamHostMessageRow message={item} />}
      />
      <View
        className="gap-2 border-t border-border-subtle px-3 pt-2"
        style={{ paddingBottom: keyboardVisible ? 8 : Math.max(insets.bottom, 12) }}
      >
        {projection ? <TeamHostRunStatusLine projection={projection} /> : null}
        {projection ? <TeamHostRunControls workspace={workspace} projection={projection} /> : null}
        {workspace.send ? (
          <TeamHostReply
            send={workspace.send}
            thread={workspace.canSend ? (projection?.thread ?? null) : null}
          />
        ) : (
          <Text className="text-center text-xs text-foreground-muted">
            {gt("Viewer · Read only")}
          </Text>
        )}
      </View>
    </>
  );
}
