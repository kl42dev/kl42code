import { expect, it } from "@effect/vitest";
import { compareWsOmpVersions } from "./wsMaintenance.ts";

it.each([
  ["18.18.3", "18.18.3-ws.900003.1", -1],
  ["18.18.3-ws.900003.1", "18.18.3-ws.900003.1", 0],
  ["18.18.3-ws.900003.1", "18.18.3-ws.900003.2", -1],
  ["18.18.3-ws.900003.2", "18.18.3-ws.900003.1", 1],
] as const)("compares WS ownership and revision: %s -> %s", (current, latest, expected) => {
  expect(Math.sign(compareWsOmpVersions(current, latest))).toBe(expected);
});
