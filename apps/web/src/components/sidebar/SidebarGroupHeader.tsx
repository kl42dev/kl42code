import type { SidebarGroupStatus } from "@t3tools/client-runtime/state/sidebar-groups";
import type { ContextMenuSource } from "@t3tools/contracts";
import type { SidebarGroup } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { ChevronDownIcon, LayersIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";

const STATUS_DOT_CLASS_NAME = {
  action: "bg-success",
  running: "bg-error",
} as const;

/** The group's sidebar tree row; rows and folders inside name it as their parent. */
export function sidebarGroupRowId(groupId: string) {
  return `group:${groupId}`;
}

/**
 * A personal sidebar group wrapping projects and threads. Closed, it shows how many rows it
 * hides and a dot for the most urgent of them; its accessible name says the same in words.
 */
export const SidebarGroupHeader = memo(function SidebarGroupHeader(props: {
  group: SidebarGroup;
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
  const label = [gt("{name} group", { name: group.name })];
  if (collapsed && hiddenCount > 0) {
    label.push(gt("{count, plural, one {# thread} other {# threads}}", { count: hiddenCount }));
  }
  if (collapsed && status === "action") label.push(gt("needs your action"));
  if (collapsed && status === "running") label.push(gt("agent running"));
  return (
    <li data-testid="sidebar-group" className="relative mt-2 list-none first:mt-0">
      <button
        type="button"
        data-sidebar-row={sidebarGroupRowId(group.id)}
        aria-expanded={!collapsed}
        aria-label={label.join(", ")}
        onClick={() => props.onToggle(group.id)}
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
          {group.name}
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
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
    </li>
  );
});
