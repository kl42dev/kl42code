import { describe, expect, it } from "@effect/vitest";
import {
  AuthTeamHostClientScopes,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  EnvironmentOperationForbiddenError,
  NodeId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { teamHostProfileForPermissions } from "@t3tools/contracts/teamHostAccess";
import type { TeamHostScopedDirectory } from "@t3tools/contracts/teamHostRelay";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { ClientPresentation } from "../platform/capabilities.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import type { WsConnectRelayData } from "../relay/wsConnectRelayStore.ts";
import { requestGuarded } from "../rpc/client.ts";
import { RpcSessionFactory, type RpcSession } from "../rpc/session.ts";
import { Connectivity } from "./connectivity.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Driver from "./driver.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  PersistedConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
  isLiveTeamHostTarget,
} from "./model.ts";
import { ConnectionResolver } from "./resolver.ts";
import * as Supervisor from "./supervisor.ts";
import { entryWithRoutes } from "./routes.ts";
import {
  layer,
  TeamHostConnections,
  type TeamHostTarget,
  teamHostRoutes,
} from "./teamHostConnections.ts";
import { TeamHostPlatform, type TeamHostAccountSession } from "./teamHostPlatform.ts";
import { TeamHostProtocol, mapTeamHostError } from "./teamHostProtocol.ts";
import { environmentTransferRoutes } from "./transfer.ts";
import { ConnectionWakeups, type ConnectionWakeup } from "./wakeups.ts";

const ENVIRONMENT = EnvironmentId.make("same-environment");
const ISSUER = "https://relay.example.test";
const HOST = "https://lan.example.test";
const SECOND_ORIGIN = "https://netbird.example.test";
const VIEWER = [AuthOrchestrationReadScope] as const;
const OPERATOR = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;
const isPersistedTarget = Schema.is(PersistedConnectionTarget);

const TEAM_A = "11111111-1111-4111-8111-111111111111";
const TEAM_B = "22222222-2222-4222-8222-222222222222";
type TeamHostGrant = TeamHostScopedDirectory["hosts"][number];

const team = (id: string, name: string, archivedAt: string | null = null) => ({
  id,
  name,
  archivedAt,
  legacyDefault: id === TEAM_A,
  role: "member" as const,
});

const newAccount = (
  accountId: string,
  teams: ReadonlyArray<ReturnType<typeof team>> = [team(TEAM_A, "Alpha")],
  capabilities: Awaited<ReturnType<WsConnectRelayData["capabilities"]>> = {
    teamsV1: true,
    teamHostLinksV1: true,
  },
): TeamHostAccountSession => ({
  accountId,
  generation: {},
  relayData: {
    capabilities: async () => capabilities,
    listMyTeams: async () => ({ teams }),
    invalidateDiscovery: () => {},
    refreshTeamAccess: async () => null,
  },
  readAccessToken: () => Effect.succeed(`fixture-for-${accountId}`),
});

const BOTH_TEAMS = newAccount("account-a", [team(TEAM_A, "Alpha"), team(TEAM_B, "Beta")]);

const grant: TeamHostGrant = {
  environmentId: ENVIRONMENT,
  enrollmentId: "enrollment-1",
  approvalId: null,
  grantId: "grant-1",
  grantVersion: 1,
  origins: [HOST, SECOND_ORIGIN],
  profile: "trusted-operator",
  permissions: OPERATOR,
};

const descriptor: ExecutionEnvironmentDescriptor = {
  environmentId: ENVIRONMENT,
  label: "Team fixture",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.1",
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: { repositoryIdentity: false, teamHostAccess: 1 },
};

const fullAccessDescriptor: ExecutionEnvironmentDescriptor = {
  ...descriptor,
  capabilities: { repositoryIdentity: false, teamHostFullAccess: 1 },
};

function connectionState(
  connection: SupervisorConnectionState,
  prepared: Option.Option<PreparedConnection>,
) {
  const lease = Option.getOrNull(prepared)?.httpAuthorization;
  return {
    connection,
    access:
      connection.phase === "connected" && lease?._tag === "TeamHost"
        ? { ...lease, profile: teamHostProfileForPermissions(lease.permissions) }
        : null,
    closed: connection.phase === "blocked",
  };
}

