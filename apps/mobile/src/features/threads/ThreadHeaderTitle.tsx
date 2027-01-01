import { startMobileThread } from "./startMobileThread";
import { getMobileSidebarMode, useMobileSidebarMode } from "../home/useChatMode";
import { useProject, useServerConfigs } from "../../state/entities";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";
import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { msg, useMessages, useGT } from "gt-react-native";
import { use, useLayoutEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, useWindowDimensions, View } from "react-native";

import { Menu } from "../../components/ui/Menu";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { HeaderItemsWidthContext } from "../../native/header-items-width";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { threadListEnvironmentsAtom, useIsTeamShare } from "../../state/presentation";
import { useEnvironmentScope } from "../../state/session";
import { requestThreadListReveal } from "../../state/thread-list-reveal";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useThreadListActions } from "../home/useThreadListActions";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { buildThreadRowMenuActions, buildThreadRowSnoozePresetActions } from "./thread-row-menu";
import { runThreadRowMenuAction } from "./thread-row-menu-action";
import {
  resolveThreadListV2SlimShelf,
  resolveThreadListV2SnoozePresets,
  resolveThreadListV2SwipeActions,
} from "./threadListV2";
import { canTurnThreadIntoProject } from "./turnThreadIntoProject";
import { useCanShareWithGuest } from "./useCanShareWithGuest";
import { useThreadListNow } from "./use-thread-list-now";

const DOUBLE_TAP_MS = 350;
const OPEN_AGENTS_ACTION = "open-agents";
// The bar's item estimate counts bare buttons; glass capsules pad each one and keep a gap to the title.
const GLASS_ITEMS_ALLOWANCE = 56;

/**
 * The open thread's title and subtitle in its bar: long press opens the thread's row menu, a
 * double tap reveals the thread in the list beside it. The bar has no single-tap action to keep.
 */
export function ThreadHeaderTitle(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly menuActions: ReadonlyArray<MenuAction> | null;
  readonly onMenuAction: (event: string) => void;
  readonly onReveal: (() => void) | null;
}) {
  const lastTapAt = useRef(0);
  const { width: windowWidth } = useWindowDimensions();
  const columnWidth = useNativeColumnLayoutMetrics()?.width ?? windowWidth;
  const itemsWidth = use(HeaderItemsWidthContext);
  const titleRole = useScaledTextRole("title");
  const subtitleRole = useScaledTextRole("label");
  const { onReveal } = props;
  const handlePress = () => {
    if (!onReveal) return;
    const now = Date.now();
    if (now - lastTapAt.current < DOUBLE_TAP_MS) {
      lastTapAt.current = 0;
      onReveal();
    } else {
      lastTapAt.current = now;
    }
  };
  const gt = useGT();
  const ios = Platform.OS === "ios";
  const title = (
    <Pressable
      accessibilityRole="header"
      accessibilityLabel={props.subtitle ? `${props.title}, ${props.subtitle}` : props.title}
      accessibilityActions={onReveal ? [{ name: "reveal", label: gt("Show in thread list") }] : []}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "reveal") onReveal?.();
      }}
      onPress={handlePress}
      // The menu owns long press; this keeps its release from counting as a tap.
      onLongPress={() => undefined}
      style={{
        justifyContent: "center",
        minHeight: 36,
        maxWidth: ios
          ? Math.max(0, columnWidth - (itemsWidth ?? 160) - GLASS_ITEMS_ALLOWANCE)
          : undefined,
      }}
    >
      <Text
        allowFontScaling={false}
        className="text-header-foreground"
        numberOfLines={1}
        style={ios ? { fontSize: 18, fontWeight: "800" } : titleRole}
      >
        {props.title}
      </Text>
      {props.subtitle ? (
        <Text
          allowFontScaling={false}
          className="text-foreground-muted"
          numberOfLines={1}
          style={ios ? { fontSize: 13 } : subtitleRole}
        >
          {props.subtitle}
        </Text>
      ) : null}
    </Pressable>
  );
  if (!props.menuActions) return <View collapsable={false}>{title}</View>;
  return (
    <Menu
      actions={[...props.menuActions]}
      onPressAction={({ nativeEvent }) => props.onMenuAction(nativeEvent.event)}
      shouldOpenOnLongPress
    >
      {title}
    </Menu>
  );
}

/**
 * The open thread's title for its bar: the row's menu without list-position items, and reveal in
 * the list where the list shows beside the thread. Compact windows have no list to reveal in.
 */
