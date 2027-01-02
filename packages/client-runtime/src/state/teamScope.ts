import type { EnvironmentId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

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
  /** "provisional" until the relay answers: `teams` can still lack teams and environments. */
  readonly status: "signed-out" | "provisional" | "confirmed";
}

/** What the thread list covers. `team` is null for Personal. */
export interface TeamScope {
  readonly team: ScopeTeam | null;
  readonly includes: (environmentId: EnvironmentId) => boolean;
  /** False while Personal stands in: the saved choice is not read, or its team not confirmed yet. */
  readonly settled: boolean;
}

export function buildTeamScopes(input: {
  readonly entries: ReadonlyMap<EnvironmentId, Pick<ConnectionCatalogEntry, "target">>;
  readonly account: TeamHostAccount;
  /** Null until the relay answers. The saved shares name the teams until then. */
  readonly directory: TeamHostDirectory | null;
  /** Null while the user's teams are unknown. */
  readonly activeTeamIds: ReadonlySet<string> | null;
}): TeamScopes {
  const saved = [...input.entries.values()].flatMap((entry) => teamHostEntryTarget(entry) ?? []);
  const shares = new Map(saved.map(({ environmentId, teamId }) => [environmentId, teamId]));
  const { account } = input;
  if (account.status === "signed-out") return { teams: [], shares, status: "signed-out" };
  // The previous account's shares stay for a moment after a change; they are nobody's own machines.
  const owned =
    account.status === "signed-in"
      ? saved.filter(
          ({ relayOrigin, accountId }) =>
            relayOrigin === account.relayOrigin && accountId === account.accountId,
        )
      : saved;
  // Another account's list can still be here for a moment after the account changes.
  const directory =
    account.status === "signed-in" &&
    input.directory?.accountId === account.accountId &&
    input.directory.relayOrigin === account.relayOrigin
      ? input.directory
      : null;

  const byTeam = new Map<string, { name: string; environmentIds: Set<EnvironmentId> }>();
  for (const { teamId, teamName, environmentId } of directory?.targets ?? owned) {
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
  const confirmed =
    directory?.confirmed === true ||
    (account.status === "signed-in" && input.activeTeamIds?.size === 0);
  return { teams, shares, status: confirmed ? "confirmed" : "provisional" };
}

/**
 * The saved team, or null once the relay confirms that it shares nothing with the user. A listing
 * that is late or failed, or a sign-out, says nothing about the team.
 */
export function keptTeamId(scopes: TeamScopes, savedTeamId: string | null): string | null {
  return scopes.status === "confirmed" && !scopes.teams.some(({ id }) => id === savedTeamId)
    ? null
    : savedTeamId;
}

/** A saved team that is gone means Personal. Undefined means that the choice is not read yet. */
export function resolveTeamScope(
  scopes: TeamScopes,
  savedTeamId: string | null | undefined,
): TeamScope {
  const team = scopes.teams.find(({ id }) => id === savedTeamId) ?? null;
  return {
    team,
    includes: team
      ? (environmentId) => team.environmentIds.has(environmentId)
      : (environmentId) => !scopes.shares.has(environmentId),
    // Without any team it is Personal, whatever was saved.
    settled:
      (scopes.status !== "provisional" && scopes.teams.length === 0) ||
      (savedTeamId !== undefined &&
        (team !== null || savedTeamId === null || scopes.status !== "provisional")),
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

export type AutomaticDestination<T> =
  | { readonly kind: "start"; readonly destination: T }
  | { readonly kind: "ask"; readonly choices: ReadonlyArray<T> }
  | { readonly kind: "none" };

/**
 * Where work starts when the user did not say where, such as from a link. It never leaves the scope
 * by itself: when nothing in it fits, or the scope is not settled, the user chooses.
 */
export function automaticDestination<T extends { readonly environmentId: EnvironmentId }>(
  scope: TeamScope,
  /** Everything that can take the work, best first. */
  candidates: ReadonlyArray<T>,
): AutomaticDestination<T> {
  const destination = scope.settled
    ? candidates.find(({ environmentId }) => scope.includes(environmentId))
    : undefined;
  if (destination) return { kind: "start", destination };
  const seen = new Set<EnvironmentId>();
  const choices = candidates.filter(
    ({ environmentId }) => !seen.has(environmentId) && seen.add(environmentId),
  );
  return choices.length === 0 ? { kind: "none" } : { kind: "ask", choices };
}

/** Environments in the order the user last worked on them, for `automaticDestination`. */
export function latestThreadFirst<T extends { readonly environmentId: EnvironmentId }>(
  environments: ReadonlyArray<T>,
  threads: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly updatedAt: string }>,
): ReadonlyArray<T> {
  const latest = new Map<EnvironmentId, string>();
  for (const { environmentId, updatedAt } of threads) {
    if (updatedAt > (latest.get(environmentId) ?? "")) latest.set(environmentId, updatedAt);
  }
  const at = ({ environmentId }: T) => latest.get(environmentId) ?? "";
  return [...environments].sort((left, right) => at(right).localeCompare(at(left)));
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
 * request, so the user can choose another scope while it stays open. It waits while the thread or its
 * own team is unknown, and leaves the saved team only when the relay confirmed that the thread is
 * outside it.
 */
export function followOpenedThread(input: {
  readonly scopes: TeamScopes;
  readonly savedTeamId: string | null;
  readonly opened: {
    readonly key: string;
    readonly environmentId: EnvironmentId;
    /** False until the thread is known: a link can name one that does not exist. */
    readonly exists: boolean;
    /** A repeated request to open the same thread; null without one. */
    readonly request: object | null;
  };
  readonly followed: FollowedThread | null;
}): { readonly teamId: string | null; readonly followed: FollowedThread } {
  const { scopes, opened } = input;
  const savedTeamId = keptTeamId(scopes, input.savedTeamId);
  const request = opened.request ?? input.followed?.request ?? null;
  const known =
    input.followed?.key === opened.key && input.followed.request === request
      ? input.followed
      : null;
  if (known?.done) return { teamId: savedTeamId, followed: known };
  const current = resolveTeamScope(scopes, savedTeamId);
  const teamId = scopeShowing(scopes, current, opened.environmentId);
  const leavesSavedTeam = savedTeamId !== null && teamId !== savedTeamId;
  if (
    !opened.exists ||
    teamId === undefined ||
    (leavesSavedTeam && scopes.status !== "confirmed")
  ) {
    return {
      teamId: savedTeamId,
      followed: known ?? { key: opened.key, request, done: false },
    };
  }
  return { teamId, followed: { key: opened.key, request, done: true } };
}

const listingRequestAtom = Atom.make<{ readonly generation: object } | null>(null).pipe(
  Atom.keepAlive,
);

const listedRequestAtom = Atom.make<object | null>(null).pipe(Atom.keepAlive);

/** Relists for the account that changed what an environment shares. */
export function requestTeamHostListing(registry: AtomRegistry.AtomRegistry, generation: object) {
  registry.set(listingRequestAtom, { generation });
}

/** Lists the user's shared environments, and again after each failure that can pass. */
const listTeamHosts = TeamHostConnections.use(({ list }) => list).pipe(
  Effect.retry({
    while: ({ _tag }) => _tag === "ConnectionTransientError",
    schedule: Schedule.exponential("2 seconds").pipe(
      Schedule.modifyDelay(({ duration }) =>
        Effect.succeed(Duration.min(duration, Duration.minutes(1))),
      ),
      Schedule.jittered,
    ),
  }),
  Effect.asVoid,
);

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
  const accountValueAtom = Atom.make((get): TeamHostAccount => {
    const account = get(accountAtom);
    return AsyncResult.isInitial(account)
      ? { status: "pending" }
      : AsyncResult.getOrElse(account, () => ({ status: "signed-out" }) as const);
  });
  const scopesAtom = Atom.make((get) => {
    const teams = get(wsConnectMyTeamsAtom).value?.teams;
    return buildTeamScopes({
      entries: get(catalogValueAtom).entries,
      account: get(accountValueAtom),
      directory: AsyncResult.getOrElse(get(directoryAtom), () => null),
      activeTeamIds: teams
        ? new Set(teams.filter(({ archivedAt }) => archivedAt === null).map(({ id }) => id))
        : null,
    });
  }).pipe(Atom.keepAlive);
  const needsListingAtom = Atom.make((get) => {
    const account = get(accountValueAtom);
    if (account.status !== "signed-in") return null;
    const confirmed = get(scopesAtom).status === "confirmed";
    const request = get(listingRequestAtom);
    if (request?.generation === account.generation && get.once(listedRequestAtom) !== request) {
      return request;
    }
    return confirmed ? null : account;
  });
  const listingAtom = runtime.atom((get) =>
    get.stream(needsListingAtom).pipe(
      Stream.switchMap((needed) => {
        if (needed === null) return Stream.empty;
        // The registry lists first when this account has a saved share.
        const list =
          "status" in needed
            ? Effect.delay(
                listTeamHosts,
                get.registry.get(scopesAtom).shares.size > 0 ? "5 seconds" : 0,
              )
            : listTeamHosts.pipe(
                Effect.tap(() => Effect.sync(() => get.registry.set(listedRequestAtom, needed))),
              );
        return Stream.fromEffectDrain(Effect.ignore(list));
      }),
      Stream.runDrain,
    ),
  );

  // Not kept alive, so the retries end with the last reader.
  return Atom.make((get) => {
    get(listingAtom);
    return get(scopesAtom);
  }).pipe(Atom.withLabel("team-scopes"));
}