const makeHarness = Effect.fn("TestTeamHosts.make")(function* (options?: {
  readonly grant?: TeamHostGrant;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  readonly readDescriptor?: TeamHostProtocol["Service"]["descriptor"];
  readonly unavailableOrigin?: string;
  readonly ticketStatus?: number;
  /** The host answers this many ticket requests as if it had dropped the lease. */
  readonly droppedLeases?: number;
  readonly account?: TeamHostAccountSession;
  readonly list?: TeamHostProtocol["Service"]["list"];
  readonly issue?: TeamHostProtocol["Service"]["issue"];
  readonly exchange?: (
    attempt: number,
    input: Parameters<TeamHostProtocol["Service"]["exchange"]>[0],
  ) => ReturnType<TeamHostProtocol["Service"]["exchange"]>;
  readonly wakeups?: ConnectionWakeups["Service"]["changes"];
  readonly network?: "online" | "offline";
  readonly probe?: Effect.Effect<void>;
  readonly ready?: (attempt: number) => Effect.Effect<void, ConnectionTransientError>;
}) {
  const account = options?.account ?? newAccount("account-a");
  const accountChanges = yield* SubscriptionRef.make<TeamHostAccountSession | null>(account);
  const originChanges = yield* SubscriptionRef.make<string | null>(ISSUER);
  const releases = yield* Queue.unbounded<PreparedConnection>();
  const keyRead = yield* Queue.unbounded<void>();
  const opened: Array<PreparedConnection> = [];
  const exchanges: Array<string> = [];
  const assertionBearers: Array<string> = [];
  const descriptors: Array<string> = [];
  const tickets: Array<{ url: string; options: RequestInit | undefined }> = [];
  const proofs: Array<{ method: string; url: string; accessToken?: string }> = [];

  const fetch: typeof globalThis.fetch = async (input, optionsInit) => {
    const url = String(input);
    tickets.push({ url, options: optionsInit });
    if (tickets.length <= (options?.droppedLeases ?? 0)) return new Response(null, { status: 401 });
    return options?.ticketStatus === undefined
      ? Response.json({ ticket: "fixture-rpc-ticket", expiresAt: "2099-01-01T00:00:00.000Z" })
      : new Response(null, { status: options.ticketStatus });
  };
  const runtime = layer.pipe(
    Layer.provideMerge(
      Driver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver)({
              prepare: (entry) =>
                isLiveTeamHostTarget(entry.target)
                  ? entry.target.prepare
                  : Effect.die(new Error("Unexpected saved route.")),
            }),
            Layer.mock(RpcSessionFactory)({
              connect: (prepared) =>
                Effect.acquireRelease(
                  Effect.sync(() => {
                    opened.push(prepared);
                    return {
                      client: {
                        [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: () => Effect.void,
                      } as unknown as RpcSession["client"],
                      initialConfig: Effect.never,
                      subscribeServerConfig: () => Stream.never,
                      ready: options?.ready?.(opened.length) ?? Effect.void,
                      probe: options?.probe ?? Effect.void,
                      inboundFrames: Effect.succeed(0),
                      closed: Effect.never,
                    } satisfies RpcSession;
                  }),
                  () => Queue.offer(releases, prepared),
                ),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
          ),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.succeed(TeamHostPlatform, {
          currentOrigin: () => SubscriptionRef.getUnsafe(originChanges),
          originChanges: SubscriptionRef.changes(originChanges),
          currentSession: () => SubscriptionRef.getUnsafe(accountChanges),
          sessionChanges: SubscriptionRef.changes(accountChanges),
          restoring: () => false,
          fetch,
        }),
        Layer.succeed(TeamHostProtocol, {
          list:
            options?.list ??
            (({ teamId }) => Effect.succeed({ teamId, hosts: [options?.grant ?? grant] })),
          descriptor: Effect.fn("TestTeamHosts.descriptor")(function* (origin: string) {
            descriptors.push(origin);
            if (origin === options?.unavailableOrigin)
              return yield* new ConnectionTransientError({
                reason: "network",
                detail: "Fixture unreachable.",
              });
            if (options?.readDescriptor) return yield* options.readDescriptor(origin);
            return options?.descriptor ?? descriptor;
          }),
          issue: Effect.fn("TestTeamHosts.issue")(function* (
            input: Parameters<TeamHostProtocol["Service"]["issue"]>[0],
          ) {
            assertionBearers.push(input.bearer);
            yield* input.createProof(
              `${ISSUER}/v1/ws-connect/teams/${input.teamId}/hosts/${input.enrollmentId}/assertions`,
            );
            if (options?.issue) return yield* options.issue(input);
            return {
              assertion: Redacted.make("fixture-assertion"),
              leaseExpiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
            };
          }),
          exchange: Effect.fn("TestTeamHosts.exchange")(function* (input) {
            exchanges.push(input.origin);
            const attempt = exchanges.length;
            if (options?.exchange) return yield* options.exchange(attempt, input);
            return {
              token: Redacted.make(`fixture-host-token-${attempt}`),
              permissions: VIEWER,
              expiresInSeconds: 300,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
            };
          }),
        }),
        Layer.succeed(Connectivity, {
          status: Effect.succeed(options?.network ?? "online"),
          changes: Stream.never,
        }),
        Layer.succeed(ConnectionWakeups, { changes: options?.wakeups ?? Stream.never }),
        Layer.succeed(ClientPresentation, { metadata: {} }),
        Layer.succeed(ManagedRelayDpopSigner, {
          thumbprint: Queue.offer(keyRead, undefined).pipe(Effect.as("fixture-key")),
          createProof: (input) =>
            Effect.sync(() => {
              proofs.push(input);
              return `fixture-proof-${proofs.length}`;
            }),
        }),
      ),
    ),
  );
  const context = yield* Layer.build(runtime);
  const service = yield* TeamHostConnections.pipe(Effect.provideContext(context));
  /** Opens a listed host the way the registry opens its saved entry. */
  const connect = Effect.fn("TestTeamHosts.connect")(function* (host: TeamHostTarget) {
    const listing = Option.getOrThrow(yield* service.directory.pipe(Stream.runHead))!;
    const scope = yield* Scope.fork(yield* Scope.Scope);
    const routes = teamHostRoutes(listing, host).map((target) => ({
      target,
      profile: Option.none(),
    }));
    const entry: ConnectionCatalogEntry = entryWithRoutes(
      { target: routes[0]!.target, profile: Option.none(), enabled: true },
      routes,
    );
    const supervisor = yield* service.open(entry).pipe(
      Effect.flatMap((opened) => Supervisor.make(opened, { initiallyDesired: true })),
      Scope.provide(scope),
      Effect.provideContext(context),
    );
    return {
      entry,
      state: SubscriptionRef.changes(supervisor.state).pipe(
        Stream.zipLatestWith(SubscriptionRef.changes(supervisor.prepared), connectionState),
      ),
      run: <A, E>(effect: Effect.Effect<A, E, Supervisor.EnvironmentSupervisor>) =>
        Effect.provideService(effect, Supervisor.EnvironmentSupervisor, supervisor),
      retry: supervisor.retryNow,
      disconnect: Scope.close(scope, Exit.void),
    };
  });
  const setAccount = (session: TeamHostAccountSession | null) =>
    SubscriptionRef.set(accountChanges, session);
  return {
    service,
    connect,
    listed: service.directory.pipe(
      Stream.runHead,
      Effect.map((listing) => Option.getOrThrow(listing)?.targets ?? null),
    ),
    setAccount,
    setOrigin: (origin: string | null) => SubscriptionRef.set(originChanges, origin),
    releases,
    keyRead,
    opened,
    exchanges,
    assertionBearers,
    descriptors,
    proofs,
    tickets,
  };
});

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
type TestConnection = Effect.Success<ReturnType<Harness["connect"]>>;

const waitForState = (
  connection: TestConnection,
  predicate: (state: ReturnType<typeof connectionState>) => boolean,
) => connection.state.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));

const connect = Effect.fn("TestTeamHosts.connectFirst")(function* (harness: Harness) {
  const target = (yield* harness.service.list)[0]!;
  return { target, connection: yield* harness.connect(target) };
});

const request = Effect.gen(function* () {
  const supervisor = yield* Supervisor.EnvironmentSupervisor;
  const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
  const auth = prepared.httpAuthorization;
  if (auth?._tag !== "TeamHost") return yield* Effect.die(new Error("Missing team access."));
  return yield* auth.request("GET", `${prepared.httpBaseUrl}/api/auth/session`, Effect.succeed);
});
const stopWorkflow = requestGuarded(ORCHESTRATION_V2_WS_METHODS.stopWorkflow, {
  threadId: ThreadId.make("fixture-thread"),
  subagentId: NodeId.make("fixture-workflow"),
});

