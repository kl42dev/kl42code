import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import {
  nextSidebarRouteSyncDecision,
  resolveSidebarModeForListedThread,
  resolveSidebarModeForThread,
  type SidebarRouteSyncState,
} from "@t3tools/client-runtime/state/chat-mode";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useRef } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig, useProjects, useServerConfigs } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentThreadShells } from "../../state/threads";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { setMobileSessionSidebarMode } from "../home/useChatMode";

export function useRememberThreadProject(
  project: EnvironmentProject | null,
  threadKey?: string | null,
  threadRef?: ScopedThreadRef | null,
) {
  const serverConfig = useEnvironmentServerConfig(project?.environmentId ?? null);
  const serverConfigs = useServerConfigs();
  const projects = useProjects();
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const workspaceEnvironments = useWorkspaceEnvironments();
  const environmentId = project?.environmentId;
  const projectId = project?.id;
  const isScratch =
    project !== null &&
    serverConfig !== null &&
    isScratchProject(project, serverConfig.scratchWorkspaceRoot);
  const remember = project !== null && serverConfig !== null && !isScratch;

  const projectByKey = new Map<string, EnvironmentProject>();
  for (const candidate of projects) {
    projectByKey.set(scopedProjectKey(candidate.environmentId, candidate.id), candidate);
  }
  if (project !== null) {
    projectByKey.set(scopedProjectKey(project.environmentId, project.id), project);
  }
  const connectedEnvironmentIds = new Set(
    workspaceEnvironments
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const classificationContext = {
    projectByKey,
    serverConfigByEnvironmentId: serverConfigs,
    connectedEnvironmentIds,
  };

  const listedResolution =
    threadRef != null
      ? resolveSidebarModeForListedThread(threadRef, threads, classificationContext)
      : null;
  const expectedSidebarMode =
    listedResolution?.expectedMode ??
    (project !== null && serverConfig !== null
      ? resolveSidebarModeForThread(
          { environmentId: project.environmentId, projectId: project.id },
          classificationContext,
        )
      : null);
  const syncKey =
    listedResolution?.listedThreadKey ??
    (project !== null && serverConfig !== null
      ? `${threadKey ?? ""}:${project.environmentId}:${project.id}`
      : null);
  const lastSyncedRef = useRef<SidebarRouteSyncState | null>(null);

  useFocusEffect(
    useCallback(() => {
      const preferences = appAtomRegistry.get(mobilePreferencesAtom);
      if (AsyncResult.isSuccess(preferences) && remember && environmentId && projectId) {
        const last = preferences.value.lastThreadProject;
        if (last?.environmentId !== environmentId || last?.projectId !== projectId) {
          void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
            lastThreadProject: { environmentId, projectId },
          });
        }
      }
      const decision = nextSidebarRouteSyncDecision(lastSyncedRef.current, {
        routeKey: syncKey,
        expectedMode: expectedSidebarMode,
      });
      lastSyncedRef.current = decision.nextSynced;
      if (decision.action === "switch-window") {
        setMobileSessionSidebarMode(decision.mode);
      }
    }, [environmentId, expectedSidebarMode, projectId, remember, syncKey]),
  );
}
