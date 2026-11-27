import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime } from "./baseSchemas.ts";
import { WS_CONNECT_TEAM_PATHS, WsConnectTeamId, WsConnectTeamName } from "./wsConnectAuth.ts";

export const TEAM_HOST_RELAY_PATH = "/v1/ws-connect/team-hosts";
export const TEAM_HOST_ADMIN_PATH = "/v1/ws-connect/admin/hosts";

export const TeamHostOpaqueId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/u),
);
export const TeamHostKeyThumbprint = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));
export const TeamHostHttpsOrigin = Schema.String.check(
  Schema.makeFilter((value: string) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value;
    } catch {
      return false;
    }
  }),
);
export const TeamHostApprovedOrigins = Schema.Array(TeamHostHttpsOrigin).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(8),
  Schema.makeFilter((origins: ReadonlyArray<string>) => new Set(origins).size === origins.length),
);

export const TeamHostRelayProfile = Schema.Literals(["viewer", "trusted-operator"]);
export type TeamHostRelayProfile = typeof TeamHostRelayProfile.Type;

export const TEAM_HOST_RELAY_PERMISSIONS = {
  viewer: ["orchestration:read"],
  "trusted-operator": ["orchestration:read", "orchestration:operate"],
} as const;

export const TeamHostRelayPermissions = Schema.Union([
  Schema.Tuple([Schema.Literal("orchestration:read")]),
  Schema.Tuple([Schema.Literal("orchestration:read"), Schema.Literal("orchestration:operate")]),
]);

const Precondition = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }));
export const TeamHostRevision = Precondition.check(Schema.isGreaterThan(0));
const CompactToken = Schema.String.check(
  Schema.isMaxLength(48 * 1024),
  Schema.isPattern(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u),
);
const Proof = Schema.RedactedFromValue(CompactToken);

export const TeamHostEnrollmentStatus = Schema.Literals(["pending", "active", "disabled"]);
export type TeamHostEnrollmentStatus = typeof TeamHostEnrollmentStatus.Type;

const ReviewedEnrollment = Schema.Struct({
  teamId: TeamHostOpaqueId,
  environmentId: EnvironmentId,
  enrollmentId: TeamHostOpaqueId,
  relayIssuer: TeamHostHttpsOrigin,
  relaySigningPublicKey: Schema.String,
  hostKeyThumbprint: TeamHostKeyThumbprint,
  origins: TeamHostApprovedOrigins,
  profile: TeamHostRelayProfile,
  permissions: TeamHostRelayPermissions,
});

const EnrollmentRecord = Schema.Struct({
  environmentId: EnvironmentId,
  enrollmentId: TeamHostOpaqueId,
  revision: TeamHostRevision,
  status: TeamHostEnrollmentStatus,
  challengeExpiresAt: IsoDateTime,
  enrollment: Schema.NullOr(ReviewedEnrollment),
});
export type TeamHostEnrollmentRecord = typeof EnrollmentRecord.Type;

export const TeamHostStartEnrollmentRequest = Schema.Struct({
  environmentId: EnvironmentId,
  expectedRevision: Precondition,
});
export type TeamHostStartEnrollmentRequest = typeof TeamHostStartEnrollmentRequest.Type;

const StartEnrollmentResponse = Schema.Struct({
  teamId: TeamHostOpaqueId,
  environmentId: EnvironmentId,
  enrollmentId: TeamHostOpaqueId,
  revision: TeamHostRevision,
  challenge: Proof,
  challengeExpiresAt: IsoDateTime,
  relayIssuer: TeamHostHttpsOrigin,
  relaySigningPublicKey: Schema.String,
});
export type TeamHostStartEnrollmentResponse = typeof StartEnrollmentResponse.Type;

export const TeamHostCompleteEnrollmentRequest = Schema.Struct({
  expectedRevision: Precondition,
  proof: Proof,
  reviewedHostKeyThumbprint: TeamHostKeyThumbprint,
  reviewedOrigins: TeamHostApprovedOrigins,
  reviewedProfile: TeamHostRelayProfile,
});
export type TeamHostCompleteEnrollmentRequest = typeof TeamHostCompleteEnrollmentRequest.Type;

