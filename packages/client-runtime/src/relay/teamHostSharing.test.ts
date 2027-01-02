import {
  AuthStandardClientScopes,
  EnvironmentId,
  EnvironmentOperationForbiddenError,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import {
  TEAM_HOST_CHALLENGE_TYP,
  TEAM_HOST_ENROLLMENT_TYP,
  TEAM_HOST_LINK_APPROVAL_TYP,
  TEAM_HOST_LINK_CHALLENGE_TYP,
  TEAM_HOST_PERMISSIONS,
  teamHostEnvironmentAudience,
} from "@t3tools/contracts/teamHostAccess";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as WebCrypto from "effect/crypto/WebCrypto";
import { Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { BearerConnectionProfile } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type ConnectionAttemptError,
  ConnectionTransientError,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
  TeamHostConnectionTarget,
} from "../connection/model.ts";
import { connectionStatusText, presentConnectionState } from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { waitingForConnect } from "../connection/teamHostAuthorization.ts";
import { mapTeamHostError } from "../connection/teamHostProtocol.ts";
import {
  TeamHostConnections,
  type TeamHostDirectory,
  type TeamHostTarget,
} from "../connection/teamHostConnections.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createTeamScopesAtom, keptTeamId, resolveTeamScope } from "../state/teamScope.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import {
  canFinishStopping,
  createTeamHostSharing,
  type EnvironmentShare,
  type EnvironmentSharing,
  sharingBlockerText,
  sharingFailureText,
  sharingNotice,
  stopSharingText,
} from "./teamHostSharing.ts";
import {
  sharingEnded,
  sharingMembersErrorText,
  sharingWaitText,
  sharingWaitsForOwner,
} from "./teamHostSharingLabels.ts";
import {
  wsConnectAccountAtom,
  wsConnectMyTeamsAtom,
  wsConnectOriginAtom,
} from "./wsConnectSession.ts";

const RELAY = "https://relay.example.test";
const studio = EnvironmentId.make("studio");
const DESIGN = "11111111-1111-4111-8111-111111111111";
const PLATFORM = "22222222-2222-4222-8222-222222222222";
const ADA = "33333333-3333-4333-8333-333333333333";
const LIN = "44444444-4444-4444-8444-444444444444";
const teams = [
  { id: DESIGN, name: "Design" },
  { id: PLATFORM, name: "Platform" },
].map((team) => ({ ...team, archivedAt: null, legacyDefault: false, role: "admin" as const }));
const permissions = TEAM_HOST_PERMISSIONS["trusted-operator"];
const json = (body: unknown, status = 200) => Response.json(body, { status });

async function makeSigner() {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pem = `-----BEGIN PUBLIC KEY-----\n${spki.toString("base64")}\n-----END PUBLIC KEY-----\n`;
  const { crv, kty, x } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const thumbprint = Buffer.from(
    await crypto.subtle.digest("SHA-256", Buffer.from(JSON.stringify({ crv, kty, x }))),
  ).toString("base64url");
  const sign = async (typ: string, claims: object) => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const content = `${encode({ alg: "EdDSA", typ })}.${encode(claims)}`;
    const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, Buffer.from(content));
    return `${content}.${Buffer.from(signature).toString("base64url")}`;
  };
  return { pem, thumbprint, sign };
}

interface Link {
  readonly teamId: string;
  readonly teamName: string | null;
  readonly approvalId: string | null;
  fullAccess: boolean;
}

