import type { ContextMenuItem } from "@t3tools/contracts";
import type { ClientSettings, SidebarGroup } from "@t3tools/contracts/settings";
import {
  createSidebarGroup,
  renameSidebarGroup,
  SIDEBAR_UNGROUPED_ID,
  type SidebarGroupsState,
} from "@t3tools/client-runtime/state/sidebar-groups";

import { requestSidebarGroupName } from "./components/sidebar/SidebarGroupNameDialog";
import { persistClientSettingsUpdate } from "./hooks/useSettings";
import { randomUUID } from "./lib/utils";

function selectSidebarGroupsState(settings: ClientSettings): SidebarGroupsState {
  return { groups: settings.sidebarGroups, assignments: settings.sidebarGroupAssignments };
}

/** Applies a change to the latest stored groups, so two quick menu picks cannot drop one. */
export function updateSidebarGroups(
  transform: (state: SidebarGroupsState) => SidebarGroupsState,
): Promise<unknown> {
  return persistClientSettingsUpdate((current) => {
    const next = transform(selectSidebarGroupsState(current));
    return { ...current, sidebarGroups: next.groups, sidebarGroupAssignments: next.assignments };
  }).catch((error: unknown) => {
    console.error("[SIDEBAR_GROUPS] update failed", error);
  });
}

type MoveTarget =
  | { readonly kind: "group"; readonly groupId: string | null }
  | { readonly kind: "new" };

export function buildMoveToGroupMenuItem(input: {
  readonly prefix: string;
  readonly label: string;
  readonly ungroupedLabel: string;
  readonly newGroupLabel: string;
  readonly groups: ReadonlyArray<SidebarGroup>;
  /** The current group, null for Ungrouped, undefined when members disagree. */
  readonly currentGroupId: string | null | undefined;
}): ContextMenuItem {
  return {
    id: `${input.prefix}menu`,
    label: input.label,
    icon: "folder-tree",
    children: [
      ...input.groups.map((group) => ({
        id: `${input.prefix}group:${group.id}`,
        label: group.name,
        checked: input.currentGroupId === group.id,
      })),
      {
        id: `${input.prefix}ungrouped`,
        label: input.ungroupedLabel,
        checked: input.currentGroupId === null,
        separatorBefore: input.groups.length > 0,
      },
      { id: `${input.prefix}new`, label: input.newGroupLabel, separatorBefore: true },
    ],
  };
}

export function parseMoveToGroupSelection(prefix: string, value: string): MoveTarget | null {
  if (!value.startsWith(prefix)) return null;
  const rest = value.slice(prefix.length);
  if (rest === "ungrouped") return { kind: "group", groupId: null };
  if (rest === "new") return { kind: "new" };
  if (rest.startsWith("group:")) return { kind: "group", groupId: rest.slice("group:".length) };
  return null;
}

/**
 * Resolves a menu pick to a group id, asking for a name for New Group…, then applies `assign`
 * to the same stored state that gains the new group.
 */
export async function applyMoveToGroup(
  target: MoveTarget,
  assign: (state: SidebarGroupsState, groupId: string | null) => SidebarGroupsState,
): Promise<void> {
  if (target.kind === "group") {
    await updateSidebarGroups((state) => assign(state, target.groupId));
    return;
  }
  const name = await requestSidebarGroupName();
  if (name === null) return;
  const group = { id: randomUUID(), name };
  await updateSidebarGroups((state) => assign(createSidebarGroup(state, group), group.id));
}

export type SidebarGroupMenuAction = "focus" | "exit-focus" | "rename" | "delete";

/** A group header's menu. Ungrouped can only be focused; it has no name or place to change. */
export function buildSidebarGroupMenuItems(input: {
  readonly groupId: string;
  readonly focused: boolean;
  readonly labels: Readonly<Record<SidebarGroupMenuAction, string>>;
}): ContextMenuItem<SidebarGroupMenuAction>[] {
  const { labels } = input;
  const focusItem: ContextMenuItem<SidebarGroupMenuAction> = input.focused
    ? { id: "exit-focus", label: labels["exit-focus"] }
    : { id: "focus", label: labels.focus };
  if (input.groupId === SIDEBAR_UNGROUPED_ID) return [focusItem];
  return [
    focusItem,
    { id: "rename", label: labels.rename, icon: "pencil", separatorBefore: true },
    {
      id: "delete",
      label: labels.delete,
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

/** Asks for a new name, prefilled with the current one, and renames the group in place. */
export async function renameSidebarGroupWithDialog(group: SidebarGroup): Promise<void> {
  const name = await requestSidebarGroupName({ mode: "rename", name: group.name });
  if (name === null) return;
  await updateSidebarGroups((state) => renameSidebarGroup(state, group.id, name));
}
