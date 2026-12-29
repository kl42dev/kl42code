import type {
  TeamHostAdminController,
  TeamHostAdminState,
} from "@t3tools/client-runtime/relay/team-host-admin";
import type { TeamHostDirectoryView } from "@t3tools/client-runtime/relay/team-host-settings";
import { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_PERMISSIONS,
  teamHostLinkVisibilityNotice,
} from "@t3tools/contracts/teamHostAccess";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TeamHostAdminPanel } from "./TeamHostAdminPanel";
import { TeamHostRows } from "./TeamHostRows";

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
    installationHosts: null,
    installationHostsNextCursor: null,
    installationHostsError: null,
    installationHostsDenied: false,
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
    disableResult: null,
    selectionResetCount: 0,
    ...initial,
  };
  const controller: TeamHostAdminController = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: vi.fn(async () => {}),
    loadMoreInstallationHosts: vi.fn(async () => {}),
    selectTeam: vi.fn(async () => {}),
    select: vi.fn(async () => {}),
    selectEnrollment: vi.fn(async () => {}),
    cancelReview: vi.fn(),
    clearHostLinkReview: vi.fn(),
    clearDetachResult: vi.fn(),
    clearDisableResult: vi.fn(),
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

    await expect
      .element(screen.getByRole("note"))
      .toHaveTextContent(visibility.summary.replace(' "Beta"', ' "Beta · ID 222222"'));
    await expect.element(screen.getByText("Beta", { exact: true }).nth(1)).toBeVisible();
    await expect.element(screen.getByText("ID 222222", { exact: true }).last()).toBeVisible();
    const approveButton = screen.getByRole("button", { name: "Approve access" });
    await expect.element(approveButton).toBeEnabled();
    await userEvent.click(approveButton);
    expect(controller.approveLinkOnHost).toHaveBeenCalledExactlyOnceWith({
      approvalId: "approval-b-1",
      challengeId: "challenge-b-1",
    });
  });

  it("distinguishes same-name teams and a team named after a formatted label", async () => {
    const alpha = {
      id: teamA,
      name: "Alpha",
      archivedAt: null,
      legacyDefault: false,
      role: "admin",
    } as const;
    const { controller } = makeController({
      teams: [
        alpha,
        { ...alpha, id: "111111bb-2222-4222-8222-222222222222" },
        { ...alpha, id: "33333333-3333-4333-8333-333333333333", name: "Alpha · ID 111111" },
      ],
      selectedTeamId: teamA,
    });
    // The panel takes controller props and does not use route data.
    await using screen = await render(
      <TeamHostAdminPanel
        controller={controller}
        hosts={new Map()}
        users={null}
        onLoadUsers={() => {}}
      />,
      { router: false },
    );
    for (const name of [
      "Alpha · ID 1111111",
      "Alpha · ID 111111b",
      "Alpha · ID 111111 · ID 333333",
    ]) {
      await expect
        .element(screen.getByRole("button", { name: `${name} · Team administrator` }))
        .toBeVisible();
    }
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
        teamLabel: { name: "Beta", disambiguator: "222222" },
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

    expect(
      screen.getByRole("button", { name: "Beta · ID 222222 · Member" }).query(),
    ).not.toBeNull();
    expect(
      screen
        .getByRole("heading", { name: "Team servers linked to \u2068Beta\u2069 · ID 222222" })
        .query(),
    ).not.toBeNull();
    await expect
      .element(
        screen.getByText(
          "You are a member of team \u2068Beta\u2069 · ID 222222. Only team administrators can link team servers or manage grants for this team.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByLabelText("Host enrollment ID")).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Start link" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Detach team" })).toBeDisabled();
    const alert = screen.getByRole("alert");
    await expect
      .element(alert.getByText("Partial detach for \u2068Beta\u2069 · ID 222222."))
      .toBeVisible();
    await expect.element(alert.getByText("Relay: stopped new access.")).toBeVisible();
    await expect
      .element(
        alert.getByText("Host: failed. Active sessions may continue until their lease expires."),
      )
      .toBeVisible();
  });

  it("shows stable team IDs, isolates a 128-character team name, keeps the approve action within 360 px, and states copy expiry truthfully", async () => {
    await page.viewport(360, 900);
    const longName = "X".repeat(128);
    const visibility = teamHostLinkVisibilityNotice({
      teamId: teamB,
      teamName: longName,
      profile: "trusted-operator",
    });
    const { controller } = makeController({
      teams: [
        { id: teamA, name: longName, archivedAt: null, legacyDefault: true, role: "admin" },
        { id: teamB, name: longName, archivedAt: null, legacyDefault: false, role: "admin" },
      ],
      selectedTeamId: teamB,
      pendingLink: {
        teamId: teamB,
        teamName: longName,
        enrollmentId,
        environmentId,
        approvalId: "approval-b-1",
        profile: "trusted-operator",
        challengeExpiresAt: "2026-11-23T12:00:00.000Z",
        visibility,
        hostApproved: false,
      },
      hostLinkReview: {
        enrollmentId,
        environmentId,
        teamId: teamB,
        teamName: longName,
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
      <div className="w-[360px] max-w-full overflow-x-hidden p-2">
        <TeamHostAdminPanel
          controller={controller}
          hosts={hosts}
          users={null}
          onLoadUsers={() => {}}
        />
      </div>,
      { router: false },
    );

    const approveButton = screen.getByRole("button", { name: "Approve access" });
    await expect.element(approveButton).toBeVisible();
    const approveRect = approveButton.element().getBoundingClientRect();
    expect(approveRect.right).toBeLessThanOrEqual(360);

    // Review shows isolated team name (<bdi>) and stable short team ID · ID 222222.
    const bdiElements = Array.from(screen.container.querySelectorAll("bdi"));
    expect(bdiElements.some((el) => el.textContent === longName)).toBe(true);
    expect(screen.container.textContent).toContain("ID 222222");
    expect(screen.container.textContent).toContain("ID 111111");

    expect(screen.container.textContent).toContain("expire at the time shown above");
    expect(screen.container.textContent).toContain("each work once");
    expect(screen.getByText("2026-11-23T12:00:00.000Z", { exact: true }).all()).toHaveLength(2);

    // No button overflows the 360px viewport.
    for (const button of Array.from(screen.container.querySelectorAll("button"))) {
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(360);
    }
  });

  it.each([1, 2])(
    "clears the pasted proof and challenge copy feedback with %i team(s)",
    async (count) => {
      const opportunity = {
        teamId: teamB,
        teamName: "Beta",
        enrollmentId,
        environmentId,
        approvalId: "approval-one",
        profile: "viewer" as const,
        challengeExpiresAt: "2026-11-23T12:00:00.000Z",
        visibility: teamHostLinkVisibilityNotice({
          teamId: teamB,
          teamName: "Beta",
          profile: "viewer",
        }),
        hostApproved: false,
      };
      const beta = {
        id: teamB,
        name: "Beta",
        archivedAt: null,
        legacyDefault: false,
        role: "admin",
      } as const;
      const { controller, setState } = makeController({
        teams: count === 1 ? [beta] : [{ ...beta, id: teamA, name: "Alpha" }, beta],
        host: null,
        pendingLink: opportunity,
      });
      vi.mocked(controller.readPendingLinkChallenge).mockReturnValue("fixture-challenge");
      // The fixture supplies the controller without routing.
      await using screen = await render(
        <TeamHostAdminPanel
          controller={controller}
          hosts={new Map()}
          users={null}
          onLoadUsers={() => {}}
        />,
        { router: false },
      );
      using clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
      const proof = screen.getByRole("textbox", { name: "Host approval proof" });
      const copyChallenge = screen.getByRole("button", { name: "Copy link challenge" });
      await userEvent.fill(proof, "fixture-value");
      await copyChallenge.click();
      await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
      expect(clipboard).toHaveBeenCalledTimes(1);
      await screen.getByRole("button", { name: "Cancel pending link" }).click();
      setState({ pendingLink: null });
      await expect.element(proof).not.toBeInTheDocument();
      setState({ pendingLink: { ...opportunity, approvalId: "approval-two" } });
      await expect.element(proof).toBeVisible();
      expect((proof.element() as HTMLTextAreaElement).value.length).toBe(0);
      await expect.element(copyChallenge).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Complete link on relay" }))
        .toBeDisabled();
    },
  );

  it("clears proof copy feedback when a new challenge replaces the reviewed one", async () => {
    const review = {
      enrollmentId,
      environmentId,
      teamId: teamB,
      teamName: "Beta",
      approvalId: "approval-b-1",
      challengeId: "challenge-b-1",
      profile: "viewer" as const,
      challengeExpiresAt: "2026-11-23T12:00:00.000Z",
      visibility: teamHostLinkVisibilityNotice({
        teamId: teamB,
        teamName: "Beta",
        profile: "viewer",
      }),
      fromThisSession: false,
      approvedProofReady: true,
    };
    const { controller, setState } = makeController({ hostLinkReview: review });
    vi.mocked(controller.readHostApprovalProof).mockReturnValue("fixture-proof");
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
    // The fixture supplies the controller without routing.
    await using screen = await render(
      <TeamHostAdminPanel
        controller={controller}
        hosts={hosts}
        users={null}
        onLoadUsers={() => {}}
      />,
      { router: false },
    );
    using clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const copyProof = screen.getByRole("button", { name: "Copy host approval proof" });
    await copyProof.click();
    const copied = screen.getByRole("button", { name: "Copied" });
    await expect.element(copied).toBeVisible();
    expect(clipboard).toHaveBeenCalledTimes(1);
    setState({
      hostLinkReview: { ...review, approvalId: "approval-b-2", challengeId: "challenge-b-2" },
    });
    await expect.element(screen.getByText("approval-b-2", { exact: true })).toBeVisible();
    expect(copied.query()).toBeNull();
    await expect.element(copyProof).toBeVisible();
  });

  it("keeps link management collapsed for a single-team host without extra links and hides it on older relays", async () => {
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
    const singleTeam = makeController({
      isInstallationAdmin: true,
      multiTeamSupported: true,
      teams: [{ id: teamA, name: "Alpha", archivedAt: null, legacyDefault: true, role: "admin" }],
      selectedTeamId: teamA,
      teamLinks: [
        {
          teamId: teamA,
          environmentId,
          enrollmentId,
          approvalId: null,
          profile: "trusted-operator",
          permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
        },
      ],
    });

    // Panel uses only controller props and renders standalone without router context.
    await using screen = await render(
      <TeamHostAdminPanel
        controller={singleTeam.controller}
        hosts={hosts}
        users={null}
        onLoadUsers={() => {}}
      />,
      { router: false },
    );

    expect(screen.container.textContent).not.toContain("Linked teams on this host");
    expect(screen.container.textContent).not.toContain("Approve an additional team");
    expect(screen.container.textContent).not.toContain("Link a team server");

    const toggle = screen.getByRole("button", { name: "Additional team links" });
    await expect.element(toggle).toBeVisible();
    await userEvent.click(toggle);
    await expect.element(screen.getByText("Linked teams on this host")).toBeVisible();
    await expect.element(screen.getByText("Approve an additional team")).toBeVisible();
  });

  it("shows hosts by installation with archived labels, disables immediately without confirmation, paginates, and hides when role is lost", async () => {
    await page.viewport(360, 900);
    const { controller, setState } = makeController({
      isInstallationAdmin: true,
      multiTeamSupported: true,
      teams: [{ id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" }],
      selectedTeamId: teamB,
      environmentId: null,
      selectedEnrollmentId: null,
      enrollments: [],
      installationHosts: [
        {
          enrollmentId,
          environmentId,
          status: "active",
          revision: 2,
          anchorTeam: { teamId: teamA, name: "Alpha", archived: true },
          links: [
            { teamId: teamA, name: "Alpha", archived: true, approvalId: null },
            { teamId: teamB, name: "Beta", archived: false, approvalId: "approval-b-1" },
          ],
        },
      ],
      installationHostsNextCursor: enrollmentId,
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
      <div className="w-[360px] max-w-full overflow-x-hidden p-2">
        <TeamHostAdminPanel
          controller={controller}
          hosts={hosts}
          users={null}
          onLoadUsers={() => {}}
        />
      </div>,
      { router: false },
    );

    await expect.element(screen.getByText("Team servers in this installation")).toBeVisible();
    expect(screen.container.textContent).toContain("Alpha");
    expect(screen.container.textContent).toContain("ID 111111");
    expect(screen.container.textContent).toContain("Archived");
    expect(screen.container.textContent).toContain("Beta");
    expect(screen.container.textContent).toContain("ID 222222");
    await expect
      .element(screen.getByText("Stops every team's access to this machine through the relay."))
      .toBeVisible();

    const disableButton = screen.getByRole("button", { name: "Disable relay access" });
    await expect.element(disableButton).toBeEnabled();
    await userEvent.click(disableButton);
    expect(controller.disable).toHaveBeenCalledExactlyOnceWith(enrollmentId, 2);

    const loadMoreButton = screen.getByRole("button", { name: "Load more team servers" });
    await userEvent.click(loadMoreButton);
    expect(controller.loadMoreInstallationHosts).toHaveBeenCalledOnce();

    for (const button of Array.from(screen.container.querySelectorAll("button"))) {
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(360);
    }

    // Stale revision result is shown clearly.
    setState({
      disableResult: {
        enrollmentId,
        environmentId,
        status: "staleVersion",
        error: "staleVersion",
        listReloaded: true,
      },
    });
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Could not disable Lab Host because its enrollment changed. The host list has been reloaded. Review the current state before trying again.",
      );

    setState({
      installationHosts: null,
      disableResult: {
        enrollmentId,
        environmentId,
        status: "staleVersion",
        error: "staleVersion",
        listReloaded: false,
      },
    });
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Could not disable Lab Host because its enrollment changed. The host list could not be reloaded. Refresh to try again.",
      );

    // Role gone: list and disable control leave while refusal message stays visible.
    setState({
      installationHosts: null,
      installationHostsNextCursor: null,
      installationHostsDenied: true,
      disableResult: {
        enrollmentId,
        environmentId,
        status: "permissionDenied",
        error: "permissionDenied",
      },
    });
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Could not disable Lab Host because you no longer have installation administrator access.",
      );
    await expect
      .element(screen.getByText("Team servers in this installation"))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Disable relay access" }))
      .not.toBeInTheDocument();

    // Non-installation team admin and older relay never render Team servers in this installation.
    setState({
      isInstallationAdmin: false,
      installationHostsDenied: false,
      disableResult: null,
      installationHosts: [
        {
          enrollmentId,
          environmentId,
          status: "active",
          revision: 2,
          anchorTeam: { teamId: teamA, name: "Alpha", archived: true },
          links: [{ teamId: teamA, name: "Alpha", archived: true, approvalId: null }],
        },
      ],
    });
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Team servers in this installation"))
      .not.toBeInTheDocument();

    setState({
      isInstallationAdmin: true,
      multiTeamSupported: false,
    });
    await expect
      .element(screen.getByText("Team servers in this installation"))
      .not.toBeInTheDocument();
  });
});

it("offers to connect only the team servers that are not already open or retrying", async () => {
  const connectAll = vi.fn();
  const hosts = (["available", "connected", "retrying", "denied"] as const).map((phase) => ({
    key: phase,
    teamId: teamA,
    teamLabel: { name: "Alpha", disambiguator: "111111" },
    enrollmentId: phase,
    approvalId: null,
    label: phase,
    origins: ["https://host.example.test"],
    origin: null,
    assignedProfile: "viewer" as const,
    activeProfile: null,
    open: phase === "connected",
    phase,
  }));
  const view = (rows: TeamHostDirectoryView["rows"]): TeamHostDirectoryView => ({
    status: "ready",
    multiTeam: false,
    rows,
    refresh: () => {},
    connect: () => {},
    connectAll,
    disconnect: () => {},
    open: () => {},
  });
  await using screen = await render(<TeamHostRows view={view(hosts)} />);
  await screen.getByRole("button", { name: "Connect all (2)" }).click();
  expect(connectAll).toHaveBeenCalledOnce();
  await screen.rerender(<TeamHostRows view={view([hosts[1]!])} />);
  expect(screen.getByRole("button", { name: /Connect all/u }).query()).toBeNull();
});
