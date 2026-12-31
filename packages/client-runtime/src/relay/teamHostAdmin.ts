import { wsConnectTeamLabels, type WsConnectTeamLabel } from "./wsConnectTeamLabels.ts";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  TeamHostEnrollment,
  teamHostAllowsProfile,
  teamHostEnvironmentAudience,
  teamHostLinkVisibilityNotice,
  TeamHostOrigins,
  type TeamHostApproveLinkRequest,
  type TeamHostApproveLinkResult,
  type TeamHostDetachLinkRequest,
  type TeamHostConfirmRequest,
  type TeamHostDetachLinkResult,
  type TeamHostLinkChallengeClaims,
  type TeamHostSharedVisibilityNotice,
  type TeamHostState,
} from "@t3tools/contracts/teamHostAccess";
import {
  type TeamHostAdminHostPage,
  type TeamHostAdminListQuery,
  type TeamHostCompleteEnrollmentRequest,
  type TeamHostCompleteLinkResponse,
  type TeamHostDetachLinkResponse,
  type TeamHostDisabledHost,
  type TeamHostEnrollmentRecord,
  type TeamHostGrant,
  type TeamHostPutGrantRequest,
  type TeamHostPutScopedGrantRequest,
  type TeamHostRelayProfile,
  type TeamHostScopedDirectory,
  type TeamHostScopedGrant,
  type TeamHostStartEnrollmentResponse,
  type TeamHostStartLinkResponse,
} from "@t3tools/contracts/teamHostRelay";
import type {
  WsConnectAdminUser,
  WsConnectCapabilities,
  WsConnectMyTeam,
  WsConnectTeamMember,
} from "@t3tools/contracts/wsConnectAuth";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";

import { teamHostScopeKey } from "../connection/teamHostConnections.ts";
import {
  readTeamHostChallenge,
  readTeamHostLinkChallenge,
  readTeamHostRelayErrorCode,
  readTeamHostRelayHttpStatus,
  verifyTeamHostLinkChallenge,
} from "./teamHostAdminRelay.ts";
import {
  createTeamHostAdminScope,
  readTeamHostAdminSession,
  readTeamHostScopeSession,
  TeamHostAdminScopeError,
} from "./teamHostAdminScope.ts";
import {
  teamHostDetachOutcomeAtom,
  wsConnectAccountAtom,
  wsConnectInstallationAdminAtom,
  wsConnectMyTeamsAtom,
} from "./wsConnectSession.ts";

export { teamHostScopeSessionAtom } from "./teamHostAdminScope.ts";
export { createTeamHostRelayAdmin } from "./teamHostAdminRelay.ts";
export {
  createTeamHostAdminEnvironmentAccess,
  createTeamHostTrustedAdmin,
} from "./teamHostAdminEnvironment.ts";

export type TeamHostAdminProfile = TeamHostRelayProfile;
export type TeamHostScopedLink = NonNullable<TeamHostScopedDirectory["links"]>[number];
export type TeamHostAdminHost = TeamHostAdminHostPage["hosts"][number];
export type TeamHostGrantTarget = Pick<WsConnectAdminUser, "userId" | "enabled">;

export function splitInstallationHostTeams(host: TeamHostAdminHost): {
  readonly anchor: TeamHostAdminHost["anchorTeam"];
  readonly extraLinks: ReadonlyArray<TeamHostAdminHost["links"][number]>;
} {
  const seen = new Set<string>([host.anchorTeam.teamId]);
  const extraLinks: Array<TeamHostAdminHost["links"][number]> = [];
  for (const link of host.links) {
    if (seen.has(link.teamId)) continue;
    seen.add(link.teamId);
    extraLinks.push(link);
  }
  return { anchor: host.anchorTeam, extraLinks };
}

export function shouldShowInstallationHostsSection(
  state: Pick<
    TeamHostAdminState,
    | "multiTeamSupported"
    | "isInstallationAdmin"
    | "installationHosts"
    | "installationHostsError"
    | "installationHostsDenied"
  >,
): boolean {
  return (
    state.multiTeamSupported &&
    state.isInstallationAdmin &&
    !state.installationHostsDenied &&
    (state.installationHosts !== null || state.installationHostsError !== null)
  );
}

export function canDisableInstallationHost(
  host: TeamHostAdminHost,
  isInstallationAdmin: boolean,
  installationHostsDenied: boolean,
): boolean {
  return isInstallationAdmin && !installationHostsDenied && host.status !== "disabled";
}

function mergeInstallationHostsPage(
  existing: ReadonlyArray<TeamHostAdminHost>,
  incoming: ReadonlyArray<TeamHostAdminHost>,
): ReadonlyArray<TeamHostAdminHost> {
  const byId = new Map<string, TeamHostAdminHost>();
  for (const host of existing) byId.set(host.enrollmentId, host);
  for (const host of incoming) byId.set(host.enrollmentId, host);
  return [...byId.values()];
}

export function splitTeamHostVisibilitySummary(
  summary: string,
  teamName: string,
): { readonly before: string; readonly name: string; readonly after: string } | null {
  const quoted = `"${teamName}"`;
  const index = summary.indexOf(quoted);
  if (index === -1) return null;
  return {
    before: summary.slice(0, index + 1),
    name: teamName,
    after: summary.slice(index + 1 + teamName.length),
  };
}

export function classifyLinkTargetSupport(input: {
  readonly enrollmentId: string;
  readonly installedEnrollmentId: string | null;
  readonly hostSupportsLinkApproval: boolean;
  readonly knownEnvironmentId: EnvironmentId | null;
  readonly hosts: ReadonlyMap<EnvironmentId, { readonly supportsLinkApproval?: boolean }>;
}): "empty" | "supported" | "unsupported" | "unknown" {
  const trimmed = input.enrollmentId.trim();
  if (trimmed.length === 0) return "empty";
  if (input.installedEnrollmentId === trimmed) {
    return input.hostSupportsLinkApproval ? "supported" : "unsupported";
  }
  if (input.knownEnvironmentId !== null) {
    const known = input.hosts.get(input.knownEnvironmentId);
    if (known !== undefined) {
      return known.supportsLinkApproval === true ? "supported" : "unsupported";
    }
  }
  return "unknown";
}

export function deriveTeamHostLinkPanelVisibility(input: {
  readonly multiTeamSupported: boolean;
  readonly teamCount: number;
  readonly hasActiveTeam: boolean;
  readonly hostInstalled: boolean;
  readonly hostApproved: boolean;
  readonly hostSupportsLinkApproval: boolean;
  readonly hostLinksCount: number;
  readonly hasExtraTeamLinks: boolean;
  readonly hasPendingLink: boolean;
  readonly hasHostLinkReview: boolean;
  readonly linkManagementExpanded: boolean;
}) {
  const hasMultipleTeams = input.multiTeamSupported && input.teamCount > 1;
  const hasExtraTeamActivity =
    input.hostLinksCount > 0 ||
    input.hasExtraTeamLinks ||
    input.hasPendingLink ||
    input.hasHostLinkReview;
  const expanded = hasMultipleTeams || hasExtraTeamActivity || input.linkManagementExpanded;
  return {
    showTeamPicker: hasMultipleTeams,
    showTeamLinkSection: input.multiTeamSupported && input.hasActiveTeam && expanded,
    showHostLinkedTeams:
      input.hostInstalled &&
      (input.hostLinksCount > 0 ||
        (input.multiTeamSupported && input.hostSupportsLinkApproval && expanded)),
    showHostLinkApproval:
      input.hostInstalled &&
      input.hostApproved &&
      input.hostSupportsLinkApproval &&
      (input.hasHostLinkReview || (input.multiTeamSupported && expanded)),
    showExpandLinkManagementToggle:
      input.multiTeamSupported &&
      !hasMultipleTeams &&
      !hasExtraTeamActivity &&
      (input.hasActiveTeam || (input.hostInstalled && input.hostSupportsLinkApproval)),
  };
}

interface ApprovedHost {
  readonly origins: ReadonlyArray<string>;
  readonly profile: TeamHostAdminProfile;
}

type RelayChallenge = TeamHostStartEnrollmentResponse & {
  readonly relayKeyThumbprint: string;
};

interface HostAcceptance {
  readonly enrollment: TeamHostEnrollment;
  readonly proof: Redacted.Redacted<string>;
  readonly hostKeyThumbprint: string;
}

type RelayHeaders = { readonly authorization: string };