/** A relay and one environment that hold what they accepted, and one app that owns both. */
const setup = Effect.fn("TestSharing.setup")(function* (options: { readonly url?: string } = {}) {
  const [relayKey, hostKey, otherKey] = yield* Effect.promise(() =>
    Promise.all([makeSigner(), makeSigner(), makeSigner()]),
  );
  const hostUrl = options.url ?? "https://studio.example.test";
  const requests: string[] = [];
  const confirmed: unknown[] = [];
  const grants = new Map<
    string,
    { accountId: string; teamId: string; version: number; enabled: boolean }
  >();
  let nextId = 1;
  let relaySigner = relayKey;
  let hostSigner = hostKey;
  let challenged: object = {};
  let lose: string | null = null;
  let refusal: { readonly path: string; readonly code: string; readonly status: number } | null =
    null;
  let relay: {
    id: string;
    teamId: string;
    revision: number;
    active: boolean;
    links: Link[];
  } | null = null;
  let host: {
    id: string;
    origins: string[];
    shares: Link[];
    profile: "viewer" | "trusted-operator";
  } | null = null;

  const times = { iat: 1_000, exp: 1_300 };
  const audience = teamHostEnvironmentAudience(studio);
  const enrollment = () =>
    host && {
      teamId: host.shares[0]!.teamId,
      fullAccess: host.shares[0]!.fullAccess,
      environmentId: studio,
      enrollmentId: host.id,
      relayIssuer: RELAY,
      relaySigningPublicKey: relayKey.pem,
      origins: host.origins,
      profile: host.profile,
      permissions: TEAM_HOST_PERMISSIONS[host.profile],
    };
  const approvedLink = (link: Link) => ({
    ...link,
    enrollmentId: host!.id,
    profile: "trusted-operator",
    permissions,
    approvedAt: "2026-12-29T12:00:00.000Z",
  });
  const hostState = () => ({
    enrollment: enrollment(),
    hostKeyThumbprint: hostKey.thumbprint,
    links: host?.shares.slice(1).map(approvedLink) ?? [],
  });
  const claimsOf = (token: string) =>
    JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
  const record = () => ({
    environmentId: studio,
    enrollmentId: relay!.id,
    revision: relay!.revision,
    status: relay!.active ? "active" : "pending",
    challengeExpiresAt: "2026-12-29T12:05:00.000Z",
    enrollment: null,
  });

  const answer = async (key: string, body: any): Promise<Response> => {
    const [method, path] = key.split(" ") as [string, string];
    const [, teamId, rest = ""] =
      /^\/v1\/ws-connect\/teams\/([^/]+)\/hosts\/?(.*)$/u.exec(path) ?? [];
    if (refusal !== null && path.startsWith("/v1/") && path.includes(refusal.path)) {
      return json({ code: refusal.code }, refusal.status);
    }
    if (path === "/v1/ws-connect/admin/hosts") {
      const named = (id: string) => ({ teamId: id, name: "Team", archived: false });
      return json({
        nextCursor: null,
        hosts: relay
          ? [
              {
                ...record(),
                anchorTeam: named(relay.teamId),
                links: [{ ...named(relay.teamId), approvalId: null }],
              },
            ]
          : [],
      });
    }
    if (path.startsWith("/v1/ws-connect/admin/hosts/")) {
      const { id, revision } = relay!;
      relay = null;
      grants.clear();
      return json({ enrollmentId: id, revision: revision + 1, status: "disabled" });
    }
    if (teamId !== undefined) {
      if (method === "GET" && rest === "") {
        const listed = relay?.active ? relay.links.filter((link) => link.teamId === teamId) : [];
        return json({
          teamId,
          hosts: [],
          links: listed.map(({ approvalId }) => ({
            teamId,
            environmentId: studio,
            enrollmentId: relay!.id,
            approvalId,
            profile: "trusted-operator",
            permissions,
          })),
        });
      }
      if (rest === "enrollments") {
        if ((relay?.revision ?? 0) !== body.expectedRevision || relay?.active)
          return json({ code: "team_host_conflict" }, 409);
        const id = `enrollment-${nextId++}`;
        const link = { teamId, teamName: null, approvalId: null, fullAccess: false };
        relay = { id, teamId, revision: body.expectedRevision + 1, active: false, links: [link] };
        return json({
          teamId,
          environmentId: studio,
          enrollmentId: id,
          revision: relay.revision,
          challengeExpiresAt: "2026-12-29T12:05:00.000Z",
          relayIssuer: RELAY,
          relaySigningPublicKey: relayKey.pem,
          challenge: await relaySigner.sign(TEAM_HOST_CHALLENGE_TYP, {
            ...times,
            iss: RELAY,
            aud: audience,
            sub: "owner",
            jti: `challenge-${id}`,
            teamId,
            environmentId: studio,
            enrollmentId: id,
            ...challenged,
          }),
        });
      }
      if (rest.startsWith("enrollments/")) {
        relay = { ...relay!, active: true, revision: 2 };
        return json(record());
      }
      if (method === "DELETE") {
        relay!.links = relay!.links.filter((link) => link.teamId !== teamId);
        return json({ teamId, enrollmentId: relay!.id, detached: true });
      }
      if (rest.endsWith("/link")) {
        const approvalId = `approval-${nextId++}`;
        const teamName = teams.find(({ id }) => id === teamId)!.name;
        const link = {
          teamId,
          teamName,
          environmentId: studio,
          enrollmentId: relay!.id,
          approvalId,
          profile: "trusted-operator",
          permissions,
        };
        return json({
          ...link,
          challengeExpiresAt: "2026-12-29T12:05:00.000Z",
          challenge: await relaySigner.sign(TEAM_HOST_LINK_CHALLENGE_TYP, {
            ...link,
            ...times,
            iss: RELAY,
            aud: audience,
            sub: "owner",
            jti: `challenge-${approvalId}`,
            ...challenged,
          }),
        });
      }
      if (rest.endsWith("/link/complete")) {
        const { approvalId } = claimsOf(body.proof);
        relay!.links.push({ teamId, teamName: null, approvalId, fullAccess: false });
        return json({
          teamId,
          environmentId: studio,
          enrollmentId: relay!.id,
          approvalId,
          profile: "trusted-operator",
          permissions,
        });
      }
      const approvalId = relay!.links.find((link) => link.teamId === teamId)!.approvalId;
      const toGrant = (grant: { accountId: string; version: number; enabled: boolean }) => ({
        ...grant,
        teamId,
        enrollmentId: relay!.id,
        approvalId,
        grantId: `grant-${grant.accountId}`,
        profile: "trusted-operator",
        permissions,
      });
      if (rest.endsWith("/grants")) {
        return json({
          approvalId,
          grants: [...grants.values()].filter((grant) => grant.teamId === teamId).map(toGrant),
        });
      }
      const accountId = rest.split("/").at(-1)!;
      const grant = { accountId, teamId, version: body.expectedVersion + 1, enabled: body.enabled };
      grants.set(`${teamId} ${accountId}`, grant);
      return json(toGrant(grant));
    }
    switch (key) {
      case "GET /api/auth/session":
        return json({
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "t3_session",
          },
          permissions: AuthStandardClientScopes,
          sessionMethod: "bearer-access-token",
        });
      case "GET /api/connect/team-host":
        return json(hostState());
      case "POST /api/connect/team-host/enroll": {
        const claims = claimsOf(body.challenge);
        if (host) return json({ _tag: "EnvironmentHttpConflictError", message: "conflict" }, 409);
        host = {
          id: claims.enrollmentId,
          origins: body.origins,
          profile: body.profile,
          shares: [{ teamId: claims.teamId, teamName: null, approvalId: null, fullAccess: false }],
        };
        const {
          fullAccess: _paused,
          relayIssuer,
          relaySigningPublicKey: _key,
          ...held
        } = enrollment()!;
        return json({
          enrollment: enrollment(),
          proof: await hostSigner.sign(TEAM_HOST_ENROLLMENT_TYP, {
            ...held,
            ...times,
            iss: audience,
            aud: relayIssuer,
            sub: studio,
            jti: claims.enrollmentId,
            accountId: claims.sub,
            challengeId: claims.jti,
            relayKeyThumbprint: relayKey.thumbprint,
            environmentPublicKey: hostSigner.pem,
          }),
        });
      }
      case "POST /api/connect/team-host/unenroll":
        host = null;
        return json({ enrollment: null });
      case "POST /api/connect/team-host/links/approve": {
        const { iss, aud: _aud, sub, jti, ...claims } = claimsOf(body.challenge);
        const { teamId, teamName, approvalId } = claims;
        const link = { teamId, teamName, approvalId, fullAccess: false };
        host!.shares = [...host!.shares.filter((held) => held.teamId !== teamId), link];
        return json({
          link: approvedLink(link),
          visibility: {
            teamId,
            teamName,
            profile: "trusted-operator",
            sharedThreads: true,
            operatorRunsAgentsAsHostUser: true,
            summary: "Shared",
          },
          proof: await hostKey.sign(TEAM_HOST_LINK_APPROVAL_TYP, {
            ...claims,
            iss: audience,
            aud: iss,
            sub: studio,
            jti: approvalId,
            accountId: sub,
            challengeId: jti,
            relayKeyThumbprint: relayKey.thumbprint,
          }),
        });
      }
      case "POST /api/connect/team-host/links/detach":
        host!.shares = host!.shares.filter((held) => held.teamId !== body.teamId);
        return json({ enrollmentId: host!.id, teamId: body.teamId, detached: true });
      case "POST /api/connect/team-host/confirm":
        confirmed.push(body);
        for (const share of host!.shares) if (share.teamId === body.teamId) share.fullAccess = true;
        return json(hostState());
    }
    throw new Error(`Unexpected request ${key}`);
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const key = `${init?.method ?? "GET"} ${pathname}`;
    requests.push(key);
    const bytes = init?.body;
    const body =
      bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : String(bytes ?? "");
    const response = await answer(key, body === "" ? {} : JSON.parse(body));
    if (lose !== null && key.endsWith(lose)) {
      lose = null;
      throw new TypeError("Failed to fetch");
    }
    return response;
  };

  const target = new BearerConnectionTarget({
    environmentId: studio,
    label: "studio",
    connectionId: "bearer:studio",
  });
  const supervisor = EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some({} as RpcSession)),
    prepared: yield* SubscriptionRef.make(
      Option.some<PreparedConnection>({
        environmentId: studio,
        label: "studio",
        httpBaseUrl: hostUrl,
        socketUrl: hostUrl.replace("http", "ws"),
        httpAuthorization: { _tag: "Bearer", token: "saved-token" },
        target,
        descriptor: {
          environmentId: studio,
          label: "studio",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: true, teamHostFullAccess: 1 },
        },
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const connected = Layer.succeed(EnvironmentSupervisor, supervisor);
  const session = {
    kind: "ws-connect",
    accountId: "owner",
    registryOrigin: RELAY,
    readAccessToken: () => Effect.succeed("relay-token"),
    onUnauthorized: () => {},
    relayData: {
      capabilities: async () => ({ teamHostLinksV1: true }),
      listMyTeams: async () => ({ teams }),
      invalidateDiscovery: () => {},
      refreshTeamAccess: async () => null,
    },
  } satisfies ManagedRelaySession;
  const directory = yield* SubscriptionRef.make<TeamHostDirectory>({
    accountId: session.accountId,
    relayOrigin: RELAY,
    confirmed: true,
    targets: [],
  });
  let listings = 0;
  const teamHosts = Layer.succeed(TeamHostConnections, {
    account: Stream.succeed({
      status: "signed-in" as const,
      relayOrigin: RELAY,
      accountId: session.accountId,
      generation: session,
    }),
    directory: SubscriptionRef.changes(directory),
    list: Effect.gen(function* () {
      listings += 1;
      const targets: TeamHostTarget[] = [];
      if (relay?.active) {
        for (const { teamId, approvalId } of relay.links) {
          const grant = grants.get(`${teamId} ${session.accountId}`);
          if (!grant?.enabled) continue;
          targets.push({
            teamId,
            teamName: teams.find(({ id }) => id === teamId)!.name,
            multiTeam: true,
            environmentId: studio,
            enrollmentId: relay.id,
            approvalId,
            origins: [hostUrl],
            grantId: `grant-${grant.accountId}`,
            grantVersion: grant.version,
            profile: "trusted-operator",
            permissions,
          });
        }
      }
      yield* SubscriptionRef.update(directory, (current) => ({ ...current, targets }));
      return targets;
    }),
    open: () => Effect.die("unused"),
  });
  const runtime = Atom.runtime(
    Layer.mergeAll(
      layerRemoteHttpClient(fetch),
      teamHosts,
      // Hermes and a page on plain HTTP have no SubtleCrypto.
      WebCrypto.layer({} as Crypto),
      Layer.mock(EnvironmentRegistry)({
        entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
          new Map(),
        ),
        networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
        run: (_id, effect) => Effect.provide(effect, connected),
        followStream: (_id, stream) => Stream.provide(stream, connected),
      }),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (current) =>
    Effect.sync(() => current.dispose()),
  );
  registry.set(wsConnectOriginAtom, RELAY);
  registry.set(wsConnectAccountAtom, {
    ...registry.get(wsConnectAccountAtom),
    account: { userId: "owner", username: "owner", role: "admin" },
  });
  registry.set(managedRelaySessionAtom, session);
  const catalogAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        studio,
        {
          target,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "bearer:studio",
              environmentId: studio,
              label: "studio",
              httpBaseUrl: hostUrl,
              wsBaseUrl: hostUrl.replace("http", "ws"),
            }),
          ),
          enabled: true,
        },
      ],
    ]),
  });
  const sharing = createTeamHostSharing(runtime, {
    catalogAtom,
    configAtom: () => Atom.make(null),
  });
  yield* AtomRegistry.mount(registry, sharing.environment(studio));
  const when = (matches: (view: EnvironmentSharing) => boolean) =>
    AtomRegistry.toStream(registry, sharing.environment(studio)).pipe(
      Stream.filter((view): view is EnvironmentSharing => view !== null && matches(view)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const share = (
    teamId: string,
    chosen: ReadonlyArray<string>,
    addresses = "https://studio.example.test",
  ) =>
    Effect.promise(() =>
      sharing.save(registry, {
        environmentId: studio,
        share: null,
        teamId,
        addresses,
        chosen: new Set(chosen),
      }),
    );
  return {
    sharing,
    registry,
    requests,
    confirmed,
    scopes: createTeamScopesAtom(runtime, catalogAtom),
    listings: () => listings,
    share,
    when,
    view: () => registry.get(sharing.environment(studio)),
    /** Loses the reply to the next matching request after it took effect. */
    loseReply: (suffix: string) => {
      lose = suffix;
    },
    /** The relay refuses requests whose path contains `path`, until called with null. */
    refuse: (next: typeof refusal) => {
      refusal = next;
    },
    forgeRelay: () => {
      relaySigner = otherKey;
    },
    /** Another machine answers, with a valid proof of its own key. */
    forgeHost: () => {
      hostSigner = otherKey;
    },
    /** The relay signs challenges with these claims in place of the right ones. */
    challengeFor: (claims: object) => {
      challenged = claims;
    },
    /** What an update of the environment does to its shares. */
    pauseAll: () => {
      for (const held of host!.shares) held.fullAccess = false;
    },
    access: () =>
      [...grants.values()]
        .filter(({ enabled }) => enabled)
        .map(({ teamId, accountId }) => [teams.find(({ id }) => id === teamId)!.name, accountId]),
  };
});

