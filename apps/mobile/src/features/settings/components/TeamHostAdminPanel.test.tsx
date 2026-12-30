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
import * as nativeTranslations from "gt-react-native";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const buttons = vi.hoisted(() => new Map<string, { disabled?: boolean; onPress?: () => void }>());

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
  }) => <span data-role={accessibilityRole}>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    editable,
  }: {
    accessibilityLabel?: string;
    editable?: boolean;
  }) => <input aria-label={accessibilityLabel} disabled={editable === false} readOnly />,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => {
    buttons.set(label, { disabled, onPress });
    return (
      <button type="button" disabled={disabled} onClick={onPress}>
        {label}
      </button>
    );
  },
}));
vi.mock("../../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: () => null,
}));
vi.mock("../../../lib/copyTextWithHaptic", () => ({
  copyTextWithHaptic: vi.fn(async () => {}),
}));

import { TeamHostAdminPanel } from "./TeamHostAdminPanel";
import { TeamHostRows } from "./TeamHostRows";

const environmentId = EnvironmentId.make("shared-host");
const teamA = "11111111-1111-4111-8111-111111111111";
const teamB = "22222222-2222-4222-8222-222222222222";
const enrollmentId = "enrollment-1";

function makeController(initial: Partial<TeamHostAdminState>): TeamHostAdminController {
  const snapshot: TeamHostAdminState = {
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
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => true,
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
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  buttons.clear();
});

afterEach(() => {
  act(() => root.unmount());
});