export interface TeamHostRelayAdmin {
  readonly origin: string;
  readonly capabilities?: () => Promise<WsConnectCapabilities>;
  readonly listMyTeams?: (headers: RelayHeaders) => Promise<ReadonlyArray<WsConnectMyTeam>>;
  readonly listTeamMembers?: (
    headers: RelayHeaders,
    teamId: string,
  ) => Promise<ReadonlyArray<WsConnectTeamMember>>;
  readonly listTeamDirectory?: (
    headers: RelayHeaders,
    teamId: string,
  ) => Promise<TeamHostScopedDirectory>;
  readonly listScopedEnrollments?: (
    headers: RelayHeaders,
    teamId: string,
  ) => Promise<{
    readonly teamId: string;
    readonly enrollments: ReadonlyArray<TeamHostEnrollmentRecord>;
  }>;
  readonly listInstallationHosts?: (
    headers: RelayHeaders,
    query?: TeamHostAdminListQuery,
  ) => Promise<TeamHostAdminHostPage>;
  readonly beginScoped?: (
    headers: RelayHeaders,
    teamId: string,
    environmentId: EnvironmentId,
    expectedRevision: number,
  ) => Promise<RelayChallenge>;
  readonly completeScoped?: (
    headers: RelayHeaders,
    teamId: string,
    enrollmentId: string,
    input: TeamHostCompleteEnrollmentRequest,
  ) => Promise<TeamHostEnrollmentRecord>;
  readonly disableGlobal?: (
    headers: RelayHeaders,
    enrollmentId: string,
    expectedRevision: number,
  ) => Promise<TeamHostDisabledHost>;
  readonly startLink?: (
    headers: RelayHeaders,
    teamId: string,
    enrollmentId: string,
    profile: TeamHostAdminProfile,
  ) => Promise<TeamHostStartLinkResponse>;
  readonly completeLink?: (
    headers: RelayHeaders,
    teamId: string,
    enrollmentId: string,
    proof: Redacted.Redacted<string>,
  ) => Promise<TeamHostCompleteLinkResponse>;
  readonly detachLink?: (
    headers: RelayHeaders,
    teamId: string,
    enrollmentId: string,
  ) => Promise<TeamHostDetachLinkResponse>;
  readonly listScopedGrants?: (
    headers: RelayHeaders,
    teamId: string,
    enrollmentId: string,
  ) => Promise<{
    readonly approvalId: string | null;
    readonly grants: ReadonlyArray<TeamHostScopedGrant>;
  }>;
  readonly setScopedGrant?: (
    headers: RelayHeaders,
    teamId: string,
    enrollmentId: string,
    accountId: string,
    input: TeamHostPutScopedGrantRequest,
  ) => Promise<TeamHostScopedGrant>;
  readonly keyFingerprint?: (pem: string) => Promise<string>;
  readonly list: (headers: RelayHeaders) => Promise<{
    readonly teamId: string;
    readonly enrollments: ReadonlyArray<TeamHostEnrollmentRecord>;
  }>;
  readonly begin: (
    headers: RelayHeaders,
    environmentId: EnvironmentId,
    expectedRevision: number,
  ) => Promise<RelayChallenge>;
  readonly complete: (
    headers: RelayHeaders,
    enrollmentId: string,
    input: TeamHostCompleteEnrollmentRequest,
  ) => Promise<TeamHostEnrollmentRecord>;
  readonly disable: (
    headers: RelayHeaders,
    enrollmentId: string,
    expectedRevision: number,
  ) => Promise<TeamHostEnrollmentRecord>;
  readonly listGrants: (
    headers: RelayHeaders,
    enrollmentId: string,
  ) => Promise<ReadonlyArray<TeamHostGrant>>;
  readonly setGrant: (
    headers: RelayHeaders,
    enrollmentId: string,
    accountId: string,
    input: TeamHostPutGrantRequest,
  ) => Promise<TeamHostGrant>;
  readonly isUnauthorized: (error: unknown) => boolean;
}

export interface TeamHostTrustedAdmin {
  readonly isCurrent: () => boolean;
  readonly canApproveViewer: boolean;
  readonly canApproveOperator: boolean;
  readonly supportsLinkApproval?: boolean;
  readonly status: (assertCurrent: () => void) => Promise<TeamHostState>;
  readonly confirm?: (
    assertCurrent: () => void,
    input: TeamHostConfirmRequest,
  ) => Promise<TeamHostState>;
  readonly accept: (
    assertCurrent: () => void,
    challenge: RelayChallenge,
    approval: ApprovedHost,
    hostKeyThumbprint: string,
  ) => Promise<HostAcceptance>;
  readonly unlink: (assertCurrent: () => void, enrollmentId: string) => Promise<void>;
  readonly approveLink?: (
    assertCurrent: () => void,
    input: TeamHostApproveLinkRequest,
    expectedRelayKeyThumbprint: string,
    expectedChallenge: TeamHostLinkChallengeClaims,
  ) => Promise<TeamHostApproveLinkResult>;
  readonly detachLink?: (
    assertCurrent: () => void,
    input: TeamHostDetachLinkRequest,
  ) => Promise<TeamHostDetachLinkResult>;
}

const TeamHostAdminErrorReason = Schema.Literals([
  "scopeChanged",
  "sessionExpired",
  "hostAdminRequired",
  "unsupportedHost",
  "invalidOrigins",
  "invalidRequest",
  "invalidChallenge",
  "reviewMismatch",
  "linkProofInvalid",
  "staleVersion",
  "profileForbidden",
  "notFound",
  "permissionDenied",
  "unavailable",
]);
export type TeamHostAdminErrorReason = typeof TeamHostAdminErrorReason.Type;

export class TeamHostAdminError extends Schema.TaggedError<TeamHostAdminError>()(
  "TeamHostAdminError",
  { reason: TeamHostAdminErrorReason },
) {}

interface EnrollmentReview extends ApprovedHost {
  readonly environmentId: EnvironmentId;
  readonly enrollmentId: string;
  readonly relayIssuer: string;
  readonly relayKeyThumbprint: string;
  readonly challengeExpiresAt: string;
  readonly hostKeyThumbprint: string;
  readonly hostAccepted: boolean;
}

export interface PendingTeamLink {
  readonly teamId: string;
  readonly teamName: string;
  readonly enrollmentId: string;
  readonly environmentId: EnvironmentId;
  readonly approvalId: string;
  readonly profile: TeamHostAdminProfile;
  readonly challengeExpiresAt: string;
  readonly visibility: TeamHostSharedVisibilityNotice;
  readonly hostApproved: boolean;
}

interface HostLinkApprovalConfirmation {
  readonly approvalId: string;
  readonly challengeId: string;
}

export interface HostLinkApprovalReview {
  readonly enrollmentId: string;
  readonly environmentId: EnvironmentId;
  readonly teamId: string;
  readonly teamName: string;
  readonly approvalId: string;
  readonly challengeId: string;
  readonly profile: TeamHostAdminProfile;
  readonly challengeExpiresAt: string;
  readonly visibility: TeamHostSharedVisibilityNotice;
  readonly fromThisSession: boolean;
  readonly approvedProofReady: boolean;
}

export interface TeamHostDetachOutcome {
  readonly teamId: string;
  readonly teamLabel: WsConnectTeamLabel;
  readonly enrollmentId: string;
  readonly relay: "detached" | "failed" | "skipped";
  readonly host: "detached" | "failed" | "skipped";
  readonly relayError?: TeamHostAdminErrorReason;
  readonly hostError?: TeamHostAdminErrorReason;
}

export interface TeamHostDisableOutcome {
  readonly enrollmentId: string;
  readonly environmentId: EnvironmentId;
  readonly status: "disabled" | "staleVersion" | "permissionDenied" | "failed";
  readonly error?: TeamHostAdminErrorReason;
  readonly listReloaded?: boolean;
}

export interface TeamHostAdminState {
  readonly busy: boolean;
  readonly isInstallationAdmin: boolean;
  readonly multiTeamSupported: boolean;
  readonly teams: ReadonlyArray<WsConnectMyTeam> | null;
  readonly selectedTeamId: string | null;
  readonly teamLinks: ReadonlyArray<TeamHostScopedLink> | null;
  readonly teamMembers: ReadonlyArray<WsConnectTeamMember> | null;
  readonly environmentId: EnvironmentId | null;
  readonly selectedEnrollmentId: string | null;
  readonly enrollments: ReadonlyArray<TeamHostEnrollmentRecord> | null;
  readonly installationHosts: ReadonlyArray<TeamHostAdminHost> | null;
  readonly installationHostsNextCursor: string | null;
  readonly installationHostsError: TeamHostAdminErrorReason | null;
  readonly installationHostsDenied: boolean;
  readonly relayError: TeamHostAdminErrorReason | null;
  readonly host: TeamHostState | null;
  readonly hostSupportsLinkApproval: boolean;
  readonly hostError: TeamHostAdminErrorReason | null;
  readonly grants: ReadonlyArray<TeamHostGrant> | null;
  readonly grantsApprovalId: string | null;
  readonly grantError: TeamHostAdminErrorReason | null;
  readonly review: EnrollmentReview | null;
  readonly pendingLink: PendingTeamLink | null;
  readonly hostLinkReview: HostLinkApprovalReview | null;
  readonly detachResult: TeamHostDetachOutcome | null;
  readonly disableResult: TeamHostDisableOutcome | null;
  readonly selectionResetCount: number;
}

export function teamHostAdminTeamLabels(state: TeamHostAdminState) {
  const { installationHosts, host, teams, pendingLink, hostLinkReview } = state;
  return wsConnectTeamLabels(
    [
      ...(teams ?? []),
      ...(installationHosts ?? []).flatMap(({ anchorTeam, links }) =>
        [anchorTeam, ...links].map(({ teamId, name }) => ({ id: teamId, name })),
      ),
      ...(host?.links ?? []).map(({ teamId, teamName }) => ({ id: teamId, name: teamName })),
      ...[pendingLink, hostLinkReview].flatMap((link) =>
        link ? [{ id: link.teamId, name: link.teamName }] : [],
      ),
    ],
    "always",
  );
}

export type TeamHostAdminController = ReturnType<typeof createTeamHostAdminController>;

const isTeamHostAdminError = Schema.is(Schema.Union([TeamHostAdminError, TeamHostAdminScopeError]));
const sameHostEnrollment = Schema.toEquivalence(TeamHostEnrollment);

function describeError(error: unknown): TeamHostAdminErrorReason {
  if (isTeamHostAdminError(error)) return error.reason;
  switch (readTeamHostRelayErrorCode(error)) {
    case "team_host_auth_invalid":
      return "sessionExpired";
    case "team_host_admin_required":
    case "team_host_grant_required":
      return "permissionDenied";
    case "team_host_profile_forbidden":
      return "profileForbidden";
    case "team_host_conflict":
      return "staleVersion";
    case "team_host_not_found":
      return "notFound";
    case "team_host_enrollment_proof_invalid":
      return "reviewMismatch";
    case "team_host_link_proof_invalid":
      return "linkProofInvalid";
    case "team_host_query_invalid":
      return "invalidRequest";
    default: {
      const status = readTeamHostRelayHttpStatus(error);
      if (status === 400 || status === 413 || status === 415) return "invalidRequest";
      return "unavailable";
    }
  }
}

const decodeOrigins = Schema.decodeUnknownOption(TeamHostOrigins);

