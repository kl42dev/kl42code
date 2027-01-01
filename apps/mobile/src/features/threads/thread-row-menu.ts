import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-react-native";
import { m, type MessageResolver } from "../../i18n/messages";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";

import { threadCanArchive } from "../home/threadArchive";
import { getThreadListV2NewBranchMenuTitle } from "./thread-list-v2-row-appearance";
import { buildThreadTitleRegenerationMenuItems } from "./thread-title-regeneration-menu";
import { layoutThreadListV2RowMenuActions } from "./threadListV2";

const DELETE_ACTION: MenuAction = {
  id: "delete",
  title: msg("Delete", { $context: "verb, thread action" }),
  image: "trash",
  attributes: { destructive: true },
};
const ARCHIVE_ACTION: MenuAction = {
  id: "archive",
  title: msg("Archive", { $context: "verb, thread action" }),
  image: "archivebox",
};

export function buildThreadRowSnoozePresetActions(
  presets: ReadonlyArray<SnoozePreset>,
  resolve: MessageResolver = m,
): MenuAction[] {
  return [
    ...presets.map((preset) => ({
      id: `snooze:${preset.id}`,
      title: preset.label,
      subtitle: preset.whenLabel,
    })),
    { id: "snooze:custom", title: resolve(msg("Custom…", { $context: "custom snooze time" })) },
  ];
}

/**
 * A thread's long-press menu, shared by its list row and the open thread's header title so the
 * two never drift. `reorder` is null where the menu has no list position, such as the header.
 */
export function buildThreadRowMenuActions(
  input: {
    readonly nested: boolean;
    /** A team shares the thread's environment, whose host refuses to organize it for the team. */
    readonly isTeamShare?: boolean;
    /** For a team's share: whether the user is its operator, who may rename. */
    readonly canOperate?: boolean;
    readonly canStartThreadOnBranch: boolean;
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
    readonly canShareWithGuest?: boolean;
    readonly reorder: { readonly canMoveUp: boolean; readonly canMoveDown: boolean } | null;
  },
  resolve: MessageResolver = m,
): MenuAction[] {
  const { thread } = input;
  if (input.isTeamShare) {
    return [
      { id: "copy-thread", title: resolve(msg("Copy thread")), image: "text.bubble" },
      { id: "copy-thread-id", title: resolve(msg("Copy thread ID")), image: "doc.on.doc" },
      ...(input.canOperate
        ? [
            {
              id: "rename",
              title: resolve(msg("Rename", { $context: "verb, thread action" })),
              image: "square.and.pencil",
            },
          ]
        : []),
    ];
  }
  const archiveAction = { ...ARCHIVE_ACTION, title: resolve(ARCHIVE_ACTION.title) };
  const deleteAction = { ...DELETE_ACTION, title: resolve(DELETE_ACTION.title) };
  const reorder: MenuAction[] = input.reorder
    ? [
        { id: "arrange", title: resolve(msg("Arrange threads…")), image: "line.3.horizontal" },
        {
          id: "move-up",
          title: resolve(msg("Move up")),
          image: "arrow.up",
          attributes: { disabled: !input.reorder.canMoveUp },
        },
        {
          id: "move-down",
          title: resolve(msg("Move down")),
          image: "arrow.down",
          attributes: { disabled: !input.reorder.canMoveDown },
        },
      ]
    : [];
  const pin: MenuAction[] = input.pinningSupported
    ? [
        thread.pinnedAt != null
          ? {
              id: "unpin",
              title: resolve(msg("Unpin", { $context: "verb, thread action" })),
              image: "pin.slash",
            }
          : {
              id: "pin",
              title: resolve(msg("Pin", { $context: "verb, thread action" })),
              image: "pin",
            },
      ]
    : [];
  const autoSettle: MenuAction[] = input.autoSettleOptOutSupported
    ? [
        {
          id: "auto-settle",
          title: resolve(msg("Auto-settle behavior")),
          image: "timer",
          subactions: [
            {
              id: "auto-settle:enabled",
              title: resolve(msg("Follow settings")),
              state: thread.autoSettleDisabledAt == null ? "on" : "off",
            },
            {
              id: "auto-settle:disabled",
              title: resolve(msg("Never", { $context: "never auto-settle this thread" })),
              state: thread.autoSettleDisabledAt == null ? "off" : "on",
            },
          ],
        },
      ]
    : [];
  const title: MenuAction[] = [
    {
      id: "rename",
      title: resolve(msg("Rename", { $context: "verb, thread action" })),
      image: "square.and.pencil",
    },
    ...buildThreadTitleRegenerationMenuItems(
      {
        supported: input.titleRegenerationSupported,
        isRegenerating: thread.titleRegeneration != null,
      },
      resolve,
    ),
    ...(input.canTurnIntoProject
      ? [
          {
            id: "turn-into-project",
            title: resolve(msg("Turn into project")),
            image: "folder.badge.plus",
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          },
        ]
      : []),
  ];
  const direct: MenuAction[] = [
    ...(input.canStartThreadOnBranch && thread.branch
      ? [
          {
            id: "new-thread-on-branch",
            title: getThreadListV2NewBranchMenuTitle(thread.branch, resolve),
            image: "square.and.pencil",
          },
        ]
      : []),
    { id: "copy-thread", title: resolve(msg("Copy thread")), image: "text.bubble" },
    { id: "copy-thread-id", title: resolve(msg("Copy thread ID")), image: "doc.on.doc" },
    { id: "mark-unread", title: resolve(msg("Mark unread")), image: "envelope.badge" },
    ...(input.canShareWithGuest
      ? [{ id: "share-guest", title: resolve(msg("Share with guest")), image: "person.badge.plus" }]
      : []),
  ];
  const nested = input.nested;
  if (input.snoozed) {
    return layoutThreadListV2RowMenuActions(
      {
        nested,
        direct: [...direct, { id: "unsnooze", title: resolve(msg("Wake thread")), image: "clock" }],
        reorder: [],
        pin: [],
        secondary: [...title, ...autoSettle, archiveAction, deleteAction],
      },
      resolve,
    );
  }
  if (!input.settlementSupported) {
    return layoutThreadListV2RowMenuActions(
      {
        nested,
        direct: [...direct, archiveAction],
        reorder,
        pin,
        secondary: [...title, deleteAction],
      },
      resolve,
    );
  }
  if (input.variant === "slim") {
    return layoutThreadListV2RowMenuActions(
      {
        nested,
        direct: [
          ...direct,
          {
            id: "unsettle",
            title: resolve(msg("Un-settle", { $context: "verb, thread action" })),
            image: "arrow.uturn.backward",
          },
        ],
        reorder: reorder.filter((action) => action.id !== "move-up" && action.id !== "move-down"),
        pin,
        secondary: [...title, ...autoSettle, archiveAction, deleteAction],
      },
      resolve,
    );
  }
  return layoutThreadListV2RowMenuActions(
    {
      nested,
      direct: [
        ...direct,
        {
          id: "settle",
          title: resolve(msg("Settle", { $context: "verb, thread action" })),
          image: "checkmark",
        },
        ...(input.snoozePresetActions
          ? [
              {
                id: "snooze",
                title: resolve(msg("Snooze", { $context: "verb, thread action" })),
                image: "clock",
                subactions: [...input.snoozePresetActions],
              },
            ]
          : []),
      ],
      reorder,
      pin,
      secondary: [...title, ...autoSettle, archiveAction, deleteAction],
    },
    resolve,
  );
}