const Grant = Schema.Struct({
  enrollmentId: TeamHostOpaqueId,
  accountId: TeamHostOpaqueId,
  grantId: TeamHostOpaqueId,
  version: TeamHostRevision,
  enabled: Schema.Boolean,
  profile: TeamHostRelayProfile,
  permissions: TeamHostRelayPermissions,
});
export type TeamHostGrant = typeof Grant.Type;

export const TeamHostPutGrantRequest = Schema.Struct({
  expectedVersion: Precondition,
  enabled: Schema.Boolean,
  profile: Schema.optionalKey(TeamHostRelayProfile),
});
export type TeamHostPutGrantRequest = typeof TeamHostPutGrantRequest.Type;

const GrantedHost = Schema.Struct({
  environmentId: EnvironmentId,
  enrollmentId: TeamHostOpaqueId,
  origins: TeamHostApprovedOrigins,
  grantId: TeamHostOpaqueId,
  grantVersion: TeamHostRevision,
  profile: TeamHostRelayProfile,
  permissions: TeamHostRelayPermissions,
});
export type TeamHostGrantedHost = typeof GrantedHost.Type;

const AssertionResponse = Schema.Struct({ assertion: Proof, leaseExpiresAt: IsoDateTime });
export type TeamHostAssertionResponse = typeof AssertionResponse.Type;
export const TeamHostIssueAssertionRequest = Schema.Struct({ environmentId: EnvironmentId });
export const TeamHostDisableEnrollmentRequest = Schema.Struct({ expectedRevision: Precondition });

const errorResponses = [
  Schema.Struct({
    code: Schema.Literals([
      "team_host_enrollment_proof_invalid",
      "team_host_link_proof_invalid",
      "team_host_query_invalid",
    ]),
  }).annotate({ httpApiStatus: 400 }),
  Schema.Struct({
    code: Schema.Literals(["team_host_auth_invalid", "team_host_proof_invalid"]),
  }).annotate({ httpApiStatus: 401 }),
  Schema.Struct({
    code: Schema.Literals([
      "team_host_admin_required",
      "team_host_grant_required",
      "team_host_profile_forbidden",
    ]),
  }).annotate({ httpApiStatus: 403 }),
  Schema.Struct({ code: Schema.Literal("team_host_not_found") }).annotate({ httpApiStatus: 404 }),
  Schema.Struct({ code: Schema.Literal("team_host_conflict") }).annotate({ httpApiStatus: 409 }),
  Schema.Struct({ code: Schema.Literal("team_host_internal") }).annotate({ httpApiStatus: 500 }),
] as const;
export const TeamHostRelayErrorCode = Schema.Union(errorResponses).mapMembers((members) =>
  members.map((member) => member.fields.code),
);
export type TeamHostRelayErrorCode = typeof TeamHostRelayErrorCode.Type;

