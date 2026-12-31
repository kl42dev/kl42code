import { describe, expect, it } from "@effect/vitest";
import {
  AuthTeamHostClientScopes,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  NodeId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { ClientPresentation } from "../platform/capabilities.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { requestGuarded } from "../rpc/client.ts";
import { RpcSessionFactory, type RpcSession } from "../rpc/session.ts";
import { Connectivity } from "./connectivity.ts";
import * as Driver from "./driver.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  PersistedConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import { ConnectionResolver } from "./resolver.ts";
import * as Supervisor from "./supervisor.ts";
import {
  layer,
  TeamHostConnections,
  type TeamHostConnection,
  type TeamHostConnectionState,
} from "./teamHostConnections.ts";
import { TeamHostPlatform, type TeamHostAccountSession } from "./teamHostPlatform.ts";
import { TeamHostProtocol, type TeamHostMemberGrant } from "./teamHostProtocol.ts";
import { environmentTransferRoutes } from "./transfer.ts";
import { ConnectionWakeups } from "./wakeups.ts";

const ENVIRONMENT = EnvironmentId.make("same-environment");
const ISSUER = "https://relay.example.test";
const HOST = "https://lan.example.test";
const SECOND_ORIGIN = "https://netbird.example.test";
const VIEWER = [AuthOrchestrationReadScope] as const;
const OPERATOR = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;
const isPersistedTarget = Schema.is(PersistedConnectionTarget);

const newAccount = (accountId: string): TeamHostAccountSession => ({
  accountId,
  generation: {},
  readAccessToken: () => Effect.succeed(`fixture-for-${accountId}`),
});

const grant: TeamHostMemberGrant = {
  environmentId: ENVIRONMENT,
  enrollmentId: "enrollment-1",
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

const makeHarness = Effect.fn("TestTeamHosts.make")(function* (options?: {
  readonly grant?: TeamHostMemberGrant;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  readonly readDescriptor?: TeamHostProtocol["Service"]["descriptor"];
  readonly unavailableOrigin?: string;
  readonly ticketStatus?: number;
  readonly capabilities?: TeamHostProtocol["Service"]["capabilities"];
  readonly listMyTeams?: TeamHostProtocol["Service"]["listMyTeams"];
  readonly listScoped?: TeamHostProtocol["Service"]["listScoped"];
  readonly list?: TeamHostProtocol["Service"]["list"];
  readonly issue?: TeamHostProtocol["Service"]["issue"];
  readonly exchange?: (
    attempt: number,
    input: Parameters<TeamHostProtocol["Service"]["exchange"]>[0],
  ) => ReturnType<TeamHostProtocol["Service"]["exchange"]>;
  readonly network?: "online" | "offline";
}) {
  const account = newAccount("account-a");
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
    return options?.ticketStatus === undefined
      ? Response.json({ ticket: "fixture-rpc-ticket", expiresAt: "2099-01-01T00:00:00.000Z" })
      : new Response(null, { status: options.ticketStatus });
  };
  const runtime = layer.pipe(
    Layer.provide(
      Driver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver)({
              prepare: (entry) =>
                entry.target._tag === "TeamHostConnectionTarget"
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
                      ready: Effect.void,
                      probe: Effect.void,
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
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.succeed(TeamHostPlatform, {
          currentOrigin: () => SubscriptionRef.getUnsafe(originChanges),
          originChanges: SubscriptionRef.changes(originChanges),
          currentSession: () => SubscriptionRef.getUnsafe(accountChanges),
          sessionChanges: SubscriptionRef.changes(accountChanges),
          fetch,
        }),
        Layer.succeed(TeamHostProtocol, {
          ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
          ...(options?.listMyTeams ? { listMyTeams: options.listMyTeams } : {}),
          ...(options?.listScoped ? { listScoped: options.listScoped } : {}),
          list:
            options?.list ??
            (() => Effect.succeed({ teamId: "team", hosts: [options?.grant ?? grant] })),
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
              input.scoped && input.teamId
                ? `${ISSUER}/v1/ws-connect/teams/${encodeURIComponent(input.teamId)}/hosts/${encodeURIComponent(input.enrollmentId)}/assertions`
                : `${ISSUER}/v1/ws-connect/team-hosts/${input.enrollmentId}/assertions`,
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
        Layer.succeed(ConnectionWakeups, { changes: Stream.never }),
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
  const service = yield* TeamHostConnections.pipe(
    Effect.provideContext(yield* Layer.build(runtime)),
  );
  const setAccount = (session: TeamHostAccountSession | null) =>
    SubscriptionRef.set(accountChanges, session);
  return {
    service,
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

const waitForState = (
  connection: TeamHostConnection,
  predicate: (state: TeamHostConnectionState) => boolean,
) => connection.state.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));

const connect = Effect.fn("TestTeamHosts.connect")(function* (
  service: TeamHostConnections["Service"],
) {
  const targets = yield* service.list;
  const target = targets[0]!;
  return { target, connection: yield* service.connect(target) };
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
  it.effect("keeps a same-ID saved cache and the next account outside a team handle", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        descriptor: {
          ...descriptor,
          capabilities: { ...descriptor.capabilities, teamHostForegroundStop: 1 },
        },
      });
      const { connection, target } = yield* connect(harness.service);
      const { access } = yield* waitForState(connection, (state) => state.access !== null);
      expect(access?.profile).toBe("viewer");
      expect(access?.teamHostForegroundStop).toBe(1);
      expect(
        yield* connection
          .run(
            Effect.gen(function* () {
              const cache = yield* EnvironmentCacheStore;
              yield* cache.clear(ENVIRONMENT);
              return yield* cache.loadShell(ENVIRONMENT);
            }),
          )
          .pipe(Effect.provide(Layer.mock(EnvironmentCacheStore)({}))),
      ).toEqual(Option.none());
      const prepared = harness.opened[0]!;
      expect(isPersistedTarget(prepared.target)).toBe(false);
      expect(
        environmentTransferRoutes({
          target: prepared.target,
          profile: Option.none(),
          enabled: true,
        }),
      ).toEqual([]);

      const delayed = yield* Deferred.make<string>();
      const entered = yield* Deferred.make<void>();
      const oldResult = yield* connection
        .run(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(delayed))))
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(entered);
      yield* harness.setAccount(newAccount("account-b"));
      expect((yield* waitForState(connection, (state) => state.closed)).access).toBeNull();
      yield* Deferred.succeed(delayed, "previous account data");
      expect((yield* Fiber.join(oldResult))._tag).toBe("Failure");
      expect((yield* harness.service.connect(target).pipe(Effect.flip)).reason).toBe(
        "authentication",
      );
      yield* Queue.take(harness.releases);

      const next = yield* connect(harness.service);
      yield* waitForState(next.connection, (state) => state.access !== null);
      expect(next.target.environmentId).toBe(target.environmentId);
      expect(harness.assertionBearers).toEqual(["fixture-for-account-a", "fixture-for-account-b"]);
      yield* next.connection.disconnect;
      expect((yield* waitForState(next.connection, (state) => state.closed)).access).toBeNull();
      yield* Queue.take(harness.releases);
    }),
  );

  it.effect("renews Full access past the original deadline without replacing the socket", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        descriptor: {
          ...descriptor,
          capabilities: { repositoryIdentity: false, teamHostFullAccess: 1 },
        },
        exchange: Effect.fn("TestTeamHosts.issueLease")(function* (attempt) {
          return {
            token: Redacted.make(`fixture-token-${attempt}`),
            permissions: AuthTeamHostClientScopes,
            expiresInSeconds: attempt === 1 ? 90 : 240,
            expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 300_000,
          };
        }),
      });
      const { connection } = yield* connect(harness.service);
      yield* waitForState(connection, (state) => state.connection.phase === "connected");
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
        const { connection } = yield* connect(harness.service);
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
        });
        let decisions = 0;
        const harness = yield* makeHarness({
          issue: Effect.fn("TestTeamHosts.decide")(function* () {
            if (++decisions === 4) return yield* denied;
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
        const { connection } = yield* connect(harness.service);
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
        expect(closed.connection.lastFailure).toEqual(denied);
        expect(closed.access).toBeNull();
        expect(yield* harness.service.directory.pipe(Stream.runHead)).toEqual(Option.some([]));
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
        const { connection } = yield* connect(harness.service);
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
        const { connection } = yield* connect(harness.service);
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

  it.effect.each([403, 401] as const)(
    "scopes a relay %s to the denied grant or the rejected account",
    (status) =>
      Effect.gen(function* () {
        const second = {
          ...grant,
          enrollmentId: "second-enrollment",
          environmentId: EnvironmentId.make("second-host"),
          origins: [SECOND_ORIGIN] as const,
        };
        const harness = yield* makeHarness({
          list: () => Effect.succeed({ teamId: "team", hosts: [grant, second] }),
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
        const first = yield* harness.service.connect(firstTarget!);
        yield* waitForState(first, (state) => state.access !== null);
        const denied = yield* harness.service.connect(secondTarget!);
        yield* waitForState(denied, (state) => state.closed);
        const remaining = Option.getOrThrow(yield* harness.service.directory.pipe(Stream.runHead));
        expect(remaining.map((target) => target.enrollmentId)).toEqual(
          status === 401 ? [] : [grant.enrollmentId],
        );
        if (status === 403) expect((yield* first.run(request)).authorization).toMatch(/^DPoP /u);
        else yield* waitForState(first, (state) => state.closed);
      }),
  );

  it.effect(
    "uses the RPC ticket and key-bound upgrade with fresh proofs and refuses a missing RPC ticket",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const { connection } = yield* connect(harness.service);
        yield* waitForState(connection, (state) => state.access?.profile === "viewer");
        const socket = new URL(harness.opened[0]!.socketUrl);
        expect(socket.protocol).toBe("wss:");
        expect(socket.pathname).toBe("/ws");
        expect(socket.searchParams.get("wsTicket")).toBe("fixture-rpc-ticket");
        expect(socket.searchParams.get("dpop")).toBe("fixture-proof-4");
        expect(harness.proofs).toEqual([
          {
            method: "POST",
            url: `${ISSUER}/v1/ws-connect/team-hosts/enrollment-1/assertions`,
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
        const denied = yield* connect(missing.service);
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
          list: Effect.fn("TestTeamHosts.delayedList")(function* ({ issuer }) {
            issuers.push(issuer);
            if (++lists === 2) {
              yield* Deferred.succeed(listingStarted, undefined);
              yield* Deferred.await(finishListing).pipe(Effect.uninterruptible);
            }
            return { teamId: "team", hosts: [grant] };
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
        const { connection } = yield* connect(harness.service);
        yield* Deferred.await(exchangeStarted);
        const oldList = yield* harness.service.list.pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(listingStarted);
        if (change === "origin") yield* harness.setOrigin(SECOND_ORIGIN);
        else yield* harness.setAccount(newAccount("account-a"));
        const afterSwitch = yield* harness.service.directory.pipe(Stream.runHead);
        yield* Deferred.succeed(finishExchange, undefined);
        yield* Deferred.succeed(finishListing, undefined);
        expect(afterSwitch).toEqual(Option.some([]));
        yield* waitForState(connection, (state) => state.closed);
        expect((yield* Fiber.join(oldList))._tag).toBe("Failure");
        expect(harness.tickets).toEqual([]);
        expect(yield* harness.service.directory.pipe(Stream.runHead)).toEqual(Option.some([]));
        yield* harness.service.list;
        expect(issuers).toEqual([ISSUER, ISSUER, change === "origin" ? SECOND_ORIGIN : ISSUER]);
      }),
  );

  it.effect(
    "isolates one host reachable through two teams, clears handles when approvalId changes, and stops renewal on 403/404",
    () =>
      Effect.gen(function* () {
        const teamA = "11111111-1111-4111-8111-111111111111";
        const teamB = "22222222-2222-4222-8222-222222222222";
        const multiDescriptor: ExecutionEnvironmentDescriptor = {
          ...descriptor,
          capabilities: { ...descriptor.capabilities, teamHostLinkApproval: 1 },
        };
        let betaApprovalId = "approval-b-1";
        let betaDeniedStatus: 403 | 404 | null = null;
        const issueCalls: Array<{ readonly teamId: string | undefined; readonly scoped: boolean }> =
          [];
        const harness = yield* makeHarness({
          descriptor: multiDescriptor,
          capabilities: () => Effect.succeed({ teamsV1: true, teamHostLinksV1: true }),
          listMyTeams: () =>
            Effect.succeed([
              {
                id: teamA,
                name: "Alpha",
                archivedAt: null,
                legacyDefault: true,
                role: "admin",
              },
              {
                id: teamB,
                name: "Beta",
                archivedAt: null,
                legacyDefault: false,
                role: "member",
              },
            ]),
          listScoped: ({ teamId }) =>
            Effect.succeed({
              teamId,
              hosts: [
                teamId === teamA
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
          issue: Effect.fn("TestTeamHosts.multiTeamIssue")(function* ({ teamId, scoped }) {
            issueCalls.push({ teamId, scoped: Boolean(scoped) });
            if (teamId === teamB && betaDeniedStatus !== null) {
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
              permissions: Redacted.value(input.assertion).includes(teamA) ? OPERATOR : VIEWER,
              expiresInSeconds: 90,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
        });

        const targets = yield* harness.service.list;
        expect(targets.map((t) => [t.teamId, t.teamName, t.enrollmentId, t.approvalId])).toEqual([
          [teamA, "Alpha", grant.enrollmentId, null],
          [teamB, "Beta", grant.enrollmentId, "approval-b-1"],
        ]);

        const connA = yield* harness.service.connect(targets[0]!);
        const connB = yield* harness.service.connect(targets[1]!);
        expect((yield* waitForState(connA, (s) => s.access !== null)).access?.profile).toBe(
          "trusted-operator",
        );
        expect((yield* waitForState(connB, (s) => s.access !== null)).access?.profile).toBe(
          "viewer",
        );
        expect(issueCalls).toEqual([
          { teamId: teamA, scoped: true },
          { teamId: teamB, scoped: true },
        ]);

        // Changing Beta's approvalId clears Beta's handle while leaving Alpha's connection untouched.
        betaApprovalId = "approval-b-2";
        const refreshed = yield* harness.service.list;
        expect((yield* waitForState(connB, (s) => s.closed)).access).toBeNull();
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);
        expect(refreshed[1]?.approvalId).toBe("approval-b-2");

        // Reconnect Beta under the new approvalId, then refuse Beta with 404 on renewal.
        const connB2 = yield* harness.service.connect(refreshed[1]!);
        yield* waitForState(connB2, (s) => s.access !== null);
        betaDeniedStatus = 404;
        yield* TestClock.adjust("30 seconds");
        const closedB2 = yield* waitForState(connB2, (s) => s.closed);
        expect(closedB2.connection.lastFailure?.httpStatus).toBe(404);
        const remaining = Option.getOrThrow(yield* harness.service.directory.pipe(Stream.runHead));
        expect(remaining.map((t) => t.teamId)).toEqual([teamA]);
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);

        // No further renewal attempts are sent for Beta after the 404 refusal.
        const betaCallsAfter404 = issueCalls.filter((call) => call.teamId === teamB).length;
        yield* TestClock.adjust("60 seconds");
        expect(issueCalls.filter((call) => call.teamId === teamB)).toHaveLength(betaCallsAfter404);
      }),
  );

  it.effect("falls back to v1 on older relays and blocks extra-team links on older hosts", () =>
    Effect.gen(function* () {
      const listMyTeams = Effect.die(new Error("Older relay must not call listMyTeams."));
      const oldRelay = yield* makeHarness({
        capabilities: () => Effect.succeed({}),
        listMyTeams: () => listMyTeams,
        listScoped: () => Effect.die(new Error("Older relay must not call listScoped.")),
      });
      const v1Targets = yield* oldRelay.service.list;
      expect(v1Targets).toHaveLength(1);
      expect(v1Targets[0]?.scoped).toBe(false);
      expect(v1Targets[0]?.teamName).toBeNull();
      const v1Conn = yield* oldRelay.service.connect(v1Targets[0]!);
      yield* waitForState(v1Conn, (s) => s.access !== null);

      const teamA = "11111111-1111-4111-8111-111111111111";
      const teamB = "22222222-2222-4222-8222-222222222222";
      const oldHost = yield* makeHarness({
        // Host advertises teamHostAccess: 1 but omits teamHostLinkApproval.
        descriptor: {
          ...descriptor,
          capabilities: { repositoryIdentity: false, teamHostAccess: 1 },
        },
        capabilities: () => Effect.succeed({ teamsV1: true, teamHostLinksV1: true }),
        listMyTeams: () =>
          Effect.succeed([
            { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "member" },
            { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "member" },
          ]),
        listScoped: ({ teamId }) =>
          Effect.succeed({
            teamId,
            hosts: [
              {
                ...grant,
                approvalId: teamId === teamA ? null : "approval-b-1",
                grantId: `grant-${teamId}`,
              },
            ],
          }),
      });
      const [anchorTarget, extraTarget] = yield* oldHost.service.list;
      const extraConn = yield* oldHost.service.connect(extraTarget!);
      const extraClosed = yield* waitForState(extraConn, (s) => s.closed);
      expect(extraClosed.connection.lastFailure?.reason).toBe("unsupported");
      expect(oldHost.assertionBearers).toEqual([]);

      const anchorConn = yield* oldHost.service.connect(anchorTarget!);
      yield* waitForState(anchorConn, (s) => s.access !== null);
      expect(oldHost.assertionBearers).toHaveLength(1);
    }),
  );

  it.effect(
    "fences an in-flight directory listing so a response arriving after a scoped refusal does not restore the refused team",
    () =>
      Effect.gen(function* () {
        const teamA = "11111111-1111-4111-8111-111111111111";
        const teamB = "22222222-2222-4222-8222-222222222222";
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
          capabilities: () => Effect.succeed({ teamsV1: true, teamHostLinksV1: true }),
          listMyTeams: () =>
            Effect.succeed([
              { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" },
              { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "member" },
            ]),
          listScoped: Effect.fn("TestTeamHosts.fencedListScoped")(function* ({ teamId }) {
            if (teamId === teamB && holdNextBetaList) {
              holdNextBetaList = false;
              yield* Deferred.succeed(betaListingStarted, undefined);
              yield* Deferred.await(finishBetaListing);
            }
            return {
              teamId,
              hosts: [
                teamId === teamA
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
            if (teamId === teamB && betaDenied) {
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
              permissions: Redacted.value(input.assertion).includes(teamA) ? OPERATOR : VIEWER,
              expiresInSeconds: 90,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
        });

        const initial = yield* harness.service.list;
        const connA = yield* harness.service.connect(initial[0]!);
        const connB = yield* harness.service.connect(initial[1]!);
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
        expect(
          Option.getOrThrow(yield* harness.service.directory.pipe(Stream.runHead)).map(
            (t) => t.teamId,
          ),
        ).toEqual([teamA]);

        // Release the earlier listing response for Beta; it must NOT restore Beta.
        yield* Deferred.succeed(finishBetaListing, undefined);
        const refreshTargets = yield* Fiber.join(inFlightRefresh);
        expect(refreshTargets.map((t) => t.teamId)).toEqual([teamA]);
        expect(
          Option.getOrThrow(yield* harness.service.directory.pipe(Stream.runHead)).map(
            (t) => t.teamId,
          ),
        ).toEqual([teamA]);
        // Alpha stays live and usable.
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);

        // A subsequent fresh listing started after the refusal can admit Beta again.
        const freshTargets = yield* harness.service.list;
        expect(freshTargets.map((t) => t.teamId)).toEqual([teamA, teamB]);
      }),
  );

  it.effect(
    "handles team-only 403, device-proof 401, typed 500 internal refusal without auto-retry, and credential 401 separately while keeping unaffected scopes live",
    () =>
      Effect.gen(function* () {
        const teamA = "11111111-1111-4111-8111-111111111111";
        const teamB = "22222222-2222-4222-8222-222222222222";
        const multiDescriptor: ExecutionEnvironmentDescriptor = {
          ...descriptor,
          capabilities: { ...descriptor.capabilities, teamHostLinkApproval: 1 },
        };
        let betaMode: "ok" | "403" | "proof401" | "auth401" | "internal500" | "transport500" = "ok";
        const issueCalls: Array<{ readonly teamId: string | undefined }> = [];
        let unauthorizedCalls = 0;

        const harness = yield* makeHarness({
          descriptor: multiDescriptor,
          capabilities: () => Effect.succeed({ teamsV1: true, teamHostLinksV1: true }),
          listMyTeams: () =>
            Effect.succeed([
              { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" },
              { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "member" },
            ]),
          listScoped: ({ teamId }) =>
            Effect.succeed({
              teamId,
              hosts: [
                teamId === teamA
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
            issueCalls.push({ teamId });
            if (teamId === teamB) {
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
              if (betaMode === "internal500") {
                return yield* new ConnectionBlockedError({
                  reason: "configuration",
                  detail: "Relay internal error.",
                  hop: "relay",
                  httpStatus: 500,
                  failureCause: "relay_error",
                });
              }
              if (betaMode === "transport500") {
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
              permissions: Redacted.value(input.assertion).includes(teamA) ? OPERATOR : VIEWER,
              expiresInSeconds: 90,
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 90_000,
            };
          }),
        });
        yield* harness.setAccount({
          ...newAccount("account-a"),
          onUnauthorized: () => {
            unauthorizedCalls += 1;
          },
        });

        const initial = yield* harness.service.list;
        const connA = yield* harness.service.connect(initial[0]!);
        const connB1 = yield* harness.service.connect(initial[1]!);
        yield* waitForState(connA, (s) => s.access !== null);
        yield* waitForState(connB1, (s) => s.access !== null);

        // 1. Device-proof 401 (team_host_proof_invalid): closes only Beta, keeps Alpha & directory, does not clear bearer.
        betaMode = "proof401";
        yield* TestClock.adjust("30 seconds");
        const closedProof = yield* waitForState(connB1, (s) => s.closed);
        expect(closedProof.connection.lastFailure?.httpStatus).toBe(401);
        expect(unauthorizedCalls).toBe(0);
        expect(
          Option.getOrThrow(yield* harness.service.directory.pipe(Stream.runHead)).map(
            (t) => t.teamId,
          ),
        ).toEqual([teamA, teamB]);
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);
        const callsAfterProof401 = issueCalls.filter((c) => c.teamId === teamB).length;
        yield* TestClock.adjust("60 seconds");
        expect(issueCalls.filter((c) => c.teamId === teamB)).toHaveLength(callsAfterProof401);

        // 2. Scoped typed 500 (team_host_internal): stops Beta renewal without auto-retry; Alpha survives.
        betaMode = "ok";
        const connB2 = yield* harness.service.connect(initial[1]!);
        yield* waitForState(connB2, (s) => s.access !== null);
        betaMode = "internal500";
        yield* TestClock.adjust("30 seconds");
        const closedInternal = yield* waitForState(connB2, (s) => s.closed);
        expect(closedInternal.connection.lastFailure?.httpStatus).toBe(500);
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);
        const callsAfterInternal500 = issueCalls.filter((c) => c.teamId === teamB).length;
        yield* TestClock.adjust("60 seconds");
        expect(issueCalls.filter((c) => c.teamId === teamB)).toHaveLength(callsAfterInternal500);

        // 3. Transport 500 keeps automatic 5-second backoff retry.
        betaMode = "ok";
        const connB3 = yield* harness.service.connect(initial[1]!);
        yield* waitForState(connB3, (s) => s.access !== null);
        betaMode = "transport500";
        const callsBeforeTransport = issueCalls.filter((c) => c.teamId === teamB).length;
        yield* TestClock.adjust("30 seconds");
        const callsAtFirstTransportFail = issueCalls.filter((c) => c.teamId === teamB).length;
        expect(callsAtFirstTransportFail).toBeGreaterThan(callsBeforeTransport);
        yield* TestClock.adjust("10 seconds");
        expect(issueCalls.filter((c) => c.teamId === teamB).length).toBeGreaterThan(
          callsAtFirstTransportFail,
        );
        yield* connB3.disconnect;

        // 4. Team-only 403 (team_host_grant_required): closes & removes Beta only; Alpha survives.
        betaMode = "ok";
        const refreshed = yield* harness.service.list;
        const connB4 = yield* harness.service.connect(refreshed[1]!);
        yield* waitForState(connB4, (s) => s.access !== null);
        betaMode = "403";
        yield* TestClock.adjust("30 seconds");
        const closed403 = yield* waitForState(connB4, (s) => s.closed);
        expect(closed403.connection.lastFailure?.httpStatus).toBe(403);
        expect(
          Option.getOrThrow(yield* harness.service.directory.pipe(Stream.runHead)).map(
            (t) => t.teamId,
          ),
        ).toEqual([teamA]);
        expect((yield* connA.run(request)).authorization).toMatch(/^DPoP /u);

        // 5. Real credential 401 (team_host_auth_invalid): calls onUnauthorized and closes BOTH Alpha and Beta.
        betaMode = "ok";
        const refreshed2 = yield* harness.service.list;
        const connB5 = yield* harness.service.connect(refreshed2[1]!);
        yield* waitForState(connB5, (s) => s.access !== null);
        betaMode = "auth401";
        yield* TestClock.adjust("30 seconds");
        yield* waitForState(connB5, (s) => s.closed);
        yield* waitForState(connA, (s) => s.closed);
        expect(unauthorizedCalls).toBe(1);
        expect(Option.getOrThrow(yield* harness.service.directory.pipe(Stream.runHead))).toEqual(
          [],
        );
      }),
  );
});
