import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";

import { PrimaryConnectionTarget, type ConnectionTarget } from "../connection/model.ts";
import type { TeamHostTarget } from "../connection/teamHostConnections.ts";
import { teamHostTarget } from "../connection/teamHostTestFixtures.ts";
import {
  buildTeamScopes,
  followOpenedThread,
  resolveTeamScope,
  type TeamScopes,
} from "./teamScope.ts";

const id = EnvironmentId.make;
const own = (environmentId: string) =>
  new PrimaryConnectionTarget({
    environmentId: id(environmentId),
    label: environmentId,
    httpBaseUrl: "https://own.example.test",
    wsBaseUrl: "wss://own.example.test",
  });
const share = (environmentId: string, teamId: string) =>
  teamHostTarget({ environmentId: id(environmentId), teamId, teamName: teamId });
const listed = (environmentId: string, teamId: string) =>
  ({ environmentId: id(environmentId), teamId, teamName: teamId }) as TeamHostTarget;

const scopesOf = (
  targets: ReadonlyArray<ConnectionTarget>,
  overrides: Partial<Parameters<typeof buildTeamScopes>[0]> = {},
) =>
  buildTeamScopes({
    entries: new Map(targets.map((target) => [target.environmentId, { target }])),
    accountStatus: "signed-in",
    directory: null,
    activeTeamIds: null,
    ...overrides,
  });

// "laptop" is only the user's, "studio" is the user's and shared with both teams, "north-host" and
// "both-host" come from teams, "south-new" is not on this device.
const targets = [
  own("laptop"),
  own("studio"),
  share("north-host", "north"),
  share("both", "south"),
];
const directory = {
  targets: [
    listed("north-host", "north"),
    listed("studio", "north"),
    listed("studio", "south"),
    listed("both", "north"),
    listed("both", "south"),
    listed("east-new", "east"),
  ],
};
const scopes = scopesOf(targets, { directory });
const shown = (value: TeamScopes, teamId: string | null) =>
  ["laptop", "studio", "north-host", "both"].filter((environmentId) =>
    resolveTeamScope(value, teamId).includes(id(environmentId)),
  );

describe("team scope", () => {
  it("puts own, shared and doubly shared environments in every scope they belong to", () => {
    expect(shown(scopes, null)).toEqual(["laptop", "studio"]);
    expect(shown(scopes, "north")).toEqual(["studio", "north-host", "both"]);
    expect(shown(scopes, "south")).toEqual(["studio", "both"]);
    expect(scopes.teams.map((team) => [team.id, team.onDevice])).toEqual([
      ["east", false],
      ["north", true],
      ["south", true],
    ]);
  });

  it.each([
    ["signed out", { directory, accountStatus: "signed-out" as const }],
    ["the team is archived or left", { directory, activeTeamIds: new Set(["south"]) }],
    ["its last environment is gone", { directory: { targets: [listed("both", "south")] } }],
  ])("falls back to Personal when %s", (_reason, overrides) => {
    const gone = scopesOf(targets, overrides);
    expect(resolveTeamScope(gone, "north").team).toBeNull();
    expect(shown(gone, "north")).toEqual(["laptop", "studio"]);
  });

  it("knows the teams of saved shares before the relay answers", () => {
    const starting = scopesOf(targets, { accountStatus: "pending" });
    expect(shown(starting, "north")).toEqual(["north-host"]);
  });

  it.each([
    ["stays when the scope shows it", "north", "studio", "north"],
    ["goes to Personal for an own environment", "north", "laptop", null],
    ["goes to the team this device uses", null, "both", "south"],
    ["stays when no scope has it", "north", "ended", "north"],
  ])("%s", (_name, savedTeamId, environmentId, teamId) => {
    const withEnded = { ...scopes, shares: new Map([...scopes.shares, [id("ended"), "gone"]]) };
    expect(
      followOpenedThread({
        scopes: withEnded,
        savedTeamId,
        opened: { key: "thread", environmentId: id(environmentId), request: null },
        followed: null,
      }).teamId,
    ).toBe(teamId);
  });

  it("follows an open thread once per request, and only when the saved team is known", () => {
    const opened = { key: "thread", environmentId: id("laptop"), request: null };
    const waiting = followOpenedThread({
      scopes: scopesOf([own("laptop")]),
      savedTeamId: "north",
      opened,
      followed: null,
    });
    expect(waiting.teamId).toBe("north");
    const { teamId, followed } = followOpenedThread({
      scopes,
      savedTeamId: "north",
      opened,
      followed: waiting.followed,
    });
    expect(teamId).toBeNull();
    // The user picks a team while the thread stays open, then opens the thread again.
    const picked = { scopes, savedTeamId: "south", followed };
    expect(followOpenedThread({ ...picked, opened }).teamId).toBe("south");
    expect(followOpenedThread({ ...picked, opened: { ...opened, request: {} } }).teamId).toBeNull();
  });
});
