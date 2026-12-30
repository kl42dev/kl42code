import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime } from "./baseSchemas.ts";
import {
  PersonalHostEnrollmentId,
  PersonalHostJwt,
  PersonalHostLabel,
  PersonalHostOrigins,
} from "./personalHostAccess.ts";
import { JwkThumbprint, TeamHostHttpsOrigin } from "./teamHostAccess.ts";

export const PERSONAL_HOST_RELAY_PATH = "/v1/ws-connect/personal-hosts";
export const personalHostAssertionPath = (enrollmentId: string) =>
  `${PERSONAL_HOST_RELAY_PATH}/${encodeURIComponent(enrollmentId)}/assertions`;

const Precondition = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }));
const Revision = Precondition.check(Schema.isGreaterThan(0));

export const PersonalHostEnrollmentStatus = Schema.Literals(["pending", "active", "disabled"]);
export type PersonalHostEnrollmentStatus = typeof PersonalHostEnrollmentStatus.Type;

const ReviewedPersonalHost = Schema.Struct({
  label: PersonalHostLabel,
  origins: PersonalHostOrigins,
  relayIssuer: TeamHostHttpsOrigin,
  relaySigningPublicKey: Schema.String,
  hostKeyThumbprint: JwkThumbprint,
});

const PersonalHostEnrollmentRecord = Schema.Struct({
  environmentId: EnvironmentId,
  enrollmentId: PersonalHostEnrollmentId,
  revision: Revision,
  status: PersonalHostEnrollmentStatus,
  challengeExpiresAt: IsoDateTime,
  /** The issuer the host pins. A pending enrollment has no other sign of it. */
  relayIssuer: TeamHostHttpsOrigin,
  enrollment: Schema.NullOr(ReviewedPersonalHost),
});
export type PersonalHostEnrollmentRecord = typeof PersonalHostEnrollmentRecord.Type;

const PersonalHostEntry = Schema.Struct({
  environmentId: EnvironmentId,
  enrollmentId: PersonalHostEnrollmentId,
  revision: Revision,
  label: PersonalHostLabel,
  origins: PersonalHostOrigins,
  hostKeyThumbprint: JwkThumbprint,
});
export type PersonalHostEntry = typeof PersonalHostEntry.Type;

export const PersonalHostStartEnrollmentRequest = Schema.Struct({
  environmentId: EnvironmentId,
  /** The caller's highest revision for this environment in `listEnrollments`; 0 when it has none. */
  expectedRevision: Precondition,
});
export type PersonalHostStartEnrollmentRequest = typeof PersonalHostStartEnrollmentRequest.Type;

const StartEnrollmentResponse = Schema.Struct({
  environmentId: EnvironmentId,
  enrollmentId: PersonalHostEnrollmentId,
  revision: Revision,
  challenge: PersonalHostJwt,
  challengeExpiresAt: IsoDateTime,
  relayIssuer: TeamHostHttpsOrigin,
  relaySigningPublicKey: Schema.String,
});
export type PersonalHostStartEnrollmentResponse = typeof StartEnrollmentResponse.Type;

export const PersonalHostCompleteEnrollmentRequest = Schema.Struct({
  expectedRevision: Precondition,
  proof: PersonalHostJwt,
  reviewedHostKeyThumbprint: JwkThumbprint,
  reviewedOrigins: PersonalHostOrigins,
  reviewedLabel: PersonalHostLabel,
});
export type PersonalHostCompleteEnrollmentRequest =
  typeof PersonalHostCompleteEnrollmentRequest.Type;

export const PersonalHostDisableEnrollmentRequest = Schema.Struct({
  expectedRevision: Precondition,
});
export const PersonalHostIssueAssertionRequest = Schema.Struct({ environmentId: EnvironmentId });
const AssertionResponse = Schema.Struct({ assertion: PersonalHostJwt, expiresAt: IsoDateTime });
export type PersonalHostAssertionResponse = typeof AssertionResponse.Type;

const errorResponses = [
  Schema.Struct({
    code: Schema.Literal("personal_host_enrollment_proof_invalid"),
  }).annotate({ httpApiStatus: 400 }),
  Schema.Struct({
    code: Schema.Literals(["personal_host_auth_invalid", "personal_host_proof_invalid"]),
  }).annotate({ httpApiStatus: 401 }),
  Schema.Struct({ code: Schema.Literal("personal_host_not_found") }).annotate({
    httpApiStatus: 404,
  }),
  Schema.Struct({
    code: Schema.Literals(["personal_host_conflict", "personal_host_owned_by_another_account"]),
  }).annotate({ httpApiStatus: 409 }),
  Schema.Struct({ code: Schema.Literal("personal_host_internal") }).annotate({
    httpApiStatus: 500,
  }),
] as const;
export const PersonalHostRelayErrorCode = Schema.Union(errorResponses).mapMembers((members) =>
  members.map((member) => member.fields.code),
);
export type PersonalHostRelayErrorCode = typeof PersonalHostRelayErrorCode.Type;

const params = { enrollmentId: PersonalHostEnrollmentId };
const headers = { authorization: Schema.optionalKey(Schema.String) };
const common = { headers, error: errorResponses };

const personalHosts = HttpApiGroup.make("personalHosts")
  .add(
    HttpApiEndpoint.get("listHosts", PERSONAL_HOST_RELAY_PATH, {
      ...common,
      success: Schema.Struct({ hosts: Schema.Array(PersonalHostEntry) }),
    }),
    HttpApiEndpoint.get("listEnrollments", `${PERSONAL_HOST_RELAY_PATH}/enrollments`, {
      ...common,
      success: Schema.Struct({ enrollments: Schema.Array(PersonalHostEnrollmentRecord) }),
    }),
    HttpApiEndpoint.post("startEnrollment", `${PERSONAL_HOST_RELAY_PATH}/enrollments`, {
      ...common,
      payload: PersonalHostStartEnrollmentRequest,
      success: StartEnrollmentResponse,
    }),
    HttpApiEndpoint.post(
      "completeEnrollment",
      `${PERSONAL_HOST_RELAY_PATH}/enrollments/:enrollmentId/complete`,
      {
        ...common,
        params,
        payload: PersonalHostCompleteEnrollmentRequest,
        success: PersonalHostEnrollmentRecord,
      },
    ),
    HttpApiEndpoint.post("disableEnrollment", `${PERSONAL_HOST_RELAY_PATH}/:enrollmentId/disable`, {
      ...common,
      params,
      payload: PersonalHostDisableEnrollmentRequest,
      success: PersonalHostEnrollmentRecord,
    }),
    HttpApiEndpoint.post("issueAssertion", `${PERSONAL_HOST_RELAY_PATH}/:enrollmentId/assertions`, {
      ...common,
      params,
      headers: { ...headers, dpop: Schema.optionalKey(Schema.String) },
      payload: PersonalHostIssueAssertionRequest,
      success: AssertionResponse,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" });

export const PersonalHostRelayApi = HttpApi.make("PersonalHostRelayApi").add(personalHosts);
