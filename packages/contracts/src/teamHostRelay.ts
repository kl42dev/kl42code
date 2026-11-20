import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime } from "./baseSchemas.ts";

export const TEAM_HOST_RELAY_PATH = "/v1/ws-connect/team-hosts";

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

const StartEnrollmentRequest = Schema.Struct({
  environmentId: EnvironmentId,
  expectedRevision: Precondition,
});
export type TeamHostStartEnrollmentRequest = typeof StartEnrollmentRequest.Type;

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

const CompleteEnrollmentRequest = Schema.Struct({
  expectedRevision: Precondition,
  proof: Proof,
  reviewedHostKeyThumbprint: TeamHostKeyThumbprint,
  reviewedOrigins: TeamHostApprovedOrigins,
  reviewedProfile: TeamHostRelayProfile,
});
export type TeamHostCompleteEnrollmentRequest = typeof CompleteEnrollmentRequest.Type;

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

const PutGrantRequest = Schema.Struct({
  expectedVersion: Precondition,
  enabled: Schema.Boolean,
  profile: Schema.optionalKey(TeamHostRelayProfile),
});
export type TeamHostPutGrantRequest = typeof PutGrantRequest.Type;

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

const errorResponses = [
  Schema.Struct({
    code: Schema.Literal("team_host_enrollment_proof_invalid"),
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
      payload: Schema.Struct({ environmentId: EnvironmentId }),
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
      payload: StartEnrollmentRequest,
      success: StartEnrollmentResponse,
    }),
    HttpApiEndpoint.post(
      "completeEnrollment",
      `${TEAM_HOST_RELAY_PATH}/enrollments/:enrollmentId/complete`,
      {
        ...common,
        params: enrollmentParams,
        payload: CompleteEnrollmentRequest,
        success: EnrollmentRecord,
      },
    ),
    HttpApiEndpoint.post("disableEnrollment", `${TEAM_HOST_RELAY_PATH}/:enrollmentId/disable`, {
      ...common,
      params: enrollmentParams,
      payload: Schema.Struct({ expectedRevision: Precondition }),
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
      payload: PutGrantRequest,
      success: Grant,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" });

export const TeamHostRelayApi = HttpApi.make("TeamHostRelayApi").add(teamHosts);
