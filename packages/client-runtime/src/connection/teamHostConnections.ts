import { teamHostProfileForPermissions } from "@t3tools/contracts/teamHostAccess";
import type { TeamHostScopedDirectory } from "@t3tools/contracts/teamHostRelay";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import {
  ConnectionBlockedError,
  TeamHostConnectionTarget,
  type ConnectionAttemptError,
  type LiveTeamHostConnectionTarget,
  type RuntimeConnectionTarget,
} from "./model.ts";
import { connectionRoutes, entryWithRoutes } from "./routes.ts";
import {
  isCanonicalTeamHostOrigin,
  isTeamAccessRefusal,
  makeTeamHostRoute,
  signInToConnect,
  teamAccessEnded,
  waitingForConnect,
} from "./teamHostAuthorization.ts";
import { TeamHostPlatform, type TeamHostAccountSession } from "./teamHostPlatform.ts";
import { mapTeamHostDiscoveryError, TeamHostProtocol } from "./teamHostProtocol.ts";

export const teamHostScopeKey = (teamId: string, enrollmentId: string) =>
  `${encodeURIComponent(teamId)}/${encodeURIComponent(enrollmentId)}`;

type TeamHostGrant = TeamHostScopedDirectory["hosts"][number];

/** One host that a team shares with the signed-in account. */
export interface TeamHostTarget extends TeamHostGrant {
  readonly teamId: string;
  readonly teamName: string;
  /** The account is in more than one team, so a host needs its team's name beside it. */
  readonly multiTeam: boolean;
}

export type TeamHostAccount =
  | { readonly status: "pending" }
  | { readonly status: "signed-out" }
  | {
      readonly status: "signed-in";
      readonly relayOrigin: string;
      readonly accountId: string;
      readonly generation: object;
    };

export interface TeamHostDirectory {
  readonly relayOrigin: string;
  readonly accountId: string;
  /** Whether the relay just listed these. After a refusal they are what is left of an older list. */
  readonly confirmed: boolean;
  readonly targets: ReadonlyArray<TeamHostTarget>;
}

export class TeamHostConnections extends Context.Service<
  TeamHostConnections,
  {
    readonly account: Stream.Stream<TeamHostAccount>;
    /** What the relay last listed for the signed-in account, or null before it answered. */
    readonly directory: Stream.Stream<TeamHostDirectory | null>;
    readonly list: Effect.Effect<ReadonlyArray<TeamHostTarget>, ConnectionAttemptError>;
    /** Lets the signed-in account lease a saved team entry's routes. Returns any other entry as is. */
    readonly open: (
      entry: ConnectionCatalogEntry,
    ) => Effect.Effect<ConnectionCatalogEntry<RuntimeConnectionTarget>, never, Scope.Scope>;
  }
>()("@t3tools/client-runtime/connection/teamHostConnections") {}

interface Account {
  readonly accountId: string;
  readonly issuer: string;
  readonly generation: object;
  readonly scope: Scope.Closeable;
  readonly closed: Deferred.Deferred<ConnectionBlockedError>;
  readonly listing: Semaphore.Semaphore;
  readonly bindings: Set<Binding>;
  /** Rises with each refusal, so a listing that started before it cannot restore the host. */
  refusals: number;
  readonly refusedAt: Map<string, number>;
}

interface Binding {
  readonly owner: Account;
  readonly target: TeamHostConnectionTarget;
  readonly routes: ReadonlyMap<string, LiveTeamHostConnectionTarget>;
  /** The relay or the host refused this share since the last listing. */
  refused: boolean;
}

const isTeamHostTarget = (target: { readonly _tag: string }): target is TeamHostConnectionTarget =>
  target._tag === "TeamHostConnectionTarget";

/** The share behind an environment, or null when the user has their own access to it. */
export const teamHostEntryTarget = (
  entry: Pick<ConnectionCatalogEntry, "target">,
): TeamHostConnectionTarget | null => (isTeamHostTarget(entry.target) ? entry.target : null);

/** Whether both name the same grant of the same account. Anything else is other access. */
export const isSameTeamAccess = (left: TeamHostConnectionTarget, right: TeamHostConnectionTarget) =>
  left.relayOrigin === right.relayOrigin &&
  left.accountId === right.accountId &&
  isSameAccess(left, right);

const invalidDirectory = () =>
  new ConnectionBlockedError({
    reason: "configuration",
    detail: "The relay returned an invalid team host directory.",
    hop: "relay",
  });

