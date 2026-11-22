import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  canStartChatOnEnvironment,
  resolvePrimaryChatEnvironment,
  selectablePrimaryChatEnvironments,
  serverConfigOffersChat,
  shouldShowChatEnvironmentBadge,
  type ChatEnvironmentCandidate,
  type ChatThreadClassificationContext,
  type PrimaryChatEnvironmentResolution,
} from "@t3tools/client-runtime/state/chat-mode";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ServerConfig, SidebarMode } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useServerConfigs } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments, workspaceConnections } from "../../state/workspace";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";

function toConnectionPhase(
  connectionState: WorkspaceEnvironment["connectionState"],
): EnvironmentConnectionPhase {
  if (connectionState === "connected") return "connected";
  if (connectionState === "connecting" || connectionState === "reconnecting") {
    return "connecting";
  }
  return "offline";
}

function buildMobileChatEnvironmentCandidates(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>,
): ChatEnvironmentCandidate[] {
  return environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.environmentLabel,
    isEnabled: environment.isEnabled,
    connectionPhase: environment.isEnabled
      ? toConnectionPhase(environment.connectionState)
      : "offline",
    serverConfig: serverConfigs.get(environment.environmentId) ?? null,
  }));
}

export const mobileSessionSidebarModeAtom = Atom.make<SidebarMode | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:session-sidebar-mode"),
);

export function getMobileSidebarMode(): SidebarMode {
  const sessionMode = appAtomRegistry.get(mobileSessionSidebarModeAtom);
  if (sessionMode !== null) return sessionMode;
  const preferencesResult = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.sidebarMode ?? "code")
    : "code";
}

/** Switches the active mobile view without overwriting the saved manual default. */
export function setMobileSessionSidebarMode(mode: SidebarMode): void {
  if (appAtomRegistry.get(mobileSessionSidebarModeAtom) === mode) return;
  appAtomRegistry.set(mobileSessionSidebarModeAtom, mode);
}

export function useMobileSidebarMode(): readonly [SidebarMode, (mode: SidebarMode) => void] {
  const sessionMode = useAtomValue(mobileSessionSidebarModeAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const savedMode: SidebarMode = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.sidebarMode ?? "code")
    : "code";
  const mode: SidebarMode = sessionMode ?? savedMode;
  const setMode = (nextMode: SidebarMode) => {
    setMobileSessionSidebarMode(nextMode);
    if (savedMode === nextMode) return;
    void savePreferences({ sidebarMode: nextMode });
  };
  return [mode, setMode] as const;
}

export function useMobileChatEnvironments() {
  const workspaceEnvironments = useWorkspaceEnvironments();
  const serverConfigs = useServerConfigs();
  const projects = useProjects();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const primaryChatEnvironmentId = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.primaryChatEnvironmentId ?? null)
    : null;

  const candidates = buildMobileChatEnvironmentCandidates(workspaceEnvironments, serverConfigs);
  const selectable = selectablePrimaryChatEnvironments(candidates);
  const resolution = resolvePrimaryChatEnvironment({
    configuredPrimaryChatEnvironmentId: primaryChatEnvironmentId,
    clientPrimaryEnvironmentId: null,
    environments: candidates,
  });
  const showEnvironmentBadge = shouldShowChatEnvironmentBadge(candidates);

  const projectByKey = new Map<string, EnvironmentProject>();
  for (const project of projects) {
    projectByKey.set(scopedProjectKey(project.environmentId, project.id), project);
  }
  const connectedEnvironmentIds = new Set<EnvironmentId>(
    workspaceEnvironments
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const classificationContext: ChatThreadClassificationContext = {
    projectByKey,
    serverConfigByEnvironmentId: serverConfigs,
    connectedEnvironmentIds,
  };

  const setPrimaryChatEnvironmentId = (environmentId: EnvironmentId | null) => {
    void savePreferences({ primaryChatEnvironmentId: environmentId });
  };

  return {
    candidates,
    selectable,
    resolution,
    showEnvironmentBadge,
    classificationContext,
    primaryChatEnvironmentId,
    setPrimaryChatEnvironmentId,
  };
}

