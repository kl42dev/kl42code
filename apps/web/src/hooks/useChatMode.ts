import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  canStartChatOnEnvironment,
  nextSidebarRouteSyncDecision,
  resolvePrimaryChatEnvironment,
  selectablePrimaryChatEnvironments,
  serverConfigOffersChat,
  shouldShowChatEnvironmentBadge,
  type ChatEnvironmentCandidate,
  type PrimaryChatEnvironmentResolution,
  type SidebarRouteSyncState,
} from "@t3tools/client-runtime/state/chat-mode";
import type { EnvironmentId, SidebarMode } from "@t3tools/contracts";
import { msg } from "gt-react";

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
  readEnvironment,
  readEnvironments,
  readPrimaryEnvironmentId,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";

export interface WebChatEnvironmentCandidate extends ChatEnvironmentCandidate {
  readonly presentation: EnvironmentPresentation;
}

const windowSidebarModeListeners = new Set<() => void>();
let windowSidebarMode: SidebarMode | null = null;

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
}

export function useSyncSidebarModeForRoute(
  routeKey: string | null,
  expectedMode: SidebarMode | null,
): void {
  const lastSyncedRef = useRef<SidebarRouteSyncState | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switches this window's sidebar view when opening a thread or when an open thread's Code/Chat partition changes, without writing to persisted settings
  useEffect(() => {
    const decision = nextSidebarRouteSyncDecision(lastSyncedRef.current, {
      routeKey,
      expectedMode,
    });
    lastSyncedRef.current = decision.nextSynced;
    if (decision.action === "switch-window") {
      setWindowSidebarMode(decision.mode);
    }
  }, [routeKey, expectedMode]);
}

function buildChatEnvironmentCandidates(
  environments: ReadonlyArray<EnvironmentPresentation>,
): WebChatEnvironmentCandidate[] {
  return environments.map((presentation) => ({
    environmentId: presentation.environmentId,
    label: presentation.label,
    connectionPhase: presentation.connection.phase,
    serverConfig: presentation.serverConfig,
    presentation,
  }));
}

export function useChatEnvironments() {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const configuredPrimaryChatEnvironmentId = useClientSettings(
    (settings) => settings.primaryChatEnvironmentId,
  );
  const candidates = buildChatEnvironmentCandidates(environments);
  const primaryResolution = resolvePrimaryChatEnvironment({
    environments: candidates,
    configuredPrimaryChatEnvironmentId,
    clientPrimaryEnvironmentId: primaryEnvironmentId,
  });
  const selectableEnvironments = selectablePrimaryChatEnvironments(candidates);
  const showEnvironmentBadge = shouldShowChatEnvironmentBadge(candidates);
  const setPrimaryChatEnvironmentId = (environmentId: EnvironmentId | null) => {
    void persistClientSettingsPatch({ primaryChatEnvironmentId: environmentId });
  };
  return {
    candidates,
    primaryResolution,
    selectableEnvironments,
    showEnvironmentBadge,
    configuredPrimaryChatEnvironmentId,
    setPrimaryChatEnvironmentId,
  };
}

export function resolveCurrentWebChatEnvironment(): PrimaryChatEnvironmentResolution<WebChatEnvironmentCandidate> {
  const candidates = buildChatEnvironmentCandidates(readEnvironments());
  return resolvePrimaryChatEnvironment({
    environments: candidates,
    configuredPrimaryChatEnvironmentId: getClientSettings().primaryChatEnvironmentId,
    clientPrimaryEnvironmentId: readPrimaryEnvironmentId(),
  });
}

export type NewChatRequestResult =
  | { readonly started: true }
  | {
      readonly started: false;
      readonly resolution: Extract<
        PrimaryChatEnvironmentResolution<WebChatEnvironmentCandidate>,
        { readonly status: "primary-offline" | "primary-chat-disabled" | "none" }
      >;
    };

export function useStartChat() {
  const chatEnvironments = useChatEnvironments();
  const { startScratchThread } = useScratchProject();

  const startChatOnEnvironment = async (environmentId: EnvironmentId) => {
    const live = readEnvironment(environmentId);
    const liveCandidate = live
      ? {
          environmentId: live.environmentId,
          label: live.label,
          connectionPhase: live.connection.phase,
          serverConfig: live.serverConfig,
        }
      : chatEnvironments.candidates.find((entry) => entry.environmentId === environmentId);
    if (!liveCandidate || !canStartChatOnEnvironment(liveCandidate)) {
      if (
        liveCandidate &&
        liveCandidate.connectionPhase === "connected" &&
        !serverConfigOffersChat(liveCandidate.serverConfig)
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(
              msg("{environment} no longer offers Chat", { environment: liveCandidate.label }),
            ),
            description: m(msg("Offer Chat was turned off on this environment.")),
          }),
        );
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: liveCandidate
              ? m(msg("{environment} is offline", { environment: liveCandidate.label }))
              : m(msg("Environment unavailable")),
            description: m(msg("Connect this environment or choose another one to start a chat.")),
          }),
        );
      }
      return;
    }
    setWindowSidebarMode("chat");
    await startScratchThread(environmentId);
  };

  const requestNewChat = async (): Promise<NewChatRequestResult> => {
    const { primaryResolution } = chatEnvironments;
    if (primaryResolution.status === "ready") {
      await startChatOnEnvironment(primaryResolution.primary.environmentId);
      return { started: true };
    }
    return { started: false, resolution: primaryResolution };
  };

  return {
    ...chatEnvironments,
    startChatOnEnvironment,
    requestNewChat,
  };
}
