import { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_CHALLENGE_TYP,
  TEAM_HOST_LINK_CHALLENGE_TYP,
  TEAM_HOST_PERMISSIONS,
  teamHostEnvironmentAudience,
  teamHostLinkVisibilityNotice,
  type TeamHostEnrollment,
} from "@t3tools/contracts/teamHostAccess";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { executeAtomQuery, squashAtomCommandFailure } from "../state/runtime.ts";
import { managedRelaySessionAtom } from "./managedRelayState.ts";
import {
  canShowTeamHostManagement,
  classifyLinkTargetSupport,
  createTeamHostAdminController,
  createTeamHostRelayAdmin,
  createTeamHostTrustedAdmin,
  probeTeamHostManagementAccess,
  TeamHostAdminError,
  type TeamHostRelayAdmin,
  type TeamHostTrustedAdmin,
} from "./teamHostAdmin.ts";
import {
  createWsConnectSessionController,
  teamHostDetachOutcomeAtom,
  wsConnectAccountAtom,
  wsConnectInstallationAdminAtom,
} from "./wsConnectSession.ts";

async function makeEd25519TestSigner() {
  const keyPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
  const b64 = Buffer.from(spki).toString("base64");
  const lines = b64.match(/.{1,64}/gu) ?? [b64];
  const publicPem = `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----\n`;
  const signJwt = async (claims: Record<string, unknown>) => {
    const header = Buffer.from(
      JSON.stringify({ alg: "EdDSA", typ: TEAM_HOST_LINK_CHALLENGE_TYP }),
    ).toString("base64url");
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signatureBytes = new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        keyPair.privateKey,
        new TextEncoder().encode(`${header}.${payload}`),
      ),
    );
    const signature = Buffer.from(signatureBytes).toString("base64url");
    return `${header}.${payload}.${signature}`;
  };
  return { publicPem, signJwt };
}

const user = { userId: "alice", role: "admin", username: "alice", enabled: true } as const;
const environmentId = EnvironmentId.make("shared-host");
const teamId = "team-1";
const enrollmentId = "enrollment-1";
const origins = ["https://lab.internal", "https://lab.netbird.cloud"];
const challengeExpiresAt = "2026-11-20T14:00:00.000Z";
const hostKeyThumbprint = "host-fingerprint";
const enrollment = {
  teamId,
  environmentId,
  enrollmentId,
  origins,
  relayIssuer: "https://connect.example.test",
  relaySigningPublicKey: "relay-key",
  profile: "viewer",
  permissions: ["orchestration:read"],
} as const;
const active = {
  environmentId,
  enrollmentId,
  revision: 2,
  status: "active",
  challengeExpiresAt,
  enrollment: { ...enrollment, hostKeyThumbprint: "host-fingerprint" },
} as const;

function setup(challengeAccountId: string = user.userId) {
  const registry = AtomRegistry.make();
  const session = {
    kind: "ws-connect",
    accountId: user.userId,
    readAccessToken: () => Effect.succeed("relay-session"),
    onUnauthorized: vi.fn(),
    onInstallationAdminRefused: async () => {
      registry.set(wsConnectAccountAtom, {
        ...registry.get(wsConnectAccountAtom),
        installationAdminRefused: true,
      });
    },
  } as const;
  registry.set(managedRelaySessionAtom, session);
  registry.set(wsConnectAccountAtom, {
    ...registry.get(wsConnectAccountAtom),
    account: user,
    users: [user],
  });
  let hostEnrollment: typeof enrollment | null = null;
  let relayEnrollments: Awaited<ReturnType<TeamHostRelayAdmin["list"]>>["enrollments"] = [];
  const relay = {
    origin: enrollment.relayIssuer,
    list: vi.fn<TeamHostRelayAdmin["list"]>(async () => ({
      teamId,
      enrollments: relayEnrollments,
    })),
    begin: vi.fn<TeamHostRelayAdmin["begin"]>(async () => {
      relayEnrollments = [
        {
          environmentId,
          enrollmentId,
          revision: 1,
          status: "pending",
          challengeExpiresAt,
          enrollment: null,
        },
      ];
      const header = Buffer.from(
        JSON.stringify({ alg: "EdDSA", typ: TEAM_HOST_CHALLENGE_TYP }),
      ).toString("base64url");
      const claims = Buffer.from(
        JSON.stringify({
          iss: enrollment.relayIssuer,
          aud: teamHostEnvironmentAudience(environmentId),
          jti: "challenge-1",
          iat: 1000,
          exp: 1300,
          sub: challengeAccountId,
          teamId,
          enrollmentId,
          environmentId,
        }),
      ).toString("base64url");
      return {
        teamId,
        environmentId,
        enrollmentId,
        revision: 1,
        relayIssuer: enrollment.relayIssuer,
        relayKeyThumbprint: "relay-fingerprint",
        challengeExpiresAt,
        challenge: Redacted.make(`${header}.${claims}.AA`),
        relaySigningPublicKey: enrollment.relaySigningPublicKey,
      };
    }),
    complete: vi.fn<TeamHostRelayAdmin["complete"]>(async () => {
      relayEnrollments = [active];
      return active;
    }),
    disable: vi.fn<TeamHostRelayAdmin["disable"]>(async () => ({
      ...active,
      status: "disabled",
      revision: 3,
    })),
    listGrants: vi.fn<TeamHostRelayAdmin["listGrants"]>(async () => []),
    setGrant: vi.fn<TeamHostRelayAdmin["setGrant"]>(async (_headers, id, accountId, input) => ({
      enrollmentId: id,
      accountId,
      grantId: "grant-1",
      profile: "viewer",
      permissions: ["orchestration:read"],
      enabled: input.enabled,
      version: 1,
    })),
    isUnauthorized: () => false,
  } satisfies TeamHostRelayAdmin;
  const host = {
    isCurrent: vi.fn(() => true),
    canApproveViewer: true,
    canApproveOperator: true,
    status: vi.fn<TeamHostTrustedAdmin["status"]>(async () => ({
      enrollment: hostEnrollment,
      hostKeyThumbprint,
    })),
    accept: vi.fn<TeamHostTrustedAdmin["accept"]>(async () => {
      hostEnrollment = enrollment;
      return {
        enrollment,
        proof: Redacted.make("host-proof"),
        hostKeyThumbprint: "host-fingerprint",
      };
    }),
    unlink: vi.fn<TeamHostTrustedAdmin["unlink"]>(async () => {
      hostEnrollment = null;
    }),
  } satisfies TeamHostTrustedAdmin;
  const controller = createTeamHostAdminController({ relay, registry, session, host: () => host });
  async function startReview() {
    await controller.refresh();
    await controller.select(environmentId);
    await controller.begin(origins.join("\n"), "viewer");
  }
  return { controller, registry, session, relay, host, startReview };
}

const verifiedAccount = {
  userId: "de77443d-b1c9-49a7-80cd-60a18e01c351",
  username: "alice",
  role: "admin",
} as const;
const verifiedExpiry = "2030-01-01T00:10:00.000Z";
const verifiedToken = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

async function signInFixture(registry: AtomRegistry.AtomRegistry) {
  registry.set(managedRelaySessionAtom, null);
  registry.set(wsConnectAccountAtom, { ...registry.get(wsConnectAccountAtom), account: null });
  const fetch = vi.fn<typeof globalThis.fetch>();
  const accountController = createWsConnectSessionController({
    origin: enrollment.relayIssuer,
    registry,
    fetch,
  });
  fetch.mockResolvedValueOnce(
    Response.json({
      account: verifiedAccount,
      expiresAt: verifiedExpiry,
      accessToken: verifiedToken,
    }),
  );
  await accountController.signIn({ username: verifiedAccount.username, password: "fixture" });
  const session = registry.get(managedRelaySessionAtom);
  if (session?.kind !== "ws-connect") throw new Error("Fixture sign-in failed");
  return { fetch, accountController, session };
}

const alphaTeam = {
  id: teamId,
  name: "Alpha",
  archivedAt: null,
  legacyDefault: true,
  role: "admin",
} as const;
const alphaAnchor = { teamId, name: alphaTeam.name, archived: false };

function setupInstallation(overrides: Partial<TeamHostRelayAdmin> = {}) {
  const base = setup();
  const relay: TeamHostRelayAdmin = {
    ...base.relay,
    capabilities: async () => ({ teamHostLinksV1: true }),
    listMyTeams: async () => [alphaTeam],
    listTeamDirectory: async () => ({ teamId, hosts: [], links: [] }),
    listScopedEnrollments: async () => ({ teamId, enrollments: [] }),
    listInstallationHosts: async () => ({ hosts: [], nextCursor: null }),
    beginScoped: (headers, _teamId, environmentId, revision) =>
      base.relay.begin(headers, environmentId, revision).then((challenge) => ({
        ...challenge,
        revision: revision + 1,
      })),
    disableGlobal: async (_headers, enrollmentId, revision) => ({
      enrollmentId,
      status: "disabled",
      revision: revision + 1,
    }),
    ...overrides,
  };
  const controller = createTeamHostAdminController({
    registry: base.registry,
    session: base.session,
    relay,
    host: () => base.host,
  });
  return { ...base, controller };
}

