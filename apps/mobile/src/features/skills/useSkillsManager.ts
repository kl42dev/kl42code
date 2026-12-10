import { RegistryContext } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import type {
  SkillsHeldProject,
  SkillsHeldState,
  SkillsHeldThread,
  SkillsLaunchContext,
} from "@t3tools/client-runtime/skillsManager";
import {
  createSkillsManager,
  type SkillsManagerParityAdapter,
  type SkillsManagerLaunchContext,
  type SkillsManagerSnapshot,
} from "@t3tools/client-runtime/state/skillsManager";
import type { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import type { ConnectRegistryScope } from "@t3tools/contracts/connectRegistry";
import type { LibraryPackageId } from "@t3tools/contracts/library";
import * as Crypto from "expo-crypto";
import { Atom } from "effect/reactivity";
import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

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
import { hasCloudPublicConfig } from "../cloud/publicConfig";

export {
  resolveLibraryDeepLinkParams,
  type LibraryDeepLinkParams,
  type SkillsRouteParams,
} from "./skillsRouteParams";

export type SkillsVisibilityState = "visible" | "suspended" | "hidden";

export interface SkillsVisibilityInput {
  /** Whether the hosting Skills sheet or route is open. */
  readonly sheetOpen: boolean;
  /** Whether this mounted Skills session has opened at least once (separates prewarm from retained). */
  readonly hasOpened: boolean;
  /** Whether the hosting navigation screen has focus. */
  readonly focused: boolean;
  /** Whether the native app is in the active foreground state. */
  readonly appActive: boolean;
  /** Whether the hosting workspace tab is active. */
  readonly tabActive: boolean;
  /** Whether the route is rendered in header-only mode. */
  readonly headerOnly: boolean;
  /** Split-pane placement when rendered inside a split layout. */
  readonly paneRole: PaneRole | null;
  readonly primaryColumnPresented: boolean | null;
  readonly inspectorVisible: boolean;
  /** Whether a Skills native overlay is visibly presented even if background navigation unfocused. */
  readonly overlayPresented?: boolean | undefined;
  /** Whether an inner detail sheet (model detail, Package tools, or Create form) is open. */
  readonly detailOpen: boolean;
}

/** Pure three-state visibility mapping from focus, AppState, split-pane placement, and sheet state. */
export function computeSkillsVisibility(input: SkillsVisibilityInput): SkillsVisibilityState {
  if (!input.sheetOpen) return "hidden";
  if (input.headerOnly) return input.hasOpened ? "suspended" : "hidden";
  if (!input.appActive) return input.hasOpened ? "suspended" : "hidden";
  if (!input.tabActive) return "suspended";
  if (input.overlayPresented) return "visible";
  const sidebarPresented = input.paneRole === "sidebar" && input.primaryColumnPresented === true;
  if (!input.focused && !sidebarPresented) return "suspended";
  if (input.paneRole === "sidebar" && input.primaryColumnPresented === false) return "suspended";
  if (input.paneRole === "inspector" && !input.inspectorVisible) {
    return input.hasOpened ? "suspended" : "hidden";
  }
  return "visible";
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

const sameLaunchContext = (a: SkillsManagerLaunchContext, b: SkillsManagerLaunchContext) =>
  a.environmentId === b.environmentId &&
  a.savedThreadId === b.savedThreadId &&
  a.draftProjectId === b.draftProjectId &&
  a.isScratch === b.isScratch &&
  a.requestedTab === b.requestedTab &&
  a.requestedDriver === b.requestedDriver &&
  a.packageTools === b.packageTools &&
  a.fileViewer === b.fileViewer &&
  a.connectScope === b.connectScope;

export interface UseSkillsManagerOptions {
  readonly context: SkillsManagerLaunchContext;
  readonly draftInstanceId?: ProviderInstanceId | undefined;
  readonly groupProjectIds?: readonly ProjectId[] | undefined;
  readonly localPackageFilter?: LibraryPackageId | null | undefined;
  readonly teamScope?: ConnectRegistryScope | undefined;
  readonly visible?: boolean | undefined;
}

export function useSkillsManager(options: UseSkillsManagerOptions): {
  readonly adapter: SkillsManagerParityAdapter;
  readonly snapshot: SkillsManagerSnapshot;
  readonly visibility: SkillsVisibilityState;
  readonly cancelPendingPackageFilter: () => void;
} {
  const registry = useContext(RegistryContext);
  const focused = useIsFocused();
  const appActive = useAppActive();
  const tabActivity = useContext(NativeWorkspaceTabActivityContext);
  const paneRole = usePaneRole();
  const primaryColumn = useContext(NativePrimaryColumnContext);
  const inspector = useContext(NativeWorkspaceInspectorContext);
  const [hasOpened, setHasOpened] = useState(false);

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
        randomBytes: Crypto.getRandomBytes,
        context: options.context,
        held,
        server: serverEnvironment,
        library,
        threads: threadEnvironment,
        hasCloudPublicConfig: hasCloudPublicConfig(),
        connect: { run: (effect) => runtime.runPromiseExit(effect), newProjectId: uuidv4 },
      }),
    };
  });

  const snapshot = useSyncExternalStore(
    state.adapter.subscribe,
    state.adapter.getSnapshot,
    state.adapter.getSnapshot,
  );
  const detailOpen = snapshot.detail !== null || snapshot.toolsTarget !== null;
  const visibility = computeSkillsVisibility({
    sheetOpen: options.visible ?? true,
    hasOpened,
    focused,
    appActive,
    tabActive: tabActivity?.active ?? true,
    headerOnly: tabActivity?.headerOnly === true,
    paneRole,
    primaryColumnPresented: primaryColumn ? primaryColumn.presented : null,
    inspectorVisible: inspector.visible || inspector.sheetOpen,
    detailOpen,
  });
  if (!hasOpened && visibility === "visible") setHasOpened(true);

  const targetKey = [
    options.context.environmentId,
    options.context.savedThreadId ?? "",
    options.context.draftProjectId ?? "",
    options.context.isScratch ? "1" : "0",
    (options.groupProjectIds ?? []).join(","),
  ].join("|");

  const lastContextRef = useRef(options.context);
  const lastMetaRef = useRef<HeldMeta>({
    draftInstanceId: options.draftInstanceId,
    groupProjectIds: options.groupProjectIds,
  });
  const lastVisibilityRef = useRef<SkillsVisibilityState | null>(null);
  const lastFocusedRef = useRef(focused);
  const hasBeenVisibleRef = useRef(false);
  const seededFilterRef = useRef<LibraryPackageId | null | undefined>(undefined);
  const seededTeamScopeRef = useRef<ConnectRegistryScope | undefined>(undefined);
  const pendingPackageFilterRef = useRef<{
    readonly value: LibraryPackageId | null;
    readonly targetKey: string;
  } | null>(null);
  const cancelPendingPackageFilter = useCallback(() => {
    pendingPackageFilterRef.current = null;
  }, []);

  const filterApplyEnabled = snapshot.localPackageFilterEdit?.apply.enabled === true;
  const appliedPackageFilter = snapshot.localPackageFilterEdit?.applied ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- withdraws demand before context updates when leaving visible, and applies latest context before opening/resuming
  useEffect(() => {
    const nextMeta: HeldMeta = {
      draftInstanceId: options.draftInstanceId,
      groupProjectIds: options.groupProjectIds,
    };
    const applyContextAndMeta = () => {
      if (!sameHeldMeta(lastMetaRef.current, nextMeta)) {
        lastMetaRef.current = nextMeta;
        registry.set(state.metaAtom, nextMeta);
      }
      if (!sameLaunchContext(lastContextRef.current, options.context)) {
        lastContextRef.current = options.context;
        state.adapter.setContext(options.context);
      }
    };

    if (options.localPackageFilter !== seededFilterRef.current) {
      if (options.context.environmentId !== "none") {
        seededFilterRef.current = options.localPackageFilter;
        pendingPackageFilterRef.current =
          options.localPackageFilter !== undefined
            ? { value: options.localPackageFilter, targetKey }
            : null;
      }
    } else if (
      pendingPackageFilterRef.current !== null &&
      pendingPackageFilterRef.current.targetKey !== targetKey
    ) {
      pendingPackageFilterRef.current = null;
    }

    const prevVisibility = lastVisibilityRef.current;
    const prevFocused = lastFocusedRef.current;
    lastVisibilityRef.current = visibility;
    lastFocusedRef.current = focused;

    if (visibility !== "visible") {
      if (prevVisibility !== visibility) {
        if (visibility === "suspended") state.adapter.setSuspended(true);
        else state.adapter.setVisible(false);
      }
      applyContextAndMeta();
      return;
    }

    applyContextAndMeta();

    if (prevVisibility !== visibility) {
      const resuming = prevVisibility === "suspended" && hasBeenVisibleRef.current;
      hasBeenVisibleRef.current = true;
      state.adapter.setVisible(true);
      state.adapter.setSuspended(false);
      if (resuming) state.adapter.revalidate();
    } else if (focused && !prevFocused) {
      state.adapter.revalidate();
    }

    if (options.teamScope !== seededTeamScopeRef.current) {
      seededTeamScopeRef.current = options.teamScope;
      if (
        options.teamScope &&
        options.teamScope !== "private" &&
        !options.context.connectScope &&
        !(options.context.packageTools && options.context.requestedTab === "connect")
      ) {
        state.adapter.setTeamScope(options.teamScope, true);
      }
    }

    const pendingFilter = pendingPackageFilterRef.current;
    if (pendingFilter !== null && filterApplyEnabled) {
      if (appliedPackageFilter === pendingFilter.value) {
        pendingPackageFilterRef.current = null;
      } else {
        state.adapter.setLocalPackageFilter(pendingFilter.value);
      }
    }
  }, [
    visibility,
    focused,
    targetKey,
    filterApplyEnabled,
    appliedPackageFilter,
    options.context,
    options.draftInstanceId,
    options.groupProjectIds,
    options.localPackageFilter,
    options.teamScope,
    registry,
    state.metaAtom,
    state.adapter,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the WP5 adapter and withdraws demand on unmount
  useEffect(() => () => state.adapter.dispose(), [state.adapter]);

  return { adapter: state.adapter, snapshot, visibility, cancelPendingPackageFilter };
}