describe("mobile TeamHostAdminPanel and TeamHostRows", () => {
  it("shows the challenged team name and visibility notice before approval confirmation", () => {
    const visibility = teamHostLinkVisibilityNotice({
      teamId: teamB,
      teamName: "Beta",
      profile: "trusted-operator",
    });
    const controller = makeController({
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

    act(() =>
      root.render(
        <TeamHostAdminPanel
          controller={controller}
          hosts={hosts}
          users={null}
          onLoadUsers={() => {}}
        />,
      ),
    );

    expect(container.textContent).toContain("ID 222222");
    expect(container.textContent).toContain("\u2068Beta\u2069");
    expect(buttons.get("Approve access")?.disabled).toBe(false);
    act(() => buttons.get("Approve access")?.onPress?.());
    expect(controller.approveLinkOnHost).toHaveBeenCalledExactlyOnceWith({
      approvalId: "approval-b-1",
      challengeId: "challenge-b-1",
    });
  });

  it("disables team-admin controls for a member and shows partial detach alerts", () => {
    const controller = makeController({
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

    act(() =>
      root.render(
        <TeamHostAdminPanel
          controller={controller}
          hosts={hosts}
          users={null}
          onLoadUsers={() => {}}
        />,
      ),
    );

    expect(buttons.get("Start link")?.disabled).toBe(true);
    expect(buttons.get("Detach team")?.disabled).toBe(true);
    expect(buttons.has("\u2068Beta\u2069 · ID 222222 · Member")).toBe(true);
    expect(container.textContent).toContain("Team servers linked to \u2068Beta\u2069 · ID 222222");
    expect(container.textContent).toContain("Partial detach for \u2068Beta\u2069 · ID 222222.");
    expect(container.textContent).toContain("Relay: stopped new access.");
    expect(container.textContent).toContain(
      "Host: failed. Active sessions may continue until their lease expires.",
    );
  });

  it("groups multi-team member rows by team and omits team chrome for a single team", () => {
    const connect = vi.fn();
    const connectAll = vi.fn();
    const baseRow = {
      enrollmentId,
      label: "Lab Host",
      origins: ["https://host.example.test"],
      origin: null,
      assignedProfile: "viewer" as const,
      activeProfile: null,
      open: false,
      phase: "available" as const,
    };
    const multiView: TeamHostDirectoryView = {
      status: "ready",
      multiTeam: true,
      rows: [
        {
          ...baseRow,
          key: `${teamA}/${enrollmentId}`,
          teamId: teamA,
          teamLabel: { name: "Alpha", disambiguator: "111111" },
          approvalId: null,
        },
        {
          ...baseRow,
          key: `${teamB}/${enrollmentId}`,
          teamId: teamB,
          teamLabel: { name: "Beta", disambiguator: "222222" },
          approvalId: "approval-b-1",
          phase: "proof-invalid",
        },
      ],
      refresh: () => {},
      connect,
      connectAll,
      disconnect: () => {},
      open: () => {},
    };

    const resolved: string[] = [];
    const record = <Value,>(value: Value): Value => {
      if (typeof value === "string") resolved.push(value);
      return value;
    };
    using _gt = vi
      .spyOn(nativeTranslations, "useGT")
      .mockReturnValue((message, options) =>
        record(nativeTranslations.gtFallback(message, options)),
      );
    using _messages = vi
      .spyOn(nativeTranslations, "useMessages")
      .mockReturnValue((message, options) =>
        record(nativeTranslations.mFallback(message, options)),
      );
    act(() => root.render(<TeamHostRows view={multiView} />));
    expect(container.textContent).toContain("\u2068Alpha\u2069 · ID 111111");
    expect(container.textContent).toContain("\u2068Beta\u2069 · ID 222222");
    const proofInvalid =
      "Device proof was rejected. Refresh team servers and reconnect to try again.";
    const relayInternal =
      "The relay reported an internal error. Refresh team servers and try again.";
    const statuses = new Set(["Disconnected", proofInvalid, relayInternal]);
    expect(resolved.filter((value) => statuses.has(value))).toEqual(["Disconnected", proofInvalid]);
    act(() => buttons.get("Connect all (2)")!.onPress!());
    expect(connectAll).toHaveBeenCalledOnce();

    const singleView: TeamHostDirectoryView = {
      ...multiView,
      multiTeam: false,
      rows: [{ ...multiView.rows[0]!, phase: "connecting" }],
    };
    act(() => root.render(<TeamHostRows view={singleView} />));
    expect(container.textContent).not.toContain("Alpha");
    expect(container.textContent).not.toContain("Connect all");
    expect(container.textContent).toContain("Lab Host");
  });

  it("shows hosts by installation with archived anchor, disables immediately without Alert.alert, paginates, and hides when role is lost", async () => {
    const { Alert } = await import("react-native");
    vi.mocked(Alert.alert).mockClear();

    const controller = makeController({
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

    act(() =>
      root.render(
        <TeamHostAdminPanel
          controller={controller}
          hosts={hosts}
          users={null}
          onLoadUsers={() => {}}
        />,
      ),
    );

    expect(container.textContent).toContain("Team servers in this installation");
    expect(container.textContent).toContain("\u2068Alpha\u2069");
    expect(container.textContent).toContain("ID 111111");
    expect(container.textContent).toContain("Archived");
    expect(container.textContent).toContain("\u2068Beta\u2069");
    expect(container.textContent).toContain("ID 222222");
    expect(container.textContent).toContain(
      "Stops every team's access to this machine through the relay.",
    );

    act(() => buttons.get("Disable relay access")?.onPress?.());
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(controller.disable).toHaveBeenCalledExactlyOnceWith(enrollmentId, 2);

    act(() => buttons.get("Load more team servers")?.onPress?.());
    expect(controller.loadMoreInstallationHosts).toHaveBeenCalledOnce();

    // Role gone: list and disable control leave while refusal message stays visible.
    buttons.clear();
    const deniedController = makeController({
      isInstallationAdmin: true,
      multiTeamSupported: true,
      teams: [{ id: teamB, name: "Beta", archivedAt: null, legacyDefault: false, role: "admin" }],
      selectedTeamId: teamB,
      environmentId: null,
      selectedEnrollmentId: null,
      enrollments: [],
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
    act(() =>
      root.render(
        <TeamHostAdminPanel
          controller={deniedController}
          hosts={hosts}
          users={null}
          onLoadUsers={() => {}}
        />,
      ),
    );

    expect(container.textContent).not.toContain("Team servers in this installation");
    expect(buttons.has("Disable relay access")).toBe(false);
    expect(container.textContent).toContain("no longer have installation administrator access");
  });
});