const isSameAccess = (
  host: Pick<
    TeamHostConnectionTarget,
    "teamId" | "enrollmentId" | "environmentId" | "approvalId" | "grantId"
  >,
  target: TeamHostConnectionTarget,
) =>
  host.teamId === target.teamId &&
  host.enrollmentId === target.enrollmentId &&
  host.environmentId === target.environmentId &&
  host.approvalId === target.approvalId &&
  host.grantId === target.grantId;

const validGrant = (grant: TeamHostGrant) =>
  teamHostProfileForPermissions(grant.permissions) === grant.profile &&
  grant.origins.length >= 1 &&
  grant.origins.length <= 8 &&
  new Set(grant.origins).size === grant.origins.length &&
  grant.origins.every(isCanonicalTeamHostOrigin);

/** The saved routes of a listed host, one per approved address. */
export const teamHostRoutes = (
  { relayOrigin, accountId }: Pick<TeamHostDirectory, "relayOrigin" | "accountId">,
  host: TeamHostTarget,
): ReadonlyArray<TeamHostConnectionTarget> =>
  host.origins.map(
    (origin) =>
      new TeamHostConnectionTarget({
        environmentId: host.environmentId,
        // The host gives its own name once it is connected.
        label: new URL(host.origins[0]!).hostname,
        origin,
        relayOrigin,
        accountId,
        teamId: host.teamId,
        teamName: host.teamName,
        enrollmentId: host.enrollmentId,
        approvalId: host.approvalId,
        grantId: host.grantId,
        profile: host.profile,
      }),
  );

