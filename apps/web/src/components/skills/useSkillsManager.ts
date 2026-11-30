import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SkillsLaunchContext } from "@t3tools/client-runtime/skillsManager";
import {
  createSkillsManager,
  type SkillsDetail,
  type SkillsManagerAdapter,
  type SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import { Atom } from "effect/reactivity";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { connectionAtomRuntime } from "../../connection/runtime";
import {
  getDocumentActivity,
  subscribeDocumentActivity,
  subscribeDocumentReturn,
} from "../../lib/documentActivity";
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
  readonly connectScope?: ConnectRegistryScope;
  readonly localPackageFilter?: LibraryPackageId;
}

export interface SkillsViewProps {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
}

export type SkillsDetailProps<Kind extends SkillsDetail["kind"]> = SkillsViewProps & {
  readonly detail: Extract<SkillsDetail, { kind: Kind }>;
};

interface RouteActions {
  scope: ConnectRegistryScope | undefined;
  filter: LibraryPackageId | null | undefined;
}

function applyRouteActions(adapter: SkillsManagerAdapter, actions: RouteActions) {
  const { visible, suspended } = adapter.getSnapshot();
  if (!suspended && actions.filter !== undefined) {
    const filter = actions.filter;
    actions.filter = undefined;
    adapter.setLocalPackageFilter(filter);
  }
  if (visible && actions.scope !== undefined) {
    const scope = actions.scope;
    actions.scope = undefined;
    adapter.openConnectTools(scope);
  }
}

export function useSkillsManager(
  { context, groupProjectIds, draftInstanceId, connectScope, localPackageFilter }: SkillsTarget,
  visible: boolean,
) {
  const registry = useContext(RegistryContext);
  const [heldOptions] = useState(() => Atom.make({ groupProjectIds, draftInstanceId }));
  const [adapter] = useState(() =>
    createSkillsManager({
      runtime: connectionAtomRuntime,
      registry,
      context,
      server: serverEnvironment,
      library,
      threads: threadEnvironment,
      hasCloudPublicConfig: hasCloudPublicConfig(),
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
          const { draftInstanceId, groupProjectIds } = get(heldOptions);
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
  const previousRoute = useRef<{ key: string; hadFilter: boolean } | null>(null);
  const pending = useRef<RouteActions>({ scope: undefined, filter: undefined });
  const routeKey = JSON.stringify([
    context,
    groupProjectIds,
    draftInstanceId,
    connectScope,
    localPackageFilter,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- commit route inputs before a handler can act on the preceding target
  useLayoutEffect(() => {
    const previous = previousRoute.current;
    if (previous?.key === routeKey) return;
    previousRoute.current = { key: routeKey, hadFilter: localPackageFilter !== undefined };
    pending.current = {
      scope: connectScope,
      filter: localPackageFilter ?? (previous?.hadFilter ? null : undefined),
    };
    Atom.batch(() => {
      registry.set(heldOptions, { groupProjectIds, draftInstanceId });
      if (previous) adapter.setContext(context);
    });
    applyRouteActions(adapter, pending.current);
  }, [
    adapter,
    connectScope,
    context,
    draftInstanceId,
    groupProjectIds,
    heldOptions,
    localPackageFilter,
    registry,
    routeKey,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bind the adapter to host visibility, document suspension, and focus return
  useEffect(() => {
    mounted.current = true;
    let shown = false;
    let suspended = false;
    let attached = true;
    const sync = () => {
      const occluded = !getDocumentActivity().visible;
      if (!shown) {
        if (occluded) return;
        shown = true;
        adapter.setVisible(true);
      } else {
        if (occluded === suspended) return;
        suspended = occluded;
        adapter.setSuspended(occluded);
      }
      if (!occluded) applyRouteActions(adapter, pending.current);
    };
    const stopActivity = visible ? subscribeDocumentActivity(sync) : undefined;
    const stopReturn = visible
      ? subscribeDocumentReturn(() => {
          if (shown && getDocumentActivity().visible) adapter.revalidate();
        })
      : undefined;
    // StrictMode replays the first setup before the browser can display it.
    if (visible)
      queueMicrotask(() => {
        if (attached) sync();
      });
    return () => {
      attached = false;
      stopActivity?.();
      stopReturn?.();
      if (shown) adapter.setVisible(false);
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current) adapter.dispose();
      });
    };
  }, [adapter, visible]);

  return { adapter, snapshot };
}
