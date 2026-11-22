import { useFocusEffect } from "@react-navigation/native";
import { resolveSidebarModeForThread } from "@t3tools/client-runtime/state/chat-mode";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useRef } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useWorkspaceEnvironments } from "../../state/workspace";

export function useRememberThreadProject(
  project: EnvironmentProject | null,
  threadKey?: string | null,
) {
  const serverConfig = useEnvironmentServerConfig(project?.environmentId ?? null);
  const workspaceEnvironments = useWorkspaceEnvironments();
  const environmentId = project?.environmentId;
  const projectId = project?.id;
  const isScratch =
    project !== null &&
    serverConfig !== null &&
    isScratchProject(project, serverConfig.scratchWorkspaceRoot);
  const remember = project !== null && serverConfig !== null && !isScratch;
  const connected =
    environmentId !== undefined &&
    workspaceEnvironments.some(
      (environment) =>
        environment.environmentId === environmentId && environment.connectionState === "connected",
    );
  const expectedSidebarMode =
    project !== null && serverConfig !== null
      ? resolveSidebarModeForThread(
          { environmentId: project.environmentId, projectId: project.id },
          {
            projectByKey: new Map([[`${project.environmentId}:${project.id}`, project]]),
            serverConfigByEnvironmentId: new Map([[project.environmentId, serverConfig]]),
            connectedEnvironmentIds: connected ? new Set([project.environmentId]) : new Set(),
          },
        )
      : null;
  const syncKey =
    project !== null && serverConfig !== null
      ? `${threadKey ?? ""}:${project.environmentId}:${project.id}`
      : null;
  const lastSyncedModeKeyRef = useRef<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      const preferences = appAtomRegistry.get(mobilePreferencesAtom);
      if (!AsyncResult.isSuccess(preferences)) return;
      const patch: {
        lastThreadProject?: { environmentId: string; projectId: string };
        sidebarMode?: "code" | "chat";
      } = {};
      if (remember && environmentId && projectId) {
        const last = preferences.value.lastThreadProject;
        if (last?.environmentId !== environmentId || last?.projectId !== projectId) {
          patch.lastThreadProject = { environmentId, projectId };
        }
      }
      if (syncKey !== null && expectedSidebarMode !== null) {
        if (lastSyncedModeKeyRef.current !== syncKey) {
          lastSyncedModeKeyRef.current = syncKey;
          if ((preferences.value.sidebarMode ?? "code") !== expectedSidebarMode) {
            patch.sidebarMode = expectedSidebarMode;
          }
        }
      }
      if (patch.lastThreadProject !== undefined || patch.sidebarMode !== undefined) {
        void runAtomCommand(appAtomRegistry, saveMobilePreferences, patch);
      }
    }, [environmentId, expectedSidebarMode, projectId, remember, syncKey]),
  );
}
