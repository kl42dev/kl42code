import { RegistryContext } from "@effect/atom-react";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import {
  createSkillsManager,
  type SkillsDetail,
  type SkillsManagerAdapter,
  type SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { runtime } from "../../lib/runtime";
import { randomUUID } from "../../lib/utils";
import { library } from "../../state/library";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";

export interface SkillsTarget {
  readonly context: SkillsLaunchContext;
  readonly groupProjectIds?: readonly ProjectId[];
  readonly draftInstanceId?: ProviderInstanceId;
}

export interface SkillsViewProps {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}

export type SkillsDetailProps<Kind extends SkillsDetail["kind"]> = SkillsViewProps & {
  readonly detail: Extract<SkillsDetail, { kind: Kind }>;
};

export function useSkillsManager(
  { context, groupProjectIds, draftInstanceId }: SkillsTarget,
  visible: boolean,
) {
  const registry = useContext(RegistryContext);
  const [adapter] = useState(() =>
    createSkillsManager({
      runtime: connectionAtomRuntime,
      registry,
      context,
      server: serverEnvironment,
      library,
      threads: threadEnvironment,
      connect: { run: (effect) => runtime.runPromiseExit(effect), newProjectId: randomUUID },
      held: ({ environmentId, savedThreadId }) =>
        Atom.make((get) => {
          const shell = savedThreadId
            ? get(
                environmentThreadShells.quietThreadShellAtom(
                  scopeThreadRef(environmentId, savedThreadId),
                ),
              )
            : null;
          const config = get(serverEnvironment.configValueAtom(environmentId));
          return {
            projects: get(environmentProjects.projectsAtom).flatMap((project) =>
              project.environmentId === environmentId
                ? [
                    {
                      environmentId,
                      projectId: project.id,
                      title: project.title,
                      workspaceRoot: project.workspaceRoot,
                      ...(project.isScratch ? { isScratch: true as const } : {}),
                    },
                  ]
                : [],
            ),
            thread: shell && {
              environmentId: shell.environmentId,
              threadId: shell.id,
              projectId: shell.projectId,
              worktreePath: shell.worktreePath,
              providerInstanceId: shell.providerInstanceId,
              activePromptSkills: shell.source.activePromptSkills,
            },
            ...(config?.scratchWorkspaceRoot
              ? { scratchWorkspaceRoot: config.scratchWorkspaceRoot }
              : {}),
            ...(draftInstanceId ? { draftInstanceId } : {}),
            ...(groupProjectIds ? { groupProjectIds } : {}),
          };
        }),
    }),
  );
  const snapshot = useSyncExternalStore(
    adapter.subscribe,
    adapter.getSnapshot,
    adapter.getSnapshot,
  );
  const mounted = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register and withdraw adapter demand with actual window and surface activity
  useEffect(() => {
    mounted.current = true;
    let active = false;
    const sync = () => {
      const activity = getDocumentActivity();
      const next = visible && activity.visible && activity.focused;
      if (next === active) return;
      active = next;
      adapter.setVisible(next);
    };
    const stop = visible ? subscribeDocumentActivity(sync) : undefined;
    let attached = true;
    // StrictMode replays the first setup before the browser can display it.
    queueMicrotask(() => {
      if (attached) sync();
    });
    return () => {
      attached = false;
      stop?.();
      if (active) adapter.setVisible(false);
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current) adapter.dispose();
      });
    };
  }, [adapter, visible]);

  return { adapter, snapshot };
}