describe("team host administration", () => {
  it.effect("checks the resolved origin before sending the authenticated host status request", () =>
    Effect.gen(function* () {
      const origin = "http://localhost:8080";
      const target = new PrimaryConnectionTarget({
        environmentId,
        label: "Fixture host",
        httpBaseUrl: origin,
        wsBaseUrl: "ws://localhost:8080",
      });
      const session = {} as RpcSession;
      const prepared = {
        environmentId,
        label: target.label,
        httpBaseUrl: origin,
        socketUrl: target.wsBaseUrl,
        httpAuthorization: null,
        target,
      };
      const state = { enrollment: null, hostKeyThumbprint: "a".repeat(43) };
      const descriptor = {
        environmentId,
        label: target.label,
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.1",
        capabilities: { repositoryIdentity: false, teamHostAccess: 1 },
      };
      const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
        switch (String(url)) {
          case `${origin}/.well-known/t3/environment`:
            return Response.json(descriptor);
          case `${origin}/api/connect/team-host`:
            return Response.json(state);
          default:
            throw new Error("Unexpected fixture destination");
        }
      });
      const supervisor = EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some(prepared),
        ),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const scopedRegistry = {
        run: <A, E, R>(_id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry["Service"];
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry, scopedRegistry),
          FetchHttpClient.layer,
          Digest.layerWebCrypto,
        ),
      );
      const access = Atom.make({
        session,
        origin,
        generation: 0,
        canApproveViewer: true,
        canApproveOperator: true,
        supportsLinkApproval: false,
      });
      const registry = AtomRegistry.make();
      try {
        const host = createTeamHostTrustedAdmin({
          runtime,
          registry,
          access: () => access,
          environmentId,
          fetch,
        })!;
        yield* Effect.promise(() => expect(host.status(() => {})).resolves.toEqual(state));
        expect(fetch.mock.calls[1]?.[1]).toMatchObject({
          credentials: "include",
          redirect: "error",
        });

        fetch.mockClear();
        yield* SubscriptionRef.set(
          supervisor.prepared,
          Option.some({
            ...prepared,
            httpBaseUrl: "https://another-host.example.test",
          }),
        );
        yield* Effect.promise(() =>
          expect(host.status(() => {})).rejects.toMatchObject({ reason: "scopeChanged" }),
        );
        expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
          `${origin}/.well-known/t3/environment`,
        ]);
      } finally {
        registry.dispose();
      }
    }),
  );

  it("sends the live account bearer only on the typed relay request", async () => {
    const fetchRelay = vi.fn<typeof fetch>(async () => Response.json({ teamId, enrollments: [] }));
    const registry = AtomRegistry.make();
    const runtime = Atom.runtime(Layer.merge(FetchHttpClient.layer, Digest.layerWebCrypto));
    const relay = createTeamHostRelayAdmin(enrollment.relayIssuer, fetchRelay, async (effect) => {
      const result = await executeAtomQuery(registry, runtime.atom(effect), {
        reportFailure: false,
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value;
    });
    try {
      await expect(relay.list({ authorization: "Bearer relay-session" })).resolves.toEqual({
        teamId,
        enrollments: [],
      });
    } finally {
      registry.dispose();
    }
    const [url, init] = fetchRelay.mock.calls[0]!;
    expect(String(url)).toBe(`${enrollment.relayIssuer}/v1/ws-connect/team-hosts/enrollments`);
    expect(init).toMatchObject({
      method: "GET",
      credentials: "omit",
      redirect: "error",
      headers: { authorization: "Bearer relay-session" },
    });
  });

  it("keeps the host acceptance after a lost relay response and retries the identical review", async () => {
    const { controller, relay, host, startReview } = setup();
    await startReview();
    const complete = relay.complete.getMockImplementation()!;
    relay.complete.mockImplementationOnce(async (...args) => {
      await complete(...args);
      throw new Error("Connection closed");
    });
    await controller.accept();
    expect(controller.getSnapshot()).toMatchObject({
      host: { enrollment },
      review: { hostKeyThumbprint: "host-fingerprint", origins, profile: "viewer" },
      enrollments: [{ status: "pending" }],
    });

    await controller.complete(hostKeyThumbprint);
    expect(controller.getSnapshot()).toMatchObject({
      host: { enrollment },
      relayError: "unavailable",
      enrollments: [{ status: "active" }],
      review: { hostKeyThumbprint: "host-fingerprint" },
    });
    await controller.complete(hostKeyThumbprint);
    expect(relay.complete.mock.calls).toEqual([
      [
        { authorization: "Bearer relay-session" },
        enrollmentId,
        {
          expectedRevision: 1,
          proof: Redacted.make("host-proof"),
          reviewedOrigins: origins,
          reviewedHostKeyThumbprint: "host-fingerprint",
          reviewedProfile: "viewer",
        },
      ],
      relay.complete.mock.calls[0],
    ]);
    expect(host.accept).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().review).toBeNull();

    await controller.disable(enrollmentId, 2);
    expect(controller.getSnapshot()).toMatchObject({
      host: { enrollment },
      enrollments: [{ status: "disabled" }],
    });
    await controller.unlink(enrollmentId);
    expect(controller.getSnapshot()).toMatchObject({
      host: { enrollment: null },
      enrollments: [{ status: "disabled" }],
    });
  });

  it("preserves acceptance across a host reconnect and rechecks the current host before completion", async () => {
    const { controller, relay, host, startReview } = setup();
    await startReview();
    await controller.accept();
    host.isCurrent.mockReturnValue(false);
    await controller.complete(hostKeyThumbprint);

    expect(relay.complete).not.toHaveBeenCalled();
    expect(controller.getSnapshot()).toMatchObject({
      review: { hostAccepted: true, hostKeyThumbprint },
      relayError: "scopeChanged",
    });
    host.isCurrent.mockReturnValueOnce(false).mockReturnValue(true);
    await controller.complete(hostKeyThumbprint);
    expect(relay.complete).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().review).toBeNull();
  });

  it("refuses an acceptance whose key differs from the host key in the review", async () => {
    const { controller, host, relay, startReview } = setup();
    await startReview();
    expect(controller.getSnapshot().review).toMatchObject({
      hostAccepted: false,
      hostKeyThumbprint,
    });
    host.accept.mockResolvedValueOnce({
      enrollment,
      proof: Redacted.make("different-host-proof"),
      hostKeyThumbprint: "different-host-key",
    });
    await controller.accept();
    expect(controller.getSnapshot()).toMatchObject({ review: null, hostError: "reviewMismatch" });
    expect(relay.complete).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation of the reviewed host fingerprint", async () => {
    const { controller, relay, startReview } = setup();
    await startReview();
    await controller.accept();
    await controller.complete("");
    expect(relay.complete).not.toHaveBeenCalled();
    expect(controller.getSnapshot()).toMatchObject({ review: null, relayError: "reviewMismatch" });
  });

  it.each([
    { enrollment: null, hostKeyThumbprint },
    { enrollment, hostKeyThumbprint: "changed-host-key" },
  ])("checks both the enrollment and host key again at completion", async (staleHost) => {
    const { controller, relay, host, startReview } = setup();
    await startReview();
    await controller.accept();
    host.status.mockResolvedValueOnce(staleHost);
    await controller.complete(hostKeyThumbprint);

    expect(relay.complete).not.toHaveBeenCalled();
    expect(controller.getSnapshot()).toMatchObject({
      host: staleHost,
      enrollments: [{ status: "pending" }],
      review: null,
      relayError: "staleVersion",
    });
  });

  it("rejects noncanonical origins before starting enrollment", async () => {
    const { controller, relay } = setup();
    await controller.refresh();
    await controller.select(environmentId);
    await controller.begin("https://lab.internal/", "viewer");

    expect(relay.begin).not.toHaveBeenCalled();
    expect(controller.getSnapshot().relayError).toBe("invalidOrigins");
  });

  it("does not send a challenge for a different relay account to the host", async () => {
    const { controller, host, startReview } = setup("someone-else");
    await startReview();
    expect(controller.getSnapshot()).toMatchObject({ review: null, relayError: "reviewMismatch" });
    await controller.accept();
    expect(host.accept).not.toHaveBeenCalled();
  });

  it("refreshes a conflicting grant before another deliberate write and enforces the ceiling", async () => {
    const { controller, relay, startReview } = setup();
    await startReview();
    await controller.accept();
    await controller.complete(hostKeyThumbprint);
    await controller.setGrant(enrollmentId, user, 0, "trusted-operator");
    expect(relay.setGrant).not.toHaveBeenCalled();

    relay.setGrant.mockRejectedValueOnce(new TeamHostAdminError({ reason: "staleVersion" }));
    relay.listGrants.mockResolvedValueOnce([
      {
        enrollmentId,
        grantId: "grant-1",
        accountId: user.userId,
        version: 2,
        enabled: true,
        profile: "viewer",
        permissions: ["orchestration:read"],
      },
    ]);
    await controller.setGrant(enrollmentId, user, 0, "viewer");
    expect(controller.getSnapshot()).toMatchObject({
      grants: [{ version: 2 }],
      grantError: "staleVersion",
    });
    expect(relay.setGrant).toHaveBeenCalledOnce();
    await controller.setGrant(enrollmentId, user, 2, null);
    expect(relay.setGrant.mock.calls.map((call) => call[3])).toEqual([
      { expectedVersion: 0, enabled: true, profile: "viewer" },
      { expectedVersion: 2, enabled: false, profile: "viewer" },
    ]);
  });

  it("runs scoped extra-team link approval with visibility notice, updates grants by approvalId, and reports partial detach", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const memberUser = {
      userId: "33333333-3333-4333-8333-333333333333",
      username: "bob",
      role: "member" as const,
      enabled: true,
    };
    const relaySigner = await makeEd25519TestSigner();
    const relayPublicPem = relaySigner.publicPem;
    const makeLinkChallenge = async (approvalId: string, profile: "viewer" | "trusted-operator") =>
      Redacted.make(
        await relaySigner.signJwt({
          iss: enrollment.relayIssuer,
          aud: teamHostEnvironmentAudience(environmentId),
          jti: `jti-${approvalId}`,
          iat: 1000,
          exp: 1300,
          sub: user.userId,
          teamId: teamB,
          teamName: "Beta",
          environmentId,
          enrollmentId,
          approvalId,
          profile,
          permissions: TEAM_HOST_PERMISSIONS[profile],
        }),
      );

    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    let betaLink: {
      readonly teamId: string;
      readonly environmentId: EnvironmentId;
      readonly enrollmentId: string;
      readonly approvalId: string;
      readonly profile: "viewer" | "trusted-operator";
      readonly permissions:
        | readonly ["orchestration:read"]
        | readonly ["orchestration:read", "orchestration:operate"];
    } | null = null;
    const hostLinks: Array<{
      readonly enrollmentId: string;
      readonly teamId: string;
      readonly teamName: string;
      readonly approvalId: string;
      readonly profile: "viewer" | "trusted-operator";
      readonly permissions:
        | readonly ["orchestration:read"]
        | readonly ["orchestration:read", "orchestration:operate"];
      readonly approvedAt: DateTime.Utc;
    }> = [];
    const anchorEnrollment = {
      ...enrollment,
      teamId: teamA,
      relaySigningPublicKey: relayPublicPem,
      profile: "trusted-operator" as const,
      permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
    };

    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" as const },
        { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" as const },
      ]),
      listTeamMembers: vi.fn(async () => [memberUser]),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links:
          selectedTeamId === teamA
            ? [
                {
                  teamId: teamA,
                  environmentId,
                  enrollmentId,
                  approvalId: null,
                  profile: "trusted-operator" as const,
                  permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
                },
              ]
            : betaLink
              ? [betaLink]
              : [],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: selectedTeamId === teamA ? [active] : [],
      })),
      startLink: vi.fn<NonNullable<TeamHostRelayAdmin["startLink"]>>(
        async (_headers, selectedTeamId, targetEnrollmentId, profile) => ({
          teamId: selectedTeamId,
          teamName: "Beta",
          environmentId,
          enrollmentId: targetEnrollmentId,
          approvalId: "approval-b-1",
          profile,
          permissions: TEAM_HOST_PERMISSIONS[profile],
          challenge: await makeLinkChallenge("approval-b-1", profile),
          challengeExpiresAt,
        }),
      ),
      completeLink: vi.fn<NonNullable<TeamHostRelayAdmin["completeLink"]>>(
        async (_headers, selectedTeamId, targetEnrollmentId) => {
          betaLink = {
            teamId: selectedTeamId,
            environmentId,
            enrollmentId: targetEnrollmentId,
            approvalId: "approval-b-1",
            profile: "trusted-operator",
            permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
          };
          return betaLink;
        },
      ),
      detachLink: vi.fn<NonNullable<TeamHostRelayAdmin["detachLink"]>>(
        async (_headers, selectedTeamId, targetEnrollmentId) => {
          betaLink = null;
          return { teamId: selectedTeamId, enrollmentId: targetEnrollmentId, detached: true };
        },
      ),
      listScopedGrants: vi.fn<NonNullable<TeamHostRelayAdmin["listScopedGrants"]>>(
        async (_headers, selectedTeamId) => ({
          approvalId: selectedTeamId === teamB ? (betaLink?.approvalId ?? null) : null,
          grants: [],
        }),
      ),
      setScopedGrant: vi.fn<NonNullable<TeamHostRelayAdmin["setScopedGrant"]>>(
        async (_headers, selectedTeamId, targetEnrollmentId, accountId, body) => ({
          teamId: selectedTeamId,
          enrollmentId: targetEnrollmentId,
          approvalId: body.expectedApprovalId,
          accountId,
          grantId: "grant-b-1",
          version: body.expectedVersion + 1,
          enabled: body.enabled,
          profile: body.profile ?? "viewer",
          permissions: TEAM_HOST_PERMISSIONS[body.profile ?? "viewer"],
        }),
      ),
      keyFingerprint: vi.fn(async () => "relay-fingerprint"),
    };
    const host: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: true,
      status: vi.fn(async () => ({
        enrollment: anchorEnrollment,
        hostKeyThumbprint,
        links: [...hostLinks],
      })),
      approveLink: vi.fn<NonNullable<TeamHostTrustedAdmin["approveLink"]>>(
        async (_assertCurrent, request) => {
          const link = {
            enrollmentId: request.enrollmentId,
            teamId: request.teamId,
            teamName: request.teamName,
            approvalId: "approval-b-1",
            profile: request.profile,
            permissions: TEAM_HOST_PERMISSIONS[request.profile],
            approvedAt: DateTime.makeUnsafe("2026-11-23T00:00:00.000Z"),
          };
          hostLinks.push(link);
          return {
            link,
            proof: Redacted.make("host-link-proof"),
            visibility: teamHostLinkVisibilityNotice({
              teamId: request.teamId,
              teamName: request.teamName,
              profile: request.profile,
            }),
          };
        },
      ),
      detachLink: vi.fn<NonNullable<TeamHostTrustedAdmin["detachLink"]>>(
        async (_assertCurrent, request) => ({
          enrollmentId: request.enrollmentId,
          teamId: request.teamId,
          detached: true,
        }),
      ),
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: () => host,
    });
    const leave = controller.subscribe(() => {});
    await controller.refresh();
    await controller.select(environmentId);
    await controller.selectTeam(teamB);

    await controller.startLink(enrollmentId, "trusted-operator");
    const pendingSnap = controller.getSnapshot();
    expect(pendingSnap.pendingLink?.teamName).toBe("Beta");
    expect(pendingSnap.hostLinkReview?.teamName).toBe("Beta");
    expect(pendingSnap.pendingLink?.challengeExpiresAt).toBe(
      pendingSnap.hostLinkReview?.challengeExpiresAt,
    );
    expect(pendingSnap.hostLinkReview?.visibility.operatorRunsAgentsAsHostUser).toBe(true);
    expect(pendingSnap.hostLinkReview?.visibility.sharedThreads).toBe(true);
    expect(controller.readPendingLinkChallenge()).toBeTruthy();

    await controller.approveLinkOnHost({
      approvalId: pendingSnap.hostLinkReview!.approvalId,
      challengeId: pendingSnap.hostLinkReview!.challengeId,
    });
    expect(controller.getSnapshot().pendingLink?.hostApproved).toBe(true);
    expect(controller.readHostApprovalProof()).toBe("host-link-proof");

    await controller.completeLink();
    expect(controller.getSnapshot().pendingLink).toBeNull();
    expect(controller.readPendingLinkChallenge()).toBeNull();
    expect(controller.readHostApprovalProof()).toBeNull();
    expect(controller.getSnapshot().grantsApprovalId).toBe("approval-b-1");

    await controller.setGrant(enrollmentId, memberUser, 0, "viewer");
    expect(relay.setScopedGrant).toHaveBeenCalledWith(
      { authorization: "Bearer relay-session" },
      teamB,
      enrollmentId,
      memberUser.userId,
      {
        expectedVersion: 0,
        enabled: true,
        profile: "viewer",
        expectedApprovalId: "approval-b-1",
      },
    );

    // Partial detach: host fails while relay succeeds -> reported explicitly as partial.
    vi.mocked(host.detachLink!).mockRejectedValueOnce(
      new TeamHostAdminError({ reason: "unavailable" }),
    );
    await controller.detachLink(enrollmentId, teamB, "Beta");
    expect(controller.getSnapshot().detachResult).toEqual({
      teamId: teamB,
      teamLabel: { name: "Beta", disambiguator: teamB.replaceAll("-", "").slice(0, 6) },
      enrollmentId,
      relay: "detached",
      host: "failed",
      hostError: "unavailable",
    });

    // Retry detach when host recovers: relay already detached, host succeeds.
    await controller.detachLink(enrollmentId, teamB, "Beta");
    expect(controller.getSnapshot().detachResult).toEqual({
      teamId: teamB,
      teamLabel: { name: "Beta", disambiguator: teamB.replaceAll("-", "").slice(0, 6) },
      enrollmentId,
      relay: "detached",
      host: "detached",
    });

    await controller.startLink(enrollmentId, "trusted-operator");
    const review = controller.getSnapshot().hostLinkReview!;
    await controller.approveLinkOnHost({
      approvalId: review.approvalId,
      challengeId: review.challengeId,
    });
    expect(controller.readHostApprovalProof()).toBe("host-link-proof");
    leave();
    expect(controller.getSnapshot()).toMatchObject({ pendingLink: null, hostLinkReview: null });
    expect(controller.readPendingLinkChallenge()).toBeNull();
    expect(controller.readHostApprovalProof()).toBeNull();

    const leaveAgain = controller.subscribe(() => {});
    const entered = Promise.withResolvers<void>();
    const fingerprint = Promise.withResolvers<string>();
    vi.mocked(relay.keyFingerprint!).mockImplementationOnce(() => {
      entered.resolve();
      return fingerprint.promise;
    });
    const preparing = controller.startLink(enrollmentId, "trusted-operator");
    await entered.promise;
    leaveAgain();
    fingerprint.resolve("relay-fingerprint");
    await preparing;
    expect(controller.getSnapshot()).toMatchObject({ pendingLink: null, hostLinkReview: null });
  });

  it("drops a late response from team A after switching to team B and rejects older hosts for extra links", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const teamADirectoryStarted = Promise.withResolvers<void>();
    const teamADirectory =
      Promise.withResolvers<
        Awaited<ReturnType<NonNullable<TeamHostRelayAdmin["listTeamDirectory"]>>>
      >();
    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" as const },
        { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" as const },
      ]),
      listTeamMembers: vi.fn(async () => []),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => {
        if (selectedTeamId === teamA) {
          teamADirectoryStarted.resolve();
          return teamADirectory.promise;
        }
        return {
          teamId: teamB,
          hosts: [],
          links: [
            {
              teamId: teamB,
              environmentId,
              enrollmentId,
              approvalId: "approval-b-1",
              profile: "viewer" as const,
              permissions: TEAM_HOST_PERMISSIONS.viewer,
            },
          ],
        };
      }),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: [],
      })),
      listScopedGrants: vi.fn(async () => ({ approvalId: "approval-b-1", grants: [] })),
    };
    const host: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: false,
      status: vi.fn(async () => ({
        enrollment: { ...enrollment, teamId: teamA },
        hostKeyThumbprint,
      })),
    };
    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: () => host,
    });

    const firstRefresh = controller.refresh();
    await teamADirectoryStarted.promise;
    expect(controller.getSnapshot().selectedTeamId).toBe(teamA);
    // Switch to teamB while teamA's directory response is still in flight.
    await controller.selectTeam(teamB);
    expect(controller.getSnapshot().teamLinks?.map((l) => l.teamId)).toEqual([teamB]);

    // Now resolve the stale teamA response and verify it is dropped.
    teamADirectory.resolve({
      teamId: teamA,
      hosts: [],
      links: [
        {
          teamId: teamA,
          environmentId,
          enrollmentId: "enrollment-a",
          approvalId: null,
          profile: "viewer",
          permissions: TEAM_HOST_PERMISSIONS.viewer,
        },
      ],
    });
    await firstRefresh;
    expect(controller.getSnapshot().selectedTeamId).toBe(teamB);
    expect(controller.getSnapshot().teamLinks?.map((l) => l.teamId)).toEqual([teamB]);

    // Older host without supportsLinkApproval refuses reviewing an extra-team challenge.
    await controller.select(environmentId);
    const header = Buffer.from(
      JSON.stringify({ alg: "EdDSA", typ: TEAM_HOST_LINK_CHALLENGE_TYP }),
    ).toString("base64url");
    const claims = Buffer.from(
      JSON.stringify({
        iss: enrollment.relayIssuer,
        aud: teamHostEnvironmentAudience(environmentId),
        jti: "jti-old-host",
        iat: 1000,
        exp: 1300,
        sub: user.userId,
        teamId: teamB,
        teamName: "Beta",
        environmentId,
        enrollmentId,
        approvalId: "approval-b-1",
        profile: "viewer",
        permissions: TEAM_HOST_PERMISSIONS.viewer,
      }),
    ).toString("base64url");
    await controller.reviewLinkChallenge(`${header}.${claims}.AA`);
    expect(controller.getSnapshot().hostError).toBe("unsupportedHost");
    expect(controller.getSnapshot().hostLinkReview).toBeNull();
  });

  it("detaches the reachable host from a relay row even when another or no host is selected", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const env1 = EnvironmentId.make("host-1");
    const env2 = EnvironmentId.make("host-2");
    const { registry, session, relay: baseRelay, host: baseHost } = setup();

    const host1Detach = vi.fn<NonNullable<TeamHostTrustedAdmin["detachLink"]>>(
      async (_assertCurrent, request) => ({
        enrollmentId: request.enrollmentId,
        teamId: request.teamId,
        detached: true,
      }),
    );
    const host1: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: true,
      status: vi.fn(async () => ({
        enrollment: { ...enrollment, environmentId: env1, teamId: teamA },
        hostKeyThumbprint,
        links: [],
      })),
      detachLink: host1Detach,
    };
    const host2: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: true,
      status: vi.fn(async () => ({
        enrollment: {
          ...enrollment,
          environmentId: env2,
          enrollmentId: "enrollment-2",
          teamId: teamA,
        },
        hostKeyThumbprint,
        links: [],
      })),
      detachLink: vi.fn(),
    };
    const hostsById = new Map<EnvironmentId, TeamHostTrustedAdmin>([
      [env1, host1],
      [env2, host2],
    ]);

    const relayDetach = vi.fn<NonNullable<TeamHostRelayAdmin["detachLink"]>>(
      async (_headers, selectedTeamId, targetEnrollmentId) => ({
        teamId: selectedTeamId,
        enrollmentId: targetEnrollmentId,
        detached: true,
      }),
    );
    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" as const },
      ]),
      listTeamMembers: vi.fn(async () => []),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: [
          {
            teamId: teamB,
            environmentId: env1,
            enrollmentId,
            approvalId: "approval-b-1",
            profile: "viewer" as const,
            permissions: TEAM_HOST_PERMISSIONS.viewer,
          },
        ],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: [],
      })),
      listScopedGrants: vi.fn(async () => ({ approvalId: "approval-b-1", grants: [] })),
      detachLink: relayDetach,
      isUnauthorized: (error) =>
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "team_host_auth_invalid",
    };

    const sessionWithClear = {
      ...session,
      onUnauthorized: vi.fn(() => {
        registry.set(managedRelaySessionAtom, null);
        registry.set(wsConnectAccountAtom, {
          ...registry.get(wsConnectAccountAtom),
          account: null,
        });
      }),
    };
    registry.set(managedRelaySessionAtom, sessionWithClear);

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session: sessionWithClear,
      host: (id) => hostsById.get(id) ?? null,
    });
    await controller.refresh();

    // Case 1: no environment selected — clicking detach on the relay row still detaches reachable host-1.
    expect(controller.getSnapshot().environmentId).toBeNull();
    await controller.detachLink(enrollmentId, teamB, "Beta");
    expect(host1Detach).toHaveBeenCalledOnce();
    expect(relayDetach).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().detachResult).toEqual({
      teamId: teamB,
      teamLabel: { name: "Beta", disambiguator: teamB.replaceAll("-", "").slice(0, 6) },
      enrollmentId,
      relay: "detached",
      host: "detached",
    });

    // A relay refusal after detaching host-1 still ends the session with host-2 selected.
    await controller.refresh();
    await controller.select(env2);
    host1Detach.mockClear();
    relayDetach.mockRejectedValueOnce({ code: "team_host_auth_invalid" });
    await controller.detachLink(enrollmentId, teamB, "Beta");

    expect(host1Detach).toHaveBeenCalledOnce();
    expect(sessionWithClear.onUnauthorized).toHaveBeenCalledOnce();
    expect(registry.get(wsConnectAccountAtom).account).toBeNull();
  });

  it.each([
    "another sign-in",
    "another relay",
    "a replaced session",
    "an unrelated expiry",
  ] as const)("scopes a partial detach outcome through %s", async (change) => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2030-01-01T00:00:00.000Z"));
    const { registry, relay, host } = setup();
    try {
      const { session, accountController, fetch } = await signInFixture(registry);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const controller = createTeamHostAdminController({
        registry,
        session,
        host: () => ({
          ...host,
          supportsLinkApproval: true,
          detachLink: async (_assertCurrent, request) => ({ ...request, detached: true }),
        }),
        relay: {
          ...relay,
          capabilities: async () => ({ teamHostLinksV1: true }),
          listMyTeams: async () => [
            { id: teamId, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" },
          ],
          listTeamDirectory: async () => ({
            teamId,
            hosts: [],
            links: [
              {
                teamId,
                environmentId,
                enrollmentId,
                approvalId: "approval-1",
                profile: "viewer",
                permissions: TEAM_HOST_PERMISSIONS.viewer,
              },
            ],
          }),
          detachLink: async () => {
            entered.resolve();
            await release.promise;
            throw { code: "team_host_auth_invalid" };
          },
          isUnauthorized: (error) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "team_host_auth_invalid",
        },
      });
      const signInAgain = async () => {
        const account = {
          userId: "c2c6cb77-1aad-4e71-93f3-879d4c247ac6",
          username: "bob",
          role: "member",
        };
        fetch.mockResolvedValueOnce(
          Response.json({
            account,
            expiresAt: verifiedExpiry,
            accessToken: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg",
          }),
        );
        await accountController.signIn({ username: account.username, password: "fixture" });
        expect(registry.get(wsConnectAccountAtom).account).toEqual(account);
      };
      await controller.refresh();
      const detaching = controller.detachLink(enrollmentId, teamId, "Alpha", environmentId);
      await entered.promise;

      if (change === "a replaced session") {
        fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
        await accountController.signOut();
        await signInAgain();
      } else if (change === "an unrelated expiry") {
        session.onUnauthorized(verifiedToken);
      }
      release.resolve();
      await detaching;

      if (change === "a replaced session" || change === "an unrelated expiry") {
        expect(registry.get(teamHostDetachOutcomeAtom)).toBeNull();
        expect(controller.getSnapshot().detachResult).toBeNull();
        return;
      }
      expect(registry.get(wsConnectAccountAtom)).toMatchObject({
        account: null,
        error: "sessionExpired",
      });
      expect(registry.get(teamHostDetachOutcomeAtom)).toMatchObject({
        origin: enrollment.relayIssuer,
        accountId: verifiedAccount.userId,
        lifetime: session.registryLifetime,
        outcome: {
          teamId,
          enrollmentId,
          relay: "failed",
          host: "detached",
          relayError: "sessionExpired",
        },
      });
      if (change === "another sign-in") {
        await signInAgain();
        expect(registry.get(teamHostDetachOutcomeAtom)).toBeNull();
        fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
        await accountController.signOut();
      } else {
        await accountController.setOrigin("https://other.example.test");
        expect(registry.get(teamHostDetachOutcomeAtom)).toBeNull();
        await accountController.setOrigin(enrollment.relayIssuer);
      }
      expect(registry.get(teamHostDetachOutcomeAtom)).toBeNull();
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("forgets a globally disabled enrollment across all cached teams and starts fresh scoped enrollment with revision 0 while keeping legacy v1 revision semantics", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    let hostEnrollment: TeamHostEnrollment | null = { ...enrollment, teamId: teamA };
    let globalDisabled = false;
    const beginScoped = vi.fn<NonNullable<TeamHostRelayAdmin["beginScoped"]>>(
      async (_headers, selectedTeamId, envId, expectedRevision) => {
        const header = Buffer.from(
          JSON.stringify({ alg: "EdDSA", typ: TEAM_HOST_CHALLENGE_TYP }),
        ).toString("base64url");
        const claims = Buffer.from(
          JSON.stringify({
            iss: enrollment.relayIssuer,
            aud: teamHostEnvironmentAudience(envId),
            jti: "challenge-fresh",
            iat: 1000,
            exp: 1300,
            sub: user.userId,
            teamId: selectedTeamId,
            enrollmentId: "enrollment-fresh",
            environmentId: envId,
          }),
        ).toString("base64url");
        return {
          teamId: selectedTeamId,
          environmentId: envId,
          enrollmentId: "enrollment-fresh",
          revision: expectedRevision + 1,
          relayIssuer: enrollment.relayIssuer,
          relayKeyThumbprint: "relay-fingerprint",
          challengeExpiresAt,
          challenge: Redacted.make(`${header}.${claims}.AA`),
          relaySigningPublicKey: enrollment.relaySigningPublicKey,
        };
      },
    );
    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" as const },
        { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" as const },
      ]),
      listTeamMembers: vi.fn(async () => []),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: globalDisabled
          ? []
          : [
              {
                teamId: selectedTeamId,
                environmentId,
                enrollmentId,
                approvalId: selectedTeamId === teamA ? null : "approval-b-1",
                profile: "viewer" as const,
                permissions: TEAM_HOST_PERMISSIONS.viewer,
              },
            ],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: selectedTeamId === teamA && !globalDisabled ? [active] : [],
      })),
      listScopedGrants: vi.fn(async (_headers, selectedTeamId) => ({
        approvalId: selectedTeamId === teamA ? null : "approval-b-1",
        grants: [
          {
            teamId: selectedTeamId,
            enrollmentId,
            approvalId: selectedTeamId === teamA ? null : "approval-b-1",
            accountId: user.userId,
            grantId: `grant-${selectedTeamId}`,
            version: 1,
            enabled: true,
            profile: "viewer" as const,
            permissions: TEAM_HOST_PERMISSIONS.viewer,
          },
        ],
      })),
      disableGlobal: vi.fn(async () => {
        globalDisabled = true;
        return { enrollmentId, revision: 3, status: "disabled" as const };
      }),
      beginScoped,
    };
    const host: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: true,
      status: vi.fn(async () => ({
        enrollment: hostEnrollment,
        hostKeyThumbprint,
        links: [],
      })),
      unlink: vi.fn(async () => {
        hostEnrollment = null;
      }),
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: () => host,
    });
    await controller.refresh();
    await controller.select(environmentId);
    // Visit Beta so Beta's link and grants are cached before global disable.
    await controller.selectTeam(teamB);
    expect(controller.getSnapshot().teamLinks?.map((l) => l.enrollmentId)).toEqual([enrollmentId]);
    expect(controller.getSnapshot().grants).toHaveLength(1);

    // Return to Alpha, disable globally, unlink host, and immediately start a fresh enrollment.
    await controller.selectTeam(teamA);
    await controller.disable(enrollmentId, 2);
    expect(controller.getSnapshot().enrollments).toEqual([]);
    expect(controller.getSnapshot().teamLinks).toEqual([]);

    await controller.unlink(enrollmentId);
    await controller.begin(origins.join("\n"), "viewer");
    expect(beginScoped).toHaveBeenCalledWith(
      { authorization: "Bearer relay-session" },
      teamA,
      environmentId,
      0,
    );

    // Switching back to Beta must not resurface the retired enrollment's cached link or grants.
    await controller.selectTeam(teamB);
    expect(controller.getSnapshot().teamLinks).toEqual([]);
    expect(controller.getSnapshot().grants).toBeNull();

    // Legacy v1 replacement keeps its incremented revision semantics.
    const legacy = setup();
    await legacy.startReview();
    await legacy.controller.accept();
    await legacy.controller.complete(hostKeyThumbprint);
    await legacy.controller.disable(enrollmentId, 2);
    await legacy.controller.unlink(enrollmentId);
    legacy.relay.begin.mockClear();
    await legacy.controller.begin(origins.join("\n"), "viewer");
    expect(legacy.relay.begin).toHaveBeenCalledWith(
      { authorization: "Bearer relay-session" },
      environmentId,
      3,
    );
  });

  it("re-enrolls a still-current legacy-disabled host after upgrading the relay", async () => {
    const { registry, session, relay: baseRelay, host } = setup();
    const disabled = { ...active, status: "disabled" as const, revision: 3 };
    const beginScoped = vi.fn<NonNullable<TeamHostRelayAdmin["beginScoped"]>>(
      async (headers, _teamId, environmentId, revision) => {
        if (revision !== disabled.revision) throw { code: "team_host_conflict" };
        const challenge = await baseRelay.begin(headers, environmentId, revision);
        return { ...challenge, revision: revision + 1 };
      },
    );
    const controller = createTeamHostAdminController({
      registry,
      session,
      host: () => host,
      relay: {
        ...baseRelay,
        capabilities: async () => ({ teamHostLinksV1: true }),
        listMyTeams: async () => [
          { id: teamId, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" },
        ],
        listTeamDirectory: async () => ({ teamId, hosts: [], links: [] }),
        listScopedEnrollments: async () => ({ teamId, enrollments: [disabled] }),
        beginScoped,
      },
    });
    await controller.refresh();
    await controller.select(environmentId);
    await controller.begin(origins.join("\n"), "viewer");
    expect(beginScoped.mock.calls.map(([, , , revision]) => revision)).toEqual([3]);
    expect(controller.getSnapshot().review?.enrollmentId).toBe(enrollmentId);
  });

  it("verifies the link challenge signature against the enrolled relay key before display and refuses stale review confirmation", async () => {
    const enrolledSigner = await makeEd25519TestSigner();
    const wrongSigner = await makeEd25519TestSigner();
    const enrolledPublicPem = enrolledSigner.publicPem;

    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const teamC = "33333333-3333-4333-8333-333333333333";
    const baseClaims = {
      iss: enrollment.relayIssuer,
      aud: teamHostEnvironmentAudience(environmentId),
      iat: 1000,
      exp: 1300,
      sub: user.userId,
      environmentId,
      enrollmentId,
      profile: "viewer" as const,
      permissions: TEAM_HOST_PERMISSIONS.viewer,
    };
    const challengeA = await enrolledSigner.signJwt({
      ...baseClaims,
      jti: "challenge-a",
      approvalId: "approval-a",
      teamId: teamB,
      teamName: "Beta",
    });
    const challengeB = await enrolledSigner.signJwt({
      ...baseClaims,
      jti: "challenge-b",
      approvalId: "approval-b",
      teamId: teamC,
      teamName: "Gamma",
    });
    const forgedChallenge = await wrongSigner.signJwt({
      ...baseClaims,
      jti: "challenge-forged",
      approvalId: "approval-forged",
      teamId: teamB,
      teamName: "Spoofed",
    });
    const [hA, , sA] = challengeA.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        ...baseClaims,
        jti: "challenge-a",
        approvalId: "approval-a",
        teamId: teamB,
        teamName: "Tampered Name",
      }),
    ).toString("base64url");
    const tamperedChallenge = `${hA}.${tamperedPayload}.${sA}`;

    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" as const },
      ]),
      listTeamMembers: vi.fn(async () => []),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: [],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: [active],
      })),
      listScopedGrants: vi.fn(async () => ({ approvalId: null, grants: [] })),
      keyFingerprint: vi.fn(async () => "relay-fingerprint"),
    };
    const approveLink = vi.fn<NonNullable<TeamHostTrustedAdmin["approveLink"]>>(
      async (_assertCurrent, request, _thumbprint, claims) => ({
        link: {
          enrollmentId: request.enrollmentId,
          teamId: request.teamId,
          teamName: request.teamName,
          approvalId: claims.approvalId,
          profile: request.profile,
          permissions: TEAM_HOST_PERMISSIONS[request.profile],
          approvedAt: DateTime.makeUnsafe("2026-11-23T00:00:00.000Z"),
        },
        proof: Redacted.make("host-proof-b"),
        visibility: teamHostLinkVisibilityNotice({
          teamId: request.teamId,
          teamName: request.teamName,
          profile: request.profile,
        }),
      }),
    );
    const host: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: true,
      status: vi.fn(async () => ({
        enrollment: {
          ...enrollment,
          teamId: teamA,
          relaySigningPublicKey: enrolledPublicPem,
        },
        hostKeyThumbprint,
        links: [],
      })),
      approveLink,
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: () => host,
    });
    await controller.refresh();
    await controller.select(environmentId);

    // Forged signature must be rejected before showing claims.
    await controller.reviewLinkChallenge(forgedChallenge);
    expect(controller.getSnapshot().hostLinkReview).toBeNull();
    expect(controller.getSnapshot().hostError).toBe("invalidChallenge");

    // Tampered payload must also be rejected before showing claims.
    await controller.reviewLinkChallenge(tamperedChallenge);
    expect(controller.getSnapshot().hostLinkReview).toBeNull();
    expect(controller.getSnapshot().hostError).toBe("invalidChallenge");

    // Valid challenge A, then replaced by valid challenge B: stale confirm for A is refused.
    await controller.reviewLinkChallenge(challengeA);
    expect(controller.getSnapshot().hostLinkReview).toMatchObject({
      approvalId: "approval-a",
      challengeId: "challenge-a",
      teamName: "Beta",
    });

    await controller.reviewLinkChallenge(challengeB);
    expect(controller.getSnapshot().hostLinkReview).toMatchObject({
      approvalId: "approval-b",
      challengeId: "challenge-b",
      teamName: "Gamma",
    });

    // Stale confirmation carrying review A's identity must not submit review B.
    await controller.approveLinkOnHost({ approvalId: "approval-a", challengeId: "challenge-a" });
    expect(approveLink).not.toHaveBeenCalled();
    expect(controller.getSnapshot().hostError).toBe("scopeChanged");
    expect(controller.getSnapshot().hostLinkReview).toMatchObject({
      approvalId: "approval-b",
      challengeId: "challenge-b",
      approvedProofReady: false,
    });

    // Confirmation carrying review B's identity succeeds.
    await controller.approveLinkOnHost({ approvalId: "approval-b", challengeId: "challenge-b" });
    expect(approveLink).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().hostLinkReview?.approvedProofReady).toBe(true);
  });

  it("refreshes roles on team_host_admin_required, discards spent challenges on 409, refreshes both sides on link proof invalid, and resets profile selection on profile forbidden", async () => {
    const enrolledSigner = await makeEd25519TestSigner();
    const enrolledPublicPem = enrolledSigner.publicPem;
    const signChallenge = async (approvalId: string, jti: string) =>
      Redacted.make(
        await enrolledSigner.signJwt({
          iss: enrollment.relayIssuer,
          aud: teamHostEnvironmentAudience(environmentId),
          jti,
          iat: 1000,
          exp: 1300,
          sub: user.userId,
          teamId: teamB,
          teamName: "Beta",
          environmentId,
          enrollmentId,
          approvalId,
          profile: "viewer",
          permissions: TEAM_HOST_PERMISSIONS.viewer,
        }),
      );

    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    let betaRole: "admin" | "member" = "admin";
    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    const listMyTeams = vi.fn(async () => [
      { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" as const },
      { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: betaRole },
    ]);
    const hostStatus = vi.fn(async () => ({
      enrollment: {
        ...enrollment,
        teamId: teamA,
        relaySigningPublicKey: enrolledPublicPem,
      },
      hostKeyThumbprint,
      links: [],
    }));
    const startLink = vi.fn<NonNullable<TeamHostRelayAdmin["startLink"]>>(
      async (_headers, selectedTeamId, targetEnrollmentId, profile) => ({
        teamId: selectedTeamId,
        teamName: "Beta",
        environmentId,
        enrollmentId: targetEnrollmentId,
        approvalId: "approval-conflict",
        profile,
        permissions: TEAM_HOST_PERMISSIONS[profile],
        challenge: await signChallenge("approval-conflict", "jti-conflict"),
        challengeExpiresAt,
      }),
    );
    const completeLink = vi.fn<NonNullable<TeamHostRelayAdmin["completeLink"]>>();
    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams,
      listTeamMembers: vi.fn(async () => []),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: [],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: selectedTeamId === teamA ? [active] : [],
      })),
      listScopedGrants: vi.fn(async () => ({ approvalId: null, grants: [] })),
      startLink,
      completeLink,
      keyFingerprint: vi.fn(async () => "relay-fingerprint"),
    };
    const host: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: true,
      status: hostStatus,
      approveLink: vi.fn(),
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: () => host,
    });
    await controller.refresh();
    await controller.select(environmentId);
    await controller.selectTeam(teamB);

    // 1. 409 team_host_conflict on completeLink must discard pendingLink AND hostLinkReview and refresh both sides.
    await controller.startLink(enrollmentId, "viewer");
    expect(controller.getSnapshot().pendingLink).not.toBeNull();
    expect(controller.getSnapshot().hostLinkReview).not.toBeNull();
    hostStatus.mockClear();
    completeLink.mockRejectedValueOnce({ code: "team_host_conflict" });
    await controller.completeLink("stale-proof");
    expect(controller.getSnapshot().relayError).toBe("staleVersion");
    expect(controller.getSnapshot().pendingLink).toBeNull();
    expect(controller.getSnapshot().hostLinkReview).toBeNull();
    expect(hostStatus).toHaveBeenCalled();

    // 2. 400 team_host_link_proof_invalid refreshes BOTH relay and host and clears pending review.
    await controller.startLink(enrollmentId, "viewer");
    hostStatus.mockClear();
    listMyTeams.mockClear();
    completeLink.mockRejectedValueOnce({ code: "team_host_link_proof_invalid" });
    await controller.completeLink("bad-proof");
    expect(controller.getSnapshot().relayError).toBe("linkProofInvalid");
    expect(controller.getSnapshot().pendingLink).toBeNull();
    expect(controller.getSnapshot().hostLinkReview).toBeNull();
    expect(hostStatus).toHaveBeenCalled();
    expect(listMyTeams).toHaveBeenCalled();

    // 3. 403 team_host_profile_forbidden refreshes both sides and bumps selectionResetCount.
    const beforeReset = controller.getSnapshot().selectionResetCount;
    startLink.mockRejectedValueOnce({ code: "team_host_profile_forbidden" });
    await controller.startLink(enrollmentId, "trusted-operator");
    expect(controller.getSnapshot().relayError).toBe("profileForbidden");
    expect(controller.getSnapshot().selectionResetCount).toBeGreaterThan(beforeReset);

    // 4. 403 team_host_admin_required refreshes teams so the demoted role updates to "member".
    betaRole = "member";
    startLink.mockRejectedValueOnce({ code: "team_host_admin_required" });
    await controller.startLink(enrollmentId, "viewer");
    expect(controller.getSnapshot().relayError).toBe("permissionDenied");
    expect(controller.getSnapshot().teams?.find((t) => t.id === teamB)?.role).toBe("member");
  });

  it("refuses startLink before calling the relay when the host is known not to support additional teams", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    const startLink = vi.fn<NonNullable<TeamHostRelayAdmin["startLink"]>>();
    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" as const },
        { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" as const },
      ]),
      listTeamMembers: vi.fn(async () => []),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: [],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: selectedTeamId === teamA ? [active] : [],
      })),
      listScopedGrants: vi.fn(async () => ({ approvalId: null, grants: [] })),
      startLink,
    };
    const oldHost: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: false,
      status: vi.fn(async () => ({
        enrollment: { ...enrollment, teamId: teamA },
        hostKeyThumbprint,
      })),
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: (id) => (id === environmentId ? oldHost : null),
    });
    await controller.refresh();
    await controller.select(environmentId);
    await controller.selectTeam(teamB);

    await controller.startLink(enrollmentId, "viewer");
    expect(startLink).not.toHaveBeenCalled();
    expect(controller.getSnapshot().relayError).toBe("unsupportedHost");
    expect(controller.getSnapshot().pendingLink).toBeNull();

    // Shared UI classification distinguishes known unsupported vs unknown remote ID-only hosts.
    const hostsMap = new Map([[environmentId, { supportsLinkApproval: false }]]);
    expect(
      classifyLinkTargetSupport({
        enrollmentId,
        installedEnrollmentId: enrollmentId,
        hostSupportsLinkApproval: false,
        knownEnvironmentId: environmentId,
        hosts: hostsMap,
      }),
    ).toBe("unsupported");
    expect(
      classifyLinkTargetSupport({
        enrollmentId: "remote-only-enrollment",
        installedEnrollmentId: enrollmentId,
        hostSupportsLinkApproval: false,
        knownEnvironmentId: null,
        hosts: hostsMap,
      }),
    ).toBe("unknown");
  });

  it("invalidates link and grants together on approval mismatch between directory and grant read and requires a fresh read before editing grants", async () => {
    const teamB = "22222222-2222-4222-8222-222222222222";
    const memberUser = {
      userId: "33333333-3333-4333-8333-333333333333",
      username: "bob",
      role: "member" as const,
      enabled: true,
    };
    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    let directoryApprovalId = "approval-A";
    const setScopedGrant = vi.fn<NonNullable<TeamHostRelayAdmin["setScopedGrant"]>>(
      async (_headers, selectedTeamId, targetEnrollmentId, accountId, body) => ({
        teamId: selectedTeamId,
        enrollmentId: targetEnrollmentId,
        approvalId: body.expectedApprovalId,
        accountId,
        grantId: "grant-b-2",
        version: body.expectedVersion + 1,
        enabled: body.enabled,
        profile: body.profile ?? "viewer",
        permissions: TEAM_HOST_PERMISSIONS[body.profile ?? "viewer"],
      }),
    );
    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" as const },
      ]),
      listTeamMembers: vi.fn(async () => [memberUser]),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: [
          {
            teamId: teamB,
            environmentId,
            enrollmentId,
            approvalId: directoryApprovalId,
            profile: "viewer" as const,
            permissions: TEAM_HOST_PERMISSIONS.viewer,
          },
        ],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: [],
      })),
      listScopedGrants: vi.fn(async () => ({
        approvalId: "approval-B",
        grants: [],
      })),
      setScopedGrant,
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: () => baseHost,
    });
    await controller.refresh();
    await controller.selectEnrollment(enrollmentId, environmentId);

    // Mismatch between directory approval-A and grant read approval-B must invalidate both link and grants.
    expect(controller.getSnapshot().grants).toBeNull();
    expect(controller.getSnapshot().grantsApprovalId).toBeNull();
    expect(controller.getSnapshot().teamLinks).toEqual([]);
    expect(controller.getSnapshot().grantError).toBe("staleVersion");

    await controller.setGrant(enrollmentId, memberUser, 0, "viewer");
    expect(setScopedGrant).not.toHaveBeenCalled();

    // After a fresh read where directory and grants agree on approval-B, editing grants succeeds.
    directoryApprovalId = "approval-B";
    await controller.refresh();
    expect(controller.getSnapshot().teamLinks?.[0]?.approvalId).toBe("approval-B");
    expect(controller.getSnapshot().grantsApprovalId).toBe("approval-B");
    await controller.setGrant(enrollmentId, memberUser, 0, "viewer");
    expect(setScopedGrant).toHaveBeenCalledOnce();
    expect(setScopedGrant.mock.calls[0]?.[4].expectedApprovalId).toBe("approval-B");
  });

  it("reuses loaded team and grant caches when switching between loaded teams without repeating reads", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    const listTeamDirectory = vi.fn(
      async (_headers: { authorization: string }, selectedTeamId: string) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: [
          {
            teamId: selectedTeamId,
            environmentId,
            enrollmentId,
            approvalId: selectedTeamId === teamA ? null : "approval-b-1",
            profile: "viewer" as const,
            permissions: TEAM_HOST_PERMISSIONS.viewer,
          },
        ],
      }),
    );
    const listTeamMembers = vi.fn(async () => []);
    const listScopedEnrollments = vi.fn(
      async (_headers: { authorization: string }, selectedTeamId: string) => ({
        teamId: selectedTeamId,
        enrollments: selectedTeamId === teamA ? [active] : [],
      }),
    );
    const listScopedGrants = vi.fn(
      async (_headers: { authorization: string }, selectedTeamId: string) => ({
        approvalId: selectedTeamId === teamA ? null : "approval-b-1",
        grants: [
          {
            teamId: selectedTeamId,
            enrollmentId,
            approvalId: selectedTeamId === teamA ? null : "approval-b-1",
            accountId: user.userId,
            grantId: `grant-${selectedTeamId}`,
            version: 1,
            enabled: true,
            profile: "viewer" as const,
            permissions: TEAM_HOST_PERMISSIONS.viewer,
          },
        ],
      }),
    );
    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" as const },
        { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" as const },
      ]),
      listTeamDirectory,
      listTeamMembers,
      listScopedEnrollments,
      listScopedGrants,
    };
    const host: TeamHostTrustedAdmin = {
      ...baseHost,
      supportsLinkApproval: true,
      status: vi.fn(async () => ({
        enrollment: { ...enrollment, teamId: teamA },
        hostKeyThumbprint,
        links: [],
      })),
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: () => host,
    });
    await controller.refresh();
    await controller.select(environmentId);
    await controller.selectTeam(teamB);

    listTeamDirectory.mockClear();
    listTeamMembers.mockClear();
    listScopedEnrollments.mockClear();
    listScopedGrants.mockClear();

    // Switching back to Alpha and then to Beta must send zero relay reads.
    await controller.selectTeam(teamA);
    expect(controller.getSnapshot().selectedTeamId).toBe(teamA);
    expect(controller.getSnapshot().teamLinks?.[0]?.teamId).toBe(teamA);
    expect(controller.getSnapshot().grants?.[0]?.grantId).toBe(`grant-${teamA}`);
    expect(controller.getSnapshot().grantsApprovalId).toBeNull();

    await controller.selectTeam(teamB);
    expect(controller.getSnapshot().selectedTeamId).toBe(teamB);
    expect(controller.getSnapshot().teamLinks?.[0]?.teamId).toBe(teamB);
    expect(controller.getSnapshot().grants?.[0]?.grantId).toBe(`grant-${teamB}`);
    expect(controller.getSnapshot().grantsApprovalId).toBe("approval-b-1");

    expect(listTeamDirectory).not.toHaveBeenCalled();
    expect(listTeamMembers).not.toHaveBeenCalled();
    expect(listScopedEnrollments).not.toHaveBeenCalled();
    expect(listScopedGrants).not.toHaveBeenCalled();

    // Explicit refresh invalidates caches and fetches fresh data.
    await controller.refresh();
    expect(listTeamDirectory).toHaveBeenCalledOnce();
    expect(listScopedGrants).toHaveBeenCalledOnce();
  });

  it.effect(
    "hides Manage team servers on older relays for non-installation admins and reports 401 from the bootstrap role probe",
    () =>
      Effect.gen(function* () {
        const onUnauthorized = vi.fn();
        const session = {
          readAccessToken: () => Effect.succeed("relay-token"),
          onUnauthorized,
        };

        // Older relay (no teamHostLinksV1): member with a connected host must NOT see Manage team servers.
        const oldRelayAccess = yield* probeTeamHostManagementAccess(
          {
            capabilities: async () => ({}),
            listMyTeams: vi.fn(),
            isUnauthorized: () => false,
          },
          session,
          false,
        );
        expect(oldRelayAccess).toEqual({ multiTeamSupported: false, isTeamAdmin: false });
        expect(
          canShowTeamHostManagement({
            isInstallationAdmin: false,
            multiTeamSupported: oldRelayAccess.multiTeamSupported,
            isTeamAdmin: oldRelayAccess.isTeamAdmin,
            hasLinkCapableHost: true,
          }),
        ).toBe(false);
        expect(
          canShowTeamHostManagement({
            isInstallationAdmin: true,
            multiTeamSupported: false,
            isTeamAdmin: false,
            hasLinkCapableHost: false,
          }),
        ).toBe(true);

        // Capable relay returning 401 during bootstrap role probe invokes onUnauthorized.
        yield* probeTeamHostManagementAccess(
          {
            capabilities: async () => ({ teamHostLinksV1: true }),
            listMyTeams: async () => {
              throw { code: "team_host_auth_invalid" };
            },
            isUnauthorized: (error) =>
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              error.code === "team_host_auth_invalid",
          },
          session,
          false,
        );
        expect(onUnauthorized).toHaveBeenCalledExactlyOnceWith("relay-token");
      }),
  );

  it("decodes GET /v1/ws-connect/admin/hosts with the contract schema and encodes cursor pagination in URL params", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    let nextResponse: () => Response = () =>
      Response.json({
        hosts: [
          {
            enrollmentId: "enrollment-1",
            environmentId: "shared-host",
            status: "active",
            revision: 2,
            anchorTeam: { teamId: teamA, name: "Alpha", archived: true },
            links: [
              { teamId: teamA, name: "Alpha", archived: true, approvalId: null },
              { teamId: teamB, name: "Beta", archived: false, approvalId: "approval-b-1" },
            ],
          },
        ],
        nextCursor: "enrollment-1",
      });

    const fetchStub: typeof globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requests.push({
        url: request.url,
        method: request.method,
        auth: request.headers.get("authorization"),
        body: init?.body ?? null,
      });
      return nextResponse();
    };

    const registry = AtomRegistry.make();
    const runtime = Atom.runtime(Layer.merge(FetchHttpClient.layer, Digest.layerWebCrypto));
    const relay = createTeamHostRelayAdmin(
      "https://connect.example.test",
      fetchStub,
      async (effect) => {
        const result = await executeAtomQuery(registry, runtime.atom(effect), {
          reportFailure: false,
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value;
      },
    );

    try {
      expect(relay.listInstallationHosts).toBeTypeOf("function");
      const firstPage = await relay.listInstallationHosts!({ authorization: "Bearer token-1" }, {});
      expect(firstPage.hosts).toHaveLength(1);
      expect(firstPage.hosts[0]?.anchorTeam).toEqual({
        teamId: teamA,
        name: "Alpha",
        archived: true,
      });
      expect(firstPage.nextCursor).toBe("enrollment-1");
      expect(requests[0]).toEqual({
        url: "https://connect.example.test/v1/ws-connect/admin/hosts",
        method: "GET",
        auth: "Bearer token-1",
        body: null,
      });

      nextResponse = () => Response.json({ hosts: [], nextCursor: null });
      const secondPage = await relay.listInstallationHosts!(
        { authorization: "Bearer token-1" },
        { cursor: "enrollment-1", limit: 25 },
      );
      expect(secondPage).toEqual({ hosts: [], nextCursor: null });
      const secondUrl = new URL(requests[1]!.url);
      expect(secondUrl.pathname).toBe("/v1/ws-connect/admin/hosts");
      expect(secondUrl.searchParams.get("cursor")).toBe("enrollment-1");
      expect(secondUrl.searchParams.get("limit")).toBe("25");
      expect(requests[1]?.method).toBe("GET");
      expect(requests[1]?.body).toBeNull();

      // Malformed payload is rejected by the contract schema.
      nextResponse = () => Response.json({ hosts: [{ enrollmentId: "bad" }], nextCursor: null });
      await expect(
        relay.listInstallationHosts!({ authorization: "Bearer token-1" }, {}),
      ).rejects.toBeDefined();
    } finally {
      registry.dispose();
    }
  });

  it("lists installation hosts across pages including archived anchors and disables them directly", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const env2 = EnvironmentId.make("archived-only-host");
    const enrollment2 = "enrollment-2";
    const { registry, session, relay: baseRelay, host: baseHost } = setup();

    const host1Record = {
      enrollmentId,
      environmentId,
      status: "active" as const,
      revision: 2,
      anchorTeam: { teamId: teamA, name: "Alpha", archived: true },
      links: [
        { teamId: teamA, name: "Alpha", archived: true, approvalId: null },
        { teamId: teamB, name: "Beta", archived: false, approvalId: "approval-b-1" },
      ],
    };
    const host2Record = {
      enrollmentId: enrollment2,
      environmentId: env2,
      status: "pending" as const,
      revision: 4,
      anchorTeam: { teamId: teamA, name: "Alpha", archived: true },
      links: [{ teamId: teamA, name: "Alpha", archived: true, approvalId: null }],
    };

    const listInstallationHosts = vi.fn<NonNullable<TeamHostRelayAdmin["listInstallationHosts"]>>(
      async (_headers, query) => {
        if (!query?.cursor) {
          return { hosts: [host1Record], nextCursor: enrollmentId };
        }
        if (query.cursor === enrollmentId) {
          return { hosts: [host2Record], nextCursor: null };
        }
        return { hosts: [], nextCursor: null };
      },
    );
    const disableGlobal = vi.fn<NonNullable<TeamHostRelayAdmin["disableGlobal"]>>(
      async (_headers, targetEnrollmentId, expectedRevision) => ({
        enrollmentId: targetEnrollmentId,
        revision: expectedRevision + 1,
        status: "disabled" as const,
      }),
    );

    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => [
        {
          id: teamA,
          name: "Alpha",
          archivedAt: "2026-11-22T00:00:00.000Z",
          legacyDefault: false,
          role: "admin" as const,
        },
        { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" as const },
      ]),
      listTeamMembers: vi.fn(async () => []),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: [
          {
            teamId: teamB,
            environmentId,
            enrollmentId,
            approvalId: "approval-b-1",
            profile: "viewer" as const,
            permissions: TEAM_HOST_PERMISSIONS.viewer,
          },
        ],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: [],
      })),
      listScopedGrants: vi.fn(async () => ({ approvalId: "approval-b-1", grants: [] })),
      listInstallationHosts,
      disableGlobal,
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session,
      host: () => baseHost,
    });
    const leave = controller.subscribe(() => {});
    await controller.refresh();

    // Alpha is archived and absent from the active team picker, yet Host 1 is listed in installationHosts.
    expect(controller.getSnapshot().teams?.map((team) => team.id)).toEqual([teamB]);
    expect(controller.getSnapshot().enrollments).toEqual([]);
    expect(controller.getSnapshot().installationHosts).toEqual([host1Record]);
    expect(controller.getSnapshot().installationHostsNextCursor).toBe(enrollmentId);
    expect(listInstallationHosts).toHaveBeenCalledTimes(1);
    expect(listInstallationHosts.mock.calls[0]?.[1]).toEqual({});

    // Cursor pagination loads page 2 without dropping page 1.
    await controller.loadMoreInstallationHosts();
    expect(listInstallationHosts).toHaveBeenCalledTimes(2);
    expect(listInstallationHosts.mock.calls[1]?.[1]).toEqual({ cursor: enrollmentId });
    expect(controller.getSnapshot().installationHosts).toEqual([host1Record, host2Record]);
    expect(controller.getSnapshot().installationHostsNextCursor).toBeNull();

    // Disable Host 2 (archived anchor only, no selected environment, no active links) using its enrollmentId & revision.
    await controller.disable(enrollment2, 4);
    expect(disableGlobal).toHaveBeenCalledExactlyOnceWith(
      { authorization: "Bearer relay-session" },
      enrollment2,
      4,
    );
    expect(controller.getSnapshot().installationHosts).toEqual([host1Record]);
    expect(controller.getSnapshot().disableResult).toEqual({
      enrollmentId: enrollment2,
      environmentId: env2,
      status: "disabled",
    });

    // Disable Host 1 (archived anchor + active Beta link): removes Host 1 from installationHosts and Beta teamLinks.
    await controller.disable(enrollmentId, 2);
    expect(disableGlobal).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().installationHosts).toEqual([]);
    expect(controller.getSnapshot().teamLinks).toEqual([]);
    expect(controller.getSnapshot().disableResult).toEqual({
      enrollmentId,
      environmentId,
      status: "disabled",
    });
    leave();
  });

  it.each(["an accepted enrollment review", "the selected grants"] as const)(
    "preserves %s for Host A when disabling Host B",
    async (selected) => {
      const withGrants = selected === "the selected grants";
      const grant = {
        enrollmentId,
        teamId,
        approvalId: null,
        accountId: user.userId,
        grantId: "grant-alpha",
        version: 1,
        enabled: true,
        profile: "viewer",
        permissions: TEAM_HOST_PERMISSIONS.viewer,
      } as const;
      const other = {
        environmentId: EnvironmentId.make("other-host"),
        enrollmentId: "other-enrollment",
        status: "active",
        revision: 2,
        anchorTeam: alphaAnchor,
        links: [{ ...alphaAnchor, approvalId: null }],
      } as const;
      const { controller } = setupInstallation({
        listInstallationHosts: async () => ({ hosts: [other], nextCursor: null }),
        listScopedEnrollments: async () => ({ teamId, enrollments: withGrants ? [active] : [] }),
        listTeamDirectory: async () => ({
          teamId,
          hosts: [],
          links: withGrants
            ? [
                {
                  teamId,
                  environmentId,
                  enrollmentId,
                  approvalId: null,
                  profile: "viewer",
                  permissions: TEAM_HOST_PERMISSIONS.viewer,
                },
              ]
            : [],
        }),
        listScopedGrants: async () => ({ approvalId: null, grants: [grant] }),
      });
      const unsubscribe = controller.subscribe(() => {});
      await controller.refresh();
      await controller.select(environmentId);
      if (withGrants) {
        expect(controller.getSnapshot().grants).toEqual([grant]);
      } else {
        await controller.begin(origins.join("\n"), "viewer");
        await controller.accept();
        expect(controller.getSnapshot().review).toMatchObject({ enrollmentId, hostAccepted: true });
      }
      const { review, grants } = controller.getSnapshot();
      await controller.disable(other.enrollmentId, other.revision);
      expect(controller.getSnapshot()).toMatchObject({
        disableResult: { enrollmentId: other.enrollmentId, status: "disabled" },
        review,
        grants,
      });
      unsubscribe();
    },
  );

  it.each(["starting", "replacing"] as const)(
    "shows the same pending enrollment in both views after %s it",
    async (action) => {
      const retiredId = "retired-enrollment";
      const otherAnchor = { teamId: "team-2", name: "Beta", archived: false };
      const oldRecord = {
        environmentId,
        enrollmentId: retiredId,
        status: "pending",
        revision: 2,
      } as const;
      const unrelatedRow = {
        ...oldRecord,
        enrollmentId: "another-team-enrollment",
        anchorTeam: otherAnchor,
        links: [{ ...otherAnchor, approvalId: null }],
      };
      const previous = action === "replacing" ? oldRecord : null;
      const currentRows = previous
        ? [
            unrelatedRow,
            { ...previous, anchorTeam: alphaAnchor, links: [{ ...alphaAnchor, approvalId: null }] },
          ]
        : [];
      const { controller } = setupInstallation({
        listInstallationHosts: async () => ({ hosts: currentRows, nextCursor: null }),
        listScopedEnrollments: async () => ({
          teamId,
          enrollments: previous ? [{ ...previous, challengeExpiresAt, enrollment: null }] : [],
        }),
      });
      const unsubscribe = controller.subscribe(() => {});
      await controller.refresh();
      await controller.select(environmentId);
      await controller.begin(origins.join("\n"), "viewer");
      const pending = {
        environmentId,
        enrollmentId,
        status: "pending",
        revision: (previous?.revision ?? 0) + 1,
      };
      expect(controller.getSnapshot().enrollments).toMatchObject([pending]);
      const pendingRow = {
        ...pending,
        anchorTeam: alphaAnchor,
        links: [{ ...alphaAnchor, approvalId: null }],
      };
      expect(controller.getSnapshot().installationHosts).toEqual(
        previous ? [unrelatedRow, pendingRow] : [pendingRow],
      );
      unsubscribe();
    },
  );

  it("reloads installation hosts on 409 stale revision, hides list and controls on 403 role loss, and ends session on 401", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    let currentRevision = 2;

    const listInstallationHosts = vi.fn<NonNullable<TeamHostRelayAdmin["listInstallationHosts"]>>(
      async () => ({
        hosts: [
          {
            enrollmentId,
            environmentId,
            status: "active" as const,
            revision: currentRevision,
            anchorTeam: { teamId: teamA, name: "Alpha", archived: true },
            links: [{ teamId: teamA, name: "Alpha", archived: true, approvalId: null }],
          },
        ],
        nextCursor: null,
      }),
    );
    const disableGlobal = vi.fn<NonNullable<TeamHostRelayAdmin["disableGlobal"]>>();

    const sessionWithClear = {
      ...session,
      onUnauthorized: vi.fn(() => {
        registry.set(managedRelaySessionAtom, null);
        registry.set(wsConnectAccountAtom, {
          ...registry.get(wsConnectAccountAtom),
          account: null,
        });
      }),
    };
    registry.set(managedRelaySessionAtom, sessionWithClear);

    const relay: TeamHostRelayAdmin = {
      ...baseRelay,
      capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
      listMyTeams: vi.fn(async () => []),
      listTeamMembers: vi.fn(async () => []),
      listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        hosts: [],
        links: [],
      })),
      listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
        teamId: selectedTeamId,
        enrollments: [],
      })),
      listInstallationHosts,
      disableGlobal,
      isUnauthorized: (error) =>
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "team_host_auth_invalid",
    };

    const controller = createTeamHostAdminController({
      relay,
      registry,
      session: sessionWithClear,
      host: () => baseHost,
    });
    const leave = controller.subscribe(() => {});
    await controller.refresh();
    expect(controller.getSnapshot().installationHosts?.[0]?.revision).toBe(2);

    // 1. 409 conflict reloads the installation host list with the new revision and reports staleVersion.
    currentRevision = 3;
    disableGlobal.mockRejectedValueOnce({ code: "team_host_conflict" });
    await controller.disable(enrollmentId, 2);
    expect(disableGlobal).toHaveBeenCalledTimes(1);
    expect(listInstallationHosts).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().installationHosts?.[0]?.revision).toBe(3);
    expect(controller.getSnapshot().disableResult).toEqual({
      enrollmentId,
      environmentId,
      status: "staleVersion",
      error: "staleVersion",
      listReloaded: true,
    });

    // 2. 403 team_host_admin_required hides the list and controls and does not retry the route.
    listInstallationHosts.mockClear();
    disableGlobal.mockRejectedValueOnce({ code: "team_host_admin_required" });
    await controller.disable(enrollmentId, 3);
    expect(listInstallationHosts).not.toHaveBeenCalled();
    expect(controller.getSnapshot().installationHosts).toBeNull();
    expect(controller.getSnapshot().installationHostsDenied).toBe(true);
    expect(controller.getSnapshot().disableResult).toEqual({
      enrollmentId,
      environmentId,
      status: "permissionDenied",
      error: "permissionDenied",
    });

    // 3. 401 team_host_auth_invalid ends the session via onUnauthorized.
    registry.set(wsConnectAccountAtom, {
      ...registry.get(wsConnectAccountAtom),
      installationAdminRefused: false,
    });
    await controller.refresh();
    expect(controller.getSnapshot().installationHosts?.[0]?.revision).toBe(3);
    disableGlobal.mockRejectedValueOnce({ code: "team_host_auth_invalid" });
    await controller.disable(enrollmentId, 3);
    expect(sessionWithClear.onUnauthorized).toHaveBeenCalledExactlyOnceWith("relay-session");

    // 4. List refusals: 403 hides the installation list, 500 leaves it unknown, and 400 on a cursor restarts from page 1 once.
    const listRefusalFixture = setup();
    const listFn = vi.fn<NonNullable<TeamHostRelayAdmin["listInstallationHosts"]>>();
    const listRefusalController = createTeamHostAdminController({
      relay: {
        ...listRefusalFixture.relay,
        capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
        listMyTeams: vi.fn(async () => [
          {
            id: teamA,
            name: "Alpha",
            archivedAt: null,
            legacyDefault: true,
            role: "admin" as const,
          },
        ]),
        listTeamMembers: vi.fn(async () => []),
        listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
          teamId: selectedTeamId,
          hosts: [],
          links: [],
        })),
        listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
          teamId: selectedTeamId,
          enrollments: [],
        })),
        listInstallationHosts: listFn,
      },
      registry: listRefusalFixture.registry,
      session: listRefusalFixture.session,
      host: () => listRefusalFixture.host,
    });

    const leaveList = listRefusalController.subscribe(() => {});
    listFn.mockRejectedValueOnce({ code: "team_host_admin_required" });
    await listRefusalController.refresh();
    expect(listRefusalController.getSnapshot().installationHosts).toBeNull();
    expect(listRefusalController.getSnapshot().installationHostsDenied).toBe(true);
    expect(listRefusalController.getSnapshot().teams?.map((t) => t.id)).toEqual([teamA]);

    listRefusalFixture.registry.set(wsConnectAccountAtom, {
      ...listRefusalFixture.registry.get(wsConnectAccountAtom),
      installationAdminRefused: false,
    });
    listFn.mockRejectedValueOnce({ code: "team_host_internal" });
    await listRefusalController.refresh();
    expect(listRefusalController.getSnapshot().installationHosts).toBeNull();
    expect(listRefusalController.getSnapshot().installationHostsDenied).toBe(false);
    expect(listRefusalController.getSnapshot().installationHostsError).toBe("unavailable");

    const hostRow = {
      enrollmentId,
      environmentId,
      status: "active" as const,
      revision: 2,
      anchorTeam: { teamId: teamA, name: "Alpha", archived: false },
      links: [{ teamId: teamA, name: "Alpha", archived: false, approvalId: null }],
    };
    listFn.mockResolvedValueOnce({ hosts: [hostRow], nextCursor: "stale-cursor" });
    await listRefusalController.refresh();
    listFn.mockClear();
    listFn
      .mockRejectedValueOnce({ code: "team_host_query_invalid" })
      .mockResolvedValueOnce({ hosts: [hostRow], nextCursor: null });
    await listRefusalController.loadMoreInstallationHosts();
    expect(listFn).toHaveBeenCalledTimes(2);
    expect(listFn.mock.calls[0]?.[1]).toEqual({ cursor: "stale-cursor" });
    expect(listFn.mock.calls[1]?.[1]).toEqual({});
    expect(listRefusalController.getSnapshot().installationHostsNextCursor).toBeNull();
    leave();
    leaveList();
  });

  it("reports a stale enrollment separately from a failed installation list reload", async () => {
    const row = {
      environmentId,
      enrollmentId,
      status: "active" as const,
      revision: 2,
      anchorTeam: alphaAnchor,
      links: [{ ...alphaAnchor, approvalId: null }],
    };
    const listInstallationHosts = vi
      .fn<NonNullable<TeamHostRelayAdmin["listInstallationHosts"]>>()
      .mockResolvedValueOnce({ hosts: [row], nextCursor: null })
      .mockRejectedValueOnce({ code: "team_host_internal" });
    const { controller } = setupInstallation({
      listInstallationHosts,
      disableGlobal: async () => {
        throw { code: "team_host_conflict" };
      },
    });
    const leave = controller.subscribe(() => {});
    await controller.refresh();
    await controller.disable(enrollmentId, row.revision);

    expect(controller.getSnapshot()).toMatchObject({
      installationHosts: null,
      installationHostsError: "unavailable",
      disableResult: { status: "staleVersion", listReloaded: false },
    });
    leave();
  });

  it.each(["list", "disable"] as const)(
    "clears installation authority on a %s refusal and verifies the account once",
    async (route) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse("2030-01-01T00:00:00.000Z"));
      const { registry, relay, host } = setup();
      try {
        const { fetch, accountController, session } = await signInFixture(registry);
        const entered = Promise.withResolvers<void>();
        const verification = Promise.withResolvers<Response>();
        fetch.mockImplementationOnce(() => {
          entered.resolve();
          return verification.promise;
        });
        const alpha = {
          id: teamId,
          name: "Alpha",
          archivedAt: null,
          legacyDefault: true,
          role: "admin",
        } as const;
        const beta = { ...alpha, id: "team-2", name: "Beta", legacyDefault: false };
        const link = {
          teamId: beta.id,
          environmentId,
          enrollmentId,
          approvalId: "approval-beta",
          profile: "viewer",
          permissions: TEAM_HOST_PERMISSIONS.viewer,
        } as const;
        const hostPage = {
          hosts: [
            {
              environmentId,
              enrollmentId,
              revision: active.revision,
              status: active.status,
              anchorTeam: { teamId, name: alpha.name, archived: false },
              links: [],
            },
          ],
          nextCursor: null,
        };
        const listInstallationHosts = vi.fn<
          NonNullable<TeamHostRelayAdmin["listInstallationHosts"]>
        >(async () => hostPage);
        const listScopedEnrollments = vi.fn<
          NonNullable<TeamHostRelayAdmin["listScopedEnrollments"]>
        >(async (_headers, selectedTeamId) => ({ teamId: selectedTeamId, enrollments: [active] }));
        const disableGlobal = vi.fn<NonNullable<TeamHostRelayAdmin["disableGlobal"]>>();
        const controller = createTeamHostAdminController({
          registry,
          session,
          host: () => host,
          relay: {
            ...relay,
            capabilities: async () => ({ teamHostLinksV1: true }),
            listMyTeams: async () => [alpha, beta],
            listTeamDirectory: async (_headers, selectedTeamId) => ({
              teamId: selectedTeamId,
              hosts: [],
              links: selectedTeamId === beta.id ? [link] : [],
            }),
            listScopedEnrollments,
            listInstallationHosts,
            disableGlobal,
          },
        });
        const unsubscribe = controller.subscribe(() => {});
        await controller.refresh();
        await controller.selectTeam(beta.id);
        expect(controller.getSnapshot().enrollments).toEqual([active]);
        const refusal = { code: "team_host_admin_required" };
        if (route === "list") {
          listInstallationHosts.mockRejectedValueOnce(refusal);
          listScopedEnrollments.mockRejectedValueOnce(refusal);
        } else {
          disableGlobal.mockRejectedValueOnce(refusal);
        }
        const action =
          route === "list"
            ? controller.refresh()
            : controller.disable(enrollmentId, active.revision);
        await Promise.race([entered.promise, action]);
        expect(controller.getSnapshot()).toMatchObject({
          isInstallationAdmin: false,
          installationHosts: null,
          installationHostsDenied: true,
          enrollments: null,
          selectedTeamId: beta.id,
        });
        expect(registry.get(wsConnectAccountAtom).account).toEqual(verifiedAccount);
        expect(registry.get(wsConnectInstallationAdminAtom)).toBe(false);
        verification.resolve(
          route === "list"
            ? Response.json({
                account: { ...verifiedAccount, role: "member" },
                expiresAt: verifiedExpiry,
              })
            : Response.json({ code: "internal_error" }, { status: 500 }),
        );
        await action;
        expect(controller.getSnapshot().teamLinks).toEqual([link]);
        expect(registry.get(wsConnectAccountAtom).account?.role).toBe(
          route === "list" ? "member" : "admin",
        );
        expect(controller.getSnapshot()).toMatchObject(
          route === "list"
            ? { relayError: "permissionDenied" }
            : { disableResult: { status: "permissionDenied" } },
        );
        await controller.refresh();
        expect(controller.getSnapshot().isInstallationAdmin).toBe(false);
        expect(listInstallationHosts).toHaveBeenCalledTimes(route === "list" ? 2 : 1);
        expect(fetch.mock.calls.slice(1).map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/v1/ws-connect/auth/session",
        ]);
        fetch.mockResolvedValueOnce(
          Response.json({ account: verifiedAccount, expiresAt: verifiedExpiry }),
        );
        await accountController.refreshSession();
        await controller.refresh();
        expect(controller.getSnapshot()).toMatchObject({
          isInstallationAdmin: true,
          installationHosts: hostPage.hosts,
          installationHostsDenied: false,
          selectedTeamId: beta.id,
        });
        unsubscribe();
      } finally {
        registry.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "before sending the GET",
    "with a GET in flight",
    "with a refused GET in flight",
  ] as const)(
    "scopes installation reads to the administration screen when leaving %s",
    async (when) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const hostPage = {
        hosts: [
          {
            environmentId,
            enrollmentId,
            status: "active" as const,
            revision: 2,
            anchorTeam: alphaAnchor,
            links: [{ ...alphaAnchor, approvalId: null }],
          },
        ],
        nextCursor: null,
      };
      const listInstallationHosts = vi.fn(async () => hostPage);
      const listMyTeams = vi.fn(async () => [alphaTeam]);
      if (when === "before sending the GET") {
        listMyTeams.mockImplementationOnce(async () => {
          entered.resolve();
          await release.promise;
          return [alphaTeam];
        });
      } else {
        listInstallationHosts.mockImplementationOnce(async () => {
          entered.resolve();
          await release.promise;
          if (when === "with a refused GET in flight") throw { code: "team_host_admin_required" };
          return hostPage;
        });
      }
      const { controller } = setupInstallation({ listMyTeams, listInstallationHosts });
      const leave = controller.subscribe(() => {});
      const refreshing = controller.refresh();
      await entered.promise;
      leave();
      const leaveReopened = controller.subscribe(() => {});
      release.resolve();
      await refreshing;
      if (when === "before sending the GET") expect(listInstallationHosts).not.toHaveBeenCalled();
      expect(controller.getSnapshot()).toMatchObject({
        installationHosts: null,
        installationHostsDenied: false,
        isInstallationAdmin: true,
      });
      await controller.refresh();
      expect(controller.getSnapshot().installationHosts).toEqual(hostPage.hosts);
      leaveReopened();
    },
  );

  it("never calls GET /v1/ws-connect/admin/hosts for a non-installation administrator or an older relay", async () => {
    const teamB = "22222222-2222-4222-8222-222222222222";

    // Case 1: team administrator who is NOT an installation administrator on a capable relay.
    const teamAdminFixture = setup();
    teamAdminFixture.registry.set(wsConnectAccountAtom, {
      ...teamAdminFixture.registry.get(wsConnectAccountAtom),
      account: { ...user, role: "member" },
    });
    const listInstallationHostsForMember =
      vi.fn<NonNullable<TeamHostRelayAdmin["listInstallationHosts"]>>();
    const memberController = createTeamHostAdminController({
      relay: {
        ...teamAdminFixture.relay,
        capabilities: vi.fn(async () => ({ teamsV1: true, teamHostLinksV1: true })),
        listMyTeams: vi.fn(async () => [
          {
            id: teamB,
            name: "Beta",
            archivedAt: null,
            legacyDefault: false,
            role: "admin" as const,
          },
        ]),
        listTeamMembers: vi.fn(async () => []),
        listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
          teamId: selectedTeamId,
          hosts: [],
          links: [],
        })),
        listScopedEnrollments: vi.fn(async (_headers, selectedTeamId) => ({
          teamId: selectedTeamId,
          enrollments: [],
        })),
        listInstallationHosts: listInstallationHostsForMember,
      },
      registry: teamAdminFixture.registry,
      session: teamAdminFixture.session,
      host: () => teamAdminFixture.host,
    });
    const leaveMember = memberController.subscribe(() => {});
    await memberController.refresh();
    expect(listInstallationHostsForMember).not.toHaveBeenCalled();
    expect(memberController.getSnapshot().installationHosts).toBeNull();
    expect(memberController.getSnapshot().multiTeamSupported).toBe(true);
    expect(memberController.getSnapshot().isInstallationAdmin).toBe(false);

    // Case 2: installation administrator on an older relay without teamHostLinksV1 capability.
    const olderRelayFixture = setup();
    const listInstallationHostsForOldRelay =
      vi.fn<NonNullable<TeamHostRelayAdmin["listInstallationHosts"]>>();
    const oldRelayController = createTeamHostAdminController({
      relay: {
        ...olderRelayFixture.relay,
        capabilities: vi.fn(async () => ({ teamsV1: true })),
        listMyTeams: vi.fn(async () => []),
        listTeamDirectory: vi.fn(async (_headers, selectedTeamId) => ({
          teamId: selectedTeamId,
          hosts: [],
          links: [],
        })),
        listInstallationHosts: listInstallationHostsForOldRelay,
      },
      registry: olderRelayFixture.registry,
      session: olderRelayFixture.session,
      host: () => olderRelayFixture.host,
    });
    const leaveOldRelay = oldRelayController.subscribe(() => {});
    await oldRelayController.refresh();
    expect(listInstallationHostsForOldRelay).not.toHaveBeenCalled();
    expect(oldRelayController.getSnapshot().installationHosts).toBeNull();
    expect(oldRelayController.getSnapshot().multiTeamSupported).toBe(false);
    expect(olderRelayFixture.relay.list).toHaveBeenCalledOnce();
    leaveMember();
    leaveOldRelay();
  });
});
