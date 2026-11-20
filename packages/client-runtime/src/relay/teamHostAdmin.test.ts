import { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_CHALLENGE_TYP,
  teamHostEnvironmentAudience,
} from "@t3tools/contracts/teamHostAccess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { executeAtomQuery, squashAtomCommandFailure } from "../state/runtime.ts";
import { managedRelaySessionAtom } from "./managedRelayState.ts";
import {
  createTeamHostAdminController,
  createTeamHostRelayAdmin,
  TeamHostAdminError,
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
});