const enrollmentParams = { enrollmentId: TeamHostOpaqueId };
const bearerHeaders = { authorization: Schema.optionalKey(Schema.String) };
const common = { headers: bearerHeaders, error: errorResponses };
const teamHosts = HttpApiGroup.make("teamHosts")
  .add(
    HttpApiEndpoint.get("listHosts", TEAM_HOST_RELAY_PATH, {
      ...common,
      success: Schema.Struct({ teamId: TeamHostOpaqueId, hosts: Schema.Array(GrantedHost) }),
    }),
    HttpApiEndpoint.post("issueAssertion", `${TEAM_HOST_RELAY_PATH}/:enrollmentId/assertions`, {
      ...common,
      params: enrollmentParams,
      headers: { ...bearerHeaders, dpop: Schema.optionalKey(Schema.String) },
      payload: TeamHostIssueAssertionRequest,
      success: AssertionResponse,
    }),
    HttpApiEndpoint.get("listEnrollments", `${TEAM_HOST_RELAY_PATH}/enrollments`, {
      ...common,
      success: Schema.Struct({
        teamId: TeamHostOpaqueId,
        enrollments: Schema.Array(EnrollmentRecord),
      }),
    }),
    HttpApiEndpoint.post("startEnrollment", `${TEAM_HOST_RELAY_PATH}/enrollments`, {
      ...common,
      payload: TeamHostStartEnrollmentRequest,
      success: StartEnrollmentResponse,
    }),
    HttpApiEndpoint.post(
      "completeEnrollment",
      `${TEAM_HOST_RELAY_PATH}/enrollments/:enrollmentId/complete`,
      {
        ...common,
        params: enrollmentParams,
        payload: TeamHostCompleteEnrollmentRequest,
        success: EnrollmentRecord,
      },
    ),
    HttpApiEndpoint.post("disableEnrollment", `${TEAM_HOST_RELAY_PATH}/:enrollmentId/disable`, {
      ...common,
      params: enrollmentParams,
      payload: TeamHostDisableEnrollmentRequest,
      success: EnrollmentRecord,
    }),
    HttpApiEndpoint.get("listGrants", `${TEAM_HOST_RELAY_PATH}/:enrollmentId/grants`, {
      ...common,
      params: enrollmentParams,
      success: Schema.Struct({ grants: Schema.Array(Grant) }),
    }),
    HttpApiEndpoint.put("putGrant", `${TEAM_HOST_RELAY_PATH}/:enrollmentId/grants/:accountId`, {
      ...common,
      params: { ...enrollmentParams, accountId: TeamHostOpaqueId },
      payload: TeamHostPutGrantRequest,
      success: Grant,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" });

export const TeamHostRelayApi = HttpApi.make("TeamHostRelayApi").add(teamHosts);

const hostsPath = `${WS_CONNECT_TEAM_PATHS.team}/hosts` as const;
const hostPath = `${hostsPath}/:enrollmentId` as const;
export const teamHostScopedAssertionPath = (teamId: string, enrollmentId: string) =>
  `${WS_CONNECT_TEAM_PATHS.teams}/${encodeURIComponent(teamId)}/hosts/${encodeURIComponent(enrollmentId)}/assertions`;

const teamParams = { teamId: WsConnectTeamId };
const hostParams = { ...teamParams, ...enrollmentParams };
const ApprovalId = Schema.NullOr(TeamHostOpaqueId);
const ScopedGrant = Schema.Struct({
  ...Grant.fields,
  teamId: WsConnectTeamId,
  approvalId: ApprovalId,
});
const ScopedHost = Schema.Struct({ ...GrantedHost.fields, approvalId: ApprovalId });
const Link = Schema.Struct({
  teamId: WsConnectTeamId,
  environmentId: EnvironmentId,
  enrollmentId: TeamHostOpaqueId,
  approvalId: ApprovalId,
  profile: TeamHostRelayProfile,
  permissions: TeamHostRelayPermissions,
});

export const TeamHostStartLinkRequest = Schema.Struct({ profile: TeamHostRelayProfile });
const StartLinkResponse = Schema.Struct({
  ...Link.fields,
  approvalId: TeamHostOpaqueId,
  teamName: WsConnectTeamName,
  challenge: Proof,
  challengeExpiresAt: IsoDateTime,
});
export const TeamHostCompleteLinkRequest = Schema.Struct({ proof: Proof });
const CompleteLinkResponse = Schema.Struct({ ...Link.fields, approvalId: TeamHostOpaqueId });
const DetachLinkResponse = Schema.Struct({ ...hostParams, detached: Schema.Boolean });
export const TeamHostPutScopedGrantRequest = Schema.Struct({
  ...TeamHostPutGrantRequest.fields,
  expectedApprovalId: ApprovalId,
});
const ScopedDirectory = Schema.Struct({
  teamId: WsConnectTeamId,
  hosts: Schema.Array(ScopedHost),
  links: Schema.optionalKey(Schema.Array(Link)),
});
const DisabledHost = Schema.Struct({
  enrollmentId: TeamHostOpaqueId,
  revision: TeamHostRevision,
  status: Schema.Literal("disabled"),
});
const AdminHostTeam = Schema.Struct({
  teamId: WsConnectTeamId,
  name: WsConnectTeamName,
  archived: Schema.Boolean,
});
const AdminHost = Schema.Struct({
  ...enrollmentParams,
  environmentId: EnvironmentId,
  status: TeamHostEnrollmentStatus,
  revision: TeamHostRevision,
  anchorTeam: AdminHostTeam,
  links: Schema.Array(Schema.Struct({ ...AdminHostTeam.fields, approvalId: ApprovalId })),
});
export const TeamHostAdminListQuery = Schema.Struct({
  cursor: Schema.optionalKey(TeamHostOpaqueId),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
});
export const TeamHostAdminHostPage = Schema.Struct({
  hosts: Schema.Array(AdminHost),
  nextCursor: Schema.NullOr(TeamHostOpaqueId),
});

export type TeamHostStartLinkResponse = typeof StartLinkResponse.Type;
export type TeamHostCompleteLinkResponse = typeof CompleteLinkResponse.Type;
export type TeamHostDetachLinkResponse = typeof DetachLinkResponse.Type;
export type TeamHostPutScopedGrantRequest = typeof TeamHostPutScopedGrantRequest.Type;
export type TeamHostScopedDirectory = typeof ScopedDirectory.Type;
export type TeamHostScopedGrant = typeof ScopedGrant.Type;
export type TeamHostDisabledHost = typeof DisabledHost.Type;
export type TeamHostAdminListQuery = typeof TeamHostAdminListQuery.Type;
export type TeamHostAdminHostPage = typeof TeamHostAdminHostPage.Type;

const scopedTeamHosts = HttpApiGroup.make("scopedTeamHosts")
  .add(
    HttpApiEndpoint.get("listHosts", hostsPath, {
      ...common,
      params: teamParams,
      success: ScopedDirectory,
    }),
    HttpApiEndpoint.get("listEnrollments", `${hostsPath}/enrollments`, {
      ...common,
      params: teamParams,
      success: Schema.Struct({
        teamId: WsConnectTeamId,
        enrollments: Schema.Array(EnrollmentRecord),
      }),
    }),
    HttpApiEndpoint.post("startEnrollment", `${hostsPath}/enrollments`, {
      ...common,
      params: teamParams,
      payload: TeamHostStartEnrollmentRequest,
      success: StartEnrollmentResponse,
    }),
    HttpApiEndpoint.post("completeEnrollment", `${hostsPath}/enrollments/:enrollmentId/complete`, {
      ...common,
      params: hostParams,
      payload: TeamHostCompleteEnrollmentRequest,
      success: EnrollmentRecord,
    }),
    HttpApiEndpoint.post("startLink", `${hostPath}/link`, {
      ...common,
      params: hostParams,
      payload: TeamHostStartLinkRequest,
      success: StartLinkResponse,
    }),
    HttpApiEndpoint.post("completeLink", `${hostPath}/link/complete`, {
      ...common,
      params: hostParams,
      payload: TeamHostCompleteLinkRequest,
      success: CompleteLinkResponse,
    }),
    HttpApiEndpoint.delete("detachLink", `${hostPath}/link`, {
      ...common,
      params: hostParams,
      success: DetachLinkResponse,
    }),
    HttpApiEndpoint.get("listGrants", `${hostPath}/grants`, {
      ...common,
      params: hostParams,
      success: Schema.Struct({ approvalId: ApprovalId, grants: Schema.Array(ScopedGrant) }),
    }),
    HttpApiEndpoint.put("putGrant", `${hostPath}/grants/:accountId`, {
      ...common,
      params: { ...hostParams, accountId: TeamHostOpaqueId },
      payload: TeamHostPutScopedGrantRequest,
      success: ScopedGrant,
    }),
    HttpApiEndpoint.post("issueAssertion", `${hostPath}/assertions`, {
      ...common,
      params: hostParams,
      headers: { ...bearerHeaders, dpop: Schema.optionalKey(Schema.String) },
      payload: TeamHostIssueAssertionRequest,
      success: AssertionResponse,
    }),
    HttpApiEndpoint.get("listInstallationHosts", TEAM_HOST_ADMIN_PATH, {
      ...common,
      // GET payloads are URL parameters. The raw handler validates them after authorization.
      payload: TeamHostAdminListQuery.fields,
      success: TeamHostAdminHostPage,
    }),
    HttpApiEndpoint.post("disableEnrollment", `${TEAM_HOST_ADMIN_PATH}/:enrollmentId/disable`, {
      ...common,
      params: enrollmentParams,
      payload: TeamHostDisableEnrollmentRequest,
      success: DisabledHost,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" });

export const TeamHostScopedRelayApi = HttpApi.make("TeamHostScopedRelayApi").add(scopedTeamHosts);
