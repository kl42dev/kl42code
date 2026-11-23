import type {
  TeamHostAdminController,
  TeamHostAdminState,
} from "@t3tools/client-runtime/relay/team-host-admin";
import { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_PERMISSIONS,
  teamHostLinkVisibilityNotice,
} from "@t3tools/contracts/teamHostAccess";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TeamHostAdminPanel } from "./TeamHostAdminPanel";

const environmentId = EnvironmentId.make("shared-host");
const teamA = "11111111-1111-4111-8111-111111111111";
const teamB = "22222222-2222-4222-8222-222222222222";
const enrollmentId = "enrollment-1";

function makeController(initial: Partial<TeamHostAdminState>) {
  const listeners = new Set<() => void>();
  let snapshot: TeamHostAdminState = {
    busy: false,
    isInstallationAdmin: false,
    multiTeamSupported: true,
    teams: [
      { id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" },
      { id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "member" },
    ],
    selectedTeamId: teamB,
    teamLinks: [],
    teamMembers: null,
    environmentId,
    selectedEnrollmentId: enrollmentId,
    enrollments: null,
    relayError: null,
    host: {
      enrollment: {
        teamId: teamA,
        environmentId,
        enrollmentId,
        relayIssuer: "https://connect.example.test",
        relaySigningPublicKey: "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n",
        origins: ["https://host.example.test"],
        profile: "trusted-operator",
        permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
      },
      hostKeyThumbprint: "a".repeat(43),
      links: [],
    },
    hostSupportsLinkApproval: true,
    hostError: null,
    grants: null,
    grantsApprovalId: null,
    grantError: null,
    review: null,
    pendingLink: null,
    hostLinkReview: null,
    detachResult: null,
    ...initial,
  };
  const controller: TeamHostAdminController = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: vi.fn(async () => {}),
    selectTeam: vi.fn(async () => {}),
    select: vi.fn(async () => {}),
    selectEnrollment: vi.fn(async () => {}),
    cancelReview: vi.fn(),
    clearHostLinkReview: vi.fn(),
    clearDetachResult: vi.fn(),
    readPendingLinkChallenge: vi.fn(() => null),
    readHostApprovalProof: vi.fn(() => null),
    begin: vi.fn(async () => {}),
    accept: vi.fn(async () => {}),
    complete: vi.fn(async () => {}),
    disable: vi.fn(async () => {}),
    unlink: vi.fn(async () => {}),
    startLink: vi.fn(async () => {}),
    reviewLinkChallenge: vi.fn(async () => {}),
    approveLinkOnHost: vi.fn(async () => {}),
    completeLink: vi.fn(async () => {}),
    cancelPendingLink: vi.fn(async () => {}),
    detachLink: vi.fn(async () => {}),
    setGrant: vi.fn(async () => {}),
  };
  return {
    controller,
    setState: (patch: Partial<TeamHostAdminState>) => {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    },
  };
}

describe("TeamHostAdminPanel", () => {
  it("shows the challenged team name and host visibility notice before confirming approval", async () => {
    const visibility = teamHostLinkVisibilityNotice({
      teamId: teamB,
      teamName: "Beta",
      profile: "trusted-operator",
    });
    const { controller } = makeController({
      hostLinkReview: {
        enrollmentId,
        environmentId,
        teamId: teamB,
        teamName: "Beta",
        approvalId: "approval-b-1",
        challengeId: "challenge-b-1",
        profile: "trusted-operator",
        challengeExpiresAt: "2026-11-23T12:00:00.000Z",
        visibility,
        fromThisSession: false,
        approvedProofReady: false,
      },
    });
    const hosts = new Map([
      [
        environmentId,
        {
          label: "Lab Host",
          canApproveViewer: true,
          canApproveOperator: true,
          supportsLinkApproval: true,
        },
      ],
    ]);

    // Panel uses only controller props and renders standalone without router context.
    await using screen = await render(
      <TeamHostAdminPanel
        controller={controller}
        hosts={hosts}
        users={null}
        onLoadUsers={() => {}}
      />,
      { router: false },
    );

    await expect.element(screen.getByRole("note")).toHaveTextContent(visibility.summary);
    await expect.element(screen.getByText("Beta", { exact: true })).toBeVisible();
    const approveButton = screen.getByRole("button", { name: "Approve Beta on host" });
    await expect.element(approveButton).toBeEnabled();
    await userEvent.click(approveButton);
    expect(controller.approveLinkOnHost).toHaveBeenCalledExactlyOnceWith({
      approvalId: "approval-b-1",
      challengeId: "challenge-b-1",
    });
  });

  it("disables team-admin controls for a non-administrator and surfaces partial detach alerts", async () => {
    const { controller } = makeController({
      selectedTeamId: teamB,
      teamLinks: [
        {
          teamId: teamB,
          environmentId,
          enrollmentId,
          approvalId: "approval-b-1",
          profile: "viewer",
          permissions: TEAM_HOST_PERMISSIONS.viewer,
        },
      ],
      detachResult: {
        teamId: teamB,
        teamName: "Beta",
        enrollmentId,
        relay: "detached",
        host: "failed",
        hostError: "unavailable",
      },
    });
    const hosts = new Map([
      [
        environmentId,
        {
          label: "Lab Host",
          canApproveViewer: true,
          canApproveOperator: false,
          supportsLinkApproval: true,
        },
      ],
    ]);

    // Panel uses only controller props and renders standalone without router context.
    await using screen = await render(
      <TeamHostAdminPanel
        controller={controller}
        hosts={hosts}
        users={null}
        onLoadUsers={() => {}}
      />,
      { router: false },
    );

    await expect
      .element(
        screen.getByText(
          "You are a member of Beta. Only team administrators can link hosts or manage grants for this team.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByLabelText("Host enrollment ID")).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Start link for Beta" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Detach team" })).toBeDisabled();
    const alert = screen.getByRole("alert");
    await expect.element(alert.getByText("Partial detach for Beta.")).toBeVisible();
    await expect.element(alert.getByText("Relay: stopped new access.")).toBeVisible();
    await expect
      .element(
        alert.getByText("Host: failed. Active sessions may continue until their lease expires."),
      )
      .toBeVisible();
  });
});
