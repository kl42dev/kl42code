import {
  indexSidebarGroupProjects,
  sidebarGroupsActive,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";
import type { SidebarGroup } from "@t3tools/contracts/settings";
import { AsyncResult, Atom } from "effect/reactivity";

import { buildHomeProjectScopes, type HomeProjectScope } from "../features/home/homeThreadList";
import { scopedProjectKey } from "../lib/scopedEntities";
import type { Preferences } from "../persistence/mobile-preferences";
import { mobilePreferencesAtom } from "./preferences";
import { resolveMobileProjectGroupingSettings } from "./project-grouping.logic";
import { environmentProjects } from "./projects";

const NO_GROUPS: ReadonlyArray<SidebarGroup> = [];
const NO_ASSIGNMENTS: Readonly<Record<string, string>> = {};
const NO_PROJECT_SCOPES: ReadonlyMap<string, HomeProjectScope> = new Map();

export function sidebarGroupsState(preferences: Preferences | null): SidebarGroupsState {
  return {
    groups: preferences?.sidebarGroups ?? NO_GROUPS,
    assignments: preferences?.sidebarGroupAssignments ?? NO_ASSIGNMENTS,
  };
}

const enabledAtom = Atom.map(
  mobilePreferencesAtom,
  (result) => AsyncResult.isSuccess(result) && result.value.sidebarGroupsEnabled === true,
);
const groupListAtom = Atom.map(mobilePreferencesAtom, (result) =>
  AsyncResult.isSuccess(result) ? (result.value.sidebarGroups ?? NO_GROUPS) : NO_GROUPS,
);
const assignmentsAtom = Atom.map(mobilePreferencesAtom, (result) =>
  AsyncResult.isSuccess(result)
    ? (result.value.sidebarGroupAssignments ?? NO_ASSIGNMENTS)
    : NO_ASSIGNMENTS,
);
const groupingModeAtom = Atom.map(
  mobilePreferencesAtom,
  (result) =>
    resolveMobileProjectGroupingSettings(AsyncResult.isSuccess(result) ? result.value : {})
      .sidebarProjectGroupingMode,
);

export const mobileSidebarProjectScopesAtom = Atom.make((get) => {
  if (!get(enabledAtom)) return NO_PROJECT_SCOPES;
  const scopes = buildHomeProjectScopes({
    projects: get(environmentProjects.projectsAtom),
    environmentId: null,
    projectGroupingMode: get(groupingModeAtom),
  });
  return new Map(
    scopes.flatMap((scope) =>
      scope.projectRefs.map((ref) => [scopedProjectKey(ref.environmentId, ref.projectId), scope]),
    ),
  );
});

export const mobileSidebarGroupsAtom = Atom.make((get): SidebarGroupsState | null => {
  const enabled = get(enabledAtom);
  const state = { groups: get(groupListAtom), assignments: get(assignmentsAtom) };
  if (!sidebarGroupsActive(enabled, state)) return null;
  const scopes = new Set(get(mobileSidebarProjectScopesAtom).values());
  const projectKeysByRef = indexSidebarGroupProjects(
    Array.from(scopes, ({ key, projectRefs }) => ({ key, memberProjectRefs: projectRefs })),
  );
  return { ...state, projectKeysByRef };
});
