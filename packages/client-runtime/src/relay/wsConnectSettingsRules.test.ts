import { expect, it } from "vite-plus/test";

import {
  isWsConnectAdminPromotionBlocked,
  isWsConnectEligibleAdmin,
  isWsConnectLastEligibleAdmin,
  isWsConnectTeamAccessLost,
  wsConnectCursorReset,
} from "./wsConnectSettingsRules.ts";

const enabledAdmin = { role: "admin", enabled: true } as const;
const disabledAdmin = { role: "admin", enabled: false } as const;
const disabledMember = { role: "member", enabled: false } as const;

it("protects the only enabled administrator, even with disabled administrators present", () => {
  const people = [enabledAdmin, disabledAdmin, disabledMember];
  const count = people.filter(isWsConnectEligibleAdmin).length;
  expect(people.map((person) => isWsConnectLastEligibleAdmin(person, count))).toEqual([
    true,
    false,
    false,
  ]);
  expect(isWsConnectLastEligibleAdmin(enabledAdmin, count + 1)).toBe(false);
  expect(people.map(isWsConnectAdminPromotionBlocked)).toEqual([false, false, true]);
});

it.each([
  ["teamUnavailable", true],
  ["teamAdminRequired", true],
  ["accessDenied", false],
  ["sessionExpired", false],
  ["unavailable", false],
] as const)("decides whether %s calls for a team-role refresh", (code, lost) => {
  expect(isWsConnectTeamAccessLost({ status: "error", issue: { code } })).toBe(lost);
});

it.each([
  ["invalidInput", true, "cursor"],
  ["invalidInput", false, null],
  ["teamAdminRequired", true, "page"],
  ["sessionExpired", false, "page"],
  ["unavailable", true, null],
] as const)("handles %s with loading more set to %s", (code, more, reset) => {
  expect(wsConnectCursorReset({ code }, more)).toBe(reset);
});