function parseTeamHostOrigins(input: string) {
  return Option.getOrNull(
    decodeOrigins(
      input
        .split(/\r?\n/u)
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  );
}

interface TeamScopeCache {
  links: ReadonlyArray<TeamHostScopedLink> | null;
  members: ReadonlyArray<WsConnectTeamMember> | null;
  enrollments: ReadonlyArray<TeamHostEnrollmentRecord> | null;
  readonly loadedRole: WsConnectMyTeam["role"];
  readonly loadedAsInstallationAdmin: boolean;
}

export function createTeamHostAdminController(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly session: NonNullable<ReturnType<typeof readTeamHostAdminSession>>;
  readonly relay: TeamHostRelayAdmin;
  readonly host: (environmentId: EnvironmentId) => TeamHostTrustedAdmin | null;
}) {
  const { registry, session, relay } = input;
  const relayData = session.relayData;
  const supportsScopedDiscovery = relayData !== undefined || relay.capabilities !== undefined;
  const requireInstallationAdmin = !supportsScopedDiscovery;
  const relayScope = createTeamHostAdminScope(registry, session, undefined, {
    requireInstallationAdmin,
  });
  const listeners = new Set<() => void>();
  let unsubscribeScope: (() => void) | undefined;
  let legacyTeamId: string | null = null;
  let observedHost: ReturnType<typeof readHost> | null = null;
  let scopeEpoch = 0;
  let screenEpoch = 0;
  let installationAuthorityEpoch = 0;
  let loadId = 0;
  let mutating = false;
  const teamCache = new Map<string, TeamScopeCache>();
  const grantCache = new Map<
    string,
    { readonly approvalId: string | null; readonly grants: ReadonlyArray<TeamHostGrant> }
  >();

  const isSessionCurrent = () =>
    requireInstallationAdmin
      ? readTeamHostAdminSession(registry) === session
      : readTeamHostScopeSession(registry) === session;

  const isInstallationAdminNow = () => registry.get(wsConnectInstallationAdminAtom);

  let state: TeamHostAdminState = {
    busy: false,
    isInstallationAdmin: isInstallationAdminNow(),
    multiTeamSupported: false,
    teams: null,
    selectedTeamId: null,
    teamLinks: null,
    teamMembers: null,
    environmentId: null,
    selectedEnrollmentId: null,
    enrollments: null,
    installationHosts: null,
    installationHostsNextCursor: null,
    installationHostsError: null,
    installationHostsDenied: false,
    relayError: null,
    host: null,
    hostSupportsLinkApproval: false,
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
  };

  let review: {
    readonly host: TeamHostTrustedAdmin;
    readonly scope: ReturnType<typeof createTeamHostAdminScope>;
    readonly challenge: RelayChallenge;
    readonly approval: ApprovedHost;
    readonly hostKeyThumbprint: string;
    readonly teamId: string | null;
    readonly acceptance?: HostAcceptance;
  } | null = null;

  let pendingLinkSecret: {
    readonly teamId: string;
    readonly teamName: string;
    readonly enrollmentId: string;
    readonly environmentId: EnvironmentId;
    readonly approvalId: string;
    readonly profile: TeamHostAdminProfile;
    readonly challenge: Redacted.Redacted<string>;
    readonly claims: TeamHostLinkChallengeClaims;
    readonly proof?: Redacted.Redacted<string>;
  } | null = null;

  let hostLinkSecret: {
    readonly host: TeamHostTrustedAdmin;
    readonly scope: ReturnType<typeof createTeamHostAdminScope>;
    readonly enrollmentId: string;
    readonly environmentId: EnvironmentId;
    readonly teamId: string;
    readonly teamName: string;
    readonly approvalId: string;
    readonly profile: TeamHostAdminProfile;
    readonly relayKeyThumbprint: string;
    readonly challenge: Redacted.Redacted<string>;
    readonly claims: TeamHostLinkChallengeClaims;
    readonly fromThisSession: boolean;
    readonly proof?: Redacted.Redacted<string>;
  } | null = null;

  const update = (patch: Partial<TeamHostAdminState>) => {
    if (!isSessionCurrent()) return;
    state = { ...state, isInstallationAdmin: isInstallationAdminNow(), ...patch };
    for (const listener of listeners) listener();
  };

  const selectedTeam = () =>
    state.selectedTeamId === null
      ? null
      : (state.teams?.find((team) => team.id === state.selectedTeamId) ?? null);

  const currentEnrollment = () =>
    state.enrollments?.find(({ environmentId }) => environmentId === state.environmentId);

  const activeEnrollmentId = () =>
    state.selectedEnrollmentId ??
    state.host?.enrollment?.enrollmentId ??
    currentEnrollment()?.enrollmentId ??
    state.teamLinks?.find((link) => link.environmentId === state.environmentId)?.enrollmentId ??
    null;

  const resolveEnvironmentIdForEnrollment = (
    enrollmentId: string,
    explicitEnvironmentId?: EnvironmentId,
  ) =>
    explicitEnvironmentId ??
    state.installationHosts?.find((item) => item.enrollmentId === enrollmentId)?.environmentId ??
    state.teamLinks?.find((link) => link.enrollmentId === enrollmentId)?.environmentId ??
    [...teamCache.values()]
      .flatMap((entry) => entry.links ?? [])
      .find((link) => link.enrollmentId === enrollmentId)?.environmentId ??
    state.enrollments?.find((item) => item.enrollmentId === enrollmentId)?.environmentId ??
    [...teamCache.values()]
      .flatMap((entry) => entry.enrollments ?? [])
      .find((item) => item.enrollmentId === enrollmentId)?.environmentId ??
    (state.host?.enrollment?.enrollmentId === enrollmentId
      ? state.host.enrollment.environmentId
      : null);

  const currentTeamLink = (enrollmentId = activeEnrollmentId()) =>
    enrollmentId === null
      ? null
      : (state.teamLinks?.find((link) => link.enrollmentId === enrollmentId) ?? null);

  const expireReview = () => {
    review = null;
    update({ review: null });
  };

  const clearPendingLink = () => {
    pendingLinkSecret = null;
    update({ pendingLink: null });
  };

  const clearHostLinkReviewState = () => {
    hostLinkSecret = null;
    update({ hostLinkReview: null });
  };

  const deniedInstallationPage = {
    installationHosts: null,
    installationHostsNextCursor: null,
    installationHostsError: null,
    installationHostsDenied: true,
  };

  function forgetInstallationAuthority() {
    installationAuthorityEpoch += 1;
    for (const [id, cached] of teamCache) {
      teamCache.set(id, { ...cached, enrollments: null, loadedAsInstallationAdmin: false });
    }
    review = null;
    return {
      ...deniedInstallationPage,
      enrollments: null,
      review: null,
      isInstallationAdmin: false,
    };
  }

  async function refuseInstallationAccess(error: unknown, disableResult?: TeamHostDisableOutcome) {
    if (!isSessionCurrent()) return;
    const roleLost = readTeamHostRelayErrorCode(error) === "team_host_admin_required";
    update({
      ...(roleLost ? forgetInstallationAuthority() : deniedInstallationPage),
      ...(disableResult ? { disableResult } : { relayError: "permissionDenied" }),
    });
    if (roleLost) await session.onInstallationAdminRefused?.();
  }

  const replaceEnrollment = (
    enrollment: TeamHostEnrollmentRecord,
    installationTeam?: WsConnectMyTeam | null,
  ) => {
    const nextEnrollments = [
      ...(state.enrollments ?? []).filter(
        (item) => item.environmentId !== enrollment.environmentId,
      ),
      enrollment,
    ];
    if (state.multiTeamSupported && state.selectedTeamId !== null) {
      const cached = teamCache.get(state.selectedTeamId);
      if (cached) {
        cached.enrollments = nextEnrollments;
      }
    }
    const patch = { enrollments: nextEnrollments };
    if (!installationTeam || state.installationHosts === null || !isInstallationAdminNow()) {
      update(patch);
      return;
    }
    const { environmentId, enrollmentId, revision, status } = enrollment;
    const anchorTeam = {
      teamId: installationTeam.id,
      name: installationTeam.name,
      archived: installationTeam.archivedAt !== null,
    };
    update({
      ...patch,
      installationHosts: [
        ...state.installationHosts.filter(
          (host) =>
            host.environmentId !== environmentId || host.anchorTeam.teamId !== anchorTeam.teamId,
        ),
        {
          environmentId,
          enrollmentId,
          revision,
          status,
          anchorTeam,
          links: [{ ...anchorTeam, approvalId: null }],
        },
      ],
    });
  };

  const readHost = (environmentId: EnvironmentId) => {
    const host = input.host(environmentId);
    if (!host) throw new TeamHostAdminError({ reason: "hostAdminRequired" });
    return {
      host,
      scope: createTeamHostAdminScope(registry, session, host.isCurrent, {
        requireInstallationAdmin,
      }),
    };
  };

  function observeHost(connection: ReturnType<typeof readHost>, hostState: TeamHostState) {
    observedHost = connection;
    update({
      host: hostState,
      hostSupportsLinkApproval: connection.host.supportsLinkApproval === true,
    });
  }

  async function loadHost(environmentId: EnvironmentId, epoch = scopeEpoch) {
    observedHost = null;
    update({ host: null, hostSupportsLinkApproval: false, hostError: null });
    try {
      const { host, scope } = readHost(environmentId);
      const hostState = await scope.run(() => host.status(scope.assertCurrent));
      if (epoch !== scopeEpoch) return;
      observeHost({ host, scope }, hostState);
    } catch (error) {
      if (epoch !== scopeEpoch) return;
      update({ hostError: describeError(error) });
    }
  }

  async function loadGrants(epoch = scopeEpoch, force = false) {
    if (state.multiTeamSupported) {
      const team = selectedTeam();
      const enrollmentId = activeEnrollmentId();
      const link = currentTeamLink(enrollmentId);
      if (
        !team ||
        team.role !== "admin" ||
        enrollmentId === null ||
        !link ||
        !relay.listScopedGrants
      ) {
        update({ grants: null, grantsApprovalId: null, grantError: null });
        return;
      }
      const key = teamHostScopeKey(team.id, enrollmentId);
      const cached = grantCache.get(key);
      if (cached && cached.approvalId !== link.approvalId) {
        grantCache.delete(key);
      } else if (!force && cached && cached.approvalId === link.approvalId) {
        update({ grants: cached.grants, grantsApprovalId: cached.approvalId, grantError: null });
        return;
      }
      update({ grants: null, grantsApprovalId: null, grantError: null });
      try {
        const result = await relayScope.relay(
          (headers) => relay.listScopedGrants!(headers, team.id, enrollmentId),
          relay.isUnauthorized,
        );
        if (epoch !== scopeEpoch || state.selectedTeamId !== team.id) return;
        const currentLink = currentTeamLink(enrollmentId);
        if (!currentLink || result.approvalId !== currentLink.approvalId) {
          grantCache.delete(key);
          teamCache.delete(team.id);
          update({
            teamLinks:
              state.teamLinks?.filter((item) => item.enrollmentId !== enrollmentId) ??
              state.teamLinks,
            grants: null,
            grantsApprovalId: null,
            grantError: "staleVersion",
          });
          return;
        }
        grantCache.set(key, { approvalId: result.approvalId, grants: result.grants });
        update({ grants: result.grants, grantsApprovalId: result.approvalId });
      } catch (error) {
        if (epoch !== scopeEpoch || state.selectedTeamId !== team.id) return;
        const reason = describeError(error);
        if (reason === "permissionDenied" || reason === "notFound") {
          grantCache.delete(key);
        }
        update({ grants: null, grantsApprovalId: null, grantError: reason });
        await refreshTeamAccess(error);
      }
      return;
    }

    const enrollment = currentEnrollment();
    update({ grants: null, grantsApprovalId: null, grantError: null });
    if (enrollment?.status !== "active") return;
    try {
      const grants = await relayScope.relay(
        (headers) => relay.listGrants(headers, enrollment.enrollmentId),
        relay.isUnauthorized,
      );
      if (epoch !== scopeEpoch) return;
      update({ grants, grantsApprovalId: null });
    } catch (error) {
      if (epoch !== scopeEpoch) return;
      update({ grantError: describeError(error) });
    }
  }

  async function loadScopedTeam(team: WsConnectMyTeam, epoch: number) {
    const isAdmin = team.role === "admin";
    const isInstallAdmin = isInstallationAdminNow();
    const authorityEpoch = installationAuthorityEpoch;
    const installationAccessCurrent = () =>
      authorityEpoch === installationAuthorityEpoch && isInstallationAdminNow();
    const cacheEntry: TeamScopeCache = {
      links: null,
      members: null,
      enrollments: null,
      loadedRole: team.role,
      loadedAsInstallationAdmin: isInstallAdmin,
    };
    try {
      const [directoryResult, membersResult, enrollmentsResult] = await Promise.all([
        isAdmin && relay.listTeamDirectory
          ? relayScope.relay(
              (headers) => relay.listTeamDirectory!(headers, team.id),
              relay.isUnauthorized,
            )
          : Promise.resolve(null),
        isAdmin && relay.listTeamMembers
          ? relayScope.relay(
              (headers) => relay.listTeamMembers!(headers, team.id),
              relay.isUnauthorized,
            )
          : Promise.resolve(null),
        isInstallAdmin && relay.listScopedEnrollments
          ? relayScope
              .relay(
                (headers) => relay.listScopedEnrollments!(headers, team.id),
                relay.isUnauthorized,
              )
              .catch(async (error: unknown) => {
                if (readTeamHostRelayErrorCode(error) !== "team_host_admin_required") throw error;
                if (epoch === scopeEpoch && installationAccessCurrent()) {
                  await refuseInstallationAccess(error);
                }
                return null;
              })
          : Promise.resolve(null),
      ]);
      if (epoch !== scopeEpoch || state.selectedTeamId !== team.id) return;
      const links = directoryResult?.links ?? (isAdmin ? [] : null);
      cacheEntry.links = links;
      cacheEntry.members = membersResult;
      const keepEnrollments = isInstallAdmin && installationAccessCurrent();
      cacheEntry.enrollments = keepEnrollments ? (enrollmentsResult?.enrollments ?? null) : null;
      teamCache.set(team.id, { ...cacheEntry, loadedAsInstallationAdmin: keepEnrollments });

      // Clear any cached grants whose approvalId changed on this team.
      if (links) {
        const byEnrollment = new Map(links.map((link) => [link.enrollmentId, link.approvalId]));
        for (const [key, entry] of grantCache) {
          if (!key.startsWith(`${encodeURIComponent(team.id)}/`)) continue;
          const enrollmentId = decodeURIComponent(key.slice(key.indexOf("/") + 1));
          if (
            !byEnrollment.has(enrollmentId) ||
            byEnrollment.get(enrollmentId) !== entry.approvalId
          ) {
            grantCache.delete(key);
          }
        }
      }

      update({
        teamLinks: links,
        teamMembers: membersResult,
        enrollments: cacheEntry.enrollments,
      });

      const enrollment = currentEnrollment();
      if (
        review &&
        (review.teamId !== team.id ||
          enrollment?.enrollmentId !== review.challenge.enrollmentId ||
          enrollment.status === "disabled")
      ) {
        expireReview();
      }
      if (pendingLinkSecret && pendingLinkSecret.teamId !== team.id) {
        clearPendingLink();
      }
      await loadGrants(epoch, true);
    } catch (error) {
      if (epoch !== scopeEpoch || state.selectedTeamId !== team.id) return;
      const reason = describeError(error);
      if (reason === "permissionDenied" || reason === "notFound") {
        teamCache.delete(team.id);
        for (const key of grantCache.keys()) {
          if (key.startsWith(`${encodeURIComponent(team.id)}/`)) grantCache.delete(key);
        }
      }
      update({
        teamLinks: null,
        teamMembers: null,
        enrollments: null,
        grants: null,
        grantsApprovalId: null,
        relayError: reason,
      });
      await refreshTeamAccess(error);
    }
  }

  async function loadInstallationHostsPage(
    epoch: number,
    screen: number,
    cursor?: string,
  ): Promise<boolean> {
    const authorityEpoch = installationAuthorityEpoch;
    const current = () =>
      screen === screenEpoch &&
      listeners.size > 0 &&
      epoch === scopeEpoch &&
      authorityEpoch === installationAuthorityEpoch &&
      isSessionCurrent() &&
      isInstallationAdminNow();
    const list = relay.listInstallationHosts;
    if (!current() || state.installationHostsDenied || !list) return false;
    try {
      const page = await relayScope.relay(
        async (headers) =>
          current() ? list(headers, cursor === undefined ? {} : { cursor }) : null,
        (error) => current() && relay.isUnauthorized(error),
      );
      if (!page || !current()) return false;
      update({
        installationHosts:
          cursor === undefined
            ? page.hosts
            : mergeInstallationHostsPage(state.installationHosts ?? [], page.hosts),
        installationHostsNextCursor: page.nextCursor,
        installationHostsError: null,
        installationHostsDenied: false,
      });
      return true;
    } catch (error) {
      if (!current()) return false;
      const reason = describeError(error);
      if (reason === "permissionDenied") {
        await refuseInstallationAccess(error);
        return false;
      }
      if (reason === "invalidRequest" && cursor !== undefined) {
        // Restart from the first page once when a pagination cursor is rejected.
        return loadInstallationHostsPage(epoch, screen);
      }
      if (reason === "sessionExpired") {
        update({
          installationHosts: null,
          installationHostsNextCursor: null,
          installationHostsError: null,
        });
        return false;
      }
      update({
        installationHosts: null,
        installationHostsNextCursor: null,
        installationHostsError: reason,
      });
      return false;
    }
  }

  function reconcileTeams(myTeams: ReadonlyArray<WsConnectMyTeam>) {
    const previous = selectedTeam();
    const activeTeams = myTeams.filter(({ archivedAt }) => archivedAt === null);
    const nextTeam =
      activeTeams.find(({ id }) => id === state.selectedTeamId) ??
      activeTeams.find(({ role }) => role === "admin") ??
      activeTeams[0] ??
      null;
    const roles = new Map(activeTeams.map(({ id, role }) => [id, role]));
    for (const [id, cached] of teamCache) {
      if (roles.get(id) !== cached.loadedRole) {
        teamCache.delete(id);
        for (const key of grantCache.keys()) {
          if (key.startsWith(`${encodeURIComponent(id)}/`)) grantCache.delete(key);
        }
      }
    }
    const selectionChanged =
      previous && (previous.id !== nextTeam?.id || previous.role !== nextTeam.role);
    if (selectionChanged) {
      scopeEpoch += 1;
      review = null;
      pendingLinkSecret = null;
      if (hostLinkSecret?.fromThisSession) hostLinkSecret = null;
    }
    update({
      multiTeamSupported: true,
      teams: activeTeams,
      selectedTeamId: nextTeam?.id ?? null,
      ...(selectionChanged
        ? {
            selectedEnrollmentId: null,
            teamLinks: null,
            teamMembers: null,
            enrollments: null,
            grants: null,
            grantsApprovalId: null,
            review: null,
            pendingLink: null,
            hostLinkReview: hostLinkSecret ? state.hostLinkReview : null,
            selectionResetCount: state.selectionResetCount + 1,
          }
        : {}),
    });
    return nextTeam;
  }

  function refreshTeamAccess(error: unknown) {
    const code = readTeamHostRelayErrorCode(error);
    return isSessionCurrent() &&
      (code === "team_host_admin_required" || code === "team_host_not_found")
      ? relayData?.refreshTeamAccess()
      : undefined;
  }

  async function loadRelay(epoch: number, screen: number, refreshData = false): Promise<boolean> {
    if (!state.installationHostsDenied || isInstallationAdminNow()) update({ relayError: null });
    try {
      const capabilities: WsConnectCapabilities = await (relayData?.capabilities() ??
        relay.capabilities?.() ??
        {});
      if (epoch !== scopeEpoch) return false;
      const multiTeam =
        capabilities.teamHostLinksV1 === true &&
        (relayData !== undefined || relay.listMyTeams !== undefined) &&
        relay.listTeamDirectory !== undefined;
      if (multiTeam) {
        const myTeams = relayData
          ? (await relayData.listMyTeams(refreshData)).teams
          : await relayScope.relay(relay.listMyTeams!, relay.isUnauthorized);
        if (epoch !== scopeEpoch || !isSessionCurrent()) return false;
        const nextTeam = reconcileTeams(myTeams);
        const nextEpoch = scopeEpoch;
        const loadTeamWork = nextTeam
          ? loadScopedTeam(nextTeam, nextEpoch)
          : Promise.resolve().then(() =>
              update({
                teamLinks: null,
                teamMembers: null,
                enrollments: null,
                grants: null,
                grantsApprovalId: null,
              }),
            );
        const [, listReloaded] = await Promise.all([
          loadTeamWork,
          loadInstallationHostsPage(nextEpoch, screen),
        ]);
        return listReloaded;
      }

      if (!isInstallationAdminNow()) {
        update({
          multiTeamSupported: false,
          teams: null,
          selectedTeamId: null,
          teamLinks: null,
          teamMembers: null,
          enrollments: null,
          installationHosts: null,
          installationHostsNextCursor: null,
          installationHostsError: null,
          installationHostsDenied: false,
          grants: null,
          grantsApprovalId: null,
        });
        return false;
      }
      const result = await relayScope.relay(relay.list, relay.isUnauthorized);
      if (epoch !== scopeEpoch) return false;
      legacyTeamId = result.teamId;
      update({
        multiTeamSupported: false,
        teams: null,
        selectedTeamId: null,
        teamLinks: null,
        teamMembers: null,
        enrollments: result.enrollments,
        installationHosts: null,
        installationHostsNextCursor: null,
        installationHostsError: null,
        installationHostsDenied: false,
      });
      const enrollment = currentEnrollment();
      if (
        review &&
        (enrollment?.enrollmentId !== review.challenge.enrollmentId ||
          enrollment.status === "disabled")
      ) {
        expireReview();
      }
      await loadGrants(epoch);
    } catch (error) {
      if (epoch !== scopeEpoch) return false;
      update({
        enrollments: null,
        installationHosts: null,
        installationHostsNextCursor: null,
        installationHostsError: null,
        teamLinks: null,
        teamMembers: null,
        grants: null,
        grantsApprovalId: null,
        relayError: describeError(error),
      });
    }
    return false;
  }

  async function runLoad(action: (epoch: number, screen: number) => Promise<void>) {
    if (mutating || !isSessionCurrent()) return;
    const id = ++loadId;
    const epoch = scopeEpoch;
    const screen = screenEpoch;
    update({ busy: true });
    try {
      await action(epoch, screen);
    } finally {
      if (id === loadId && !mutating) update({ busy: false });
    }
  }

  async function run(
    action: (screen: number) => Promise<void>,
    errorKey: "relayError" | "hostError" | "grantError" = "relayError",
    authority: "team" | "installation" = "team",
  ) {
    if (mutating || !isSessionCurrent()) return;
    mutating = true;
    const screen = screenEpoch;
    update({ busy: true, [errorKey]: null });
    try {
      await action(screen);
    } catch (error) {
      const reason = describeError(error);
      if (reason === "reviewMismatch" || (reason === "scopeChanged" && !review?.acceptance))
        expireReview();
      if (reason === "linkProofInvalid" || reason === "staleVersion" || reason === "notFound") {
        clearPendingLink();
        clearHostLinkReviewState();
      } else if (reason === "permissionDenied") {
        clearPendingLink();
      }
      const needsFreshSelection =
        reason === "profileForbidden" ||
        reason === "staleVersion" ||
        reason === "linkProofInvalid" ||
        reason === "permissionDenied" ||
        reason === "notFound";
      const refreshBoth =
        reason === "linkProofInvalid" ||
        reason === "reviewMismatch" ||
        reason === "profileForbidden" ||
        (reason === "staleVersion" && (state.multiTeamSupported || errorKey === "hostError"));
      const access =
        errorKey === "hostError"
          ? undefined
          : state.multiTeamSupported
            ? authority === "installation" &&
              readTeamHostRelayErrorCode(error) === "team_host_admin_required"
              ? refuseInstallationAccess(error)
              : refreshTeamAccess(error)
            : readTeamHostRelayErrorCode(error) === "team_host_admin_required"
              ? session.onInstallationAdminRefused?.()
              : undefined;
      if (access) {
        await access;
      } else if (refreshBoth) {
        await Promise.all([
          loadRelay(scopeEpoch, screen),
          state.environmentId !== null ? loadHost(state.environmentId) : Promise.resolve(),
        ]);
      } else if (
        reason === "staleVersion" ||
        reason === "unavailable" ||
        reason === "notFound" ||
        reason === "permissionDenied"
      ) {
        if (errorKey === "hostError" && state.environmentId !== null) {
          await Promise.all([loadHost(state.environmentId), loadRelay(scopeEpoch, screen)]);
        } else {
          await loadRelay(scopeEpoch, screen);
        }
      }
      if (
        (reason === "notFound" || reason === "permissionDenied") &&
        state.selectedEnrollmentId !== null &&
        !state.teamLinks?.some((link) => link.enrollmentId === state.selectedEnrollmentId) &&
        !state.enrollments?.some((item) => item.enrollmentId === state.selectedEnrollmentId)
      ) {
        update({ selectedEnrollmentId: null });
      }
      update({
        [errorKey]: reason,
        ...(needsFreshSelection ? { selectionResetCount: state.selectionResetCount + 1 } : {}),
      });
    } finally {
      mutating = false;
      update({ busy: false });
    }
  }

  function currentReview() {
    if (!review) throw new TeamHostAdminError({ reason: "scopeChanged" });
    review.scope.assertCurrent();
    return review;
  }

  async function prepareHostLinkReview(
    challenge: Redacted.Redacted<string>,
    fromThisSession: boolean,
    screen: number,
  ) {
    const environmentId = state.environmentId;
    const hostState = state.host;
    if (environmentId === null || !hostState?.enrollment) {
      clearHostLinkReviewState();
      throw new TeamHostAdminError({ reason: "hostAdminRequired" });
    }
    const { host, scope } = readHost(environmentId);
    if (!host.supportsLinkApproval || !host.approveLink) {
      clearHostLinkReviewState();
      throw new TeamHostAdminError({ reason: "unsupportedHost" });
    }
    const trust = hostState.enrollment;
    let claims: TeamHostLinkChallengeClaims;
    try {
      claims = await scope.run(() =>
        Effect.runPromise(verifyTeamHostLinkChallenge(challenge, trust.relaySigningPublicKey)),
      );
    } catch (error) {
      clearHostLinkReviewState();
      throw error;
    }
    if (
      !host.canApproveViewer ||
      (claims.profile === "trusted-operator" && !host.canApproveOperator)
    ) {
      clearHostLinkReviewState();
      throw new TeamHostAdminError({ reason: "permissionDenied" });
    }
    if (
      claims.environmentId !== trust.environmentId ||
      claims.enrollmentId !== trust.enrollmentId ||
      claims.iss !== trust.relayIssuer ||
      claims.aud !== teamHostEnvironmentAudience(trust.environmentId) ||
      claims.teamId === trust.teamId
    ) {
      clearHostLinkReviewState();
      throw new TeamHostAdminError({ reason: "invalidChallenge" });
    }
    if (!teamHostAllowsProfile(trust.profile, claims.profile)) {
      clearHostLinkReviewState();
      throw new TeamHostAdminError({ reason: "profileForbidden" });
    }
    const relayKeyThumbprint = relay.keyFingerprint
      ? await scope.run(() => relay.keyFingerprint!(trust.relaySigningPublicKey))
      : "";
    if (screen !== screenEpoch) return;
    const visibility = teamHostLinkVisibilityNotice({
      teamId: claims.teamId,
      teamName: claims.teamName,
      profile: claims.profile,
    });
    const challengeExpiresAt = DateTime.formatIso(DateTime.makeUnsafe(claims.exp * 1_000));
    hostLinkSecret = {
      host,
      scope,
      enrollmentId: claims.enrollmentId,
      environmentId: claims.environmentId,
      teamId: claims.teamId,
      teamName: claims.teamName,
      approvalId: claims.approvalId,
      profile: claims.profile,
      relayKeyThumbprint,
      challenge,
      claims,
      fromThisSession,
    };
    update({
      hostLinkReview: {
        enrollmentId: claims.enrollmentId,
        environmentId: claims.environmentId,
        teamId: claims.teamId,
        teamName: claims.teamName,
        approvalId: claims.approvalId,
        challengeId: claims.jti,
        profile: claims.profile,
        challengeExpiresAt,
        visibility,
        fromThisSession,
        approvedProofReady: false,
      },
    });
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      if (listeners.size === 0) {
        screenEpoch += 1;
        const unsubscribeAdmin = registry.subscribe(
          wsConnectInstallationAdminAtom,
          (isAdmin) => {
            if (isAdmin !== state.isInstallationAdmin && isSessionCurrent()) {
              update(isAdmin ? {} : forgetInstallationAuthority());
            }
          },
          { immediate: true },
        );
        const unsubscribeTeams =
          relayData &&
          registry.subscribe(
            wsConnectMyTeamsAtom,
            ({ value }) => {
              if (value && state.multiTeamSupported && isSessionCurrent())
                reconcileTeams(value.teams);
            },
            { immediate: true },
          );
        unsubscribeScope = () => {
          unsubscribeTeams?.();
          unsubscribeAdmin();
        };
      }
      listeners.add(listener);
      return () => {
        if (!listeners.delete(listener) || listeners.size !== 0) return;
        screenEpoch += 1;
        unsubscribeScope?.();
        unsubscribeScope = undefined;
        if (!pendingLinkSecret && !hostLinkSecret) return;
        pendingLinkSecret = null;
        hostLinkSecret = null;
        update({ pendingLink: null, hostLinkReview: null });
      };
    },
    refresh: () =>
      runLoad(async (epoch, screen) => {
        teamCache.clear();
        grantCache.clear();
        if (isInstallationAdminNow() || !state.installationHostsDenied) {
          update({
            disableResult: null,
            installationHostsError: null,
            installationHostsDenied: false,
          });
        }
        if (review && !review.acceptance && !review.host.isCurrent()) expireReview();
        await Promise.all([
          loadRelay(epoch, screen, state.teams !== null || state.enrollments !== null),
          state.environmentId === null ? Promise.resolve() : loadHost(state.environmentId, epoch),
        ]);
      }),
    loadMoreInstallationHosts: () =>
      runLoad(async (epoch, screen) => {
        if (
          !state.multiTeamSupported ||
          !isInstallationAdminNow() ||
          state.installationHostsDenied ||
          !relay.listInstallationHosts ||
          state.installationHostsNextCursor === null
        ) {
          return;
        }
        await loadInstallationHostsPage(epoch, screen, state.installationHostsNextCursor);
      }),
    selectTeam: (teamId: string) =>
      runLoad(async () => {
        if (!state.multiTeamSupported || state.selectedTeamId === teamId) return;
        const team = state.teams?.find((candidate) => candidate.id === teamId);
        if (!team) return;
        const epoch = ++scopeEpoch;
        expireReview();
        clearPendingLink();
        const cached = teamCache.get(team.id);
        const cacheCurrent =
          cached !== undefined &&
          cached.loadedRole === team.role &&
          cached.loadedAsInstallationAdmin === isInstallationAdminNow();
        update({
          selectedTeamId: team.id,
          teamLinks: cacheCurrent ? cached.links : null,
          teamMembers: cacheCurrent ? cached.members : null,
          enrollments: cacheCurrent ? cached.enrollments : null,
          grants: null,
          grantsApprovalId: null,
          grantError: null,
          relayError: null,
          detachResult: null,
        });
        if (cacheCurrent) {
          await loadGrants(epoch, false);
          return;
        }
        await loadScopedTeam(team, epoch);
      }),
    select: (environmentId: EnvironmentId) =>
      runLoad(async () => {
        if (state.environmentId === environmentId && state.selectedEnrollmentId === null) return;
        const epoch = ++scopeEpoch;
        expireReview();
        clearHostLinkReviewState();
        update({
          environmentId,
          selectedEnrollmentId: null,
          host: null,
          hostSupportsLinkApproval: false,
          grants: null,
          grantsApprovalId: null,
          detachResult: null,
        });
        await Promise.all([loadHost(environmentId, epoch), loadGrants(epoch)]);
      }),
    selectEnrollment: (enrollmentId: string, environmentId: EnvironmentId | null = null) =>
      runLoad(async () => {
        const epoch = ++scopeEpoch;
        expireReview();
        clearHostLinkReviewState();
        const previousEnvId = state.environmentId;
        const nextEnvId = environmentId ?? previousEnvId;
        update({
          environmentId: nextEnvId,
          selectedEnrollmentId: enrollmentId,
          grants: null,
          grantsApprovalId: null,
          grantError: null,
          detachResult: null,
        });
        await Promise.all([
          nextEnvId !== null && nextEnvId !== previousEnvId
            ? loadHost(nextEnvId, epoch)
            : Promise.resolve(),
          loadGrants(epoch),
        ]);
      }),
    cancelReview: () => {
      if (!state.busy) expireReview();
    },
    clearHostLinkReview: () => {
      if (!state.busy) clearHostLinkReviewState();
    },
    clearDetachResult: () => {
      if (!state.busy) update({ detachResult: null });
    },
    clearDisableResult: () => {
      if (!state.busy) update({ disableResult: null });
    },
    readPendingLinkChallenge: () =>
      pendingLinkSecret ? Redacted.value(pendingLinkSecret.challenge) : null,
    readHostApprovalProof: () =>
      hostLinkSecret?.proof ? Redacted.value(hostLinkSecret.proof) : null,
    begin: (originInput: string, profile: TeamHostAdminProfile) =>
      run(
        async () => {
          if (!isInstallationAdminNow()) {
            throw new TeamHostAdminError({ reason: "permissionDenied" });
          }
          const { environmentId, enrollments, host: hostState } = state;
          const team = state.multiTeamSupported ? selectedTeam() : null;
          const expectedTeamId = state.multiTeamSupported ? (team?.id ?? null) : legacyTeamId;
          const existing = currentEnrollment();
          if (
            environmentId === null ||
            !enrollments ||
            !hostState ||
            hostState.enrollment ||
            existing?.status === "active" ||
            review ||
            (state.multiTeamSupported && !team)
          )
            return;
          const origins = parseTeamHostOrigins(originInput);
          if (!origins) throw new TeamHostAdminError({ reason: "invalidOrigins" });
          const { host, scope } = readHost(environmentId);
          if (
            !host.canApproveViewer ||
            (profile === "trusted-operator" && !host.canApproveOperator)
          ) {
            throw new TeamHostAdminError({ reason: "permissionDenied" });
          }
          const current = await scope.run(() => host.status(scope.assertCurrent));
          observeHost({ host, scope }, current);
          if (current.enrollment) {
            throw new TeamHostAdminError({ reason: "staleVersion" });
          }
          const expectedRevision = existing?.revision ?? 0;
          const challenge = await scope.relay(
            (headers) =>
              state.multiTeamSupported && team && relay.beginScoped
                ? relay.beginScoped(headers, team.id, environmentId, expectedRevision)
                : relay.begin(headers, environmentId, expectedRevision),
            relay.isUnauthorized,
          );
          const claims = await scope.run(() =>
            Effect.runPromise(readTeamHostChallenge(challenge.challenge)),
          );
          if (
            challenge.environmentId !== environmentId ||
            challenge.relayIssuer !== relay.origin ||
            challenge.teamId !== expectedTeamId ||
            claims.teamId !== expectedTeamId ||
            claims.environmentId !== environmentId ||
            claims.enrollmentId !== challenge.enrollmentId ||
            claims.sub !== session.accountId ||
            claims.iss !== relay.origin ||
            claims.aud !== teamHostEnvironmentAudience(environmentId)
          ) {
            throw new TeamHostAdminError({ reason: "reviewMismatch" });
          }
          const approval = { origins, profile };
          const { hostKeyThumbprint } = current;
          review = {
            host,
            scope,
            challenge,
            approval,
            hostKeyThumbprint,
            teamId: team?.id ?? null,
          };
          replaceEnrollment(
            {
              environmentId,
              enrollmentId: challenge.enrollmentId,
              revision: challenge.revision,
              challengeExpiresAt: challenge.challengeExpiresAt,
              status: "pending",
              enrollment: null,
            },
            team,
          );
          update({
            review: {
              ...approval,
              environmentId,
              enrollmentId: challenge.enrollmentId,
              relayIssuer: challenge.relayIssuer,
              relayKeyThumbprint: challenge.relayKeyThumbprint,
              challengeExpiresAt: challenge.challengeExpiresAt,
              hostKeyThumbprint,
              hostAccepted: false,
            },
          });
        },
        "relayError",
        "installation",
      ),
    accept: () =>
      run(async () => {
        const pending = currentReview();
        const { host, scope, challenge, approval, hostKeyThumbprint } = pending;
        if (pending.acceptance) return;
        const acceptance = await scope.run(() =>
          host.accept(scope.assertCurrent, challenge, approval, hostKeyThumbprint),
        );
        const { enrollment } = acceptance;
        if (
          acceptance.hostKeyThumbprint !== hostKeyThumbprint ||
          enrollment.environmentId !== challenge.environmentId ||
          enrollment.enrollmentId !== challenge.enrollmentId ||
          enrollment.teamId !== challenge.teamId ||
          enrollment.relayIssuer !== challenge.relayIssuer ||
          enrollment.relaySigningPublicKey !== challenge.relaySigningPublicKey ||
          enrollment.profile !== approval.profile ||
          enrollment.origins.length !== approval.origins.length ||
          !enrollment.origins.every((origin, index) => origin === approval.origins[index])
        ) {
          throw new TeamHostAdminError({ reason: "reviewMismatch" });
        }
        observeHost({ host, scope }, { enrollment, hostKeyThumbprint });
        review = { ...pending, acceptance };
        update({
          review: state.review && {
            ...state.review,
            hostAccepted: true,
          },
        });
      }, "hostError"),
    complete: (confirmedHostKeyThumbprint: string) =>
      run(
        async (screen) => {
          const pending = review;
          if (!pending?.acceptance) return;
          const { challenge, acceptance, approval, hostKeyThumbprint } = pending;
          const { host, scope } = pending.host.isCurrent()
            ? pending
            : readHost(challenge.environmentId);
          if (confirmedHostKeyThumbprint !== hostKeyThumbprint)
            throw new TeamHostAdminError({ reason: "reviewMismatch" });
          const current = await scope.run(() => host.status(scope.assertCurrent));
          observeHost({ host, scope }, current);
          if (
            current.hostKeyThumbprint !== hostKeyThumbprint ||
            !current.enrollment ||
            !sameHostEnrollment(acceptance.enrollment, current.enrollment)
          ) {
            expireReview();
            throw new TeamHostAdminError({ reason: "staleVersion" });
          }
          const payload = {
            expectedRevision: challenge.revision,
            proof: acceptance.proof,
            reviewedHostKeyThumbprint: current.hostKeyThumbprint,
            reviewedOrigins: approval.origins,
            reviewedProfile: approval.profile,
          };
          const enrollment = await scope.relay(
            (headers) =>
              state.multiTeamSupported && pending.teamId && relay.completeScoped
                ? relay.completeScoped(headers, pending.teamId, challenge.enrollmentId, payload)
                : relay.complete(headers, challenge.enrollmentId, payload),
            relay.isUnauthorized,
          );
          replaceEnrollment(enrollment);
          expireReview();
          if (state.multiTeamSupported) {
            const team = selectedTeam();
            await Promise.all([
              team ? loadScopedTeam(team, scopeEpoch) : Promise.resolve(),
              isInstallationAdminNow() &&
              !state.installationHostsDenied &&
              relay.listInstallationHosts
                ? loadInstallationHostsPage(scopeEpoch, screen)
                : Promise.resolve(),
            ]);
          } else {
            await loadGrants();
          }
        },
        "relayError",
        "installation",
      ),
    disable: (enrollmentId: string, revision: number) =>
      run(async (screen) => {
        if (state.multiTeamSupported && relay.disableGlobal) {
          const target =
            state.installationHosts?.find((item) => item.enrollmentId === enrollmentId) ??
            state.enrollments?.find((item) => item.enrollmentId === enrollmentId);
          const targetEnvironmentId =
            target?.environmentId ??
            resolveEnvironmentIdForEnrollment(enrollmentId) ??
            state.environmentId;
          if (!isInstallationAdminNow() || state.installationHostsDenied) {
            update({
              installationHosts: null,
              installationHostsNextCursor: null,
              installationHostsError: null,
              installationHostsDenied: true,
              ...(targetEnvironmentId !== null
                ? {
                    disableResult: {
                      enrollmentId,
                      environmentId: targetEnvironmentId,
                      status: "permissionDenied",
                      error: "permissionDenied",
                    },
                  }
                : {}),
            });
            return;
          }
          if (!target || target.revision !== revision || target.status === "disabled") return;
          update({ disableResult: null });
          try {
            await relayScope.relay(
              (headers) => relay.disableGlobal!(headers, target.enrollmentId, target.revision),
              relay.isUnauthorized,
            );
          } catch (error) {
            const reason = describeError(error);
            if (reason === "sessionExpired") {
              update({
                installationHosts: null,
                installationHostsNextCursor: null,
                relayError: "sessionExpired",
              });
              return;
            }
            if (reason === "permissionDenied") {
              await refuseInstallationAccess(error, {
                enrollmentId,
                environmentId: target.environmentId,
                status: "permissionDenied",
                error: "permissionDenied",
              });
              return;
            }
            if (reason === "staleVersion") {
              const [listReloaded] = await Promise.all([
                loadRelay(scopeEpoch, screen),
                state.environmentId !== null ? loadHost(state.environmentId) : Promise.resolve(),
              ]);
              update({
                disableResult: {
                  enrollmentId,
                  environmentId: target.environmentId,
                  status: "staleVersion",
                  error: "staleVersion",
                  listReloaded,
                },
              });
              return;
            }
            if (reason === "notFound") {
              await loadRelay(scopeEpoch, screen);
            }
            update({
              disableResult: {
                enrollmentId,
                environmentId: target.environmentId,
                status: "failed",
                error: reason,
              },
            });
            return;
          }
          for (const cached of teamCache.values()) {
            if (cached.links) {
              cached.links = cached.links.filter((link) => link.enrollmentId !== enrollmentId);
            }
            if (cached.enrollments) {
              cached.enrollments = cached.enrollments.filter(
                (item) => item.enrollmentId !== enrollmentId,
              );
            }
          }
          for (const key of grantCache.keys()) {
            if (key.endsWith(`/${encodeURIComponent(enrollmentId)}`)) grantCache.delete(key);
          }
          if (review?.challenge.enrollmentId === enrollmentId) {
            expireReview();
          }
          if (pendingLinkSecret?.enrollmentId === enrollmentId) {
            clearPendingLink();
          }
          if (hostLinkSecret?.enrollmentId === enrollmentId) {
            clearHostLinkReviewState();
          }
          update({
            installationHosts:
              state.installationHosts?.filter((item) => item.enrollmentId !== enrollmentId) ??
              state.installationHosts,
            enrollments:
              state.enrollments?.filter((item) => item.enrollmentId !== enrollmentId) ??
              state.enrollments,
            teamLinks:
              state.teamLinks?.filter((link) => link.enrollmentId !== enrollmentId) ??
              state.teamLinks,
            ...(activeEnrollmentId() === enrollmentId
              ? {
                  selectedEnrollmentId: null,
                  grants: null,
                  grantsApprovalId: null,
                  grantError: null,
                }
              : {}),
            disableResult: {
              enrollmentId,
              environmentId: target.environmentId,
              status: "disabled",
            },
          });
          return;
        }
        if (!isInstallationAdminNow()) {
          throw new TeamHostAdminError({ reason: "permissionDenied" });
        }
        const enrollment = currentEnrollment();
        if (
          enrollment?.enrollmentId !== enrollmentId ||
          enrollment.revision !== revision ||
          enrollment.status === "disabled"
        )
          return;
        const disabled = await relayScope.relay(
          (headers) => relay.disable(headers, enrollment.enrollmentId, enrollment.revision),
          relay.isUnauthorized,
        );
        replaceEnrollment(disabled);
        expireReview();
        update({ grants: null, grantsApprovalId: null, grantError: null });
      }),
    unlink: (enrollmentId: string) =>
      run(async () => {
        const enrollment = state.host?.enrollment;
        if (
          !observedHost ||
          enrollment?.enrollmentId !== enrollmentId ||
          state.environmentId !== enrollment.environmentId
        )
          return;
        const { host, scope } = observedHost;
        await scope.run(() => host.unlink(scope.assertCurrent, enrollment.enrollmentId));
        expireReview();
        clearHostLinkReviewState();
        if (state.host) {
          observeHost(
            { host, scope },
            { hostKeyThumbprint: state.host.hostKeyThumbprint, enrollment: null },
          );
        }
      }, "hostError"),
    startLink: (enrollmentId: string, profile: TeamHostAdminProfile) =>
      run(async (screen) => {
        const trimmed = enrollmentId.trim();
        const team = selectedTeam();
        if (
          !state.multiTeamSupported ||
          !relay.startLink ||
          !team ||
          team.role !== "admin" ||
          trimmed.length === 0
        ) {
          throw new TeamHostAdminError({ reason: "permissionDenied" });
        }
        if (state.host?.enrollment?.enrollmentId === trimmed && !state.hostSupportsLinkApproval) {
          throw new TeamHostAdminError({ reason: "unsupportedHost" });
        }
        const targetEnvironmentId = resolveEnvironmentIdForEnrollment(trimmed);
        if (targetEnvironmentId !== null) {
          const candidate = input.host(targetEnvironmentId);
          if (candidate && candidate.isCurrent() && candidate.supportsLinkApproval !== true) {
            throw new TeamHostAdminError({ reason: "unsupportedHost" });
          }
        }
        const started = await relayScope.relay(
          (headers) => relay.startLink!(headers, team.id, trimmed, profile),
          relay.isUnauthorized,
        );
        const claims = await relayScope.run(() =>
          Effect.runPromise(readTeamHostLinkChallenge(started.challenge)),
        );
        if (screen !== screenEpoch) return;
        if (
          started.teamId !== team.id ||
          started.enrollmentId !== trimmed ||
          claims.teamId !== team.id ||
          claims.teamName !== started.teamName ||
          claims.enrollmentId !== trimmed ||
          claims.environmentId !== started.environmentId ||
          claims.approvalId !== started.approvalId ||
          claims.profile !== started.profile ||
          claims.sub !== session.accountId ||
          claims.iss !== relay.origin ||
          claims.aud !== teamHostEnvironmentAudience(started.environmentId)
        ) {
          throw new TeamHostAdminError({ reason: "invalidChallenge" });
        }
        const visibility = teamHostLinkVisibilityNotice({
          teamId: started.teamId,
          teamName: started.teamName,
          profile: started.profile,
        });
        pendingLinkSecret = {
          teamId: started.teamId,
          teamName: started.teamName,
          enrollmentId: started.enrollmentId,
          environmentId: started.environmentId,
          approvalId: started.approvalId,
          profile: started.profile,
          challenge: started.challenge,
          claims,
        };
        update({
          detachResult: null,
          pendingLink: {
            teamId: started.teamId,
            teamName: started.teamName,
            enrollmentId: started.enrollmentId,
            environmentId: started.environmentId,
            approvalId: started.approvalId,
            profile: started.profile,
            challengeExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(claims.exp * 1_000)),
            visibility,
            hostApproved: false,
          },
        });
        if (
          state.host?.enrollment?.enrollmentId === started.enrollmentId &&
          state.hostSupportsLinkApproval &&
          observedHost?.host.isCurrent()
        ) {
          await prepareHostLinkReview(started.challenge, true, screen);
        }
      }),
    reviewLinkChallenge: (rawChallenge: string) =>
      run(async (screen) => {
        const trimmed = rawChallenge.trim();
        if (!trimmed) {
          clearHostLinkReviewState();
          throw new TeamHostAdminError({ reason: "invalidChallenge" });
        }
        const challenge = Redacted.make(trimmed);
        await prepareHostLinkReview(challenge, false, screen);
      }, "hostError"),
    approveLinkOnHost: (confirmation: HostLinkApprovalConfirmation) =>
      run(async (screen) => {
        const pending = hostLinkSecret;
        if (
          !pending ||
          pending.approvalId !== confirmation.approvalId ||
          pending.claims.jti !== confirmation.challengeId
        ) {
          throw new TeamHostAdminError({ reason: "scopeChanged" });
        }
        pending.scope.assertCurrent();
        if (!pending.host.supportsLinkApproval || !pending.host.approveLink) {
          throw new TeamHostAdminError({ reason: "unsupportedHost" });
        }
        if (
          !pending.host.canApproveViewer ||
          (pending.profile === "trusted-operator" && !pending.host.canApproveOperator)
        ) {
          throw new TeamHostAdminError({ reason: "permissionDenied" });
        }
        const result = await pending.scope.run(() =>
          pending.host.approveLink!(
            pending.scope.assertCurrent,
            {
              challenge: pending.challenge,
              enrollmentId: pending.enrollmentId,
              teamId: pending.teamId,
              teamName: pending.teamName,
              profile: pending.profile,
            },
            pending.relayKeyThumbprint,
            pending.claims,
          ),
        );
        const previousHost = state.host;
        if (previousHost?.enrollment?.enrollmentId === pending.enrollmentId) {
          const nextLinks = [
            ...(previousHost.links ?? []).filter((link) => link.teamId !== result.link.teamId),
            result.link,
          ];
          observeHost(
            { host: pending.host, scope: pending.scope },
            {
              ...previousHost,
              links: nextLinks,
            },
          );
        }
        if (screen !== screenEpoch) return;
        hostLinkSecret = { ...pending, proof: result.proof };
        if (
          pendingLinkSecret &&
          pendingLinkSecret.teamId === pending.teamId &&
          pendingLinkSecret.enrollmentId === pending.enrollmentId &&
          pendingLinkSecret.approvalId === pending.approvalId
        ) {
          pendingLinkSecret = { ...pendingLinkSecret, proof: result.proof };
        }
        update({
          hostLinkReview: state.hostLinkReview && {
            ...state.hostLinkReview,
            visibility: result.visibility,
            approvedProofReady: true,
          },
          pendingLink:
            state.pendingLink &&
            state.pendingLink.teamId === pending.teamId &&
            state.pendingLink.enrollmentId === pending.enrollmentId &&
            state.pendingLink.approvalId === pending.approvalId
              ? { ...state.pendingLink, hostApproved: true }
              : state.pendingLink,
        });
      }, "hostError"),
    completeLink: (rawProof?: string) =>
      run(async (screen) => {
        const pending = pendingLinkSecret;
        const team = selectedTeam();
        if (
          !pending ||
          !team ||
          team.id !== pending.teamId ||
          team.role !== "admin" ||
          !relay.completeLink
        ) {
          throw new TeamHostAdminError({ reason: "scopeChanged" });
        }
        const trimmed = rawProof?.trim();
        const proof = trimmed ? Redacted.make(trimmed) : pending.proof;
        if (!proof) throw new TeamHostAdminError({ reason: "linkProofInvalid" });
        const completed = await relayScope.relay(
          (headers) => relay.completeLink!(headers, pending.teamId, pending.enrollmentId, proof),
          relay.isUnauthorized,
        );
        grantCache.delete(teamHostScopeKey(pending.teamId, pending.enrollmentId));
        clearPendingLink();
        if (
          hostLinkSecret &&
          hostLinkSecret.teamId === pending.teamId &&
          hostLinkSecret.enrollmentId === pending.enrollmentId
        ) {
          clearHostLinkReviewState();
        }
        const nextLinks = [
          ...(state.teamLinks ?? []).filter((link) => link.enrollmentId !== completed.enrollmentId),
          completed,
        ];
        const cached = teamCache.get(team.id);
        if (cached) {
          cached.links = nextLinks;
        }
        update({
          teamLinks: nextLinks,
          selectedEnrollmentId: completed.enrollmentId,
          environmentId: completed.environmentId,
          grants: null,
          grantsApprovalId: null,
        });
        await Promise.all([
          loadGrants(scopeEpoch),
          state.installationHosts !== null &&
          isInstallationAdminNow() &&
          !state.installationHostsDenied &&
          relay.listInstallationHosts
            ? loadInstallationHostsPage(scopeEpoch, screen)
            : Promise.resolve(),
        ]);
      }),
    cancelPendingLink: () =>
      run(async () => {
        const pending = pendingLinkSecret;
        if (!pending) return;
        const team = selectedTeam();
        if (team && team.id === pending.teamId && team.role === "admin" && relay.detachLink) {
          const existingLink = state.teamLinks?.find(
            (link) => link.enrollmentId === pending.enrollmentId,
          );
          if (!existingLink) {
            await relayScope.relay(
              (headers) => relay.detachLink!(headers, pending.teamId, pending.enrollmentId),
              relay.isUnauthorized,
            );
          }
        }
        clearPendingLink();
        if (hostLinkSecret?.fromThisSession) {
          clearHostLinkReviewState();
        }
      }),
    detachLink: (
      enrollmentId: string,
      teamId: string,
      teamName: string,
      explicitEnvironmentId?: EnvironmentId,
    ) =>
      run(async (screen) => {
        // Anchor links use whole-host disable/unlink, never extra-team detach.
        if (
          state.host?.enrollment?.enrollmentId === enrollmentId &&
          state.host.enrollment.teamId === teamId
        ) {
          throw new TeamHostAdminError({ reason: "staleVersion" });
        }
        const canDetachRelay =
          state.multiTeamSupported &&
          relay.detachLink !== undefined &&
          (state.teams?.some((team) => team.id === teamId && team.role === "admin") ?? false);

        const teamLabel = teamHostAdminTeamLabels(state)(teamId, teamName);
        const targetEnvironmentId = resolveEnvironmentIdForEnrollment(
          enrollmentId,
          explicitEnvironmentId,
        );

        let hostConnection: ReturnType<typeof readHost> | null = null;
        if (
          state.host?.enrollment?.enrollmentId === enrollmentId &&
          state.hostSupportsLinkApproval &&
          observedHost?.host.isCurrent() === true &&
          observedHost.host.detachLink !== undefined
        ) {
          hostConnection = observedHost;
        } else if (targetEnvironmentId !== null) {
          const candidate = input.host(targetEnvironmentId);
          if (
            candidate &&
            candidate.isCurrent() &&
            candidate.supportsLinkApproval === true &&
            candidate.detachLink !== undefined
          ) {
            hostConnection = {
              host: candidate,
              scope: createTeamHostAdminScope(registry, session, candidate.isCurrent, {
                requireInstallationAdmin,
              }),
            };
          }
        }

        const canDetachHost = hostConnection !== null;
        if (!canDetachRelay && !canDetachHost) {
          throw new TeamHostAdminError({ reason: "permissionDenied" });
        }

        let relayStatus: TeamHostDetachOutcome["relay"] = "skipped";
        let hostStatus: TeamHostDetachOutcome["host"] = "skipped";
        let relayError: TeamHostAdminErrorReason | undefined;
        let hostError: TeamHostAdminErrorReason | undefined;

        if (hostConnection?.host.detachLink) {
          try {
            await hostConnection.scope.run(() =>
              hostConnection.host.detachLink!(hostConnection.scope.assertCurrent, {
                enrollmentId,
                teamId,
              }),
            );
            hostStatus = "detached";
            if (state.host?.enrollment?.enrollmentId === enrollmentId) {
              const remaining = (state.host.links ?? []).filter((link) => link.teamId !== teamId);
              observeHost(hostConnection, {
                ...state.host,
                links: remaining,
              });
            }
            if (
              hostLinkSecret &&
              hostLinkSecret.enrollmentId === enrollmentId &&
              hostLinkSecret.teamId === teamId
            ) {
              clearHostLinkReviewState();
            }
          } catch (error) {
            hostStatus = "failed";
            hostError = describeError(error);
          }
        }

        const outcome = (
          relay: TeamHostDetachOutcome["relay"],
          relayError?: TeamHostAdminErrorReason,
        ): TeamHostDetachOutcome => ({
          teamId,
          teamLabel,
          enrollmentId,
          relay,
          host: hostStatus,
          ...(relayError !== undefined ? { relayError } : {}),
          ...(hostError !== undefined ? { hostError } : {}),
        });

        if (canDetachRelay && relay.detachLink) {
          try {
            await relayScope.relay(
              (headers) => relay.detachLink!(headers, teamId, enrollmentId),
              relay.isUnauthorized,
              (expiry) =>
                registry.set(teamHostDetachOutcomeAtom, {
                  ...expiry,
                  outcome: outcome("failed", "sessionExpired"),
                }),
            );
            relayStatus = "detached";
            grantCache.delete(teamHostScopeKey(teamId, enrollmentId));
            const cached = teamCache.get(teamId);
            if (cached?.links) {
              cached.links = cached.links.filter((link) => link.enrollmentId !== enrollmentId);
            }
            if (state.selectedTeamId === teamId) {
              update({
                teamLinks:
                  state.teamLinks?.filter((link) => link.enrollmentId !== enrollmentId) ??
                  state.teamLinks,
                ...(activeEnrollmentId() === enrollmentId
                  ? { grants: null, grantsApprovalId: null, grantError: null }
                  : {}),
              });
            }
            if (
              pendingLinkSecret &&
              pendingLinkSecret.enrollmentId === enrollmentId &&
              pendingLinkSecret.teamId === teamId
            ) {
              clearPendingLink();
            }
            if (
              state.installationHosts !== null &&
              isInstallationAdminNow() &&
              !state.installationHostsDenied &&
              relay.listInstallationHosts
            ) {
              await loadInstallationHostsPage(scopeEpoch, screen);
            }
          } catch (error) {
            relayStatus = "failed";
            relayError = describeError(error);
            await refreshTeamAccess(error);
          }
        }

        update({ detachResult: outcome(relayStatus, relayError) });
      }),
    setGrant: (
      enrollmentId: string,
      user: TeamHostGrantTarget,
      expectedVersion: number,
      profile: TeamHostAdminProfile | null,
    ) =>
      run(async () => {
        if (state.multiTeamSupported) {
          const team = selectedTeam();
          const link = currentTeamLink(enrollmentId);
          const { grants, teamMembers } = state;
          if (!team || team.role !== "admin" || !link || grants === null || !relay.setScopedGrant)
            return;
          const existing = grants.find(({ accountId }) => accountId === user.userId);
          if ((existing?.version ?? 0) !== expectedVersion) {
            throw new TeamHostAdminError({ reason: "staleVersion" });
          }
          if (profile === null && !existing?.enabled) return;
          if (
            profile !== null &&
            !teamMembers?.some(({ userId, enabled }) => userId === user.userId && enabled)
          )
            return;
          if (profile !== null && !teamHostAllowsProfile(link.profile, profile)) return;
          if (state.grantsApprovalId !== link.approvalId) {
            grantCache.delete(teamHostScopeKey(team.id, enrollmentId));
            teamCache.delete(team.id);
            throw new TeamHostAdminError({ reason: "staleVersion" });
          }
          const expectedApprovalId = link.approvalId;
          const updated = await relayScope.relay(
            (headers) =>
              relay.setScopedGrant!(headers, team.id, enrollmentId, user.userId, {
                expectedVersion,
                enabled: profile !== null,
                profile: profile ?? existing?.profile ?? "viewer",
                expectedApprovalId,
              }),
            relay.isUnauthorized,
          );
          const nextGrants = [
            ...grants.filter(({ accountId }) => accountId !== updated.accountId),
            updated,
          ];
          grantCache.set(teamHostScopeKey(team.id, enrollmentId), {
            approvalId: updated.approvalId,
            grants: nextGrants,
          });
          update({ grants: nextGrants, grantsApprovalId: updated.approvalId });
          return;
        }

        const enrollment = currentEnrollment();
        const { grants } = state;
        if (
          enrollment?.status !== "active" ||
          enrollment.enrollmentId !== enrollmentId ||
          !enrollment.enrollment ||
          grants === null
        )
          return;
        const existing = grants.find(({ accountId }) => accountId === user.userId);
        if ((existing?.version ?? 0) !== expectedVersion) {
          throw new TeamHostAdminError({ reason: "staleVersion" });
        }
        if (profile === null && !existing?.enabled) return;
        if (
          profile !== null &&
          !registry
            .get(wsConnectAccountAtom)
            .users?.some(({ userId, enabled }) => userId === user.userId && enabled)
        )
          return;
        if (profile === "trusted-operator" && enrollment.enrollment.profile !== profile) return;
        const updated = await relayScope.relay(
          (headers) =>
            relay.setGrant(headers, enrollment.enrollmentId, user.userId, {
              expectedVersion,
              enabled: profile !== null,
              profile: profile ?? existing?.profile ?? "viewer",
            }),
          relay.isUnauthorized,
        );
        update({
          grants: [...grants.filter(({ accountId }) => accountId !== updated.accountId), updated],
        });
      }, "grantError"),
  };
}
