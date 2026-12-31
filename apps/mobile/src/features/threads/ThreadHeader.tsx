import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, type ScopedProjectRef } from "@t3tools/contracts";

import { useGT, useMessages } from "gt-react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useIsTeamShare } from "../../state/presentation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";
import { useThreadHeaderTitle } from "./ThreadHeaderTitle";
import { useThreadActivePromptsControl } from "./useThreadActivePromptsMenu";
import { useThreadAgentsHeaderItem } from "./useThreadAgentsHeaderItem";
import { useThreadProjectHeaderItems } from "./useThreadProjectHeaderItems";
import type { SkillsRouteParams } from "../skills/useSkillsManager";

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  /** The saved thread, whose title gets its row menu and reveal in the list. */
  readonly thread?: EnvironmentThreadShell;
  /** Explicit Skills launch context for saved threads, project drafts, and Chat drafts. */
  readonly skillsLaunch?: SkillsRouteParams;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  /** The project the thread or draft belongs to; null for one this client can't place. */
  readonly projectRef: ScopedProjectRef | null;
  readonly hasThreadCwd: boolean;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
  readonly onOpenAgentInspector?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane, startNewTask } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const activePromptsAction = useThreadActivePromptsControl({
    thread: props.thread,
    skillsLaunch: props.skillsLaunch,
  });
  const isTeamShare = useIsTeamShare(EnvironmentId.make(String(props.gitControls.environmentId)));
  const project = useThreadProjectHeaderItems(isTeamShare ? null : props.projectRef);
  const agents = useThreadAgentsHeaderItem(props.thread);
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const agentVisible = props.inspectorMode === "agent" && panes.auxiliaryPaneVisible;
  const actions: AppBarAction[] = [
    ...(props.onOpenAgentInspector
      ? [
          {
            accessibilityLabel: agentVisible ? gt("Close agent panel") : gt("Open agent panel"),
            icon: "info.circle" as const,
            selected: agentVisible,
            separateBackground: false,
            onPress: agentVisible ? toggleAuxiliaryPane : props.onOpenAgentInspector,
          },
        ]
      : []),
    ...(props.hasThreadCwd && !isTeamShare
      ? [
          {
            accessibilityLabel: filesVisible ? gt("Close files") : gt("Open files"),
            icon: "folder" as const,
            selected: filesVisible,
            disabled: !props.gitControls.canOpenFiles,
            separateBackground: false,
            onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
          },
        ]
      : []),
    ...(agents.action ? [agents.action] : []),
    ...(activePromptsAction && !isTeamShare ? [activePromptsAction] : []),
    ...(project.action ? [project.action] : []),
  ];
  const menus = [gitMenu, terminalMenu, project.menu].filter(
    (menu): menu is AppBarMenu => menu !== null,
  );
  const { titleContent, customSnoozeSheet } = useThreadHeaderTitle({
    ...props,
    onOpenAgents: agents.open,
  });

  return (
    <>
      <AppBar
        title={props.title}
        titleContent={titleContent}
        subtitle={props.subtitle}
        onBackToList={goBack}
        onCompose={props.draft ? undefined : startNewTask}
        backInSplitView={
          props.onReturnToThread
            ? {
                accessibilityLabel: gt("Return to chat"),
                icon: "chevron.left",
                onPress: props.onReturnToThread,
              }
            : undefined
        }
        actions={actions}
        menus={menus}
        hideBottomBorder
      />
      {customSnoozeSheet}
    </>
  );
}