const states = ({ shares }: EnvironmentSharing) =>
  shares.map(({ teamName, state }) => [teamName, state]);

describe("sharing an environment with a team", () => {
  it.effect.each([
    { lost: "/enroll", step: "approve", team: DESIGN },
    { lost: "/link/complete", step: "complete", team: PLATFORM },
    { lost: "/links/approve", step: "approve", team: PLATFORM },
    { lost: "/confirm", step: "confirm", team: DESIGN },
  ])("resumes after the reply to $lost was lost", ({ lost, step, team }) =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* fixture.when(({ status }) => status === "ready");
      if (team === PLATFORM) expect(yield* fixture.share(DESIGN, [LIN])).toBeNull();
      fixture.loseReply(lost);
      expect(yield* fixture.share(team, [ADA])).toMatchObject({ step });
      expect(yield* fixture.share(team, [ADA])).toBeNull();
      const expected = team === PLATFORM ? ["Design", "Platform"] : ["Design"];
      expect(states(fixture.view()!)).toEqual(expected.map((name) => [name, "active"]));
      expect(fixture.access()).toEqual(
        team === PLATFORM
          ? [
              ["Design", LIN],
              ["Platform", ADA],
            ]
          : [["Design", ADA]],
      );
    }),
  );

  it.effect("stops before the environment approves when the relay's key does not match", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* fixture.when(({ status }) => status === "ready");
      expect(yield* fixture.share(DESIGN, [])).toBeNull();
      fixture.forgeRelay();
      expect(yield* fixture.share(PLATFORM, [ADA])).toMatchObject({
        step: "start",
        error: { reason: "review-mismatch" },
      });

      const unshared = yield* setup();
      unshared.forgeRelay();
      expect(yield* unshared.share(DESIGN, [ADA])).toMatchObject({
        step: "start",
        error: { reason: "review-mismatch" },
      });
      expect(fixture.requests).not.toContain("POST /api/connect/team-host/links/approve");
      expect(unshared.requests).not.toContain("POST /api/connect/team-host/enroll");
    }),
  );

  it.effect("confirms nothing after another machine answered for the environment", () =>
    Effect.gen(function* () {
      const { when, share, forgeHost, confirmed, requests } = yield* setup();
      yield* when(({ status }) => status === "ready");
      forgeHost();
      expect(yield* share(DESIGN, [ADA])).toMatchObject({
        step: "approve",
        error: { reason: "review-mismatch" },
      });
      expect(requests.filter((request) => request.endsWith("/complete"))).toEqual([]);
      expect(confirmed).toEqual([]);
    }),
  );

  it.effect.each([
    { of: "team", claims: { teamId: LIN } },
    { of: "environment", claims: { environmentId: "laptop" } },
  ])("asks the environment nothing when the relay signed for another $of", ({ claims }) =>
    Effect.gen(function* () {
      const refused = { step: "start", error: { reason: "review-mismatch" } };
      const { when, share, challengeFor, confirmed, requests } = yield* setup();
      yield* when(({ status }) => status === "ready");
      challengeFor(claims);
      expect(yield* share(DESIGN, [ADA])).toMatchObject(refused);
      expect(requests).not.toContain("POST /api/connect/team-host/enroll");
      challengeFor({});
      expect(yield* share(DESIGN, [ADA])).toBeNull();
      confirmed.length = 0;
      challengeFor(claims);
      expect(yield* share(PLATFORM, [ADA])).toMatchObject(refused);
      expect(requests).not.toContain("POST /api/connect/team-host/links/approve");
      expect(confirmed).toEqual([]);
    }),
  );

  it.effect("uses the addresses that the owner corrected before trying again", () =>
    Effect.gen(function* () {
      const { when, share, loseReply, confirmed, view } = yield* setup();
      yield* when(({ status }) => status === "ready");
      loseReply("/grants");
      expect(yield* share(DESIGN, [ADA])).toMatchObject({ step: "members" });
      const corrected = "https://studio.example.net";
      expect(yield* share(DESIGN, [ADA], corrected)).toBeNull();
      expect(view()!.origins[0]).toBe(corrected);
      expect(confirmed).toHaveLength(1);

      expect(yield* share(PLATFORM, [LIN])).toBeNull();
      expect(yield* share(DESIGN, [ADA])).toMatchObject({
        error: { reason: "enrollment-changed" },
      });
      expect(view()!.origins[0]).toBe(corrected);
      expect(states(view()!)).toEqual([
        ["Design", "active"],
        ["Platform", "active"],
      ]);
    }),
  );

  it.effect("runs one change of an environment at a time", () =>
    Effect.gen(function* () {
      const { when, share, sharing, registry, view, requests } = yield* setup();
      yield* when(({ status }) => status === "ready");
      const twice = <A>(change: Effect.Effect<A>) =>
        Effect.all([change, change], { concurrency: 2 });
      expect(yield* twice(share(DESIGN, [ADA]))).toEqual([null, null]);
      expect(requests.filter((request) => request.endsWith("/enrollments"))).toHaveLength(1);
      const [design] = view()!.shares;
      expect(design?.state).toBe("active");
      const stop = Effect.promise(() => sharing.stop(registry, design!));
      expect(yield* twice(stop)).toEqual([null, null]);
      expect(view()!.shares).toEqual([]);
    }),
  );

  it.effect("keeps a paused share paused until its owner confirms that one", () =>
    Effect.gen(function* () {
      const { sharing, registry, confirmed, share, pauseAll, when, view } = yield* setup();
      yield* when(({ status }) => status === "ready");
      yield* share(DESIGN, [ADA]);
      yield* share(PLATFORM, [LIN]);
      const save = (held: EnvironmentShare, chosen: ReadonlySet<string>) =>
        Effect.promise(() =>
          sharing.save(registry, { ...held, share: held, addresses: "", chosen }),
        );
      const [design] = view()!.shares;
      confirmed.length = 0;
      pauseAll();
      yield* save(design!, new Set([ADA, LIN]));
      expect(confirmed).toEqual([]);

      const { shares } = view()!;
      yield* save(shares[1]!, new Set([LIN]));
      expect(confirmed).toEqual([
        {
          enrollmentId: shares[1]!.enrollmentId,
          teamId: PLATFORM,
          approvalId: shares[1]!.approvalId,
        },
      ]);
      expect(states(view()!)).toEqual([
        ["Design", "paused"],
        ["Platform", "active"],
      ]);
      expect(registry.get(sharing.pausedAtom)).toEqual([design!.environmentId]);
      yield* save(view()!.shares[0]!, new Set([ADA]));
      expect(registry.get(sharing.pausedAtom)).toEqual([]);
    }),
  );

  it.effect.each([
    {
      name: "the first team, by nobody but an installation administrator",
      stopped: 0,
      refusal: { path: "/admin/hosts", code: "team_host_admin_required", status: 403 },
      text: "Ask an installation administrator to disable it in Connect, under Shared environments.",
      again: false,
    },
    {
      name: "a further team, by somebody who no longer administers it",
      stopped: 1,
      refusal: { path: "/link", code: "team_host_admin_required", status: 403 },
      text: "Ask an administrator of the team to make you one, then try again.",
      again: true,
    },
    {
      name: "a further team, by somebody who left it",
      stopped: 1,
      refusal: { path: `/teams/${PLATFORM}/`, code: "team_host_not_found", status: 404 },
      text: "Ask an administrator of the team to make you one, then try again.",
      again: true,
    },
    {
      name: "the first team while Connect is down",
      stopped: 0,
      refusal: { path: "/admin/hosts", code: "team_host_internal", status: 500 },
      text: "The Connect relay could not be reached. Try again.",
      again: true,
    },
  ])("says what is left after stopping $name", ({ stopped, refusal, text, again }) =>
    Effect.gen(function* () {
      const { sharing, registry, share, refuse, when, view } = yield* setup();
      yield* when(({ status }) => status === "ready");
      yield* share(DESIGN, [ADA]);
      yield* share(PLATFORM, [LIN]);
      const held = view()!.shares[stopped]!;
      const stop = Effect.promise(() => sharing.stop(registry, held));
      refuse(refusal);
      const failure = yield* stop;
      expect(states(view()!).map(([name]) => name)).toEqual(stopped === 0 ? [] : ["Design"]);
      expect(sharingFailureText(failure!, mFallback)).toBe(
        `Sharing stopped on this machine. Connect still needs to remove the listing. ${text}`,
      );
      expect(canFinishStopping(failure!)).toBe(again);
      refuse(null);
      expect(yield* stop).toBeNull();
    }),
  );

  it.effect("refreshes confirmed team scopes after sharing changes, including lost replies", () =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      const { registry, scopes, share, sharing, when, loseReply, view, listings } = fixture;
      yield* AtomRegistry.mount(registry, scopes);
      yield* AtomRegistry.toStream(registry, scopes).pipe(
        Stream.filter(({ status }) => status === "confirmed"),
        Stream.runHead,
      );
      yield* when(({ status }) => status === "ready");
      const expectTeams = (expected: string[], count: number) => {
        expect(registry.get(scopes).teams.map(({ id }) => id)).toEqual(expected);
        expect(listings()).toBe(count);
      };
      expectTeams([], 0);

      expect(yield* share(DESIGN, ["owner"])).toBeNull();
      expectTeams([DESIGN], 1);
      expect(resolveTeamScope(registry.get(scopes), DESIGN).includes(studio)).toBe(true);

      loseReply("/confirm");
      expect(yield* share(PLATFORM, ["owner"])).toMatchObject({ step: "confirm" });
      expectTeams([DESIGN, PLATFORM], 2);

      const design = view()!.shares.find(({ teamId }) => teamId === DESIGN)!;
      expect(
        yield* Effect.promise(() =>
          sharing.save(registry, {
            environmentId: studio,
            teamId: DESIGN,
            share: design,
            addresses: "",
            chosen: new Set(),
          }),
        ),
      ).toBeNull();
      expectTeams([PLATFORM], 3);
      expect(keptTeamId(registry.get(scopes), DESIGN)).toBeNull();

      const platform = view()!.shares.find(({ teamId }) => teamId === PLATFORM)!;
      loseReply("/link");
      expect(yield* Effect.promise(() => sharing.stop(registry, platform))).toMatchObject({
        step: "unlist",
      });
      expectTeams([], 4);
      expect(resolveTeamScope(registry.get(scopes), PLATFORM).team).toBeNull();

      expect(yield* share(DESIGN, ["owner"])).toBeNull();
      expectTeams([DESIGN], 5);
      const restored = view()!.shares.find(({ teamId }) => teamId === DESIGN)!;
      expect(yield* Effect.promise(() => sharing.stop(registry, restored))).toBeNull();
      expectTeams([], 6);
      expect(keptTeamId(registry.get(scopes), DESIGN)).toBeNull();
    }),
  );

  it("does not blame the relay for an error of the app itself", () => {
    expect(sharingMembersErrorText(Cause.die(new Error("bug")), mFallback)).toBe(
      "Could not complete the request. Try again.",
    );
  });

  it.effect("names what a choice does to the other teams", () =>
    Effect.gen(function* () {
      const { registry, share, when, view } = yield* setup();
      yield* when(({ status }) => status === "ready");
      yield* share(DESIGN, [ADA]);
      yield* share(PLATFORM, [LIN]);
      const both = view()!;
      const [design, platform] = both.shares as [EnvironmentShare, EnvironmentShare];
      expect(sharingBlockerText(both, null, mFallback)).toContain(
        "Already shared with every team you administer.",
      );
      expect(sharingBlockerText({ ...both, teamAdmin: false }, null, mFallback)).toContain(
        "Only a team administrator",
      );
      expect(stopSharingText(platform, both, mFallback)).toContain("Other teams keep access.");
      expect(stopSharingText(design, both, mFallback)).toContain(
        "this also ends sharing with Platform",
      );

      const ends = (sharing: EnvironmentSharing, held: EnvironmentShare | null, teamId: string) =>
        sharingNotice(sharing, held, teamId, mFallback).filter((line) =>
          line.includes("also ends"),
        );
      expect(ends(both, platform, PLATFORM)).toEqual([]);
      const shares = both.shares.map((held) => ({ ...held, state: "ended" as const }));
      const old = { ...both, shares, first: true };
      expect(ends(old, shares[0]!, DESIGN)).toEqual([
        "This also ends the old sharing with Platform. To keep it, share with them again afterwards.",
      ]);
      expect(ends(old, null, "a new team")[0]).toContain("Design, Platform");

      const [first, second] = teams;
      registry.set(wsConnectMyTeamsAtom, {
        value: { teams: [first!, { ...second!, role: "member" }] },
        issue: null,
      });
      const mixed = yield* when(({ shares }) => shares.some(({ administered }) => !administered));
      expect(mixed.shares.map(({ administered }) => administered)).toEqual([true, false]);
    }),
  );

  it.effect("asks nothing of an environment that is connected without encryption", () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ url: "http://192.168.1.20:3773" });
      yield* fixture.when(({ status }) => status === "insecure");
      expect(yield* fixture.share(DESIGN, [ADA])).toMatchObject({ step: "check" });
      expect(fixture.requests.filter((request) => request.includes("team-host"))).toEqual([]);
    }),
  );
});

