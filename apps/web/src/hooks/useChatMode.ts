import { useAtomValue } from "@effect/atom-react";
import { useLayoutEffect, useSyncExternalStore } from "react";
import {
  chatDestinationUnavailableTitle,
  createLastKnownOfferChatByEnvironmentAtom,
  nextSidebarRouteSyncDecision,
  resolvePrimaryChatEnvironment,
  selectablePrimaryChatEnvironments,
  shouldShowChatEnvironmentBadge,
  type ChatEnvironmentCandidate,
  type PrimaryChatEnvironmentResolution,
  type SidebarRouteSyncState,
} from "@t3tools/client-runtime/state/chat-mode";
import type { EnvironmentId, SidebarMode } from "@t3tools/contracts";
import { msg } from "gt-react";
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
import { useScratchProject } from "./useScratchProject";
import {
  type EnvironmentPresentation,
  readEnvironments,
  useEnvironments,
} from "../state/environments";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { serverEnvironment } from "../state/server";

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

export function useChatEnvironments(chosenPrimary?: WebChatEnvironmentCandidate | null) {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const lastKnownOfferChat = useAtomValue(lastKnownOfferChatAtom);
  const configuredPrimaryChatEnvironmentId = useClientSettings(
    (settings) => settings.primaryChatEnvironmentId,
  );
  const candidates = buildChatEnvironmentCandidates(environments, lastKnownOfferChat);
  const primaryResolution = resolvePrimaryChatEnvironment({
    environments: candidates,
    configuredPrimaryChatEnvironmentId,
    clientPrimaryEnvironmentId: primaryEnvironmentId,
    chosenPrimary: chosenPrimary ?? null,
  });
  const selectableEnvironments = selectablePrimaryChatEnvironments(candidates);
  const showEnvironmentBadge = shouldShowChatEnvironmentBadge(candidates);
  const setPrimaryChatEnvironmentId = (environmentId: EnvironmentId | null) => {
    void persistClientSettingsPatch({ primaryChatEnvironmentId: environmentId });
  };
  return {
    candidates,
    lastKnownOfferChat,
    primaryResolution,
    selectableEnvironments,
    showEnvironmentBadge,
    configuredPrimaryChatEnvironmentId,
    setPrimaryChatEnvironmentId,
  };
}

function resolveCurrentWebChatEnvironment(
  chosenPrimary: WebChatEnvironmentCandidate | null = null,
): PrimaryChatEnvironmentResolution<WebChatEnvironmentCandidate> {
  const candidates = buildChatEnvironmentCandidates(
    readEnvironments(),
    appAtomRegistry.get(lastKnownOfferChatAtom),
  );
  return resolvePrimaryChatEnvironment({
    environments: candidates,
    configuredPrimaryChatEnvironmentId: getClientSettings().primaryChatEnvironmentId,
    clientPrimaryEnvironmentId: appAtomRegistry.get(localEnvironmentIdAtom),
    chosenPrimary,
  });
}

export type UnavailableWebChatDestination = Exclude<
  PrimaryChatEnvironmentResolution<WebChatEnvironmentCandidate>,
  { readonly status: "ready" }
>;

function promptForWebChatDestination(resolution: UnavailableWebChatDestination): void {
  if (resolution.primary !== null && resolution.alternatives.length > 0) {
    openCommandPalette({ open: "new-chat", chatPrimary: resolution.primary });
    return;
  }
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: chatDestinationUnavailableTitle(resolution, m),
      description:
        resolution.status === "none"
          ? m(msg("Connect an environment with Offer Chat enabled in Settings to start a chat."))
          : m(msg("No other environment offering Chat is connected.")),
    }),
  );
}

interface RequestNewChatOptions {
  readonly chosenPrimary?: WebChatEnvironmentCandidate | null;
  readonly onUnavailable?: (resolution: UnavailableWebChatDestination) => void;
}

export async function requestWebNewChat(
  startScratchThread: (environmentId: EnvironmentId) => Promise<void>,
  options: RequestNewChatOptions = {},
): Promise<boolean> {
  const resolution = resolveCurrentWebChatEnvironment(options.chosenPrimary);
  if (resolution.status !== "ready") {
    (options.onUnavailable ?? promptForWebChatDestination)(resolution);
    return false;
  }
  setWindowSidebarMode("chat");
  await startScratchThread(resolution.primary.environmentId);
  return true;
}

/** Dispatches generic New actions according to the window's view at activation. */
export function newThreadActionForSidebarMode<T>(startCode: () => T, startChat: () => T): () => T {
  return getSidebarMode() === "chat" ? startChat : startCode;
}

export function useStartChat(chosenPrimary?: WebChatEnvironmentCandidate) {
  const chatEnvironments = useChatEnvironments(chosenPrimary);
  const { startScratchThread } = useScratchProject();
  const requestNewChat = (options: RequestNewChatOptions = {}) =>
    requestWebNewChat(startScratchThread, {
      chosenPrimary: chatEnvironments.primaryResolution.primary,
      ...options,
    });
  return { ...chatEnvironments, requestNewChat };
}
