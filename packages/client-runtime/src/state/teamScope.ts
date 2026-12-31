import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  TeamHostConnections,
  teamHostEntryTarget,
  type TeamHostAccount,
  type TeamHostDirectory,
} from "../connection/teamHostConnections.ts";
import { wsConnectMyTeamsAtom } from "../relay/wsConnectRelayStore.ts";
import { formatWsConnectTeamLabel, wsConnectTeamLabels } from "../relay/wsConnectTeamLabels.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

export interface ScopeTeam {
  readonly id: string;
  readonly label: string;
  readonly environmentIds: ReadonlySet<EnvironmentId>;
  /** False while this device has none of the team's environments. */
  readonly onDevice: boolean;
}

export interface TeamScopes {
  /** Teams that share an environment with the signed-in user. */
  readonly teams: ReadonlyArray<ScopeTeam>;
  /** Environments the user reaches only through a team, with the team this device uses. */
  readonly shares: ReadonlyMap<EnvironmentId, string>;
}

/** What the thread list covers. `team` is null for Personal. */
export interface TeamScope {
  readonly team: ScopeTeam | null;
  readonly includes: (environmentId: EnvironmentId) => boolean;
}

export function buildTeamScopes(input: {
  readonly entries: ReadonlyMap<EnvironmentId, Pick<ConnectionCatalogEntry, "target">>;
  readonly accountStatus: TeamHostAccount["status"];
  /** Null until the relay answers. The saved shares name the teams until then. */
  readonly directory: Pick<TeamHostDirectory, "targets"> | null;
  /** Null while the user's teams are unknown. */
  readonly activeTeamIds: ReadonlySet<string> | null;
}): TeamScopes {
  const saved = [...input.entries.values()].flatMap((entry) => teamHostEntryTarget(entry) ?? []);
  const shares = new Map(saved.map(({ environmentId, teamId }) => [environmentId, teamId]));
  if (input.accountStatus === "signed-out") return { teams: [], shares };

  const byTeam = new Map<string, { name: string; environmentIds: Set<EnvironmentId> }>();
  for (const { teamId, teamName, environmentId } of input.directory?.targets ?? saved) {
    if (input.activeTeamIds !== null && !input.activeTeamIds.has(teamId)) continue;
    const team = byTeam.get(teamId) ?? { name: teamName, environmentIds: new Set() };
    team.environmentIds.add(environmentId);
    byTeam.set(teamId, team);
  }
  const labelFor = wsConnectTeamLabels([...byTeam].map(([id, { name }]) => ({ id, name })));
  const teams = [...byTeam]
    .sort(
      ([leftId, left], [rightId, right]) =>
        left.name.localeCompare(right.name) || leftId.localeCompare(rightId),
    )
    .map(([id, { environmentIds }]) => ({
      id,
      label: formatWsConnectTeamLabel(labelFor(id)),
      environmentIds,
      onDevice: [...environmentIds].some((environmentId) => input.entries.has(environmentId)),
    }));
  return { teams, shares };
}

/** A saved team that is gone means Personal. */
export function resolveTeamScope(scopes: TeamScopes, savedTeamId: string | null): TeamScope {
  const team = scopes.teams.find(({ id }) => id === savedTeamId) ?? null;
  return {
    team,
    includes: team
      ? (environmentId) => team.environmentIds.has(environmentId)
      : (environmentId) => !scopes.shares.has(environmentId),
  };
}

/** The items on the scope's environments. Returns the same array when that is all of them. */
export function inTeamScope<T extends { readonly environmentId: EnvironmentId }>(
  scope: TeamScope,
  items: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return items.every(({ environmentId }) => scope.includes(environmentId))
    ? items
    : items.filter(({ environmentId }) => scope.includes(environmentId));
}

/** The scope to show an environment in, by team id, null for Personal. Undefined when none has it. */
function scopeShowing(
  scopes: TeamScopes,
  current: TeamScope,
  environmentId: EnvironmentId,
): string | null | undefined {
  if (current.includes(environmentId)) return current.team?.id ?? null;
  const shareTeamId = scopes.shares.get(environmentId);
  if (shareTeamId === undefined) return null;
  const teams = scopes.teams.filter((team) => team.environmentIds.has(environmentId));
  return (teams.find(({ id }) => id === shareTeamId) ?? teams[0])?.id;
}

export interface FollowedThread {
  readonly key: string;
  /** The last request to open the thread that this answered. */
  readonly request: object | null;
  readonly done: boolean;
}

/**
 * Follows a newly opened thread into a scope that shows it. An open thread is followed once per
 * request, so the user can choose another scope while it stays open. It waits while the saved team
 * or the thread's own team is not known yet, such as while the app starts.
 */
export function followOpenedThread(input: {
  readonly scopes: TeamScopes;
  readonly savedTeamId: string | null;
  readonly opened: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    /** A repeated request to open the same thread; null without one. */
    readonly request: object | null;
  };
  readonly followed: FollowedThread | null;
}): { readonly teamId: string | null; readonly followed: FollowedThread } {
  const { scopes, savedTeamId, opened } = input;
  const request = opened.request ?? input.followed?.request ?? null;
  const known =
    input.followed?.key === opened.key && input.followed.request === request
      ? input.followed
      : null;
  if (known?.done) return { teamId: savedTeamId, followed: known };
  const current = resolveTeamScope(scopes, savedTeamId);
  const currentId = current.team?.id ?? null;
  const teamId = scopeShowing(scopes, current, opened.environmentId);
  if (teamId === undefined || (teamId === currentId && currentId !== savedTeamId)) {
    return {
      teamId: savedTeamId,
      followed: known ?? { key: opened.key, request, done: false },
    };
  }
  return { teamId, followed: { key: opened.key, request, done: true } };
}

const SIGNED_OUT: TeamHostAccount = { status: "signed-out" };

export function createTeamScopesAtom<R, E>(
  runtime: Atom.AtomRuntime<TeamHostConnections | R, E>,
  catalogValueAtom: Atom.Atom<EnvironmentCatalogState>,
): Atom.Atom<TeamScopes> {
  const accountAtom = runtime.atom(
    Stream.unwrap(TeamHostConnections.use(({ account }) => Effect.succeed(account))),
  );
  const directoryAtom = runtime.atom(
    Stream.unwrap(TeamHostConnections.use(({ directory }) => Effect.succeed(directory))),
  );
  const accountValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(accountAtom), () => SIGNED_OUT),
  );
  const directoryValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(directoryAtom), () => null),
  );
  // The registry lists for an account with a saved share. Nothing else would for one without.
  const needsListingAtom = Atom.make((get) => {
    const account = get(accountValueAtom);
    const saved = [...get(catalogValueAtom).entries.values()].some(teamHostEntryTarget);
    return account.status === "signed-in" && get(directoryValueAtom) === null && !saved
      ? account.generation
      : null;
  });
  const listingAtom = runtime.atom((get) =>
    get(needsListingAtom) === null
      ? Effect.void
      : TeamHostConnections.use(({ list }) => list).pipe(Effect.asVoid),
  );

  return Atom.make((get) => {
    get(listingAtom);
    const teams = get(wsConnectMyTeamsAtom).value?.teams;
    return buildTeamScopes({
      entries: get(catalogValueAtom).entries,
      accountStatus: get(accountValueAtom).status,
      directory: get(directoryValueAtom),
      activeTeamIds: teams
        ? new Set(teams.filter(({ archivedAt }) => archivedAt === null).map(({ id }) => id))
        : null,
    });
  }).pipe(Atom.keepAlive, Atom.withLabel("team-scopes"));
}
