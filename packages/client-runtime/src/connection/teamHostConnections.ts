import {
  teamHostProfileForPermissions,
  type TeamHostProfile,
} from "@t3tools/contracts/teamHostAccess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { ConnectionRoute } from "./catalog.ts";
import { Connectivity } from "./connectivity.ts";
import { ConnectionDriver } from "./driver.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
  type TeamHostConnectionTarget,
  type TeamHostHttpAuthorization,
} from "./model.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import {
  isCanonicalTeamHostOrigin,
  makeTeamHostRoute,
  teamHostAccountChanged,
} from "./teamHostAuthorization.ts";
import { TeamHostPlatform, type TeamHostAccountSession } from "./teamHostPlatform.ts";
import {
  mapTeamHostDiscoveryError,
  TeamHostProtocol,
  type TeamHostMemberGrant,
} from "./teamHostProtocol.ts";
import { ConnectionWakeups } from "./wakeups.ts";

export const teamHostScopeKey = (teamId: string, enrollmentId: string) =>
  `${encodeURIComponent(teamId)}/${encodeURIComponent(enrollmentId)}`;

export interface TeamHostTarget extends TeamHostMemberGrant {
  readonly teamId: string;
  readonly teamName?: string | null;
  readonly approvalId?: string | null;
  readonly scoped?: boolean;
  readonly multiTeam?: boolean;
}

export interface TeamHostConnectionState {
  readonly connection: SupervisorConnectionState;
  readonly access: {
    readonly profile: TeamHostProfile;
    readonly teamHostForegroundStop?: 1;
    readonly permissions: TeamHostHttpAuthorization["permissions"];
    readonly expiresAtEpochMs: number;
  } | null;
  readonly closed: boolean;
}

type ScopedServices = EnvironmentSupervisor.EnvironmentSupervisor | EnvironmentCacheStore;

export interface TeamHostConnection {
  readonly state: Stream.Stream<TeamHostConnectionState>;
  readonly disconnect: Effect.Effect<void>;
  readonly retry: Effect.Effect<void, ConnectionBlockedError>;
  readonly run: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ConnectionAttemptError, Exclude<R, ScopedServices>>;
  readonly follow: <A, E, R>(
    stream: Stream.Stream<A, E, R>,
  ) => Stream.Stream<A, E, Exclude<R, ScopedServices>>;
}

export class TeamHostConnections extends Context.Service<
  TeamHostConnections,
  {
    readonly directory: Stream.Stream<ReadonlyArray<TeamHostTarget>>;
    readonly list: Effect.Effect<ReadonlyArray<TeamHostTarget>, ConnectionAttemptError>;
    readonly connect: (
      target: TeamHostTarget,
    ) => Effect.Effect<TeamHostConnection, ConnectionBlockedError>;
  }
>()("@t3tools/client-runtime/connection/teamHostConnections") {}

interface Account {
  readonly accountId: string;
  readonly issuer: string;
  readonly generation: object;
  readonly scope: Scope.Closeable;
  readonly closed: Deferred.Deferred<ConnectionBlockedError>;
  readonly listing: Semaphore.Semaphore;
  readonly hosts: Map<string, Host>;
  generationSeq: number;
  readonly scopeInvalidatedAt: Map<string, number>;
  teamId?: string;
}

interface Host {
  readonly key: string;
  readonly account: Account;
  readonly teamId: string;
  readonly approvalId: string | null;
  readonly scoped: boolean;
  readonly grant: TeamHostMemberGrant;
  connection?: ActiveHost;
}

interface ActiveHost {
  readonly scope: Scope.Closeable;
  readonly closed: Deferred.Deferred<ConnectionBlockedError | null>;
  readonly connection: TeamHostConnection;
}

const unavailable = () =>
  new ConnectionBlockedError({
    reason: "configuration",
    detail: "Team access requires a self-hosted WS Connect account.",
    hop: "device",
  });

const missingGrant = () =>
  new ConnectionBlockedError({
    reason: "permission",
    detail: "The team grant is no longer available.",
    hop: "relay",
  });

