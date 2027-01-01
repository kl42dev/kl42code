import {
  AuthPreviewOperateScope,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { isPreviewAvailableFor } from "../browser/previewRuntime";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { dispatchPreviewAction, type PreviewAction } from "../components/preview/previewActionBus";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { isBrowserSurfaceFocused } from "../lib/previewFocus";
import {
  codeProjectGroups,
  projectGroupsOnEnvironment,
  resolveSidebarEnvironmentId,
  resolveSidebarNewThreadProjectRef,
  sidebarEnvironmentChoices,
} from "../components/sidebar/environmentScope";
import {
  createWebThreadStarter,
  readLastUsedProjectKey,
  resolveDefaultProjectRef,
} from "../hooks/useHandleNewThread";
import { getSidebarMode } from "../hooks/useChatMode";
import { createScratchProjectActions } from "../hooks/useScratchProject";
import { getClientSettings } from "../hooks/useSettings";
import { resolveThreadActionProjectRef } from "../lib/chatThreadActions";
import {
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { inTeamScope } from "@t3tools/client-runtime/state/team-scope";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readTeamScope } from "../state/teamScope";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScopeKeys,
} from "../sidebarProjectGrouping";
import { readProjects, readThreadShell } from "../state/entities";
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { readEnvironments } from "../state/environments";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { type CommandHandler, registerCommands } from "./dispatcher";

const CHAT_ROUTE_ID = "/_chat";

/**
 * New-thread and preview commands, live while a chat route is showing and no
 * modal page (Settings, Usage) covers it. Everything is read at event time, so
 * the scope is registered once instead of re-registering on every store change.
 */
