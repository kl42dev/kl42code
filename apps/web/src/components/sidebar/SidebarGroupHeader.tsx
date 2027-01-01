import {
  SIDEBAR_UNGROUPED_ID,
  type SidebarGroupStatus,
} from "@t3tools/client-runtime/state/sidebar-groups";
import type { ContextMenuSource } from "@t3tools/contracts";
import type { SidebarGroup } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { ChevronDownIcon, EllipsisIcon, FocusIcon, LayersIcon, XIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import {
  contextMenuSourceOf,
  isContextMenuKey,
  keyboardContextMenuPosition,
} from "../../contextMenuSource";

const STATUS_DOT_CLASS_NAME = {
  action: "bg-success",
  running: "bg-error",
} as const;

/** The group's sidebar tree row; rows and folders inside name it as their parent. */
export function sidebarGroupRowId(groupId: string) {
  return `group:${groupId}`;
}

export const SidebarGroupHeader = memo(function SidebarGroupHeader(props: {
  /** Ungrouped passes SIDEBAR_UNGROUPED_ID and is named here. */
  group: SidebarGroup;
  focused: boolean;
  collapsed: boolean;
  hiddenCount: number;
  status: SidebarGroupStatus | null;
  onToggle: (groupId: string) => void;
  onContextMenu: (
    group: SidebarGroup,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { group, collapsed, hiddenCount, status } = props;
  const gt = useGT();
  const ungrouped = group.id === SIDEBAR_UNGROUPED_ID;
  const menuOnly = props.focused || ungrouped;
  const name = ungrouped ? gt("Ungrouped") : group.name;
  const label = [ungrouped ? name : gt("{name} group", { name })];
  if (collapsed && hiddenCount > 0) {
    label.push(gt("Hidden threads ({count})", { count: hiddenCount }));
  }
  if (collapsed && status === "action") label.push(gt("needs your action"));
  if (collapsed && status === "running") label.push(gt("agent running"));
  return (
    <li data-testid="sidebar-group" className="relative mt-2 list-none first:mt-0">
      <button
        type="button"
        data-sidebar-row={sidebarGroupRowId(group.id)}
        aria-expanded={menuOnly ? undefined : !collapsed}
        aria-label={label.join(", ")}
        aria-haspopup={menuOnly ? "menu" : undefined}
        onClick={(event) => {
          if (menuOnly)
            props.onContextMenu(
              group,
              keyboardContextMenuPosition(event.currentTarget),
              contextMenuSourceOf(event),
            );
          else props.onToggle(group.id);
        }}
        onKeyDown={(event) => {
          if (!isContextMenuKey(event)) return;
          event.preventDefault();
          event.stopPropagation();
          props.onContextMenu(group, keyboardContextMenuPosition(event.currentTarget), "keyboard");
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <LayersIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-sidebar-foreground/90">
          {name}
        </span>
        {collapsed && status !== null ? (
          <span
            aria-hidden
            data-testid="sidebar-group-status"
            data-status={status}
            className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS_NAME[status])}
          />
        ) : null}
        {collapsed && hiddenCount > 0 ? (
          <span aria-hidden className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground">
            {hiddenCount}
          </span>
        ) : null}
        {menuOnly ? (
          <EllipsisIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
        ) : (
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
        )}
      </button>
    </li>
  );
});

/** Names the focused group above the list; the sidebar shows nothing else until focus ends. */
export function SidebarGroupFocusNotice(props: { name: string; onExit: () => void }) {
  const gt = useGT();
  return (
    <div
      data-testid="sidebar-group-focus"
      className="mb-1 flex h-8 items-center gap-2 rounded-(--control-radius) bg-sidebar-row-hover pr-1 pl-(--sidebar-row-content-inset) text-sm"
    >
      <FocusIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-sidebar-foreground/90">
        {gt("Focused: {name}", { name: props.name })}
      </span>
      <button
        type="button"
        aria-label={gt("Unfocus")}
        onClick={props.onExit}
        className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-(--control-radius) text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-active hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <XIcon aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}