const make = Effect.gen(function* () {
  const platform = yield* TeamHostPlatform;
  const protocol = yield* TeamHostProtocol;
  const directory = yield* SubscriptionRef.make<{
    readonly owner: Account;
    readonly confirmed: boolean;
    readonly targets: ReadonlyArray<TeamHostTarget>;
  } | null>(null);
  const scope = yield* Scope.Scope;
  const signer = yield* ManagedRelayDpopSigner;
  const { metadata } = yield* ClientCapabilities.ClientPresentation;
  const http = yield* HttpClient.HttpClient;
  const lock = yield* Semaphore.make(1);
  let account: Account | undefined;

  const currentSession = (owner: Account): TeamHostAccountSession | null => {
    const session = platform.currentSession();
    return account === owner &&
      platform.currentOrigin() === owner.issuer &&
      session !== null &&
      session.generation === owner.generation &&
      session.accountId === owner.accountId
      ? session
      : null;
  };

  const readAccount = (): TeamHostAccount => {
    const session = platform.currentSession();
    const relayOrigin = platform.currentOrigin();
    if (session !== null && relayOrigin !== null && isCanonicalTeamHostOrigin(relayOrigin)) {
      const { accountId, generation } = session;
      return { status: "signed-in", relayOrigin, accountId, generation };
    }
    return { status: session === null && platform.restoring() ? "pending" : "signed-out" };
  };

  const closeAccount = Effect.fn("TeamHostConnections.closeAccount")(function* (owner: Account) {
    if (account !== owner) return;
    account = undefined;
    yield* Deferred.succeed(owner.closed, signInToConnect());
    yield* SubscriptionRef.set(directory, null);
    owner.bindings.clear();
    yield* Scope.close(owner.scope, Exit.void).pipe(Effect.forkIn(scope));
  }, Effect.uninterruptible);

  const readBearer = Effect.fn("TeamHostConnections.readBearer")(function* (owner: Account) {
    const session = currentSession(owner);
    if (session === null) return yield* signInToConnect();
    const bearer = yield* session.readAccessToken();
    if (!bearer || currentSession(owner) === null) return yield* signInToConnect();
    return bearer;
  });

  const checkAccount = (owner: Account) => readBearer(owner).pipe(Effect.asVoid);

  const rejectBearer = (owner: Account, bearer: string) =>
    Effect.sync(() => currentSession(owner)?.onUnauthorized?.(bearer));

  const accountClosed = (owner: Account) =>
    Deferred.await(owner.closed).pipe(Effect.flatMap(Effect.fail));

  const getAccount = lock.withPermit(
    Effect.gen(function* () {
      if (account !== undefined) {
        if (currentSession(account) !== null) return account;
        yield* closeAccount(account);
      }
      const current = readAccount();
      if (current.status === "pending") return yield* waitingForConnect();
      if (current.status === "signed-out") return yield* signInToConnect();
      const owner: Account = {
        accountId: current.accountId,
        issuer: current.relayOrigin,
        generation: current.generation,
        scope: yield* Scope.fork(scope),
        closed: yield* Deferred.make<ConnectionBlockedError>(),
        listing: yield* Semaphore.make(1),
        bindings: new Set(),
        refusals: 0,
        refusedAt: new Map(),
      };
      account = owner;
      return owner;
    }),
  );

  const accountChanges = Stream.merge(platform.sessionChanges, platform.originChanges);
  yield* accountChanges.pipe(
    Stream.runForEach(() =>
      lock.withPermit(
        Effect.suspend(() =>
          account !== undefined && currentSession(account) === null
            ? closeAccount(account)
            : Effect.void,
        ),
      ),
    ),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => (account === undefined ? Effect.void : closeAccount(account))),
  );

  const listOwned = Effect.fn("TeamHostConnections.list")(function* (owner: Account) {
    return yield* owner.listing
      .withPermit(
        Effect.gen(function* () {
          const bearer = yield* readBearer(owner);
          const onUnauthorized = rejectBearer(owner, bearer);
          const relayData = currentSession(owner)?.relayData;
          const capabilities = yield* Effect.tryPromise({
            try: async () => relayData?.capabilities(),
            catch: mapTeamHostDiscoveryError,
          });
          if (relayData === undefined || capabilities?.teamHostLinksV1 !== true)
            return yield* new ConnectionBlockedError({
              reason: "unsupported",
              detail: "The Connect relay does not support environments shared by a team.",
              hop: "relay",
            });
          const { teams } = yield* Effect.tryPromise({
            try: () => relayData.listMyTeams(),
            catch: mapTeamHostDiscoveryError,
          });
          yield* checkAccount(owner);
          const activeTeams = teams.filter((team) => team.archivedAt === null);
          let accessRefused = false;
          const perTeam = yield* Effect.forEach(activeTeams, (team) => {
            const startedAt = owner.refusals;
            return protocol
              .list({ issuer: owner.issuer, bearer, teamId: team.id, onUnauthorized })
              .pipe(
                Effect.map((result) => ({ team, result, startedAt })),
                Effect.catchIf(
                  (error) => error.hop === "relay" && isTeamAccessRefusal(error),
                  () =>
                    Effect.sync(() => {
                      accessRefused = true;
                      return null;
                    }),
                ),
              );
          });
          if (accessRefused && currentSession(owner)?.relayData === relayData) {
            yield* Effect.promise(relayData.refreshTeamAccess);
          }
          const listed: Array<TeamHostTarget> = [];
          for (const item of perTeam) {
            if (item === null) continue;
            const { team, result, startedAt } = item;
            if (
              result.teamId !== team.id ||
              new Set(result.hosts.map((host) => host.enrollmentId)).size !== result.hosts.length ||
              !result.hosts.every(validGrant)
            )
              return yield* invalidDirectory();
            for (const host of result.hosts) {
              const key = teamHostScopeKey(team.id, host.enrollmentId);
              if ((owner.refusedAt.get(key) ?? 0) > startedAt) continue;
              listed.push({
                ...host,
                teamId: team.id,
                teamName: team.name,
                multiTeam: activeTeams.length > 1,
              });
            }
          }
          return yield* lock.withPermit(
            Effect.gen(function* () {
              yield* checkAccount(owner);
              for (const { target, routes } of owner.bindings) {
                if (listed.some((host) => isSameAccess(host, target))) continue;
                for (const route of routes.values()) yield* route.deny(teamAccessEnded());
              }
              yield* SubscriptionRef.set(directory, { owner, confirmed: true, targets: listed });
              return listed;
            }),
          );
        }),
      )
      .pipe(
        Effect.raceFirst(accountClosed(owner)),
        Effect.tap(() => checkAccount(owner)),
      );
  });

  /** The relay refused this one grant. The account and its other hosts stay as they are. */
  const forgetGrant = Effect.fn("TeamHostConnections.forgetGrant")(function* (
    owner: Account,
    target: TeamHostConnectionTarget,
  ) {
    owner.refusals += 1;
    owner.refusedAt.set(teamHostScopeKey(target.teamId, target.enrollmentId), owner.refusals);
    yield* SubscriptionRef.update(directory, (listing) =>
      listing?.owner === owner
        ? {
            owner,
            confirmed: false,
            targets: listing.targets.filter((host) => !isSameAccess(host, target)),
          }
        : listing,
    );
    const refresh = currentSession(owner)?.relayData?.refreshTeamAccess;
    if (refresh) yield* Effect.promise(refresh);
  });

  const open: TeamHostConnections["Service"]["open"] = Effect.fn("TeamHostConnections.open")(
    function* (entry) {
      const target = entry.target;
      if (!isTeamHostTarget(target)) return entry;
      const openScope = yield* Scope.Scope;
      const binding = yield* Semaphore.make(1);
      let bound: Binding | undefined;

      const makeBinding = Effect.fn("TeamHostConnections.bind")(function* (owner: Account) {
        const routeScope = yield* Scope.fork(owner.scope);
        yield* Scope.addFinalizer(openScope, Scope.close(routeScope, Exit.void));
        const issuance = { lock: yield* Semaphore.make(1) };
        let refusal: ConnectionBlockedError | undefined;
        const routes = new Map<string, LiveTeamHostConnectionTarget>();
        for (const route of connectionRoutes(entry)) {
          if (!isTeamHostTarget(route.target)) continue;
          const live = yield* makeTeamHostRoute({
            scope: routeScope,
            issuance,
            target: route.target,
            platform,
            signer,
            metadata,
            protocol,
            check: checkAccount(owner),
            closed: accountClosed(owner),
            readBearer: readBearer(owner),
            rejectBearer: (bearer) => rejectBearer(owner, bearer),
            deny: (error) =>
              Effect.suspend(() => {
                if (refusal === error || error.httpStatus === undefined) return Effect.void;
                refusal = error;
                if (!isTeamAccessRefusal(error)) return Effect.void;
                next.refused = true;
                return error.hop === "relay" ? forgetGrant(owner, target) : Effect.void;
              }),
          }).pipe(Effect.provideService(HttpClient.HttpClient, http));
          routes.set(route.target.origin, live);
        }
        const next: Binding = { owner, target, routes, refused: false };
        owner.bindings.add(next);
        yield* Scope.addFinalizer(
          routeScope,
          Effect.sync(() => owner.bindings.delete(next)),
        );
        return next;
      });

      const bind = binding.withPermit(
        Effect.gen(function* () {
          const owner = yield* getAccount;
          if (owner.accountId !== target.accountId || owner.issuer !== target.relayOrigin)
            return yield* signInToConnect();
          if (bound?.owner !== owner) bound = yield* Effect.uninterruptible(makeBinding(owner));
          return bound;
        }),
      );

      /** A host that is missing or was refused may be shared again, so ask before going on. */
      const checkListed = Effect.fnUntraced(function* (current: Binding) {
        const { owner } = current;
        const isMissing = SubscriptionRef.get(directory).pipe(
          Effect.map(
            (listing) =>
              listing?.owner === owner &&
              !listing.targets.some((host) => isSameAccess(host, target)),
          ),
        );
        if (!current.refused && !(yield* isMissing)) return;
        yield* listOwned(owner).pipe(
          Effect.catchTags({ ConnectionTransientError: () => Effect.fail(waitingForConnect()) }),
          // Ends before the supervisor's 15 s, which would blame the host for a silent relay.
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () => Effect.fail(waitingForConnect()),
          }),
        );
        current.refused = false;
        if (yield* isMissing) return yield* teamAccessEnded();
      });

      return entryWithRoutes<RuntimeConnectionTarget>(
        entry,
        connectionRoutes(entry).map((route) => {
          if (!isTeamHostTarget(route.target)) return route;
          const { origin } = route.target;
          const live: LiveTeamHostConnectionTarget = {
            ...route.target,
            // Without an account no address is worth waiting for: `prepare` says what is missing.
            probe: bind.pipe(
              Effect.flatMap(({ routes }) => routes.get(origin)!.probe),
              Effect.orElseSucceed(() => "answered" as const),
            ),
            prepare: bind.pipe(
              Effect.tap(checkListed),
              Effect.flatMap(({ routes }) => routes.get(origin)!.prepare),
            ),
            deny: (error) => bound?.routes.get(origin)?.deny(error) ?? Effect.void,
          };
          return { target: live, profile: route.profile };
        }),
      );
    },
  );

  return TeamHostConnections.of({
    account: Stream.merge(Stream.succeed(undefined), accountChanges).pipe(
      Stream.map(readAccount),
      Stream.changesWith(
        (left, right) =>
          left.status === right.status &&
          (left.status !== "signed-in" ||
            (right.status === "signed-in" &&
              left.generation === right.generation &&
              left.relayOrigin === right.relayOrigin)),
      ),
    ),
    directory: SubscriptionRef.changes(directory).pipe(
      Stream.map((listing) =>
        listing !== null && currentSession(listing.owner) !== null
          ? {
              relayOrigin: listing.owner.issuer,
              accountId: listing.owner.accountId,
              confirmed: listing.confirmed,
              targets: listing.targets,
            }
          : null,
      ),
      Stream.changesWith((left, right) => Equal.equals(left, right)),
    ),
    list: getAccount.pipe(Effect.flatMap(listOwned)),
    open,
  });
});

export const layer = Layer.effect(TeamHostConnections, make);
