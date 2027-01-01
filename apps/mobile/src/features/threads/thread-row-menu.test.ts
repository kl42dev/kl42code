import type { MenuAction } from "@react-native-menu/menu";
import { describe, expect, it } from "vite-plus/test";

import { buildThreadRowMenuActions } from "./thread-row-menu";

const leafIds = (items: readonly MenuAction[]): string[] =>
  items.flatMap((item) => (item.subactions ? leafIds(item.subactions) : [item.id!]));

const base = {
  nested: false,
  canStartThreadOnBranch: true,
  thread: {
    branch: "feature",
    pinnedAt: null,
    autoSettleDisabledAt: null,
    runtime: null,
    titleRegeneration: null,
  },
  variant: "card",
  snoozed: false,
  settlementSupported: true,
  snoozePresetActions: [{ id: "snooze:tomorrow", title: "Tomorrow" }],
  pinningSupported: true,
  autoSettleOptOutSupported: true,
  titleRegenerationSupported: true,
  canTurnIntoProject: false,
} as const;

describe("buildThreadRowMenuActions", () => {
  it("gives the header the row's menu without the list-position actions", () => {
    const row = buildThreadRowMenuActions({
      ...base,
      reorder: { canMoveUp: true, canMoveDown: false },
    });
    const header = buildThreadRowMenuActions({ ...base, reorder: null });

    expect(leafIds(row)).toEqual([
      "new-thread-on-branch",
      "copy-thread",
      "copy-thread-id",
      "mark-unread",
      "settle",
      "snooze:tomorrow",
      "arrange",
      "move-up",
      "move-down",
      "pin",
      "rename",
      "regenerate-title",
      "auto-settle:enabled",
      "auto-settle:disabled",
      "archive",
      "delete",
    ]);
    expect(leafIds(header)).toEqual(
      leafIds(row).filter((id) => !["arrange", "move-up", "move-down"].includes(id)),
    );
  });

  it("offers a team's share only what its host accepts", () => {
    const input = { ...base, isTeamShare: true, canShareWithGuest: true, reorder: null };
    expect(leafIds(buildThreadRowMenuActions(input))).toEqual(["copy-thread", "copy-thread-id"]);
    expect(leafIds(buildThreadRowMenuActions({ ...input, canOperate: true }))).toEqual([
      "copy-thread",
      "copy-thread-id",
      "rename",
    ]);
  });

  it.each([false, true])("omits branch creation for Chat (nested=%s)", (nested) => {
    const input = { ...base, nested, reorder: null, canStartThreadOnBranch: false };
    expect(leafIds(buildThreadRowMenuActions(input))).not.toContain("new-thread-on-branch");
  });

  it("follows the thread's shelf: settled rows un-settle, snoozed rows wake", () => {
    const settled = leafIds(
      buildThreadRowMenuActions({
        ...base,
        variant: "slim",
        reorder: { canMoveUp: true, canMoveDown: true },
      }),
    );
    expect(settled).toContain("unsettle");
    expect(settled).toContain("arrange");
    expect(settled).not.toContain("settle");
    expect(settled).not.toContain("move-up");

    const snoozed = leafIds(
      buildThreadRowMenuActions({
        ...base,
        variant: "slim",
        snoozed: true,
        reorder: { canMoveUp: true, canMoveDown: true },
      }),
    );
    expect(snoozed).toContain("unsnooze");
    expect(snoozed).not.toContain("pin");
    expect(snoozed).not.toContain("arrange");
  });
});
