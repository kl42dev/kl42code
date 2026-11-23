import * as NodeCrypto from "node:crypto";
import { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_CHALLENGE_TYP,
  TEAM_HOST_LINK_CHALLENGE_TYP,
  TEAM_HOST_PERMISSIONS,
  teamHostEnvironmentAudience,
  teamHostLinkVisibilityNotice,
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
  teamHostDetachOutcomeAtom,
  type TeamHostRelayAdmin,
  type TeamHostTrustedAdmin,
} from "./teamHostAdmin.ts";
import { wsConnectAccountAtom } from "./wsConnectSession.ts";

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
    const relayKeys = NodeCrypto.generateKeyPairSync("ed25519");
    const relayPublicPem = relayKeys.publicKey.export({ type: "spki", format: "pem" }) as string;
    const makeLinkChallenge = (approvalId: string, profile: "viewer" | "trusted-operator") => {
      const header = Buffer.from(
        JSON.stringify({ alg: "EdDSA", typ: TEAM_HOST_LINK_CHALLENGE_TYP }),
      ).toString("base64url");
      const claims = Buffer.from(
        JSON.stringify({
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
      ).toString("base64url");
      const signature = NodeCrypto.sign(
        null,
        Buffer.from(`${header}.${claims}`),
        relayKeys.privateKey,
      ).toString("base64url");
      return Redacted.make(`${header}.${claims}.${signature}`);
    };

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
          challenge: makeLinkChallenge("approval-b-1", profile),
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
    await controller.refresh();
    await controller.select(environmentId);
    await controller.selectTeam(teamB);

    await controller.startLink(enrollmentId, "trusted-operator");
    const pendingSnap = controller.getSnapshot();
    expect(pendingSnap.pendingLink?.teamName).toBe("Beta");
    expect(pendingSnap.hostLinkReview?.teamName).toBe("Beta");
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
      teamName: "Beta",
      enrollmentId,
      relay: "detached",
      host: "failed",
      hostError: "unavailable",
    });

    // Retry detach when host recovers: relay already detached, host succeeds.
    await controller.detachLink(enrollmentId, teamB, "Beta");
    expect(controller.getSnapshot().detachResult).toEqual({
      teamId: teamB,
      teamName: "Beta",
      enrollmentId,
      relay: "detached",
      host: "detached",
    });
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

  it("detaches a reachable host from a relay row even when another or no host is selected, and keeps partial detach visible after relay 401", async () => {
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
      teamName: "Beta",
      enrollmentId,
      relay: "detached",
      host: "detached",
    });

    // Case 2: host-2 is selected, clicking detach for host-1's relay row still detaches host-1,
    // and if relay returns 401 (clearing the session), the partial outcome stays visible.
    await controller.refresh();
    await controller.select(env2);
    host1Detach.mockClear();
    relayDetach.mockRejectedValueOnce({ code: "team_host_auth_invalid" });
    await controller.detachLink(enrollmentId, teamB, "Beta");

    expect(host1Detach).toHaveBeenCalledOnce();
    expect(sessionWithClear.onUnauthorized).toHaveBeenCalledOnce();
    const expectedPartial = {
      teamId: teamB,
      teamName: "Beta",
      enrollmentId,
      relay: "failed",
      host: "detached",
      relayError: "sessionExpired",
    };
    expect(controller.getSnapshot().detachResult).toEqual(expectedPartial);
    expect(registry.get(teamHostDetachOutcomeAtom)).toEqual({
      origin: enrollment.relayIssuer,
      outcome: expectedPartial,
    });
  });

  it("forgets a globally disabled enrollment across all cached teams and starts fresh scoped enrollment with revision 0 while keeping legacy v1 revision semantics", async () => {
    const teamA = "11111111-1111-4111-8111-111111111111";
    const teamB = "22222222-2222-4222-8222-222222222222";
    const { registry, session, relay: baseRelay, host: baseHost } = setup();
    let hostEnrollment: typeof enrollment | null = { ...enrollment, teamId: teamA };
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

  it("verifies the link challenge signature against the enrolled relay key before display and refuses stale review confirmation", async () => {
    const enrolledKeys = NodeCrypto.generateKeyPairSync("ed25519");
    const wrongKeys = NodeCrypto.generateKeyPairSync("ed25519");
    const enrolledPublicPem = enrolledKeys.publicKey.export({
      type: "spki",
      format: "pem",
    }) as string;
    const signChallenge = (privateKey: NodeCrypto.KeyObject, claims: Record<string, unknown>) => {
      const header = Buffer.from(
        JSON.stringify({ alg: "EdDSA", typ: TEAM_HOST_LINK_CHALLENGE_TYP }),
      ).toString("base64url");
      const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const signature = NodeCrypto.sign(
        null,
        Buffer.from(`${header}.${payload}`),
        privateKey,
      ).toString("base64url");
      return `${header}.${payload}.${signature}`;
    };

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
    const challengeA = signChallenge(enrolledKeys.privateKey, {
      ...baseClaims,
      jti: "challenge-a",
      approvalId: "approval-a",
      teamId: teamB,
      teamName: "Beta",
    });
    const challengeB = signChallenge(enrolledKeys.privateKey, {
      ...baseClaims,
      jti: "challenge-b",
      approvalId: "approval-b",
      teamId: teamC,
      teamName: "Gamma",
    });
    const forgedChallenge = signChallenge(wrongKeys.privateKey, {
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
    const enrolledKeys = NodeCrypto.generateKeyPairSync("ed25519");
    const enrolledPublicPem = enrolledKeys.publicKey.export({
      type: "spki",
      format: "pem",
    }) as string;
    const signChallenge = (approvalId: string, jti: string) => {
      const header = Buffer.from(
        JSON.stringify({ alg: "EdDSA", typ: TEAM_HOST_LINK_CHALLENGE_TYP }),
      ).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({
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
      ).toString("base64url");
      const signature = NodeCrypto.sign(
        null,
        Buffer.from(`${header}.${payload}`),
        enrolledKeys.privateKey,
      ).toString("base64url");
      return Redacted.make(`${header}.${payload}.${signature}`);
    };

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
        challenge: signChallenge("approval-conflict", "jti-conflict"),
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
});
