import { createContext, use, useLayoutEffect } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  chatDestinationUnavailableTitle,
  createLastKnownOfferChatByEnvironmentAtom,
  isDraftInSidebarMode,
  nextSidebarRouteSyncDecision,
  resolveSidebarModeForListedThread,
  type SidebarRouteSyncState,
  resolvePrimaryChatEnvironment,
  selectablePrimaryChatEnvironments,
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
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ScopedProjectRef,
  type ServerConfig,
  type SidebarMode,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import { environmentCatalog } from "../../connection/catalog";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useServerConfigs } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { projectEnvironment } from "../../state/projects";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments, workspaceConnections } from "../../state/workspace";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { steadyThreadListShells } from "../../state/threads";
import { createNewTaskDraft } from "../../state/use-composer-drafts";
import { draftRouteIdentity } from "../threads/thread-route-state";

const lastKnownOfferChatAtom = createLastKnownOfferChatByEnvironmentAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const MobileSidebarRouteModeContext = createContext<SidebarMode | null>(null);
const NO_ROUTE_SHELLS = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const mobileSidebarRouteSyncAtom = Atom.make<SidebarRouteSyncState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:sidebar-route-sync"),
);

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
  lastKnownOfferChat: ReadonlyMap<EnvironmentId, boolean>,
): ChatEnvironmentCandidate[] {
  return environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.environmentLabel,
    isEnabled: environment.isEnabled,
    connectionPhase: environment.isEnabled
      ? toConnectionPhase(environment.connectionState)
      : "offline",
    serverConfig: serverConfigs.get(environment.environmentId) ?? null,
    lastKnownOfferChat: lastKnownOfferChat.get(environment.environmentId),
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
  const routeMode = use(MobileSidebarRouteModeContext);
  const sessionMode = useAtomValue(mobileSessionSidebarModeAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const savedMode: SidebarMode = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.sidebarMode ?? "code")
    : "code";
  const mode: SidebarMode = routeMode ?? sessionMode ?? savedMode;
  const setMode = (nextMode: SidebarMode) => {
    setMobileSessionSidebarMode(nextMode);
    if (savedMode === nextMode) return;
    void savePreferences({ sidebarMode: nextMode });
  };
  return [mode, setMode] as const;
}

export function useMobileRouteSidebarMode(
  params: ReactNavigation.RootParamList["Thread"] | undefined,
): SidebarMode {
  const [mode] = useMobileSidebarMode();
  const { classificationContext } = useMobileChatEnvironments();
  const threadRef =
    params?.environmentId && params.threadId
      ? {
          environmentId: EnvironmentId.make(params.environmentId),
          threadId: ThreadId.make(params.threadId),
        }
      : null;
  const threads = useAtomValue(
    threadRef === null ? NO_ROUTE_SHELLS : steadyThreadListShells.quietThreadShellsAtom,
  );
  const resolved =
    threadRef === null
      ? null
      : resolveSidebarModeForListedThread(threadRef, threads, classificationContext);
  const draft = params?.draft;
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const draftEnvironmentId = first(draft?.environmentId);
  const draftProjectId = first(draft?.projectId);
  const project =
    draftEnvironmentId &&
    draftProjectId &&
    classificationContext.projectByKey.has(`${draftEnvironmentId}:${draftProjectId}`)
      ? {
          environmentId: EnvironmentId.make(draftEnvironmentId),
          projectId: ProjectId.make(draftProjectId),
        }
      : null;
  const expectedMode =
    resolved?.expectedMode ??
    (project === null
      ? null
      : isDraftInSidebarMode(project, "chat", classificationContext)
        ? "chat"
        : "code");
  const lastSynced = useAtomValue(mobileSidebarRouteSyncAtom);
  const decision = nextSidebarRouteSyncDecision(lastSynced, {
    routeKey: resolved?.routeKey ?? (draft ? draftRouteIdentity(draft) : null),
    expectedMode,
  });
  const synced = decision.nextSynced;
  const followedMode = decision.action === "switch-window" ? decision.mode : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the imperative New action to match the view already rendered for the active route
  useLayoutEffect(() => {
    if (followedMode !== null) setMobileSessionSidebarMode(followedMode);
    if (synced !== lastSynced) appAtomRegistry.set(mobileSidebarRouteSyncAtom, synced);
  }, [followedMode, lastSynced, synced]);
  return followedMode ?? mode;
}