describe("team host connections", () => {
  it.effect("leases a saved entry only for the account that saved it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { connection } = yield* connect(harness);
      const { access } = yield* waitForState(connection, (state) => state.access !== null);
      expect(access?.profile).toBe("viewer");
      const prepared = harness.opened[0]!;
      expect(isPersistedTarget(prepared.target)).toBe(false);
      expect(environmentTransferRoutes(connection.entry)).toEqual([]);

      for (const account of [null, newAccount("account-b")]) {
        yield* harness.setAccount(account);
        yield* connection.retry;
        const { lastFailure } = (yield* waitForState(connection, (state) => state.closed))
          .connection;
        expect(lastFailure?.message).toContain("Sign in to Connect");
      }
      expect(yield* Queue.take(harness.releases)).toBe(prepared);
      expect(harness.assertionBearers).toEqual(["fixture-for-account-a"]);

      yield* harness.setAccount(newAccount("account-a"));
      yield* connection.retry;
      yield* waitForState(connection, (state) => state.access !== null);
      expect(harness.assertionBearers).toEqual(["fixture-for-account-a", "fixture-for-account-a"]);
      yield* connection.disconnect;
      yield* Queue.take(harness.releases);
    }),
  );

  it.effect("rechecks pending owner confirmation on activation", () =>
    Effect.gen(function* () {
      const pending = mapTeamHostError(
        new EnvironmentOperationForbiddenError({
          code: "operation_forbidden",
          reason: "team_host_confirmation_required",
          traceId: "fixture",
        }),
      );
      const wakeups = yield* Queue.unbounded<"application-active">();
      const checking = yield* Deferred.make<void>();
      const paused = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        wakeups: Stream.fromQueue(wakeups),
        descriptor: fullAccessDescriptor,
        exchange: Effect.fn("TestTeamHosts.confirm")(function* (attempt) {
          if (attempt === 2) {
            yield* Deferred.succeed(checking, undefined);
            yield* Deferred.await(paused);
          }
          if (attempt <= 2) return yield* pending;
          return {
            token: Redacted.make("confirmed"),
            permissions: AuthTeamHostClientScopes,
            expiresInSeconds: 300,
            expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
          };
        }),
      });
      const { connection } = yield* connect(harness);
      const { connection: state } = yield* waitForState(connection, (state) => state.closed);
      expect(state.lastFailure).toEqual(pending);
      expect(harness.opened).toHaveLength(0);
      yield* TestClock.adjust("1 hour");
      expect(harness.exchanges).toHaveLength(1);
      yield* Queue.offer(wakeups, "application-active");
      yield* Deferred.await(checking);
      // The owner confirms while the previous refusal is still in flight.
      yield* Queue.offer(wakeups, "application-active");
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(paused, undefined);
      const next = yield* waitForState(
        connection,
        (state) => state.closed || state.access !== null,
      );
      expect(next.connection.phase).toBe("connected");
      expect(harness.exchanges).toHaveLength(3);
    }),
  );

  it.effect("asks for a new lease at once when the host dropped the old one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        grant: { ...grant, origins: [HOST] },
        droppedLeases: 1,
      });
      const { connection } = yield* connect(harness);
      const { connection: settled } = yield* waitForState(
        connection,
        ({ connection: { phase } }) => phase === "connected" || phase === "backoff",
      );
      expect(settled.phase).toBe("connected");
      expect(harness.exchanges).toHaveLength(2);
    }),
  );

  it.effect("renews Full access past the original deadline without replacing the socket", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        descriptor: fullAccessDescriptor,
        exchange: Effect.fn("TestTeamHosts.issueLease")(function* (attempt) {
          return {
            token: Redacted.make(`fixture-token-${attempt}`),
            permissions: AuthTeamHostClientScopes,
            expiresInSeconds: attempt === 1 ? 90 : 240,
            expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
          };
        }),
      });
      const { connection } = yield* connect(harness);
      yield* waitForState(connection, (state) => state.connection.phase === "connected");
      expect(harness.opened[0]?.target).toMatchObject({ profile: "full-access" });
      yield* TestClock.adjust("91 seconds");
      expect((yield* connection.run(request)).authorization).toBe("DPoP fixture-token-2");
      expect(harness.opened).toHaveLength(1);
    }),
  );

  it.effect(
    "shares an early renewal and keeps the old socket only until its conservative deadline",
    () =>
      Effect.gen(function* () {
        const renewalStarted = yield* Deferred.make<void>();
        const finishRenewal = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          exchange: Effect.fn("TestTeamHosts.issueLease")(function* (attempt) {
            if (attempt === 2) {
              yield* Deferred.succeed(renewalStarted, undefined);
              yield* Deferred.await(finishRenewal);
            }
            return {
              token: Redacted.make(`fixture-token-${attempt}`),
              permissions: VIEWER,
              expiresInSeconds: attempt === 1 ? 90 : 240,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
            };
          }),
        });
        const { connection } = yield* connect(harness);
        const opened = yield* waitForState(connection, (state) => state.access !== null);
        expect(opened.access?.expiresAtEpochMs).toBe((yield* Clock.currentTimeMillis) + 90_000);
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.await(renewalStarted);
        yield* Queue.take(harness.keyRead);
        yield* Queue.take(harness.keyRead);
        const requests = yield* Effect.all([connection.run(request), connection.run(request)], {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild);
        yield* Queue.take(harness.keyRead);
        yield* Queue.take(harness.keyRead);
        yield* Deferred.succeed(finishRenewal, undefined);
        const resourceHeaders = yield* Fiber.join(requests);
        expect(resourceHeaders.map(({ authorization }) => authorization)).toEqual([
          "DPoP fixture-token-2",
          "DPoP fixture-token-2",
        ]);
        expect(harness.exchanges).toHaveLength(2);
        expect(harness.opened).toHaveLength(1);
        yield* TestClock.adjust("60 seconds");
        yield* Queue.take(harness.releases);
        yield* TestClock.adjust("1 second");
        const replaced = yield* waitForState(connection, (state) => state.access !== null);
        expect(replaced.access?.expiresAtEpochMs).toBeGreaterThan(opened.access!.expiresAtEpochMs);
        expect(harness.exchanges).toHaveLength(2);
      }),
  );

  it.effect(
    "replaces a downgraded socket and clears team state after definitive renewal denial",
    () =>
      Effect.gen(function* () {
        const unavailable = new ConnectionTransientError({
          reason: "network",
          detail: "Fixture unreachable.",
        });
        const denied = new ConnectionBlockedError({
          reason: "permission",
          detail: "Grant removed.",
          hop: "relay",
          httpStatus: 403,
        });
        let decisions = 0;
        const harness = yield* makeHarness({
          issue: Effect.fn("TestTeamHosts.decide")(function* () {
            if (++decisions >= 4) return yield* denied;
            return {
              assertion: Redacted.make("fixture-assertion"),
              leaseExpiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
            };
          }),
          exchange: Effect.fn("TestTeamHosts.changeGrant")(function* (attempt) {
            if (attempt === 2) return yield* unavailable;
            return {
              token: Redacted.make(`fixture-token-${attempt}`),
              permissions: attempt === 1 ? OPERATOR : VIEWER,
              expiresInSeconds: 90,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
        });
        const { connection } = yield* connect(harness);
        yield* waitForState(connection, (state) => state.access?.profile === "trusted-operator");
        yield* connection.run(stopWorkflow);
        yield* TestClock.adjust("30 seconds");
        expect((yield* connection.run(request)).authorization).toBe("DPoP fixture-token-1");
        expect(harness.exchanges).toHaveLength(2);
        yield* TestClock.adjust("5 seconds");
        yield* Queue.take(harness.releases);
        yield* TestClock.adjust("1 second");
        yield* waitForState(connection, (state) => state.access?.profile === "viewer");
        expect(yield* connection.run(stopWorkflow).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthOrchestrationOperateScope,
        });
        yield* TestClock.adjust("30 seconds");
        const closed = yield* waitForState(connection, (state) => state.closed);
        expect(closed.connection.lastFailure).toMatchObject({
          reason: "permission",
          httpStatus: 403,
          message: expect.stringContaining("no longer shared with you"),
        });
        expect(closed.access).toBeNull();
        expect(yield* harness.listed).toEqual([]);
        expect(harness.exchanges).toEqual([HOST, HOST, HOST]);
      }),
  );

  it.effect("requires a canonical approved origin and expected descriptor before asserting", () =>
    Effect.gen(function* () {
      const badOrigin = yield* makeHarness({ grant: { ...grant, origins: [`${HOST}/`] } });
      expect((yield* badOrigin.service.list.pipe(Effect.flip)).reason).toBe("configuration");
      expect(badOrigin.descriptors).toEqual([]);
      for (const response of [
        { ...descriptor, environmentId: EnvironmentId.make("wrong") },
        { ...descriptor, capabilities: { repositoryIdentity: false } },
      ]) {
        const harness = yield* makeHarness({ descriptor: response });
        const { connection } = yield* connect(harness);
        yield* waitForState(connection, (state) => state.closed);
        expect(harness.descriptors).toContain(HOST);
        expect(harness.assertionBearers).toEqual([]);
        expect(harness.exchanges).toEqual([]);
      }
    }),
  );

  it.effect.each(["network failure", "wrong environment", "invalid descriptor"] as const)(
    "uses another approved origin when the first gives a %s",
    (failure) =>
      Effect.gen(function* () {
        const wrong = { ...descriptor, environmentId: EnvironmentId.make("wrong") };
        const harness = yield* makeHarness({
          ...(failure === "network failure" ? { unavailableOrigin: HOST } : {}),
          readDescriptor: (origin) => {
            if (origin !== HOST) return Effect.succeed(descriptor);
            return failure === "wrong environment"
              ? Effect.succeed(wrong)
              : Effect.fail(
                  new ConnectionBlockedError({
                    reason: "unsupported",
                    detail: "The first address did not return a descriptor.",
                    hop: "server",
                    httpStatus: 404,
                  }),
                );
          },
        });
        const { connection } = yield* connect(harness);
        const connected = yield* waitForState(
          connection,
          (state) => state.closed || state.access !== null,
        );
        expect(connected.access?.profile).toBe("viewer");
        expect(harness.descriptors).toEqual([HOST, SECOND_ORIGIN]);
        expect(harness.exchanges).toEqual([SECOND_ORIGIN]);
        expect(harness.tickets.map(({ url }) => url)).toEqual([
          `${SECOND_ORIGIN}/api/auth/websocket-ticket/rpc`,
        ]);
      }),
  );

  it.effect.each([4, 1])("reuses the first team lease after %i failed sockets", (failures) =>
    Effect.gen(function* () {
      const offline = new ConnectionTransientError({ reason: "network", detail: "Offline." });
      let issues = 0;
      const harness = yield* makeHarness({
        grant: { ...grant, origins: [HOST] },
        ready: (attempt) => (attempt <= failures ? Effect.fail(offline) : Effect.void),
        issue: () =>
          ++issues > 1 && failures === 1
            ? Effect.fail(offline)
            : Clock.currentTimeMillis.pipe(
                Effect.map((now) => ({
                  assertion: Redacted.make("fixture-assertion"),
                  leaseExpiresAtEpochMs: now + 300_000,
                })),
              ),
      });
      const { connection } = yield* connect(harness);
      yield* waitForState(connection, (state) => state.connection.phase === "backoff");
      yield* TestClock.adjust(30_000);
      expect(harness.opened).toHaveLength(failures + 1);
      expect(harness.exchanges).toEqual([HOST]);
      expect(issues).toBe(1);
      expect((yield* connection.run(request)).authorization).toBe("DPoP fixture-host-token-1");
    }),
  );

  it.effect("expires a team lease at 300 seconds with a request still unanswered", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        exchange: (attempt) =>
          attempt === 1
            ? Clock.currentTimeMillis.pipe(
                Effect.map((now) => ({
                  token: Redacted.make("fixture-host-token"),
                  permissions: OPERATOR,
                  expiresInSeconds: 300,
                  expiresAtEpochMs: now + 300_000,
                })),
              )
            : Effect.fail(new ConnectionTransientError({ reason: "network", detail: "Offline." })),
      });
      const { connection } = yield* connect(harness);
      const { access } = yield* waitForState(connection, (state) => state.access !== null);
      const sent = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const pending = yield* access!
        .request("GET", `${HOST}/api/auth/session`, () =>
          Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(sent);
      yield* TestClock.adjust(299_999);
      yield* access!.valid;
      yield* TestClock.adjust(1);
      expect(yield* Effect.isSuccess(access!.valid)).toBe(false);
      yield* Deferred.succeed(reply, undefined);
      expect(yield* Effect.isSuccess(Fiber.join(pending))).toBe(false);
      expect(yield* Queue.take(harness.releases)).toBe(harness.opened[0]);
    }),
  );

  it.effect("keeps the active team lease when a second address becomes reachable on resume", () =>
    Effect.gen(function* () {
      const wakeups = yield* Queue.unbounded<ConnectionWakeup>();
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      let lanReachable = false;
      const harness = yield* makeHarness({
        readDescriptor: (origin) =>
          (origin === SECOND_ORIGIN ? !lanReachable : lanReachable)
            ? Effect.succeed(descriptor)
            : Effect.fail(new ConnectionTransientError({ reason: "network", detail: "Away." })),
        exchange: (attempt) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => ({
              token: Redacted.make(`fixture-host-token-${attempt}`),
              permissions: OPERATOR,
              expiresInSeconds: 300,
              expiresAtEpochMs: now + 300_000,
            })),
          ),
        wakeups: Stream.fromQueue(wakeups),
        probe: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply))),
      });
      const { connection } = yield* connect(harness);
      yield* waitForState(connection, (state) => state.access !== null);
      expect(harness.exchanges).toEqual([SECOND_ORIGIN]);

      lanReachable = true;
      yield* Queue.offer(wakeups, "application-active-probe");
      yield* Deferred.await(started);
      yield* TestClock.adjust(1_000);
      yield* Deferred.succeed(reply, undefined);
      yield* TestClock.adjust(1_500);
      yield* connection.run(stopWorkflow);
      expect((yield* connection.run(request)).authorization).toBe("DPoP fixture-host-token-1");
      expect(harness.exchanges).toEqual([SECOND_ORIGIN]);
    }),
  );

  it.effect("keeps retrying when one approved origin refuses and the other does not answer", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        unavailableOrigin: SECOND_ORIGIN,
        readDescriptor: () =>
          Effect.fail(
            new ConnectionBlockedError({
              reason: "unsupported",
              detail: "The first address did not return a descriptor.",
              hop: "server",
              httpStatus: 404,
            }),
          ),
      });
      const { connection } = yield* connect(harness);
      const failed = yield* waitForState(
        connection,
        (state) => state.closed || state.connection.lastFailure !== null,
      );
      expect(harness.descriptors).toContain(SECOND_ORIGIN);
      expect(failed.closed).toBe(false);
      expect(failed.connection.phase).toBe("backoff");
    }),
  );

  it.effect.each([403, 401] as const)(
    "keeps the other hosts connected when the relay answers %s for one",
    (status) =>
      Effect.gen(function* () {
        const second = {
          ...grant,
          enrollmentId: "second-enrollment",
          environmentId: EnvironmentId.make("second-host"),
          origins: [SECOND_ORIGIN] as const,
        };
        const harness = yield* makeHarness({
          list: ({ teamId }) => Effect.succeed({ teamId, hosts: [grant, second] }),
          readDescriptor: (origin) =>
            Effect.succeed(
              origin === SECOND_ORIGIN
                ? { ...descriptor, environmentId: second.environmentId }
                : descriptor,
            ),
          issue: Effect.fn("TestTeamHosts.denial")(function* ({ enrollmentId }) {
            if (enrollmentId === second.enrollmentId)
              return yield* new ConnectionBlockedError({
                reason: status === 401 ? "authentication" : "permission",
                detail: "The relay rejected the session.",
                hop: "relay",
                httpStatus: status,
              });
            return {
              assertion: Redacted.make("fixture-assertion"),
              leaseExpiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
            };
          }),
        });
        const [firstTarget, secondTarget] = yield* harness.service.list;
        const first = yield* harness.connect(firstTarget!);
        yield* waitForState(first, (state) => state.access !== null);
        const denied = yield* harness.connect(secondTarget!);
        yield* waitForState(denied, (state) => state.closed);
        expect((yield* harness.listed)?.map((target) => target.enrollmentId)).toEqual(
          status === 401 ? [grant.enrollmentId, second.enrollmentId] : [grant.enrollmentId],
        );
        expect((yield* first.run(request)).authorization).toMatch(/^DPoP /u);
      }),
  );

  it.effect("lists again before it retries a share that the host refused", () =>
    Effect.gen(function* () {
      const ended = { ...grant, origins: [HOST] as const };
      const sharedAgain = { ...ended, enrollmentId: "enrollment-2", grantId: "grant-2" };
      const listings = [
        Effect.succeed({ teamId: TEAM_A, hosts: [ended] }),
        Effect.fail(new ConnectionTransientError({ reason: "network", detail: "Offline." })),
        Effect.never,
        Effect.succeed({ teamId: TEAM_A, hosts: [sharedAgain] }),
      ];
      const harness = yield* makeHarness({
        list: () => listings.shift()!,
        exchange: () =>
          Effect.fail(
            new ConnectionBlockedError({
              reason: "authentication",
              detail: "Share ended.",
              hop: "server",
              httpStatus: 401,
            }),
          ),
      });
      const { connection } = yield* connect(harness);
      yield* waitForState(connection, (state) => state.closed);
      const enrollments = harness.listed.pipe(
        Effect.map((targets) => targets?.map(({ enrollmentId }) => enrollmentId)),
      );

      yield* connection.retry;
      const waiting = yield* waitForState(
        connection,
        (state) => state.connection.phase === "backoff",
      );
      expect(waiting.connection.lastFailure?.reason).toBe("connect-pending");
      expect(yield* enrollments).toEqual([grant.enrollmentId]);

      // A relay that never answers is no reason to blame the host.
      yield* connection.retry;
      yield* waitForState(connection, (state) => state.connection.phase === "connecting");
      yield* TestClock.adjust("10 seconds");
      const silent = yield* waitForState(
        connection,
        (state) => state.connection.phase === "backoff",
      );
      expect(silent.connection.lastFailure?.reason).toBe("connect-pending");

      yield* connection.retry;
      yield* waitForState(connection, (state) => state.closed);
      expect(yield* enrollments).toEqual([sharedAgain.enrollmentId]);
      expect(listings).toHaveLength(0);
      expect(harness.exchanges).toHaveLength(1);
    }),
  );

  it.effect(
    "uses the RPC ticket and key-bound upgrade with fresh proofs and refuses a missing RPC ticket",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const { connection } = yield* connect(harness);
        yield* waitForState(connection, (state) => state.access?.profile === "viewer");
        const socket = new URL(harness.opened[0]!.socketUrl);
        expect(socket.protocol).toBe("wss:");
        expect(socket.pathname).toBe("/ws");
        expect(socket.searchParams.get("wsTicket")).toBe("fixture-rpc-ticket");
        expect(socket.searchParams.get("dpop")).toBe("fixture-proof-4");
        expect(harness.proofs).toEqual([
          {
            method: "POST",
            url: `${ISSUER}/v1/ws-connect/teams/${TEAM_A}/hosts/enrollment-1/assertions`,
            accessToken: "fixture-for-account-a",
          },
          { method: "POST", url: `${HOST}/oauth/token` },
          {
            method: "POST",
            url: `${HOST}/api/auth/websocket-ticket/rpc`,
            accessToken: "fixture-host-token-1",
          },
          { method: "GET", url: `${HOST}/ws`, accessToken: "fixture-rpc-ticket" },
        ]);
        const missing = yield* makeHarness({ ticketStatus: 404 });
        const denied = yield* connect(missing);
        yield* waitForState(denied.connection, (state) => state.closed);
        expect(missing.tickets.map(({ url }) => url)).toEqual([
          `${HOST}/api/auth/websocket-ticket/rpc`,
        ]);
        expect(missing.tickets[0]?.options).toMatchObject({
          credentials: "omit",
          redirect: "manual",
        });
        expect(missing.opened).toEqual([]);
      }),
  );

  it.effect.each(["session", "origin"] as const)(
    "drops a late exchange and directory response on %s replacement",
    (change) =>
      Effect.gen(function* () {
        const exchangeStarted = yield* Deferred.make<void>();
        const finishExchange = yield* Deferred.make<void>();
        const listingStarted = yield* Deferred.make<void>();
        const finishListing = yield* Deferred.make<void>();
        const issuers: string[] = [];
        let lists = 0;
        const harness = yield* makeHarness({
          list: Effect.fn("TestTeamHosts.delayedList")(function* ({ issuer, teamId }) {
            issuers.push(issuer);
            if (++lists === 2) {
              yield* Deferred.succeed(listingStarted, undefined);
              yield* Deferred.await(finishListing).pipe(Effect.uninterruptible);
            }
            return { teamId, hosts: [grant] };
          }),
          exchange: Effect.fn("TestTeamHosts.heldExchange")(function* () {
            yield* Deferred.succeed(exchangeStarted, undefined);
            yield* Deferred.await(finishExchange).pipe(Effect.uninterruptible);
            return {
              token: Redacted.make("fixture-previous-token"),
              permissions: OPERATOR,
              expiresInSeconds: 300,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
            };
          }),
        });
        const { connection } = yield* connect(harness);
        yield* Deferred.await(exchangeStarted);
        const oldList = yield* harness.service.list.pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(listingStarted);
        if (change === "origin") yield* harness.setOrigin(SECOND_ORIGIN);
        else yield* harness.setAccount(newAccount("account-a"));
        const afterSwitch = yield* harness.listed;
        yield* Deferred.succeed(finishExchange, undefined);
        yield* Deferred.succeed(finishListing, undefined);
        expect(afterSwitch).toBeNull();
        yield* waitForState(connection, (state) => state.closed);
        expect((yield* Fiber.join(oldList))._tag).toBe("Failure");
        expect(harness.tickets).toEqual([]);
        expect(yield* harness.listed).toBeNull();
        yield* harness.service.list;
        expect(issuers).toEqual([ISSUER, ISSUER, change === "origin" ? SECOND_ORIGIN : ISSUER]);
      }),
  );

  it.effect(
    "isolates one host reachable through two teams, clears handles when approvalId changes, and stops renewal on 403/404",
    () =>
      Effect.gen(function* () {
        const multiDescriptor: ExecutionEnvironmentDescriptor = {
          ...descriptor,
          capabilities: { ...descriptor.capabilities, teamHostLinkApproval: 1 },
        };
        let betaApprovalId = "approval-b-1";
        let betaDeniedStatus: 403 | 404 | null = null;
        const issueCalls: Array<string> = [];
        const harness = yield* makeHarness({
          descriptor: multiDescriptor,
          account: BOTH_TEAMS,
          list: ({ teamId }) =>
            Effect.succeed({
              teamId,
              hosts: [
                teamId === TEAM_A
                  ? {
                      ...grant,
                      approvalId: null,
                      grantId: "grant-a",
                      profile: "trusted-operator",
                      permissions: OPERATOR,
                    }
                  : {
                      ...grant,
                      approvalId: betaApprovalId,
                      grantId: "grant-b",
                      profile: "viewer",
                      permissions: VIEWER,
                    },
              ],
            }),
          issue: Effect.fn("TestTeamHosts.multiTeamIssue")(function* ({ teamId }) {
            issueCalls.push(teamId);
            if (teamId === TEAM_B && betaDeniedStatus !== null) {
              return yield* new ConnectionBlockedError({
                reason: betaDeniedStatus === 404 ? "unsupported" : "permission",
                detail: "Team B access ended.",
                hop: "relay",
                httpStatus: betaDeniedStatus,
              });
            }
            return {
              assertion: Redacted.make(`assertion-${teamId}`),
              leaseExpiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
          exchange: Effect.fn("TestTeamHosts.multiTeamExchange")(function* (attempt, input) {
            return {
              token: Redacted.make(`token-${attempt}`),
              permissions: Redacted.value(input.assertion).includes(TEAM_A) ? OPERATOR : VIEWER,
              expiresInSeconds: 90,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
        });

        const targets = yield* harness.service.list;
        expect(targets.map((t) => [t.teamId, t.teamName, t.enrollmentId, t.approvalId])).toEqual([
          [TEAM_A, "Alpha", grant.enrollmentId, null],
          [TEAM_B, "Beta", grant.enrollmentId, "approval-b-1"],
        ]);

        const connA = yield* harness.connect(targets[0]!);
        const connB = yield* harness.connect(targets[1]!);
        expect((yield* waitForState(connA, (s) => s.access !== null)).access?.profile).toBe(
          "trusted-operator",
        );
        expect((yield* waitForState(connB, (s) => s.access !== null)).access?.profile).toBe(
          "viewer",
        );
        expect(issueCalls).toEqual([TEAM_A, TEAM_B]);

        // Changing Beta's approvalId clears Beta's handle while leaving Alpha's connection untouched.
        betaApprovalId = "approval-b-2";
        const refreshed = yield* harness.service.list;
        expect((yield* waitForState(connB, (s) => s.closed)).access).toBeNull();
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);
        expect(refreshed[1]?.approvalId).toBe("approval-b-2");

        // Reconnect Beta under the new approvalId, then refuse Beta with 404 on renewal.
        const connB2 = yield* harness.connect(refreshed[1]!);
        yield* waitForState(connB2, (s) => s.access !== null);
        betaDeniedStatus = 404;
        yield* TestClock.adjust("30 seconds");
        const closedB2 = yield* waitForState(connB2, (s) => s.closed);
        expect(closedB2.connection.lastFailure?.httpStatus).toBe(404);
        const remaining = (yield* harness.listed)!;
        expect(remaining.map((t) => t.teamId)).toEqual([TEAM_A]);
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);

        // No further renewal attempts are sent for Beta after the 404 refusal.
        const betaCallsAfter404 = issueCalls.filter((id) => id === TEAM_B).length;
        yield* TestClock.adjust("60 seconds");
        expect(issueCalls.filter((id) => id === TEAM_B)).toHaveLength(betaCallsAfter404);
      }),
  );

  it.effect("needs a relay with team links, and blocks extra-team links on older hosts", () =>
    Effect.gen(function* () {
      const oldRelay = yield* makeHarness({ account: newAccount("account-a", [], {}) });
      expect((yield* oldRelay.service.list.pipe(Effect.flip)).reason).toBe("unsupported");

      const oldHost = yield* makeHarness({
        // Host advertises teamHostAccess: 1 but omits teamHostLinkApproval.
        descriptor: {
          ...descriptor,
          capabilities: { repositoryIdentity: false, teamHostAccess: 1 },
        },
        account: BOTH_TEAMS,
        list: ({ teamId }) =>
          Effect.succeed({
            teamId,
            hosts: [
              {
                ...grant,
                approvalId: teamId === TEAM_A ? null : "approval-b-1",
                grantId: `grant-${teamId}`,
              },
            ],
          }),
      });
      const [anchorTarget, extraTarget] = yield* oldHost.service.list;
      const extraConn = yield* oldHost.connect(extraTarget!);
      const extraClosed = yield* waitForState(extraConn, (s) => s.closed);
      expect(extraClosed.connection.lastFailure?.reason).toBe("unsupported");
      expect(oldHost.assertionBearers).toEqual([]);

      const anchorConn = yield* oldHost.connect(anchorTarget!);
      yield* waitForState(anchorConn, (s) => s.access !== null);
      expect(oldHost.assertionBearers).toHaveLength(1);
    }),
  );

  it.effect(
    "fences an in-flight directory listing so a response arriving after a scoped refusal does not restore the refused team",
    () =>
      Effect.gen(function* () {
        const multiDescriptor: ExecutionEnvironmentDescriptor = {
          ...descriptor,
          capabilities: { ...descriptor.capabilities, teamHostLinkApproval: 1 },
        };
        const betaListingStarted = yield* Deferred.make<void>();
        const finishBetaListing = yield* Deferred.make<void>();
        let holdNextBetaList = false;
        let betaDenied = false;

        const harness = yield* makeHarness({
          descriptor: multiDescriptor,
          account: BOTH_TEAMS,
          list: Effect.fn("TestTeamHosts.fencedList")(function* ({ teamId }) {
            if (teamId === TEAM_B && holdNextBetaList) {
              holdNextBetaList = false;
              yield* Deferred.succeed(betaListingStarted, undefined);
              yield* Deferred.await(finishBetaListing);
            }
            return {
              teamId,
              hosts: [
                teamId === TEAM_A
                  ? {
                      ...grant,
                      approvalId: null,
                      grantId: "grant-a",
                      profile: "trusted-operator",
                      permissions: OPERATOR,
                    }
                  : {
                      ...grant,
                      approvalId: "approval-b-1",
                      grantId: "grant-b",
                      profile: "viewer",
                      permissions: VIEWER,
                    },
              ],
            };
          }),
          issue: Effect.fn("TestTeamHosts.fencedIssue")(function* ({ teamId }) {
            if (teamId === TEAM_B && betaDenied) {
              return yield* new ConnectionBlockedError({
                reason: "unsupported",
                detail: "Team B access ended.",
                hop: "relay",
                httpStatus: 404,
              });
            }
            return {
              assertion: Redacted.make(`assertion-${teamId}`),
              leaseExpiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
          exchange: Effect.fn("TestTeamHosts.fencedExchange")(function* (attempt, input) {
            return {
              token: Redacted.make(`token-${attempt}`),
              permissions: Redacted.value(input.assertion).includes(TEAM_A) ? OPERATOR : VIEWER,
              expiresInSeconds: 90,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
        });

        const initial = yield* harness.service.list;
        const connA = yield* harness.connect(initial[0]!);
        const connB = yield* harness.connect(initial[1]!);
        yield* waitForState(connA, (s) => s.access !== null);
        yield* waitForState(connB, (s) => s.access !== null);

        // Start a refresh while Beta is still listed, and pause Beta's response.
        holdNextBetaList = true;
        const inFlightRefresh = yield* harness.service.list.pipe(Effect.forkChild);
        yield* Deferred.await(betaListingStarted);

        // Now Beta's renewal receives 404, closing Beta and removing it from the directory.
        betaDenied = true;
        yield* TestClock.adjust("30 seconds");
        yield* waitForState(connB, (s) => s.closed);
        expect((yield* harness.listed)?.map((t) => t.teamId)).toEqual([TEAM_A]);

        // Release the earlier listing response for Beta; it must NOT restore Beta.
        yield* Deferred.succeed(finishBetaListing, undefined);
        const refreshTargets = yield* Fiber.join(inFlightRefresh);
        expect(refreshTargets.map((t) => t.teamId)).toEqual([TEAM_A]);
        expect((yield* harness.listed)?.map((t) => t.teamId)).toEqual([TEAM_A]);
        // Alpha stays live and usable.
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);

        // A subsequent fresh listing started after the refusal can admit Beta again.
        const freshTargets = yield* harness.service.list;
        expect(freshTargets.map((t) => t.teamId)).toEqual([TEAM_A, TEAM_B]);
      }),
  );

  it.effect(
    "handles team-only 403, device-proof 401, relay 500, and credential 401 separately while keeping unaffected scopes live",
    () =>
      Effect.gen(function* () {
        const multiDescriptor: ExecutionEnvironmentDescriptor = {
          ...descriptor,
          capabilities: { ...descriptor.capabilities, teamHostLinkApproval: 1 },
        };
        let betaMode: "ok" | "403" | "proof401" | "auth401" | "relay500" = "ok";
        const issueCalls: Array<string> = [];
        let unauthorizedCalls = 0;

        const harness = yield* makeHarness({
          descriptor: multiDescriptor,
          account: BOTH_TEAMS,
          list: ({ teamId }) =>
            Effect.succeed({
              teamId,
              hosts: [
                teamId === TEAM_A
                  ? {
                      ...grant,
                      approvalId: null,
                      grantId: "grant-a",
                      profile: "trusted-operator",
                      permissions: OPERATOR,
                    }
                  : {
                      ...grant,
                      approvalId: "approval-b-1",
                      grantId: "grant-b",
                      profile: "viewer",
                      permissions: VIEWER,
                    },
              ],
            }),
          issue: Effect.fn("TestTeamHosts.refusalMatrixIssue")(function* ({
            teamId,
            onUnauthorized,
          }) {
            issueCalls.push(teamId);
            if (teamId === TEAM_B) {
              if (betaMode === "403") {
                return yield* new ConnectionBlockedError({
                  reason: "permission",
                  detail: "Grant required.",
                  hop: "relay",
                  httpStatus: 403,
                });
              }
              if (betaMode === "proof401") {
                return yield* new ConnectionBlockedError({
                  reason: "authentication",
                  detail: "Device proof rejected.",
                  hop: "relay",
                  httpStatus: 401,
                  failureCause: "proof_invalid",
                });
              }
              if (betaMode === "auth401") {
                yield* onUnauthorized;
                return yield* new ConnectionBlockedError({
                  reason: "authentication",
                  detail: "Relay bearer rejected.",
                  hop: "relay",
                  httpStatus: 401,
                });
              }
              if (betaMode === "relay500") {
                return yield* new ConnectionTransientError({
                  reason: "relay-unavailable",
                  detail: "Relay transport error.",
                  hop: "relay",
                  httpStatus: 500,
                });
              }
            }
            return {
              assertion: Redacted.make(`assertion-${teamId}`),
              leaseExpiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
          exchange: Effect.fn("TestTeamHosts.refusalMatrixExchange")(function* (attempt, input) {
            return {
              token: Redacted.make(`token-${attempt}`),
              permissions: Redacted.value(input.assertion).includes(TEAM_A) ? OPERATOR : VIEWER,
              expiresInSeconds: 90,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
        });
        yield* harness.setAccount({
          ...BOTH_TEAMS,
          onUnauthorized: () => {
            unauthorizedCalls += 1;
          },
        });

        const initial = yield* harness.service.list;
        const connA = yield* harness.connect(initial[0]!);
        const connB1 = yield* harness.connect(initial[1]!);
        yield* waitForState(connA, (s) => s.access !== null);
        yield* waitForState(connB1, (s) => s.access !== null);

        // 1. Device-proof 401 (team_host_proof_invalid): closes only Beta, keeps Alpha & directory, does not clear bearer.
        betaMode = "proof401";
        yield* TestClock.adjust("30 seconds");
        const closedProof = yield* waitForState(connB1, (s) => s.closed);
        expect(closedProof.connection.lastFailure?.httpStatus).toBe(401);
        expect(unauthorizedCalls).toBe(0);
        expect((yield* harness.listed)?.map((t) => t.teamId)).toEqual([TEAM_A, TEAM_B]);
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);
        const callsAfterProof401 = issueCalls.filter((id) => id === TEAM_B).length;
        yield* TestClock.adjust("60 seconds");
        expect(issueCalls.filter((id) => id === TEAM_B)).toHaveLength(callsAfterProof401);

        // 2. A relay 500 retries and leaves the lease alone until it runs out.
        betaMode = "ok";
        const connB3 = yield* harness.connect(initial[1]!);
        yield* waitForState(connB3, (s) => s.access !== null);
        betaMode = "relay500";
        const callsBeforeTransport = issueCalls.filter((id) => id === TEAM_B).length;
        yield* TestClock.adjust("30 seconds");
        const callsAtFirstTransportFail = issueCalls.filter((id) => id === TEAM_B).length;
        expect(callsAtFirstTransportFail).toBeGreaterThan(callsBeforeTransport);
        yield* TestClock.adjust("10 seconds");
        expect(issueCalls.filter((id) => id === TEAM_B).length).toBeGreaterThan(
          callsAtFirstTransportFail,
        );
        yield* waitForState(connB3, (s) => s.access !== null);
        yield* connB3.disconnect;

        // 3. Team-only 403 (team_host_grant_required): closes & removes Beta only; Alpha survives.
        betaMode = "ok";
        const refreshed = yield* harness.service.list;
        const connB4 = yield* harness.connect(refreshed[1]!);
        yield* waitForState(connB4, (s) => s.access !== null);
        betaMode = "403";
        yield* TestClock.adjust("30 seconds");
        const closed403 = yield* waitForState(connB4, (s) => s.closed);
        expect(closed403.connection.lastFailure?.httpStatus).toBe(403);
        expect((yield* harness.listed)?.map((t) => t.teamId)).toEqual([TEAM_A]);
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);

        // 4. Real credential 401 (team_host_auth_invalid): reports the bearer, which ends the account.
        betaMode = "ok";
        const refreshed2 = yield* harness.service.list;
        const connB5 = yield* harness.connect(refreshed2[1]!);
        yield* waitForState(connB5, (s) => s.access !== null);
        betaMode = "auth401";
        yield* TestClock.adjust("30 seconds");
        yield* waitForState(connB5, (s) => s.closed);
        expect(unauthorizedCalls).toBe(1);
        yield* harness.setAccount(null);
        yield* waitForState(connA, (s) => s.closed);
        expect(yield* harness.listed).toBeNull();
      }),
  );
});
