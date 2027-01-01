import { useAtomValue } from "@effect/atom-react";
import { useLayoutEffect, useSyncExternalStore } from "react";
import {
  chatDestinationNoAlternativeDescription,
  chatDestinationUnavailableTitle,
  createLastKnownOfferChatByEnvironmentAtom,
  nextSidebarRouteSyncDecision,
  resolvePrimaryChatEnvironment,
  selectablePrimaryChatEnvironments,
  shouldShowChatEnvironmentBadge,
  type ChatEnvironmentCandidate,
  type ChatThreadClassificationContext,
  type PrimaryChatEnvironmentResolution,
  type SidebarRouteSyncState,
} from "@t3tools/client-runtime/state/chat-mode";
import type { EnvironmentId, SidebarMode } from "@t3tools/contracts";
import { openCommandPalette } from "../commandPaletteBus";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import {
  getClientSettings,
  isClientSettingsHydrated,
  persistClientSettingsPatch,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
  useClientSettings,
} from "./useSettings";
import {
  type EnvironmentPresentation,
  readEnvironments,
  useEnvironments,
} from "../state/environments";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { readProjects } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { inTeamScope, type TeamScope } from "@t3tools/client-runtime/state/team-scope";
import { readTeamScope } from "../state/teamScope";
import {
  localEnvironmentIdAtom,
  localEnvironmentRegistrationPendingAtom,
} from "../state/primaryEnvironment";
import { serverEnvironment, environmentServerConfigsAtom } from "../state/server";

const lastKnownOfferChatAtom = createLastKnownOfferChatByEnvironmentAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export interface WebChatEnvironmentCandidate extends ChatEnvironmentCandidate {
  readonly presentation: EnvironmentPresentation;
}

const windowSidebarModeListeners = new Set<() => void>();
let windowSidebarMode: SidebarMode | null = null;
let windowSidebarRoute: SidebarRouteSyncState | null = null;

function emitWindowSidebarModeChange(): void {
  for (const listener of windowSidebarModeListeners) {
    listener();
  }
}

export function latchWindowSidebarModeFromSettings(): void {
  if (windowSidebarMode !== null || !isClientSettingsHydrated()) return;
  windowSidebarMode = getClientSettings().sidebarMode;
  emitWindowSidebarModeChange();
}

export function getSidebarMode(): SidebarMode {
  return windowSidebarMode ?? getClientSettings().sidebarMode;
}

/** Switches this window's sidebar view without changing the saved manual default or other tabs. */
export function setWindowSidebarMode(mode: SidebarMode): void {
  if (windowSidebarMode === mode) return;
  windowSidebarMode = mode;
  emitWindowSidebarModeChange();
}

/** Manual switch: updates this window and saves the default for the next window or launch. */
export function setSidebarMode(mode: SidebarMode): void {
  const changedWindow = windowSidebarMode !== mode;
  windowSidebarMode = mode;
  if (changedWindow) {
    emitWindowSidebarModeChange();
  }
  if (getClientSettings().sidebarMode === mode) return;
  void persistClientSettingsPatch({ sidebarMode: mode });
}

export function toggleSidebarMode(): SidebarMode {
  const next: SidebarMode = getSidebarMode() === "chat" ? "code" : "chat";
  setSidebarMode(next);
  return next;
}

function subscribeWindowSidebarMode(listener: () => void): () => void {
  windowSidebarModeListeners.add(listener);
  latchWindowSidebarModeFromSettings();
  const unsubHydration = subscribeClientSettingsHydration(() => {
    latchWindowSidebarModeFromSettings();
  });
  const unsubSettings = subscribeClientSettings(() => {
    // Only propagate settings updates before this window has latched its own mode.
    if (windowSidebarMode === null) {
      listener();
    }
  });
  return () => {
    windowSidebarModeListeners.delete(listener);
    unsubHydration();
    unsubSettings();
  };
}

export function useSidebarMode(): readonly [SidebarMode, (mode: SidebarMode) => void] {
  const mode = useSyncExternalStore(
    subscribeWindowSidebarMode,
    getSidebarMode,
    () => "code" as SidebarMode,
  );
  return [mode, setSidebarMode] as const;
}

export function __resetWindowSidebarModeForTests(): void {
  windowSidebarMode = null;
  windowSidebarRoute = null;
}

export function useSyncSidebarModeForRoute(route: SidebarRouteSyncState | null): SidebarMode {
  const [windowMode] = useSidebarMode();
  const lastSynced = useSyncExternalStore(
    subscribeWindowSidebarMode,
    () => windowSidebarRoute,
    () => null,
  );
  const decision = nextSidebarRouteSyncDecision(lastSynced, {
    routeKey: route?.routeKey ?? null,
    expectedMode: route?.expectedMode ?? null,
  });
  const synced = decision.nextSynced;
  const followedMode = decision.action === "switch-window" ? decision.mode : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- commits the view already used by this render to the window store before other controls can act
  useLayoutEffect(() => {
    if (synced === lastSynced) return;
    windowSidebarRoute = synced;
    if (followedMode !== null) windowSidebarMode = followedMode;
    emitWindowSidebarModeChange();
  }, [followedMode, lastSynced, synced]);
  return followedMode ?? windowMode;
}