const disconnected = () =>
  new ConnectionTransientError({
    reason: "session-pending",
    detail: "The team environment is disconnected.",
  });

// Environment-ID-only cache readers and writers are unsafe inside a team handle.
const noCache: EnvironmentCacheStore["Service"] = {
  loadShell: () => Effect.succeedNone,
  saveShell: () => Effect.void,
  loadThread: () => Effect.succeedNone,
  saveThread: () => Effect.void,
  removeThread: () => Effect.void,
  loadServerConfig: () => Effect.succeedNone,
  saveServerConfig: () => Effect.void,
  loadVcsRefs: () => Effect.succeedNone,
  saveVcsRefs: () => Effect.void,
  removeVcsRefs: () => Effect.void,
  clearVcsRefs: () => Effect.void,
  clear: () => Effect.void,
};

interface ListedHostEntry {
  readonly key: string;
  readonly teamId: string;
  readonly teamName: string | null;
  readonly approvalId: string | null;
  readonly scoped: boolean;
  readonly multiTeam: boolean;
  readonly startedSeq: number;
  readonly grant: TeamHostMemberGrant;
}

const sameHostEntry = (a: ListedHostEntry, b: Host) =>
  a.teamId === b.teamId &&
  a.approvalId === b.approvalId &&
  a.scoped === b.scoped &&
  a.grant.environmentId === b.grant.environmentId &&
  a.grant.grantId === b.grant.grantId &&
  a.grant.origins.length === b.grant.origins.length &&
  a.grant.origins.every((origin, index) => origin === b.grant.origins[index]);

const validGrant = (grant: TeamHostMemberGrant) =>
  teamHostProfileForPermissions(grant.permissions) === grant.profile &&
  grant.origins.length >= 1 &&
  grant.origins.length <= 8 &&
  new Set(grant.origins).size === grant.origins.length &&
  grant.origins.every(isCanonicalTeamHostOrigin);

