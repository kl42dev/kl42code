import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  assignSidebarProjects,
  assignSidebarThreads,
  createSidebarGroup,
  deleteSidebarGroup,
  resolveSidebarProjectGroupId,
  resolveSidebarThreadGroupId,
  sidebarGroupThreadKey,
  sidebarGroupsActive,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedProjectRef } from "@t3tools/contracts";
import type { SidebarGroup } from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { uuidv4 } from "../lib/uuid";
import type { Preferences } from "../persistence/mobile-preferences";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "./preferences";

const NO_GROUPS: ReadonlyArray<SidebarGroup> = [];
const NO_ASSIGNMENTS: Readonly<Record<string, string>> = {};
const NO_IDS: readonly string[] = [];

const THREAD_PREFIX = "thread-group:";
const PROJECT_PREFIX = "project-group:";

function groupsState(preferences: Preferences): SidebarGroupsState {
  return {
    groups: preferences.sidebarGroups ?? NO_GROUPS,
    assignments: preferences.sidebarGroupAssignments ?? NO_ASSIGNMENTS,
  };
}

/** Labs groups for the thread list; `listGroups` is null while off or with no groups. */
export function useMobileSidebarGroups() {
  const gt = useGT();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null;
  const enabled = preferences?.sidebarGroupsEnabled === true;
  const state: SidebarGroupsState = {
    groups: preferences?.sidebarGroups ?? NO_GROUPS,
    assignments: preferences?.sidebarGroupAssignments ?? NO_ASSIGNMENTS,
  };
  const collapsedIds = preferences?.collapsedSidebarGroups ?? NO_IDS;

  // Transforms read the newest stored value, so quick successive picks all land.
  const update = (transform: (state: SidebarGroupsState) => SidebarGroupsState) =>
    savePreferences({
      transform: (current) => {
        const next = transform(groupsState(current));
        return { sidebarGroups: next.groups, sidebarGroupAssignments: next.assignments };
      },
    });
  const moveTo = (
    groupId: string | "new" | null,
    assign: (state: SidebarGroupsState, groupId: string | null) => SidebarGroupsState,
  ) => {
    if (groupId !== "new") {
      update((current) => assign(current, groupId));
      return;
    }
    Dialog.prompt({
      title: gt("New Group"),
      placeholder: gt("Name"),
      initialValue: "",
      cancelText: gt("Cancel"),
      confirmText: gt("Create and move"),
      onConfirm: (name) => {
        if (name.trim().length === 0) return;
        const group = { id: uuidv4(), name };
        update((current) => assign(createSidebarGroup(current, group), group.id));
      },
    });
  };

  return {
    enabled,
    state,
    collapsedIds,
    listGroups: sidebarGroupsActive(enabled, state) ? state : null,
    toggleCollapsed: (groupId: string) =>
      savePreferences({
        transform: (current) => {
          const ids = current.collapsedSidebarGroups ?? NO_IDS;
          return {
            collapsedSidebarGroups: ids.includes(groupId)
              ? ids.filter((id) => id !== groupId)
              : [...ids, groupId],
          };
        },
      }),
    confirmDelete: (
      group: SidebarGroup,
      threads: ReadonlyArray<Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">>,
    ) =>
      Dialog.confirm({
        title: gt("Delete group “{name}”?", { name: group.name }),
        message: gt("Its projects and threads return to Ungrouped."),
        cancelText: gt("Cancel"),
        confirmText: gt("Delete"),
        destructive: true,
        onConfirm: () => {
          const threadProjects = new Map(
            threads.map(
              (thread) =>
                [
                  sidebarGroupThreadKey(thread),
                  { environmentId: thread.environmentId, projectId: thread.projectId },
                ] as const,
            ),
          );
          update((current) => deleteSidebarGroup(current, group.id, threadProjects));
        },
      }),
    moveThread: (thread: EnvironmentThreadShell, groupId: string | "new" | null) =>
      moveTo(groupId, (current, id) => assignSidebarThreads(current, [thread], id)),
    moveProject: (refs: ReadonlyArray<ScopedProjectRef>, groupId: string | "new" | null) =>
      moveTo(groupId, (current, id) => assignSidebarProjects(current, refs, id)),
  };
}

function moveToGroupAction(input: {
  readonly prefix: string;
  readonly title: string;
  readonly ungroupedLabel: string;
  readonly newGroupLabel: string;
  readonly groups: ReadonlyArray<SidebarGroup>;
  readonly currentGroupId: string | null | undefined;
}): MenuAction {
  return {
    id: `${input.prefix}menu`,
    title: input.title,
    image: "folder",
    subactions: [
      ...input.groups.map((group): MenuAction => ({
        id: `${input.prefix}group:${group.id}`,
        title: group.name,
        state: input.currentGroupId === group.id ? "on" : "off",
      })),
      {
        id: `${input.prefix}ungrouped`,
        title: input.ungroupedLabel,
        state: input.currentGroupId === null ? "on" : "off",
      },
      { id: `${input.prefix}new`, title: input.newGroupLabel, image: "plus" },
    ],
  };
}

/** "Move to Group" for a thread, and for its project's checkouts when they are known. */
export function buildThreadGroupMenuActions(input: {
  readonly state: SidebarGroupsState;
  readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">;
  readonly projectRefs: ReadonlyArray<ScopedProjectRef> | null;
  readonly labels: {
    readonly moveThread: string;
    readonly moveProject: string;
    readonly ungroupedLabel: string;
    readonly newGroupLabel: string;
  };
}): MenuAction[] {
  return [
    moveToGroupAction({
      prefix: THREAD_PREFIX,
      title: input.labels.moveThread,
      ungroupedLabel: input.labels.ungroupedLabel,
      newGroupLabel: input.labels.newGroupLabel,
      groups: input.state.groups,
      currentGroupId: resolveSidebarThreadGroupId(input.state, input.thread),
    }),
    ...(input.projectRefs && input.projectRefs.length > 0
      ? [
          moveToGroupAction({
            prefix: PROJECT_PREFIX,
            title: input.labels.moveProject,
            ungroupedLabel: input.labels.ungroupedLabel,
            newGroupLabel: input.labels.newGroupLabel,
            groups: input.state.groups,
            currentGroupId: resolveSidebarProjectGroupId(input.state, input.projectRefs),
          }),
        ]
      : []),
  ];
}

/** The destination a group menu event names: a group id, null for Ungrouped, or "new". */
export function parseThreadGroupMenuEvent(
  event: string,
): { readonly scope: "thread" | "project"; readonly groupId: string | "new" | null } | null {
  const scope = event.startsWith(THREAD_PREFIX)
    ? "thread"
    : event.startsWith(PROJECT_PREFIX)
      ? "project"
      : null;
  if (scope === null) return null;
  const rest = event.slice((scope === "thread" ? THREAD_PREFIX : PROJECT_PREFIX).length);
  if (rest === "ungrouped") return { scope, groupId: null };
  if (rest === "new") return { scope, groupId: "new" };
  if (rest.startsWith("group:")) return { scope, groupId: rest.slice("group:".length) };
  return null;
}