async function startMobileChatOnEnvironment(
  environmentId: EnvironmentId,
  openThreadRoute: (params: ReactNavigation.RootParamList["Thread"]) => void,
): Promise<boolean> {
  const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const liveEnvironment = environments.find((entry) => entry.environmentId === environmentId);
  const liveConfig = serverConfigs.get(environmentId) ?? null;
  const liveCandidate: ChatEnvironmentCandidate | null = liveEnvironment
    ? {
        environmentId: liveEnvironment.environmentId,
        label: liveEnvironment.environmentLabel,
        connectionPhase: liveEnvironment.isEnabled
          ? toConnectionPhase(liveEnvironment.connectionState)
          : "offline",
        serverConfig: liveConfig,
      }
    : null;
  if (!liveCandidate || !canStartChatOnEnvironment(liveCandidate)) {
    if (
      liveCandidate &&
      liveCandidate.connectionPhase === "connected" &&
      !serverConfigOffersChat(liveConfig)
    ) {
      Dialog.alert(
        m(msg("{environment} no longer offers Chat", { environment: liveCandidate.label })),
        m(msg("Offer Chat was turned off on this environment. Choose another environment.")),
      );
    } else if (liveCandidate) {
      Dialog.alert(
        m(msg("{environment} is offline", { environment: liveCandidate.label })),
        m(msg("Connect this environment or choose another environment to start a chat.")),
      );
    } else {
      Dialog.alert(
        m(msg("Could not start a new chat")),
        m(msg("This environment is no longer available.")),
      );
    }
    return false;
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.openScratch,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not start a new chat")),
        errorDisplayMessage(error, m) ??
          m(msg("The chat folder could not be opened on that environment.")),
      );
    }
    return false;
  }
  const project = result.value;
  openThreadRoute({
    draft: {
      requestId: uuidv4(),
      environmentId: String(project.environmentId),
      projectId: String(project.id),
      title: project.title,
      focusComposer: true,
    },
  });
  return true;
}

function resolveCurrentMobileChatResolution(): PrimaryChatEnvironmentResolution {
  const preferencesResult = appAtomRegistry.get(mobilePreferencesAtom);
  const preferredEnvironmentId = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.primaryChatEnvironmentId ?? null)
    : null;
  const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const candidates = buildMobileChatEnvironmentCandidates(environments, serverConfigs);
  return resolvePrimaryChatEnvironment({
    configuredPrimaryChatEnvironmentId: preferredEnvironmentId,
    clientPrimaryEnvironmentId: null,
    environments: candidates,
  });
}

export function triggerMobileNewChat(
  openThreadRoute: (params: ReactNavigation.RootParamList["Thread"]) => void,
  resolution: PrimaryChatEnvironmentResolution = resolveCurrentMobileChatResolution(),
): void {
  if (resolution.status === "ready") {
    void startMobileChatOnEnvironment(resolution.primary.environmentId, openThreadRoute);
    return;
  }
  if (resolution.status === "primary-offline" || resolution.status === "primary-chat-disabled") {
    const isChatDisabled = resolution.status === "primary-chat-disabled";
    const title = isChatDisabled
      ? m(msg("{environment} no longer offers Chat", { environment: resolution.primary.label }))
      : m(msg("{environment} is offline", { environment: resolution.primary.label }));
    if (resolution.alternatives.length > 0) {
      Dialog.choose({
        title,
        message: isChatDisabled
          ? m(
              msg(
                "Offer Chat was turned off on your primary chat environment. Choose another connected environment to start this chat, or change your primary in Settings.",
              ),
            )
          : m(
              msg(
                "Your primary chat environment is offline. Choose another connected environment to start this chat, or reconnect it.",
              ),
            ),
        options: resolution.alternatives.map((alternative) => ({
          id: String(alternative.environmentId),
          label: m(msg("Start on {environment}", { environment: alternative.label })),
          onSelect: () =>
            void startMobileChatOnEnvironment(alternative.environmentId, openThreadRoute),
        })),
        cancelText: m(msg("Cancel")),
      });
    } else {
      Dialog.alert(
        title,
        isChatDisabled
          ? m(
              msg(
                "Offer Chat was turned off on your primary chat environment and no other connected environment offers Chat.",
              ),
            )
          : m(
              msg(
                "Your primary chat environment is offline and no other connected environment offers Chat.",
              ),
            ),
      );
    }
    return;
  }
  Dialog.alert(
    m(msg("No environment offers Chat")),
    m(msg("Connect an environment with Offer Chat enabled in Settings to start a chat.")),
  );
}