const make = Effect.gen(function* () {
  const platform = yield* TeamHostPlatform;
  const protocol = yield* TeamHostProtocol;
  const directory = yield* SubscriptionRef.make<{
    readonly owner: Account;
    readonly targets: ReadonlyArray<TeamHostTarget>;
  } | null>(null);
  const scope = yield* Scope.Scope;
  const signer = yield* ManagedRelayDpopSigner;
  const { metadata } = yield* ClientCapabilities.ClientPresentation;
  const http = yield* HttpClient.HttpClient;
  const driver = yield* ConnectionDriver;
  const connectivity = yield* Connectivity;
  const wakeups = yield* ConnectionWakeups;
  const lock = yield* Semaphore.make(1);
  const listed = new WeakMap<TeamHostTarget, Host>();
  const generations = new WeakMap<object, object>();
  let account: Account | undefined;

  const currentSession = (owner: Account): TeamHostAccountSession | null => {
    const session = platform.currentSession();
    return account === owner &&
      platform.currentOrigin() === owner.issuer &&
      session !== null &&
      generations.get(session.generation) === owner.generation &&
      session.accountId === owner.accountId
      ? session
      : null;
  };

  const closeHost = Effect.fn("TeamHostConnections.closeHost")(function* (
    host: Host,
    error: ConnectionBlockedError | null,
  ) {
    const active = host.connection;
    if (active === undefined) return;
    delete host.connection;
    yield* Deferred.succeed(active.closed, error);
    // A denial can arrive in the connection's own request fiber.
    yield* Scope.close(active.scope, Exit.void).pipe(Effect.forkIn(scope));
  }, Effect.uninterruptible);

  const closeAccount = Effect.fn("TeamHostConnections.closeAccount")(function* (
    owner: Account,
    error: ConnectionBlockedError,
  ) {
    if (account !== owner) return;
    account = undefined;
    yield* Deferred.succeed(owner.closed, error);
    yield* SubscriptionRef.set(directory, null);
    for (const host of owner.hosts.values()) yield* closeHost(host, error);
    owner.hosts.clear();
    yield* Scope.close(owner.scope, Exit.void).pipe(Effect.forkIn(scope));
  }, Effect.uninterruptible);

  const readBearer = Effect.fn("TeamHostConnections.readBearer")(function* (owner: Account) {
    const session = currentSession(owner);
    if (session === null) return yield* teamHostAccountChanged();
    const bearer = yield* session.readAccessToken();
    if (!bearer || currentSession(owner) === null) return yield* teamHostAccountChanged();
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
        yield* closeAccount(account, teamHostAccountChanged());
      }
      const issuer = platform.currentOrigin();
      if (issuer === null || !isCanonicalTeamHostOrigin(issuer)) return yield* unavailable();
      const session = platform.currentSession();
      if (session === null) return yield* teamHostAccountChanged();
      const generation = generations.get(session.generation) ?? {};
      generations.set(session.generation, generation);
      const owner: Account = {
        accountId: session.accountId,
        issuer,
        generation,
        scope: yield* Scope.fork(scope),
        closed: yield* Deferred.make<ConnectionBlockedError>(),
        listing: yield* Semaphore.make(1),
        hosts: new Map(),
        generationSeq: 0,
        scopeInvalidatedAt: new Map(),
      };
      account = owner;
      return owner;
    }),
  );

  yield* Stream.merge(platform.sessionChanges, platform.originChanges).pipe(
    Stream.runForEach(() =>
      lock.withPermit(
        Effect.suspend(() =>
          account !== undefined && currentSession(account) === null
            ? closeAccount(account, teamHostAccountChanged())
            : Effect.void,
        ),
      ),
    ),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      const owner = account;
      if (owner === undefined) return Effect.void;
      account = undefined;
      const error = teamHostAccountChanged();
      return Deferred.succeed(owner.closed, error).pipe(
        Effect.andThen(SubscriptionRef.set(directory, null)),
        Effect.andThen(
          Effect.forEach(
            owner.hosts.values(),
            (host) =>
              host.connection === undefined
                ? Effect.void
                : Deferred.succeed(host.connection.closed, error),
            { discard: true },
          ),
        ),
        Effect.andThen(Effect.sync(() => owner.hosts.clear())),
      );
    }),
  );

  const list = Effect.fn("TeamHostConnections.list")(function* () {
    const owner = yield* getAccount;
    return yield* owner.listing
      .withPermit(
        Effect.gen(function* () {
          const bearer = yield* readBearer(owner);
          const onUnauthorized = rejectBearer(owner, bearer);
          const relayData = currentSession(owner)?.relayData;
          const capabilities = relayData
            ? yield* Effect.tryPromise({
                try: () => relayData.capabilities(),
                catch: mapTeamHostDiscoveryError,
              })
            : protocol.capabilities
              ? yield* protocol.capabilities({ issuer: owner.issuer })
              : {};
          yield* checkAccount(owner);
          let entries: ReadonlyArray<ListedHostEntry>;
          let legacyTeamId: string | undefined;
          if (
            capabilities.teamHostLinksV1 === true &&
            (relayData || protocol.listMyTeams) &&
            protocol.listScoped
          ) {
            const listScoped = protocol.listScoped;
            const myTeams = relayData
              ? (yield* Effect.tryPromise({
                  try: () => relayData.listMyTeams(),
                  catch: mapTeamHostDiscoveryError,
                })).teams
              : yield* protocol.listMyTeams!({ issuer: owner.issuer, bearer, onUnauthorized });
            yield* checkAccount(owner);
            const activeTeams = myTeams.filter((team) => team.archivedAt === null);
            const multiTeam = activeTeams.length > 1;
            let accessRefused = false;
            const perTeam = yield* Effect.forEach(activeTeams, (team) => {
              const startedSeq = owner.generationSeq;
              return listScoped({
                issuer: owner.issuer,
                bearer,
                teamId: team.id,
                onUnauthorized,
              }).pipe(
                Effect.map((result) => ({ team, result, startedSeq })),
                Effect.catchIf(
                  (error) =>
                    error._tag === "ConnectionBlockedError" &&
                    error.hop === "relay" &&
                    (error.reason === "permission" || error.httpStatus === 404),
                  () =>
                    Effect.sync(() => {
                      accessRefused = true;
                      return null;
                    }),
                ),
              );
            });
            if (accessRefused && relayData && currentSession(owner)?.relayData === relayData) {
              yield* Effect.promise(relayData.refreshTeamAccess);
            }
            const collected: Array<ListedHostEntry> = [];
            for (const item of perTeam) {
              if (item === null) continue;
              const { team, result, startedSeq } = item;
              if (
                result.teamId !== team.id ||
                new Set(result.hosts.map((host) => host.enrollmentId)).size !==
                  result.hosts.length ||
                !result.hosts.every(validGrant)
              ) {
                return yield* new ConnectionBlockedError({
                  reason: "configuration",
                  detail: "The relay returned an invalid team host directory.",
                  hop: "relay",
                });
              }
              for (const host of result.hosts) {
                collected.push({
                  key: teamHostScopeKey(team.id, host.enrollmentId),
                  teamId: team.id,
                  teamName: team.name,
                  approvalId: host.approvalId,
                  scoped: true,
                  multiTeam,
                  startedSeq,
                  grant: host,
                });
              }
            }
            entries = collected;
          } else {
            const startedSeq = owner.generationSeq;
            const result = yield* protocol.list({
              issuer: owner.issuer,
              bearer,
              onUnauthorized,
            });
            if (
              (owner.teamId !== undefined && owner.teamId !== result.teamId) ||
              new Set(result.hosts.map((host) => host.enrollmentId)).size !== result.hosts.length ||
              !result.hosts.every(validGrant)
            )
              return yield* new ConnectionBlockedError({
                reason: "configuration",
                detail: "The relay returned an invalid team host directory.",
                hop: "relay",
              });
            legacyTeamId = result.teamId;
            entries = result.hosts.map((host) => ({
              key: teamHostScopeKey(result.teamId, host.enrollmentId),
              teamId: result.teamId,
              teamName: null,
              approvalId: null,
              scoped: false,
              multiTeam: false,
              startedSeq,
              grant: host,
            }));
          }
          return yield* lock.withPermit(
            Effect.gen(function* () {
              yield* checkAccount(owner);
              if (legacyTeamId !== undefined) {
                if (owner.teamId !== undefined && owner.teamId !== legacyTeamId) {
                  return yield* new ConnectionBlockedError({
                    reason: "configuration",
                    detail: "The relay returned an invalid team host directory.",
                    hop: "relay",
                  });
                }
                owner.teamId = legacyTeamId;
              }
              const activeEntries = entries.filter(
                (entry) => (owner.scopeInvalidatedAt.get(entry.key) ?? 0) <= entry.startedSeq,
              );
              const byKey = new Map(activeEntries.map((entry) => [entry.key, entry]));
              for (const [key, host] of owner.hosts) {
                const next = byKey.get(key);
                if (next === undefined || !sameHostEntry(next, host)) {
                  owner.hosts.delete(key);
                  yield* closeHost(host, missingGrant());
                }
              }
              const targets = activeEntries.map((entry) => {
                const host = owner.hosts.get(entry.key) ?? {
                  key: entry.key,
                  account: owner,
                  teamId: entry.teamId,
                  approvalId: entry.approvalId,
                  scoped: entry.scoped,
                  grant: entry.grant,
                };
                owner.hosts.set(entry.key, host);
                const target: TeamHostTarget = Object.freeze({
                  ...entry.grant,
                  origins: Object.freeze([...entry.grant.origins]),
                  permissions: Object.freeze(entry.grant.permissions),
                  teamId: entry.teamId,
                  teamName: entry.teamName,
                  approvalId: entry.approvalId,
                  scoped: entry.scoped,
                  multiTeam: entry.multiTeam,
                });
                listed.set(target, host);
                return target;
              });
              yield* SubscriptionRef.set(directory, { owner, targets });
              return targets;
            }),
          );
        }),
      )
      .pipe(
        Effect.tapError((error) =>
          error._tag === "ConnectionBlockedError"
            ? lock.withPermit(closeAccount(owner, error))
            : Effect.void,
        ),
        Effect.raceFirst(accountClosed(owner)),
        Effect.tap(() => checkAccount(owner)),
      );
  });

  const connect = Effect.fn("TeamHostConnections.connect")(function* (target: TeamHostTarget) {
    const open = Effect.gen(function* () {
      const host = listed.get(target);
      if (host === undefined) return yield* missingGrant();
      const owner = host.account;
      yield* checkAccount(owner);
      if (owner.hosts.get(host.key) !== host) return yield* missingGrant();
      if (host.connection !== undefined) return host.connection.connection;

      const activeScope = yield* Scope.fork(owner.scope);
      const closed = yield* Deferred.make<ConnectionBlockedError | null>();
      const closedFailure = Deferred.await(closed).pipe(
        Effect.flatMap((error) => Effect.fail(error ?? disconnected())),
      );
      const check = Effect.gen(function* () {
        yield* checkAccount(owner);
        if (Deferred.isDoneUnsafe(closed)) return yield* missingGrant();
      });
      const issuance = { lock: yield* Semaphore.make(1) };
      const routes: ReadonlyArray<ConnectionRoute<TeamHostConnectionTarget>> =
        yield* Effect.forEach(host.grant.origins, (origin) =>
          makeTeamHostRoute({
            scope: activeScope,
            issuance,
            origin,
            teamId: host.teamId,
            approvalId: host.approvalId,
            scoped: host.scoped,
            grant: host.grant,
            issuer: owner.issuer,
            platform,
            signer,
            metadata,
            protocol,
            check,
            closed: accountClosed(owner),
            readBearer: readBearer(owner),
            rejectBearer: (bearer) => rejectBearer(owner, bearer),
            deny: (error) =>
              lock
                .withPermit(
                  Effect.gen(function* () {
                    if (Deferred.isDoneUnsafe(closed)) return;
                    if (
                      error.hop === "device" ||
                      (error.hop === "relay" &&
                        error.reason === "authentication" &&
                        error.failureCause !== "proof_invalid")
                    ) {
                      yield* closeAccount(owner, error);
                      return;
                    }
                    if (
                      error.hop === "relay" &&
                      (error.reason === "permission" || error.httpStatus === 404)
                    ) {
                      owner.generationSeq += 1;
                      owner.scopeInvalidatedAt.set(host.key, owner.generationSeq);
                      owner.hosts.delete(host.key);
                      const listing = yield* SubscriptionRef.get(directory);
                      if (listing?.owner === owner) {
                        yield* SubscriptionRef.set(directory, {
                          owner,
                          targets: listing.targets.filter(
                            (item) => teamHostScopeKey(item.teamId, item.enrollmentId) !== host.key,
                          ),
                        });
                      }
                    }
                    yield* closeHost(host, error);
                  }),
                )
                .pipe(
                  Effect.tap(() =>
                    Effect.suspend(() => {
                      const refresh = currentSession(owner)?.relayData?.refreshTeamAccess;
                      return host.scoped &&
                        error.hop === "relay" &&
                        (error.reason === "permission" || error.httpStatus === 404) &&
                        refresh
                        ? Effect.promise(refresh)
                        : Effect.void;
                    }),
                  ),
                ),
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.map((target) => ({ target, profile: Option.none() })),
          ),
        );
      const [first, ...alternateRoutes] = routes;
      if (first === undefined) return yield* missingGrant();
      const supervisor = yield* EnvironmentSupervisor.make({
        ...first,
        alternateRoutes,
        enabled: true,
      }).pipe(
        Effect.provideService(ConnectionDriver, driver),
        Effect.provideService(Connectivity, connectivity),
        Effect.provideService(ConnectionWakeups, wakeups),
        Scope.provide(activeScope),
      );

      const capture = Effect.gen(function* () {
        yield* check;
        const prepared = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
        const session = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session));
        const access = prepared?.httpAuthorization;
        if (access?._tag !== "TeamHost" || session === undefined) return yield* disconnected();
        yield* access.valid;
        return { access, session };
      });
      const checkSession = Effect.fnUntraced(function* (session: RpcSession) {
        yield* check;
        if (Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session)) !== session)
          return yield* disconnected();
      });
      const environment = Context.make(
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisor,
      ).pipe(Context.add(EnvironmentCacheStore, noCache));

      const state = Stream.zipLatestWith(
        SubscriptionRef.changes(supervisor.state),
        SubscriptionRef.changes(supervisor.prepared),
        (connection, prepared) => ({ connection, prepared }),
      ).pipe(
        Stream.mapEffect(({ connection, prepared }): Effect.Effect<TeamHostConnectionState> =>
          Effect.gen(function* () {
            const lease = Option.getOrUndefined(prepared);
            const authorization = lease?.httpAuthorization;
            const profile =
              authorization?._tag === "TeamHost"
                ? teamHostProfileForPermissions(authorization.permissions)
                : undefined;
            return {
              connection,
              closed: false,
              access:
                profile !== undefined &&
                authorization?._tag === "TeamHost" &&
                connection.phase === "connected" &&
                (yield* Effect.isSuccess(authorization.valid))
                  ? {
                      profile,
                      ...(lease?.descriptor?.capabilities.teamHostForegroundStop === 1
                        ? { teamHostForegroundStop: 1 as const }
                        : {}),
                      permissions: authorization.permissions,
                      expiresAtEpochMs: authorization.expiresAtEpochMs,
                    }
                  : null,
            };
          }),
        ),
        Stream.interruptWhen(Deferred.await(closed)),
        Stream.concat(
          Stream.fromEffect(
            Deferred.await(closed).pipe(
              Effect.map((error) => ({
                access: null,
                closed: true,
                connection:
                  error === null
                    ? AVAILABLE_CONNECTION_STATE
                    : {
                        ...AVAILABLE_CONNECTION_STATE,
                        phase: "blocked" as const,
                        lastFailure: error,
                      },
              })),
            ),
          ),
        ),
      );
      const connection: TeamHostConnection = {
        state,
        disconnect: lock.withPermit(
          Effect.suspend(() =>
            host.connection?.scope === activeScope ? closeHost(host, null) : Effect.void,
          ),
        ),
        retry: check.pipe(Effect.andThen(supervisor.retryNow)),
        run: Effect.fn("TeamHostConnection.run")(function* (effect) {
          const { access, session } = yield* capture;
          const value = yield* effect.pipe(
            Effect.provideContext(environment),
            Effect.raceFirst(closedFailure),
          );
          yield* checkSession(session);
          yield* access.valid;
          return value;
        }),
        follow: (stream) =>
          SubscriptionRef.changes(supervisor.session).pipe(
            Stream.switchMap((session) =>
              Option.isNone(session)
                ? Stream.empty
                : Stream.unwrap(
                    capture.pipe(
                      Effect.filterOrFail(
                        (captured) => captured.session === session.value,
                        disconnected,
                      ),
                      Effect.match({
                        onFailure: () => Stream.empty,
                        onSuccess: ({ access }) =>
                          stream.pipe(
                            Stream.provideContext(environment),
                            Stream.takeUntilEffect(
                              () =>
                                Effect.isFailure(
                                  checkSession(session.value).pipe(Effect.andThen(access.valid)),
                                ),
                              { excludeLast: true },
                            ),
                          ),
                      }),
                    ),
                  ),
            ),
            Stream.interruptWhen(Deferred.await(closed)),
          ),
      };
      yield* check;
      host.connection = { scope: activeScope, closed, connection };
      yield* supervisor.connect;
      return connection;
    });
    return yield* lock.withPermit(Effect.uninterruptible(open));
  });

  return TeamHostConnections.of({
    directory: SubscriptionRef.changes(directory).pipe(
      Stream.map((listing) =>
        listing !== null && currentSession(listing.owner) !== null ? listing.targets : [],
      ),
    ),
    list: list(),
    connect,
  });
});

export const layer = Layer.effect(TeamHostConnections, make);
