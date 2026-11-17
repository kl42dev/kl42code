import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";

import { threadCanArchive } from "../home/threadArchive";
import { getThreadListV2NewBranchMenuTitle } from "./thread-list-v2-row-appearance";
import { buildThreadTitleRegenerationMenuItems } from "./thread-title-regeneration-menu";
import { layoutThreadListV2RowMenuActions } from "./threadListV2";

const DELETE_ACTION: MenuAction = {
  id: "delete",
  title: "Delete",
  image: "trash",
  attributes: { destructive: true },
};
const ARCHIVE_ACTION: MenuAction = { id: "archive", title: "Archive", image: "archivebox" };

export function buildThreadRowSnoozePresetActions(
  presets: ReadonlyArray<SnoozePreset>,
): MenuAction[] {
  return [
    ...presets.map((preset) => ({
      id: `snooze:${preset.id}`,
      title: preset.label,
      subtitle: preset.whenLabel,
    })),
    { id: "snooze:custom", title: "Custom…" },
  ];
}

/**
 * A thread's long-press menu, shared by its list row and the open thread's header title so the
 * two never drift. `reorder` is null where the menu has no list position, such as the header.
 */
export function buildThreadRowMenuActions(input: {
  readonly nested: boolean;
  readonly thread: Pick<
    EnvironmentThreadShell,
    "branch" | "pinnedAt" | "autoSettleDisabledAt" | "runtime" | "titleRegeneration"
  >;
  readonly variant: "card" | "slim";
  readonly snoozed: boolean;
  readonly settlementSupported: boolean;
  /** The snooze presets submenu, when the thread can be snoozed. */
  readonly snoozePresetActions: ReadonlyArray<MenuAction> | null;
  readonly pinningSupported: boolean;
  readonly autoSettleOptOutSupported: boolean;
  readonly titleRegenerationSupported: boolean;
  readonly canTurnIntoProject: boolean;
  readonly reorder: { readonly canMoveUp: boolean; readonly canMoveDown: boolean } | null;
}): MenuAction[] {
  const { thread } = input;
  const reorder: MenuAction[] = input.reorder
    ? [
        { id: "arrange", title: "Arrange threads…", image: "line.3.horizontal" },
        {
          id: "move-up",
          title: "Move up",
          image: "arrow.up",
          attributes: { disabled: !input.reorder.canMoveUp },
        },
        {
          id: "move-down",
          title: "Move down",
          image: "arrow.down",
          attributes: { disabled: !input.reorder.canMoveDown },
        },
      ]
    : [];
  const pin: MenuAction[] = input.pinningSupported
    ? [
        thread.pinnedAt != null
          ? { id: "unpin", title: "Unpin", image: "pin.slash" }
          : { id: "pin", title: "Pin", image: "pin" },
      ]
    : [];
  const autoSettle: MenuAction[] = input.autoSettleOptOutSupported
    ? [
        {
          id: "auto-settle",
          title: "Auto-settle behavior",
          image: "timer",
          subactions: [
            {
              id: "auto-settle:enabled",
              title: "Follow settings",
              state: thread.autoSettleDisabledAt == null ? "on" : "off",
            },
            {
              id: "auto-settle:disabled",
              title: "Never",
              state: thread.autoSettleDisabledAt == null ? "off" : "on",
            },
          ],
        },
      ]
    : [];
  const title: MenuAction[] = [
    { id: "rename", title: "Rename", image: "square.and.pencil" },
    ...buildThreadTitleRegenerationMenuItems({
      supported: input.titleRegenerationSupported,
      isRegenerating: thread.titleRegeneration != null,
    }),
    ...(input.canTurnIntoProject
      ? [
          {
            id: "turn-into-project",
            title: "Turn into project",
            image: "folder.badge.plus",
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          },
        ]
      : []),
  ];
  const direct: MenuAction[] = [
    ...(thread.branch
      ? [
          {
            id: "new-thread-on-branch",
            title: getThreadListV2NewBranchMenuTitle(thread.branch),
            image: "square.and.pencil",
          },
        ]
      : []),
    { id: "copy-thread", title: "Copy thread", image: "text.bubble" },
    { id: "copy-thread-id", title: "Copy thread ID", image: "doc.on.doc" },
    { id: "mark-unread", title: "Mark unread", image: "envelope.badge" },
  ];
  const nested = input.nested;
  if (input.snoozed) {
    return layoutThreadListV2RowMenuActions({
      nested,
      direct: [...direct, { id: "unsnooze", title: "Wake thread", image: "clock" }],
      reorder: [],
      pin: [],
      secondary: [...title, ...autoSettle, ARCHIVE_ACTION, DELETE_ACTION],
    });
  }
  if (!input.settlementSupported) {
    return layoutThreadListV2RowMenuActions({
      nested,
      direct: [...direct, ARCHIVE_ACTION],
      reorder,
      pin,
      secondary: [...title, DELETE_ACTION],
    });
  }
  if (input.variant === "slim") {
    return layoutThreadListV2RowMenuActions({
      nested,
      direct: [...direct, { id: "unsettle", title: "Un-settle", image: "arrow.uturn.backward" }],
      reorder: reorder.filter((action) => action.id !== "move-up" && action.id !== "move-down"),
      pin,
      secondary: [...title, ...autoSettle, ARCHIVE_ACTION, DELETE_ACTION],
    });
  }
  return layoutThreadListV2RowMenuActions({
    nested,
    direct: [
      ...direct,
      { id: "settle", title: "Settle", image: "checkmark" },
      ...(input.snoozePresetActions
        ? [
            {
              id: "snooze",
              title: "Snooze",
              image: "clock",
              subactions: [...input.snoozePresetActions],
            },
          ]
        : []),
    ],
    reorder,
    pin,
    secondary: [...title, ...autoSettle, ARCHIVE_ACTION, DELETE_ACTION],
  });
}