describe("the status of an environment that waits for somebody", () => {
  const share = new TeamHostConnectionTarget({
    environmentId: studio,
    label: "studio",
    origin: "https://studio.example.test",
    relayOrigin: RELAY,
    accountId: ADA,
    teamId: DESIGN,
    teamName: "Design",
    enrollmentId: "enrollment",
    approvalId: null,
    grantId: "grant",
    profile: "full-access",
  });
  const deviceApproval = "Approve this device on studio. It shows code K7QM-2XFD.";
  const unconfirmed = mapTeamHostError(
    new EnvironmentOperationForbiddenError({
      code: "operation_forbidden",
      reason: "team_host_confirmation_required",
      traceId: "trace",
    }),
  );
  const unapproved = new ConnectionTransientError({
    reason: "approval-pending",
    detail: deviceApproval,
    failureCause: "approval_pending",
  });
  const refused = mapTeamHostError(
    new EnvironmentOperationForbiddenError({
      code: "operation_forbidden",
      reason: "team_host_route_not_allowed",
      traceId: "trace",
    }),
  );
  const ownerText = "Waiting for the owner to confirm sharing.";

  it.each<[string, SupervisorConnectionState["phase"], ConnectionAttemptError, string, boolean?]>([
    ["a share its owner has not confirmed", "blocked", unconfirmed, ownerText],
    ["the same share during a retry", "connecting", unconfirmed, ownerText],
    ["a device the host has not approved", "backoff", unapproved, deviceApproval],
    ["the same device during a retry", "connecting", unapproved, deviceApproval],
    [
      "a refused member",
      "blocked",
      refused,
      "Connection failed. Reason: The endpoint denied team access.",
      true,
    ],
    [
      "a share while the relay does not answer",
      "backoff",
      waitingForConnect(),
      "Waiting for Connect. It reconnects by itself.",
    ],
  ])("%s", (_case, phase, lastFailure, text, ended = false) => {
    const state = { ...AVAILABLE_CONNECTION_STATE, phase, attempt: 1, lastFailure };
    expect(
      sharingWaitsForOwner(share, state)
        ? sharingWaitText(mFallback)
        : connectionStatusText(presentConnectionState(state)),
    ).toBe(text);
    expect(sharingEnded(share, state)).toBe(ended);
  });
});
