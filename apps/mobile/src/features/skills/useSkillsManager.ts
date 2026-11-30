import { RegistryContext } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import type {
  SkillsHeldProject,
  SkillsHeldState,
  SkillsHeldThread,
  SkillsLaunchContext,
  SkillsTab,
} from "@t3tools/client-runtime/skillsManager";
import {
  createSkillsManager,
  type SkillsManagerAdapter,
  type SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import {
  EnvironmentId,
  ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import { Atom } from "effect/reactivity";
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { usePaneRole, type PaneRole } from "../../components/ui/Pane";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useAppActive } from "../../lib/appState";
import { runtime } from "../../lib/runtime";
import { uuidv4 } from "../../lib/uuid";
import {
  NativePrimaryColumnContext,
  NativeWorkspaceInspectorContext,
  NativeWorkspaceTabActivityContext,
} from "../../native/v5-workspace-context";
import { library } from "../../state/library";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";

export type SkillsRouteParams = {
  readonly environmentId?: EnvironmentId | undefined;
  readonly savedThreadId?: ThreadId | null | undefined;
  readonly draftProjectId?: ProjectId | null | undefined;
  readonly isScratch?: boolean | undefined;
  readonly requestedTab?: SkillsTab | undefined;
  readonly requestedDriver?: ProviderDriverKind | undefined;
  readonly draftInstanceId?: ProviderInstanceId | undefined;
  readonly groupProjectIds?: readonly ProjectId[] | undefined;
  readonly packageTools?: boolean | undefined;
  readonly localPackageFilter?: LibraryPackageId | null | undefined;
  readonly teamScope?: ConnectRegistryScope | undefined;
};

export type LibraryDeepLinkParams = {
  readonly tab?: string | undefined;
  readonly scope?: string | undefined;
  readonly packageId?: string | undefined;
  readonly packageTools?: boolean | string | undefined;
  readonly environmentId?: string | undefined;
  readonly projectId?: string | undefined;
};

const parseFlag = (value: boolean | string | undefined): boolean | undefined =>
  typeof value === "boolean"
    ? value
    : value === "true" || value === "1"
      ? true
      : value === "false" || value === "0"
        ? false
        : undefined;

/** Translates legacy `settings/library` deep-link parameters to Skills / Package tools route params. */
export function resolveLibraryDeepLinkParams(
  params?: LibraryDeepLinkParams | undefined,
): SkillsRouteParams {
  const { tab, scope } = params ?? {};
  const explicitTools = parseFlag(params?.packageTools);
  const shared = {
    environmentId: params?.environmentId ? EnvironmentId.make(params.environmentId) : undefined,
    draftProjectId: params?.projectId ? ProjectId.make(params.projectId) : undefined,
    localPackageFilter: params?.packageId ? (params.packageId as LibraryPackageId) : undefined,
    teamScope: scope?.startsWith("team:") ? (scope as ConnectRegistryScope) : undefined,
  };
  if (tab === "skills")
    return { ...shared, requestedTab: undefined, packageTools: explicitTools ?? false };
  if (tab === "thread" || tab === "project" || tab === "environment") {
    return { ...shared, requestedTab: tab, packageTools: explicitTools ?? false };
  }
  if (tab === "connect" || scope === "private" || shared.teamScope !== undefined) {
    return { ...shared, requestedTab: "connect", packageTools: explicitTools ?? true };
  }
  return { ...shared, requestedTab: "library", packageTools: explicitTools ?? true };
}

export function computeSkillsVisibility(input: {
  readonly explicitVisible: boolean;
  readonly focused: boolean;
  readonly appActive: boolean;
  readonly tabActive: boolean;
  readonly headerOnly: boolean;
  readonly paneRole: PaneRole | null;
  readonly primaryColumnPresented: boolean | null;
  readonly inspectorVisible: boolean;
}): boolean {
  if (!input.explicitVisible || !input.focused || !input.appActive) return false;
  if (!input.tabActive || input.headerOnly) return false;
  if (input.paneRole === "sidebar" && input.primaryColumnPresented !== null) {
    return input.primaryColumnPresented;
  }
  return input.paneRole === "inspector" ? input.inspectorVisible : true;
}

interface HeldMeta {
  readonly draftInstanceId?: ProviderInstanceId | undefined;
  readonly groupProjectIds?: readonly ProjectId[] | undefined;
}

const sameHeldMeta = (a: HeldMeta, b: HeldMeta) =>
  a.draftInstanceId === b.draftInstanceId &&
  (a.groupProjectIds === b.groupProjectIds ||
    (a.groupProjectIds !== undefined &&
      b.groupProjectIds !== undefined &&
      a.groupProjectIds.length === b.groupProjectIds.length &&
      a.groupProjectIds.every((id, i) => id === b.groupProjectIds![i])));

const sameLaunchContext = (a: SkillsLaunchContext, b: SkillsLaunchContext) =>
  a.environmentId === b.environmentId &&
  a.savedThreadId === b.savedThreadId &&
  a.draftProjectId === b.draftProjectId &&
  a.isScratch === b.isScratch &&
  a.requestedTab === b.requestedTab &&
  a.requestedDriver === b.requestedDriver &&
  a.packageTools === b.packageTools;

export interface UseSkillsManagerOptions {
  readonly context: SkillsLaunchContext;
  readonly draftInstanceId?: ProviderInstanceId | undefined;
  readonly groupProjectIds?: readonly ProjectId[] | undefined;
  readonly localPackageFilter?: LibraryPackageId | null | undefined;
  readonly teamScope?: ConnectRegistryScope | undefined;
  readonly visible?: boolean | undefined;
}

export function useSkillsManager(options: UseSkillsManagerOptions): {
  readonly adapter: SkillsManagerAdapter;
  readonly snapshot: SkillsManagerSnapshot;
} {
  const registry = useContext(RegistryContext);
  const focused = useIsFocused();
  const appActive = useAppActive();
  const tabActivity = useContext(NativeWorkspaceTabActivityContext);
  const paneRole = usePaneRole();
  const primaryColumn = useContext(NativePrimaryColumnContext);
  const inspector = useContext(NativeWorkspaceInspectorContext);

  const visible = computeSkillsVisibility({
    explicitVisible: options.visible ?? true,
    focused,
    appActive,
    tabActive: tabActivity?.active ?? true,
    headerOnly: tabActivity?.headerOnly === true,
    paneRole,
    primaryColumnPresented: primaryColumn ? primaryColumn.presented : null,
    inspectorVisible: inspector.visible || inspector.sheetOpen,
  });

  const [state] = useState(() => {
    const metaAtom = Atom.make<HeldMeta>({
      draftInstanceId: options.draftInstanceId,
      groupProjectIds: options.groupProjectIds,
    }).pipe(Atom.withLabel("mobile-skills-held-meta"));
    const held = (context: SkillsLaunchContext): Atom.Atom<SkillsHeldState> =>
      Atom.make((get): SkillsHeldState => {
        const meta = get(metaAtom);
        const projects: SkillsHeldProject[] = get(environmentProjects.projectsAtom).map((p) => ({
          environmentId: p.environmentId,
          projectId: p.id,
          workspaceRoot: p.workspaceRoot,
          title: p.title,
          ...(p.isScratch ? { isScratch: true as const } : {}),
        }));
        const shell =
          context.savedThreadId !== null
            ? get(
                environmentThreadShells.threadShellAtom({
                  environmentId: context.environmentId,
                  threadId: context.savedThreadId,
                }),
              )
            : null;
        const thread: SkillsHeldThread | null = shell
          ? {
              environmentId: shell.environmentId,
              threadId: shell.id,
              projectId: shell.projectId,
              worktreePath: shell.worktreePath,
              providerInstanceId: shell.providerInstanceId,
              activePromptSkills: shell.source.activePromptSkills,
            }
          : null;
        const scratchWorkspaceRoot = get(
          serverEnvironment.configValueAtom(context.environmentId),
        )?.scratchWorkspaceRoot;
        return {
          projects,
          thread,
          ...(meta.draftInstanceId !== undefined ? { draftInstanceId: meta.draftInstanceId } : {}),
          ...(meta.groupProjectIds !== undefined ? { groupProjectIds: meta.groupProjectIds } : {}),
          ...(scratchWorkspaceRoot !== undefined ? { scratchWorkspaceRoot } : {}),
        };
      });
    return {
      metaAtom,
      adapter: createSkillsManager({
        runtime: connectionAtomRuntime,
        registry,
        context: options.context,
        held,
        server: serverEnvironment,
        library,
        threads: threadEnvironment,
        connect: { run: (effect) => runtime.runPromiseExit(effect), newProjectId: uuidv4 },
      }),
    };
  });

  const lastContextRef = useRef(options.context);
  const lastMetaRef = useRef<HeldMeta>({
    draftInstanceId: options.draftInstanceId,
    groupProjectIds: options.groupProjectIds,
  });
  const seededRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates external held metadata atom for the mounted adapter
  useEffect(() => {
    const nextMeta: HeldMeta = {
      draftInstanceId: options.draftInstanceId,
      groupProjectIds: options.groupProjectIds,
    };
    if (!sameHeldMeta(lastMetaRef.current, nextMeta)) {
      lastMetaRef.current = nextMeta;
      registry.set(state.metaAtom, nextMeta);
    }
  }, [options.draftInstanceId, options.groupProjectIds, registry, state.metaAtom]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards explicit launch context changes to the WP5 adapter
  useEffect(() => {
    if (!sameLaunchContext(lastContextRef.current, options.context)) {
      lastContextRef.current = options.context;
      state.adapter.setContext(options.context);
    }
  }, [options.context, state.adapter]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs screen focus, app foreground, and split pane placement to adapter visibility
  useEffect(() => {
    state.adapter.setVisible(visible);
    if (visible && !seededRef.current) {
      seededRef.current = true;
      if (options.localPackageFilter)
        state.adapter.setLocalPackageFilter(options.localPackageFilter);
      if (options.teamScope) state.adapter.setTeamScopes([options.teamScope]);
    }
  }, [visible, options.localPackageFilter, options.teamScope, state.adapter]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the WP5 adapter and withdraws demand on unmount
  useEffect(() => () => state.adapter.dispose(), [state.adapter]);

  const snapshot = useSyncExternalStore(
    state.adapter.subscribe,
    state.adapter.getSnapshot,
    state.adapter.getSnapshot,
  );
  return { adapter: state.adapter, snapshot };
}