export function useThreadHeaderTitle(input: {
  readonly thread?: EnvironmentThreadShell;
  readonly title: string;
  readonly subtitle: string;
  /** Opens the thread's agents and linked threads; null when it can have neither. */
  readonly onOpenAgents: (() => void) | null;
}) {
  const { thread } = input;
  const resolve = useMessages();
  const navigation = useNavigation();
  const canShareWithGuest = useCanShareWithGuest(thread?.environmentId ?? null);
  const isTeamShare = useIsTeamShare(thread?.environmentId ?? null);
  const { layout, revealPrimarySidebar } = useAdaptiveWorkspaceLayout();
  const selectDetail = useSelectWorkspaceDetail();
  const actions = useThreadListActions();
  const environments = useAtomValue(threadListEnvironmentsAtom);
  const queuedThreadKeys = useQueuedThreadKeys();
  const now = useThreadListNow(thread ? [thread] : []);
  const canOperate = useEnvironmentScope(
    thread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);

  const [sidebarMode] = useMobileSidebarMode();
  const project = useProject(
    thread ? { environmentId: thread.environmentId, projectId: thread.projectId } : null,
  );
  const serverConfigs = useServerConfigs();
  const scratch =
    project !== null &&
    isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot);
  const environmentId = thread?.environmentId;
  const has = (ids: ReadonlySet<EnvironmentThreadShell["environmentId"]>) =>
    environmentId !== undefined && ids.has(environmentId);
  const settlementSupported = has(environments.settlementEnvironmentIds);
  const snoozeSupported = has(environments.snoozeEnvironmentIds);
  const snoozePresetSettings =
    environmentId === undefined
      ? undefined
      : environments.snoozePresetsByEnvironmentId.get(environmentId);
  const shelf = thread
    ? resolveThreadListV2SlimShelf(thread, {
        now,
        supportsSettlement: settlementSupported,
        supportsSnooze: snoozeSupported,
        hasQueuedMessages: queuedThreadKeys.has(scopedThreadKey(thread.environmentId, thread.id)),
      })
    : null;
  const variant = shelf === null ? "card" : "slim";
  const snoozed = shelf === "snoozed";
  const swipeActions = resolveThreadListV2SwipeActions({
    variant,
    settlementSupported,
    snoozeSupported,
    snoozable: thread ? canSnooze(thread, { now }) : false,
    snoozed,
  });
  const snoozePresets = resolveThreadListV2SnoozePresets(
    { secondary: swipeActions.secondary, now, presets: snoozePresetSettings },
    resolve,
  );
  const rowMenuActions =
    thread && (canOperate || isTeamShare)
      ? buildThreadRowMenuActions(
          {
            nested: Platform.OS === "ios",
            isTeamShare,
            canOperate,
            canStartThreadOnBranch: sidebarMode === "code" && !scratch,
            thread,
            variant,
            snoozed,
            settlementSupported,
            snoozePresetActions:
              swipeActions.secondary === "snooze"
                ? buildThreadRowSnoozePresetActions(snoozePresets, resolve)
                : null,
            pinningSupported: has(environments.pinningEnvironmentIds),
            autoSettleOptOutSupported: has(environments.autoSettleOptOutEnvironmentIds),
            titleRegenerationSupported: has(environments.titleRegenerationEnvironmentIds),
            canTurnIntoProject: canTurnThreadIntoProject(thread),
            canShareWithGuest,
            reorder: null,
          },
          resolve,
        )
      : null;
  const menuActions =
    input.onOpenAgents === null
      ? rowMenuActions
      : [
          {
            id: OPEN_AGENTS_ACTION,
            title: resolve(msg("Agents and linked threads")),
            image: "person.2",
          },
          ...(rowMenuActions ?? []),
        ];
  const markUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const runMenuAction = (event: string) => {
    if (!thread) return;
    if (event === OPEN_AGENTS_ACTION) {
      input.onOpenAgents?.();
      return;
    }
    runThreadRowMenuAction({
      event,
      thread,
      resolve,
      displayedSnoozePresets: snoozePresets,
      snoozePresets: snoozePresetSettings,
      handlers: {
        newThreadOnBranch: () => {
          if (scratch || !thread.branch) return;
          startMobileThread({
            mode: getMobileSidebarMode(),
            openThreadRoute: (params) => selectDetail({ name: "Thread", params }),
            code: {
              requestId: uuidv4(),
              environmentId: String(thread.environmentId),
              projectId: String(thread.projectId),
              branch: thread.branch,
              worktreePath: thread.worktreePath,
            },
          });
        },
        settle: () => void actions.settleThread(thread),
        unsettle: () => void actions.unsettleThread(thread),
        snooze: (snoozedUntil) => void actions.snoozeThread(thread, snoozedUntil),
        customSnooze: () => setCustomSnoozeOpen(true),
        unsnooze: () => void actions.unsnoozeThread(thread),
        pin: () => void actions.pinThread(thread),
        unpin: () => void actions.unpinThread(thread),
        setAutoSettle: (enabled) => void actions.setThreadAutoSettle(thread, enabled),
        archive: () => void actions.archiveThread(thread),
        markUnread: () =>
          void markUnread({ environmentId: thread.environmentId, input: { threadId: thread.id } }),
        shareGuest: () =>
          navigation.navigate("ThreadGuestShare", {
            environmentId: thread.environmentId,
            threadId: thread.id,
          }),
        rename: () => actions.renameThread(thread),
        regenerateTitle: () => void actions.regenerateThreadTitle(thread),
        delete: () => actions.confirmDeleteThread(thread),
      },
    });
  };
  const reveal =
    thread && layout.usesSplitView
      ? () => {
          revealPrimarySidebar();
          requestThreadListReveal(scopedThreadKey(thread.environmentId, thread.id));
        }
      : null;
  // The bar keeps the title element until its rendered props change, so its callbacks read the
  // latest handlers through a ref instead of the closures of the render that drew it.
  const latest = useRef({ runMenuAction, reveal });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed handlers to the out-of-tree header title
  useLayoutEffect(() => {
    latest.current = { runMenuAction, reveal };
  });
  const hasReveal = reveal !== null;
  return {
    titleContent: thread ? (
      <ThreadHeaderTitle
        title={input.title}
        subtitle={input.subtitle}
        menuActions={menuActions}
        onMenuAction={(event) => latest.current.runMenuAction(event)}
        onReveal={hasReveal ? () => latest.current.reveal?.() : null}
      />
    ) : undefined,
    customSnoozeSheet:
      thread && customSnoozeOpen ? (
        <CustomSnoozeSheet
          onClose={() => setCustomSnoozeOpen(false)}
          onSnooze={(snoozedUntil) => void actions.snoozeThread(thread, snoozedUntil)}
        />
      ) : null,
  };
}
