import { useEffect, useRef } from "react";
import {
  resolvePrimaryChatEnvironment,
  selectablePrimaryChatEnvironments,
  shouldShowChatEnvironmentBadge,
  type ChatEnvironmentCandidate,
  type PrimaryChatEnvironmentResolution,
} from "@t3tools/client-runtime/state/chat-mode";
import type { EnvironmentId, SidebarMode } from "@t3tools/contracts";

import { getClientSettings, persistClientSettingsPatch, useClientSettings } from "./useSettings";
import { useScratchProject } from "./useScratchProject";
import {
  type EnvironmentPresentation,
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

export type NewChatRequestResult =
  | { readonly started: true }
  | {
      readonly started: false;
      readonly resolution: Extract<
        PrimaryChatEnvironmentResolution<WebChatEnvironmentCandidate>,
        { readonly status: "primary-offline" | "none" }
      >;
    };

export function useStartChat() {
  const chatEnvironments = useChatEnvironments();
  const { startScratchThread } = useScratchProject();

  const startChatOnEnvironment = async (environmentId: EnvironmentId) => {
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
