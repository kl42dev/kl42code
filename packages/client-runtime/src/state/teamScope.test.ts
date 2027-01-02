import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { TestClock } from "effect/testing";

import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type ConnectionTarget,
} from "../connection/model.ts";
import {
  TeamHostConnections,
  type TeamHostDirectory,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { teamHostTarget } from "../connection/teamHostTestFixtures.ts";
import { wsConnectMyTeamsAtom } from "../relay/wsConnectRelayStore.ts";
import {
  automaticDestination,
  buildTeamScopes,
  createTeamScopesAtom,
  followOpenedThread,
  keptTeamId,
  requestTeamHostListing,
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

const account = {
  status: "signed-in",
  relayOrigin: "https://relay.example.test",
  accountId: "account-a",
  generation: {},
} as const;
const directoryOf = (listing: ReadonlyArray<TeamHostTarget>) => ({
  relayOrigin: account.relayOrigin,
  accountId: account.accountId,
  targets: listing,
  confirmed: true,
});

const scopesOf = (
  targets: ReadonlyArray<ConnectionTarget>,
  overrides: Partial<Parameters<typeof buildTeamScopes>[0]> = {},
) =>
  buildTeamScopes({
    entries: new Map(targets.map((target) => [target.environmentId, { target }])),
    account,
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
const directory = directoryOf([
  listed("north-host", "north"),
  listed("studio", "north"),
  listed("studio", "south"),
  listed("both", "north"),
  listed("both", "south"),
  listed("east-new", "east"),
]);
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

  // "west" has only an environment that the user owns, so no saved share names it.
  it.each([
    ["signed out", "north", { directory, account: { status: "signed-out" as const } }, "north"],
    ["the listing is late or failed", "west", {}, "west"],
    [
      "the relay refused its share and has not listed again",
      "north",
      { directory: { ...directoryOf([listed("both", "south")]), confirmed: false } },
      "north",
    ],
    [
      "another account signs in while the saved shares are still here",
      "north",
      { account: { ...account, accountId: "account-b" } },
      "north",
    ],
    [
      "the list is another account's",
      "west",
      { directory: { ...directory, accountId: "account-b" } },
      "west",
    ],
    [
      "the team is archived or left",
      "north",
      { directory, activeTeamIds: new Set(["south"]) },
      null,
    ],
    ["the user has no team left", "west", { activeTeamIds: new Set<string>() }, null],
    [
      "its last environment is gone",
      "north",
      { directory: directoryOf([listed("both", "south")]) },
      null,
    ],
  ])("shows Personal when %s", (_reason, savedTeamId, overrides, kept) => {
    const without = scopesOf(targets, overrides);
    expect(shown(without, savedTeamId)).toEqual(["laptop", "studio"]);
    expect(keptTeamId(without, savedTeamId)).toBe(kept);
  });

  it("knows the teams of saved shares before the relay answers", () => {
    const starting = scopesOf(targets, { account: { status: "pending" } });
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
        opened: { key: "thread", environmentId: id(environmentId), exists: true, request: null },
        followed: null,
      }).teamId,
    ).toBe(teamId);
  });

  it("follows an open thread once per request, and only when the saved team is known", () => {
    const opened = { key: "thread", environmentId: id("laptop"), exists: true, request: null };
    // The team's saved share is known, but not yet whether it also has the laptop.
    const waiting = followOpenedThread({
      scopes: scopesOf(targets),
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

  it("starts work by itself only in a settled scope, and asks once per machine otherwise", () => {
    const candidate = (environmentId: string, project: string) => ({
      environmentId: id(environmentId),
      project,
    });
    const candidates = [
      candidate("north-host", "a"),
      candidate("north-host", "b"),
      candidate("laptop", "c"),
    ];
    const destination = (from: TeamScopes, teamId: string | null, offered = candidates) =>
      automaticDestination(resolveTeamScope(from, teamId), offered);
    const [first, , last] = candidates;
    expect(destination(scopes, "north")).toEqual({ kind: "start", destination: first });
    expect(destination(scopes, null)).toEqual({ kind: "start", destination: last });
    expect(destination(scopes, "south")).toEqual({ kind: "ask", choices: [first, last] });
    // The saved choice is not read yet.
    expect(automaticDestination(resolveTeamScope(scopes, undefined), candidates).kind).toBe("ask");
    // Without a team it does not matter what was saved. A share still is not Personal.
    for (const noTeams of [
      scopesOf(targets, { account: { status: "signed-out" } }),
      scopesOf(targets, { activeTeamIds: new Set() }),
    ]) {
      const personal = resolveTeamScope(noTeams, undefined);
      expect(automaticDestination(personal, candidates)).toEqual({
        kind: "start",
        destination: last,
      });
    }
    // "west" is saved, and the relay has not said yet what it shares.
    expect(destination(scopesOf(targets), "west")).toEqual({
      kind: "ask",
      choices: [first, last],
    });
    expect(destination(scopes, "north", [])).toEqual({ kind: "none" });
  });

  it.effect("lists only for a member of a team, and retries only while in use", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const setTeams = (teamIds: ReadonlyArray<string>) =>
        registry.set(wsConnectMyTeamsAtom, {
          value: {
            teams: teamIds.map((teamId) => ({
              id: teamId,
              name: teamId,
              archivedAt: null,
              legacyDefault: false,
              role: "member" as const,
            })),
          },
          issue: null,
        });
      const listing = yield* SubscriptionRef.make<TeamHostDirectory | null>(null);
      const calls = yield* Queue.unbounded<number>();
      let failures = 2;
      let answer = directory;
      const list = Effect.gen(function* () {
        yield* Queue.offer(calls, registry.get(wsConnectMyTeamsAtom).value?.teams.length ?? 0);
        if (failures-- > 0)
          return yield* new ConnectionTransientError({ reason: "network", detail: "Offline." });
        yield* SubscriptionRef.set(listing, answer);
        return answer.targets;
      });
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(Clock.Clock, yield* Clock.Clock),
          Layer.succeed(TeamHostConnections, {
            account: Stream.succeed(account),
            directory: SubscriptionRef.changes(listing),
            list,
            open: () => Effect.die("unused"),
          }),
        ),
      );
      const scopesAtom = createTeamScopesAtom(
        runtime,
        Atom.make({ isReady: true, entries: new Map() }),
      );
      setTeams([]);
      const unmount = registry.mount(scopesAtom);
      const awaitTeams = (count: number) =>
        AtomRegistry.toStream(registry, scopesAtom).pipe(
          Stream.filter(({ status, teams }) => status === "confirmed" && teams.length === count),
          Stream.runHead,
        );
      yield* awaitTeams(0);

      setTeams(["north"]);
      expect(yield* Queue.take(calls)).toBe(1);
      unmount();
      yield* TestClock.adjust("5 minutes");
      expect(yield* Queue.size(calls)).toBe(0);

      registry.mount(scopesAtom);
      expect(yield* Queue.take(calls)).toBe(1);
      yield* TestClock.adjust("1 minute");
      yield* awaitTeams(1);
      expect(yield* Queue.take(calls)).toBe(1);

      failures = 1;
      answer = directoryOf([]);
      requestTeamHostListing(registry, account.generation);
      expect(yield* Queue.take(calls)).toBe(1);
      expect(registry.get(scopesAtom).teams.map(({ id }) => id)).toEqual(["north"]);
      yield* TestClock.adjust("1 minute");
      yield* awaitTeams(0);
      expect(yield* Queue.take(calls)).toBe(1);
      expect(yield* Queue.size(calls)).toBe(0);
    }).pipe(Effect.scoped),
  );
});