export function installChatRouteCommands(router: AnyRouter): () => void {
  const startThread = createWebThreadStarter(router);
  const scratch = createScratchProjectActions({
    environments: () =>
      [...appAtomRegistry.get(environmentPresentations.presentationsAtom)].map(
        ([environmentId, presentation]) => ({ ...presentation, environmentId }),
      ),
    primaryEnvironmentId: () => appAtomRegistry.get(primaryEnvironmentIdAtom),
    scope: readTeamScope,
    registry: appAtomRegistry,
  });

  const readRouteTarget = () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const readRouteThreadRef = () => {
    const target = readRouteTarget();
    return target?.kind === "server" ? target.threadRef : null;
  };
  const readRouteEnvironmentId = () => {
    const target = readRouteTarget();
    if (!target) return null;
    return target.kind === "server"
      ? target.threadRef.environmentId
      : (useComposerDraftStore.getState().getDraftSession(target.draftId)?.environmentId ?? null);
  };
  const readPreviewOpen = () => {
    const threadRef = readRouteThreadRef();
    // Store-only on purpose: the URL-aware arbitration lives in ChatView's
    // preview toggle, which the action bus reaches.
    return threadRef
      ? selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef) === "preview"
      : false;
  };
  const readThreadContext = () => {
    const lastUsedProjectKey = readLastUsedProjectKey();
    const target = readRouteTarget();
    const drafts = useComposerDraftStore.getState();
    const activeThread = target?.kind === "server" ? readThreadShell(target.threadRef) : null;
    const activeDraftThread = target
      ? target.kind === "server"
        ? drafts.getDraftThread(target.threadRef)
        : drafts.getDraftSession(target.draftId)
      : null;
    return {
      activeDraftThread,
      activeThread: activeThread ?? undefined,
      defaultProjectRef: resolveDefaultProjectRef(
        inTeamScope(readTeamScope(), readProjects()),
        useUiStateStore.getState().projectOrder,
        lastUsedProjectKey,
        appAtomRegistry.get(defaultProjectFallbackReadyAtom(lastUsedProjectKey)),
        selectProjectGroupingSettings(getClientSettings()),
      ),
    };
  };
  // Grouped and filtered like the sidebar, so the shortcut and the New thread button agree.
  const readNewThreadProjectRef = () => {
    const clientSettings = getClientSettings();
    const settings = selectProjectGroupingSettings(clientSettings);
    const scope = readTeamScope();
    const { sidebarEnvironmentId, sidebarProjectScopeKeys } = useUiStateStore.getState();
    const context = {
      serverConfigByEnvironmentId: appAtomRegistry.get(environmentServerConfigsAtom),
      connectedEnvironmentIds: new Set(
        appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
      ),
    };
    const groups = codeProjectGroups(
      buildSidebarProjectSnapshots({
        projects: inTeamScope(scope, readProjects()),
        groupScratchProjects: true,
        settings,
        primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
        resolveEnvironmentLabel: () => null,
      }),
      context,
    );
    const environmentId = resolveSidebarEnvironmentId(
      sidebarEnvironmentId,
      sidebarEnvironmentChoices(inTeamScope(scope, readEnvironments())),
    );
    const openGroups = projectGroupsOnEnvironment(
      pickableProjectGroups(groups),
      environmentId,
      context,
    );
    const scopeKeys = resolveSidebarProjectScopeKeys({
      groups,
      keys: sidebarProjectScopeKeys,
      settings,
    });
    return resolveSidebarNewThreadProjectRef({
      shiftKey: false,
      scope,
      environmentId,
      openGroups,
      scopedGroups: openGroups.filter((group) => scopeKeys.includes(group.projectKey)),
      projectGroupCount: groups.length,
      boringSidebarEnabled: clientSettings.boringSidebarEnabled,
      threadContext: readThreadContext(),
    });
  };
  const canOperatePreview = (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthPreviewOperateScope);

  const claim = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const projectOrPicker = (projectRef: ScopedProjectRef | null) => {
    if (projectRef !== null) return { projectRef };
    openCommandPalette({ open: "new-thread-in" });
    return null;
  };

  const previewCommand =
    (action: PreviewAction): CommandHandler =>
    (event) => {
      claim(event);
      const environmentId = readRouteEnvironmentId();
      if (environmentId && canOperatePreview(environmentId)) dispatchPreviewAction(action);
    };
  // Unclaimed, zoom keys reach the desktop menu accelerators or the browser's own zoom.
  const zoomCommand =
    (action: PreviewAction): CommandHandler =>
    (event) => {
      if (!isBrowserSurfaceFocused()) return false;
      previewCommand(action)(event);
    };

  return registerCommands(
    {
      "chat.newLocal": (event) => {
        claim(event);
        void startThread({
          mode: getSidebarMode(),
          code: () => projectOrPicker(resolveThreadActionProjectRef(readThreadContext())),
        });
      },
      "chat.newWithoutProject": (event) => {
        const { activeThread, activeDraftThread } = readThreadContext();
        const environmentId = scratch.scratchEnvironmentId(
          activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null,
        );
        if (environmentId === null) return;
        claim(event);
        void startThread({ mode: "code", code: { scratchEnvironmentId: environmentId } });
      },
      "chat.new": (event) => {
        claim(event);
        void startThread({
          mode: getSidebarMode(),
          code: () => projectOrPicker(readNewThreadProjectRef()),
        });
      },
      "preview.toggle": (event) => {
        claim(event);
        const threadRef = readRouteThreadRef();
        if (!threadRef || (!canOperatePreview(threadRef.environmentId) && !readPreviewOpen())) {
          return;
        }
        if (!isPreviewAvailableFor(threadRef.environmentId)) {
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: m(msg("Preview is desktop-only")),
              description: m(msg("Open T3 Code in the desktop app to use the in-app preview.")),
            }),
          );
          return;
        }
        dispatchPreviewAction("toggle-panel");
      },
      "preview.refresh": previewCommand("refresh"),
      "preview.focusUrl": previewCommand("focus-url"),
      "preview.zoomIn": zoomCommand("zoom-in"),
      "preview.zoomOut": zoomCommand("zoom-out"),
      "preview.resetZoom": zoomCommand("reset-zoom"),
      "preview.find": previewCommand("find"),
    },
    {
      when: () =>
        router.state.matches.some((match) => match.routeId === CHAT_ROUTE_ID) &&
        !router.state.matches.some((match) => isAppModalPage(match.pathname)) &&
        !isCommandPaletteOpen(),
      context: () => {
        const threadRef = readRouteThreadRef();
        return {
          terminalOpen: threadRef
            ? selectThreadTerminalUiState(
                useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
                threadRef,
              ).terminalOpen
            : false,
          previewOpen: readPreviewOpen(),
        };
      },
      onKeyDown: (event) => {
        if (event.key !== "Escape") return false;
        const selection = useThreadSelectionStore.getState();
        if (selection.selectedThreadKeys.size === 0) return false;
        event.preventDefault();
        selection.clearSelection();
      },
    },
  );
}
