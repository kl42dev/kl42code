import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it.each([
    [true, ["rename", "copy"]],
    [false, ["copy"]],
  ])("offers a team's share only what its host accepts (operate: %s)", (canOperate, expected) => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      canOperate,
      isTeamShare: true,
      branch: "main",
      canShareWithGuest: true,
      canTurnIntoProject: true,
    });
    expect(items.map((item) => item.id)).toEqual(expected);
  });

  it("disables archive and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });

  it("offers each thread the captain moves that fit it", () => {
    const captainIds = (state: Partial<ThreadActionMenuState>) =>
      buildThreadActionMenuItems({ ...baseState, ...state })
        .filter(({ icon }) => icon === "ship-wheel")
        .map(({ id, disabled, children }) => [
          id,
          disabled === true,
          ...(children ?? []).map((child) => child.id),
        ]);
    const captain = (id: string) => ({
      environmentId: EnvironmentId.make("here"),
      id: ThreadId.make(id),
      title: id,
    });
    expect(captainIds({})).toEqual([]);
    expect(captainIds({ captain: false, captains: [captain("one")] })).toEqual([
      ["captain:one", false],
      ["make-captain", false],
    ]);
    expect(captainIds({ captains: [captain("one"), captain("two")] })).toEqual([
      ["captains", false, "captain:one", "captain:two"],
    ]);
    expect(captainIds({ captain: true, isRunning: true })).toEqual([["end-captain", true]]);
    expect(captainIds({ canLeaveCaptain: true })).toEqual([["leave-captain", false]]);
  });
});