function buildChatEnvironmentCandidates(
  environments: ReadonlyArray<EnvironmentPresentation>,
  lastKnownOfferChat: ReadonlyMap<EnvironmentId, boolean>,
): WebChatEnvironmentCandidate[] {
  return environments.map((presentation) => ({
    environmentId: presentation.environmentId,
    label: presentation.label,
    connectionPhase: presentation.connection.phase,
    isEnabled: presentation.entry.enabled,
    serverConfig: presentation.serverConfig,
    lastKnownOfferChat: lastKnownOfferChat.get(presentation.environmentId),
    presentation,
  }));
}

/** Covers every environment unless given the sidebar's team scope. */
export function useChatEnvironments(
  chosenPrimary?: WebChatEnvironmentCandidate | null,
  scope?: TeamScope,
) {
  const { environments: allEnvironments } = useEnvironments();
  const environments = scope ? inTeamScope(scope, allEnvironments) : allEnvironments;
  const primaryEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const clientPrimaryEnvironmentRegistering = useAtomValue(localEnvironmentRegistrationPendingAtom);
  const lastKnownOfferChat = useAtomValue(lastKnownOfferChatAtom);
  const configuredPrimaryChatEnvironmentId = useClientSettings(
    (settings) => settings.primaryChatEnvironmentId,
  );
  const candidates = buildChatEnvironmentCandidates(environments, lastKnownOfferChat);
  const resolveDestination = (chosen: WebChatEnvironmentCandidate | null) =>
    resolvePrimaryChatEnvironment({
      environments: candidates,
      configuredPrimaryChatEnvironmentId,
      clientPrimaryEnvironmentId: primaryEnvironmentId,
      clientPrimaryEnvironmentRegistering,
      chosenPrimary: chosen,
    });
  const primaryResolution = resolveDestination(chosenPrimary ?? null);
  const selectableEnvironments = selectablePrimaryChatEnvironments(candidates);
  const showEnvironmentBadge = shouldShowChatEnvironmentBadge(candidates);
  const setPrimaryChatEnvironmentId = (environmentId: EnvironmentId | null) => {
    void persistClientSettingsPatch({ primaryChatEnvironmentId: environmentId });
  };
  return {
    candidates,
    lastKnownOfferChat,
    primaryResolution,
    resolveDestination,
    selectableEnvironments,
    showEnvironmentBadge,
    configuredPrimaryChatEnvironmentId,
    setPrimaryChatEnvironmentId,
  };
}

export function readWebChatThreadContext(): ChatThreadClassificationContext {
  return {
    projectByKey: new Map(
      readProjects().map((project) => [
        scopedProjectKey({ environmentId: project.environmentId, projectId: project.id }),
        project,
      ]),
    ),
    serverConfigByEnvironmentId: appAtomRegistry.get(environmentServerConfigsAtom),
    connectedEnvironmentIds: new Set(
      appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
    ),
    lastKnownOfferChatByEnvironmentId: appAtomRegistry.get(lastKnownOfferChatAtom),
  };
}

export function resolveCurrentWebChatEnvironment(
  chosenPrimary: WebChatEnvironmentCandidate | null = null,
): PrimaryChatEnvironmentResolution<WebChatEnvironmentCandidate> {
  const candidates = buildChatEnvironmentCandidates(
    inTeamScope(readTeamScope(), readEnvironments()),
    appAtomRegistry.get(lastKnownOfferChatAtom),
  );
  return resolvePrimaryChatEnvironment({
    environments: candidates,
    configuredPrimaryChatEnvironmentId: getClientSettings().primaryChatEnvironmentId,
    clientPrimaryEnvironmentId: appAtomRegistry.get(localEnvironmentIdAtom),
    clientPrimaryEnvironmentRegistering: appAtomRegistry.get(
      localEnvironmentRegistrationPendingAtom,
    ),
    chosenPrimary,
  });
}

export type UnavailableWebChatDestination = Exclude<
  PrimaryChatEnvironmentResolution<WebChatEnvironmentCandidate>,
  { readonly status: "ready" }
>;

export function promptForWebChatDestination(resolution: UnavailableWebChatDestination): void {
  if (resolution.alternatives.length > 0) {
    openCommandPalette({
      open: "new-chat",
      ...(resolution.primary === null ? {} : { chatPrimary: resolution.primary }),
    });
    return;
  }
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: chatDestinationUnavailableTitle(resolution, m),
      description: chatDestinationNoAlternativeDescription(resolution, m),
    }),
  );
}
