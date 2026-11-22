import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  assignSidebarProjects,
  assignSidebarThreads,
  createSidebarGroup,
  deleteSidebarGroup,
  resolveSidebarProjectGroupId,
  resolveSidebarThreadGroupId,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { SidebarGroup } from "@t3tools/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import type { HomeProjectScope } from "../features/home/homeThreadList";
import { uuidv4 } from "../lib/uuid";
import { useAtomCommand } from "./use-atom-command";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { sidebarGroupsState, mobileSidebarGroupsAtom } from "./sidebar-group-preferences";

const NO_IDS: readonly string[] = [];
const EMPTY_GROUPS = sidebarGroupsState(null);

const THREAD_PREFIX = "thread-group:";
const PROJECT_PREFIX = "project-group:";

/** Labs groups for the thread list; `listGroups` is null while off or with no groups. */
export function useMobileSidebarGroups() {
  const gt = useGT();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null;
  const enabled = preferences?.sidebarGroupsEnabled === true;
  const collapsedIds = preferences?.collapsedSidebarGroups ?? NO_IDS;
  const listGroups = useAtomValue(mobileSidebarGroupsAtom);
  const state = listGroups ?? EMPTY_GROUPS;

  // Transforms read the newest stored value, so quick successive picks all land.
  const update = (transform: (state: SidebarGroupsState) => SidebarGroupsState) =>
    void savePreferences({
      transform: (current) => {
        const next = transform(sidebarGroupsState(current));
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
    listGroups,
    toggleCollapsed: (groupId: string) =>
      void savePreferences({
        transform: (current) => {
          const ids = current.collapsedSidebarGroups ?? NO_IDS;
          return {
            collapsedSidebarGroups: ids.includes(groupId)
              ? ids.filter((id) => id !== groupId)
              : [...ids, groupId],
          };
        },
      }),
    confirmDelete: (group: SidebarGroup) =>
      Dialog.confirm({
        title: gt("Delete group “{name}”?", { name: group.name }),
        message: gt("Its projects and threads return to Ungrouped."),
        cancelText: gt("Cancel"),
        confirmText: gt("Delete"),
        destructive: true,
        onConfirm: () => {
          update((current) => deleteSidebarGroup(current, group.id));
        },
      }),
    moveThread: (thread: EnvironmentThreadShell, groupId: string | "new" | null) =>
      moveTo(groupId, (current, id) => assignSidebarThreads(current, [thread], id)),
    moveProject: (project: HomeProjectScope, groupId: string | "new" | null) =>
      moveTo(groupId, (current, id) =>
        assignSidebarProjects(current, project.projectRefs, id, project.key),
      ),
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

export function buildProjectGroupMenuAction(input: {
  readonly state: SidebarGroupsState;
  readonly project: HomeProjectScope;
  readonly title: string;
  readonly ungroupedLabel: string;
  readonly newGroupLabel: string;
}): MenuAction {
  return moveToGroupAction({
    prefix: PROJECT_PREFIX,
    title: input.title,
    ungroupedLabel: input.ungroupedLabel,
    newGroupLabel: input.newGroupLabel,
    groups: input.state.groups,
    currentGroupId: resolveSidebarProjectGroupId(input.state, input.project.projectRefs),
  });
}

/** "Move to Group" for a thread, and for its project's checkouts when they are known. */
export function buildThreadGroupMenuActions(input: {
  readonly state: SidebarGroupsState;
  readonly thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">;
  readonly project: HomeProjectScope | null;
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
    ...(input.project !== null
      ? [
          buildProjectGroupMenuAction({
            state: input.state,
            project: input.project,
            title: input.labels.moveProject,
            ungroupedLabel: input.labels.ungroupedLabel,
            newGroupLabel: input.labels.newGroupLabel,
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
