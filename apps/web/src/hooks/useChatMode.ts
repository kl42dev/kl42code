import { useEffect, useRef } from "react";
import {
  canStartChatOnEnvironment,
  resolvePrimaryChatEnvironment,
  selectablePrimaryChatEnvironments,
  serverConfigOffersChat,
  shouldShowChatEnvironmentBadge,
  type ChatEnvironmentCandidate,
  type PrimaryChatEnvironmentResolution,
} from "@t3tools/client-runtime/state/chat-mode";
import type { EnvironmentId, SidebarMode } from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { getClientSettings, persistClientSettingsPatch, useClientSettings } from "./useSettings";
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

export function setSidebarMode(mode: SidebarMode): void {
  if (getClientSettings().sidebarMode === mode) return;
  void persistClientSettingsPatch({ sidebarMode: mode });
}

export function toggleSidebarMode(): SidebarMode {
  const next: SidebarMode = getClientSettings().sidebarMode === "chat" ? "code" : "chat";
  void persistClientSettingsPatch({ sidebarMode: next });
  return next;
}

export function useSidebarMode(): readonly [SidebarMode, (mode: SidebarMode) => void] {
  const mode = useClientSettings((settings) => settings.sidebarMode);
  return [mode, setSidebarMode] as const;
}

export function useSyncSidebarModeForRoute(
  syncKey: string | null,
  expectedMode: SidebarMode | null,
): void {
  const lastSyncedKeyRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs persisted sidebar mode when route navigation opens a thread or Turn into project promotes a chat
  useEffect(() => {
    if (syncKey === null || expectedMode === null) {
      lastSyncedKeyRef.current = null;
      return;
    }
    if (lastSyncedKeyRef.current === syncKey) return;
    lastSyncedKeyRef.current = syncKey;
    setSidebarMode(expectedMode);
  }, [syncKey, expectedMode]);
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
    setSidebarMode("chat");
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
