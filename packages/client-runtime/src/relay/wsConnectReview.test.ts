import { expect, it } from "vite-plus/test";

import { wsConnectAuditFilters } from "./wsConnectReview.ts";

it.each([
  ["2026-11-23", { from: "2026-11-23T00:00:00Z" }],
  ["2026-11-23T04:57", { from: "2026-11-23T04:57:00Z" }],
  ["2026-11-23T04:57:23", { from: "2026-11-23T04:57:23Z" }],
  ["2026-11-23T04:57:23.123Z", { from: "2026-11-23T04:57:23.123Z" }],
  ["2026-02-30T04:57:23", null],
  ["2026-11-23T25:57:23", null],
  ["", {}],
] as const)("normalizes the audit filter date %s", (from, expected) => {
  expect(
    wsConnectAuditFilters({ from, to: "", action: "", actorId: "", targetType: "", targetId: "" }),
  ).toEqual(expected);
});