export function useMobileChatEnvironments() {
  const workspaceEnvironments = useWorkspaceEnvironments();
  const serverConfigs = useServerConfigs();
  const projects = useProjects();
  const lastKnownOfferChat = useAtomValue(lastKnownOfferChatAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const primaryChatEnvironmentId = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.primaryChatEnvironmentId ?? null)
    : null;

  const candidates = buildMobileChatEnvironmentCandidates(
    workspaceEnvironments,
    serverConfigs,
    lastKnownOfferChat,
  );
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
    lastKnownOfferChatByEnvironmentId: lastKnownOfferChat,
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

function resolveCurrentMobileChatResolution(
  chosenPrimary: ChatEnvironmentCandidate | null,
): PrimaryChatEnvironmentResolution {
  const preferencesResult = appAtomRegistry.get(mobilePreferencesAtom);
  const preferredEnvironmentId = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.primaryChatEnvironmentId ?? null)
    : null;
  const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
  const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
  const candidates = buildMobileChatEnvironmentCandidates(
    environments,
    serverConfigs,
    appAtomRegistry.get(lastKnownOfferChatAtom),
  );
  return resolvePrimaryChatEnvironment({
    configuredPrimaryChatEnvironmentId: preferredEnvironmentId,
    chosenPrimary,
    clientPrimaryEnvironmentId: null,
    environments: candidates,
  });
}

type ThreadRouteParams = ReactNavigation.RootParamList["Thread"];
type CodeDraft = NonNullable<ThreadRouteParams["draft"]>;
type MobileThreadRouteStart = {
  readonly mode: SidebarMode;
  readonly openThreadRoute: (params: ThreadRouteParams) => void;
  readonly code?: CodeDraft | (() => CodeDraft);
};

export function startMobileThread(request: {
  readonly mode: "code";
  readonly storeDraft: ScopedProjectRef;
}): string;
export function startMobileThread(request: MobileThreadRouteStart): void;
export function startMobileThread(
  request:
    | MobileThreadRouteStart
    | { readonly mode: "code"; readonly storeDraft: ScopedProjectRef },
): string | void {
  if ("storeDraft" in request) return createNewTaskDraft(request.storeDraft);
  const { mode, openThreadRoute, code } = request;
  if (mode === "code") {
    openThreadRoute({ draft: typeof code === "function" ? code() : (code ?? {}) });
    return;
  }
  const chooseDestination = (chosenPrimary: ChatEnvironmentCandidate | null) => {
    const resolution = resolveCurrentMobileChatResolution(chosenPrimary);
    if (resolution.status === "ready") {
      void startMobileChatOnEnvironment(resolution.primary.environmentId, openThreadRoute);
      return;
    }

    const title = chatDestinationUnavailableTitle(resolution, m);
    if (resolution.status === "none") {
      Dialog.alert(
        title,
        m(msg("Connect an environment with Offer Chat enabled in Settings to start a chat.")),
      );
    } else if (resolution.alternatives.length > 0) {
      Dialog.choose({
        title,
        message: m(msg("Choose another connected environment to start a chat.")),
        options: resolution.alternatives.map((alternative) => ({
          id: String(alternative.environmentId),
          label: m(msg("Start on {environment}", { environment: alternative.label })),
          onSelect: () => chooseDestination(alternative),
        })),
        cancelText: m(msg("Cancel")),
      });
    } else {
      Dialog.alert(title, m(msg("No other environment offering Chat is connected.")));
    }
  };

  chooseDestination(null);
}
