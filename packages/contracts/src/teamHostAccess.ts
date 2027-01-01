import * as Schema from "effect/Schema";

import type { AuthGrantScope } from "./auth.ts";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const TEAM_HOST_ACCESS_VERSION = 1 as const;
export const TEAM_HOST_LINK_APPROVAL_VERSION = 1 as const;
export const TEAM_HOST_CHALLENGE_TYP = "t3-team-host-challenge+jwt";
export const TEAM_HOST_ENROLLMENT_TYP = "t3-team-host-enrollment+jwt";
export const TEAM_HOST_ASSERTION_TYP = "t3-team-host+jwt";
export const TEAM_HOST_LINK_CHALLENGE_TYP = "t3-team-host-link-challenge+jwt";
export const TEAM_HOST_LINK_APPROVAL_TYP = "t3-team-host-link-approval+jwt";
export const TEAM_HOST_SCOPED_ASSERTION_TYP = "t3-team-host-v2+jwt";
export const TEAM_HOST_SUBJECT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt";
export const TEAM_HOST_CLOCK_SKEW_SECONDS = 30;
export const TEAM_HOST_CHALLENGE_SECONDS = 300;
export const TEAM_HOST_REDEMPTION_SECONDS = 60;
export const TEAM_HOST_LEASE_SECONDS = 300;

const OpaqueId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:~-]{0,127}$/u));
export const TeamHostEnrollmentId = OpaqueId;
export type TeamHostEnrollmentId = typeof TeamHostEnrollmentId.Type;
export const TeamHostTeamId = OpaqueId;
export type TeamHostTeamId = typeof TeamHostTeamId.Type;
export const TeamHostApprovalId = OpaqueId;
export type TeamHostApprovalId = typeof TeamHostApprovalId.Type;
export const TeamHostTeamName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[^\p{Cc}\p{Cs}]+$/u),
);
export type TeamHostTeamName = typeof TeamHostTeamName.Type;

export const TeamHostHttpsOrigin = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter(
    (value) => {
      try {
        const url = new URL(value);
        return url.protocol === "https:" && url.origin === value;
      } catch {
        return false;
      }
    },
    { expected: "a canonical HTTPS origin" },
  ),
);
export const TeamHostOrigins = Schema.Array(TeamHostHttpsOrigin).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(8),
  Schema.makeFilter((origins) => new Set(origins).size === origins.length),
);
export const Ed25519Spki = Schema.String.check(
  Schema.isMaxLength(1024),
  Schema.isPattern(
    /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u,
  ),
);
export const JwkThumbprint = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u));
export const TeamHostJwt = Schema.RedactedFromValue(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(24_576)),
);

export const TeamHostProfile = Schema.Literals(["viewer", "trusted-operator"]);
export type TeamHostProfile = typeof TeamHostProfile.Type;
export const TEAM_HOST_DEFAULT_PROFILE = "viewer" satisfies TeamHostProfile;

export const TEAM_HOST_PERMISSIONS = {
  viewer: ["orchestration:read"],
  "trusted-operator": ["orchestration:read", "orchestration:operate"],
} as const satisfies Record<TeamHostProfile, ReadonlyArray<AuthGrantScope>>;

const profileFields = {
  profile: TeamHostProfile,
  permissions: Schema.Union([
    Schema.Tuple([Schema.Literal(TEAM_HOST_PERMISSIONS.viewer[0])]),
    Schema.Tuple([
      Schema.Literal(TEAM_HOST_PERMISSIONS["trusted-operator"][0]),
      Schema.Literal(TEAM_HOST_PERMISSIONS["trusted-operator"][1]),
    ]),
  ]),
};

export function teamHostProfileForPermissions(permissions: ReadonlyArray<string>) {
  return TeamHostProfile.literals.find((profile) => {
    const exact = TEAM_HOST_PERMISSIONS[profile];
    return (
      exact.length === permissions.length &&
      exact.every((scope, index) => scope === permissions[index])
    );
  });
}

export function teamHostAllowsProfile(ceiling: TeamHostProfile, profile: TeamHostProfile) {
  return TEAM_HOST_PERMISSIONS[profile].every((scope) =>
    TEAM_HOST_PERMISSIONS[ceiling].some((allowed) => allowed === scope),
  );
}

const exactProfile = Schema.makeFilter(
  (value: { readonly profile: TeamHostProfile; readonly permissions: ReadonlyArray<string> }) =>
    teamHostProfileForPermissions(value.permissions) === value.profile,
);

const enrollmentFields = {
  teamId: OpaqueId,
  environmentId: EnvironmentId,
  enrollmentId: TeamHostEnrollmentId,
};
export const TeamHostEnrollment = Schema.Struct({
  fullAccess: Schema.optionalKey(Schema.Boolean),
  ...enrollmentFields,
  relayIssuer: TeamHostHttpsOrigin,
  relaySigningPublicKey: Ed25519Spki,
  origins: TeamHostOrigins,
  ...profileFields,
}).check(exactProfile);
export type TeamHostEnrollment = typeof TeamHostEnrollment.Type;

export const TeamHostEnrollRequest = Schema.Struct({
  challenge: TeamHostJwt,
  relayIssuer: TeamHostHttpsOrigin,
  relaySigningPublicKey: Ed25519Spki,
  origins: TeamHostOrigins,
  profile: Schema.optionalKey(TeamHostProfile),
});
export type TeamHostEnrollRequest = typeof TeamHostEnrollRequest.Type;

export const TeamHostEnrollResult = Schema.Struct({
  enrollment: TeamHostEnrollment,
  proof: TeamHostJwt,
});
export type TeamHostEnrollResult = typeof TeamHostEnrollResult.Type;

export const TeamHostApprovedLink = Schema.Struct({
  fullAccess: Schema.optionalKey(Schema.Boolean),
  enrollmentId: TeamHostEnrollmentId,
  teamId: TeamHostTeamId,
  teamName: TeamHostTeamName,
  approvalId: TeamHostApprovalId,
  ...profileFields,
  approvedAt: Schema.DateTimeUtcFromString,
}).check(exactProfile);
export type TeamHostApprovedLink = typeof TeamHostApprovedLink.Type;

export const TeamHostSharedVisibilityNotice = Schema.Struct({
  teamId: TeamHostTeamId,
  teamName: TeamHostTeamName,
  profile: TeamHostProfile,
  sharedThreads: Schema.Literal(true),
  operatorRunsAgentsAsHostUser: Schema.Boolean,
  summary: TrimmedNonEmptyString,
});
export type TeamHostSharedVisibilityNotice = typeof TeamHostSharedVisibilityNotice.Type;

export function teamHostLinkVisibilityNotice(input: {
  readonly teamId: TeamHostTeamId;
  readonly teamName: TeamHostTeamName;
  readonly profile: TeamHostProfile;
}): TeamHostSharedVisibilityNotice {
  const operatorRunsAgentsAsHostUser = input.profile === "trusted-operator";
  const summary = operatorRunsAgentsAsHostUser
    ? `Approving team "${input.teamName}" grants its authorized members Trusted Operator access to this environment, which can run agents under this host's OS account. Every team linked to this environment sees the same threads. Use separate environments for distinct visibility.`
    : `Approving team "${input.teamName}" grants its authorized members Viewer access to this environment. Every team linked to this environment sees the same threads. Use separate environments for distinct visibility.`;
  return {
    teamId: input.teamId,
    teamName: input.teamName,
    profile: input.profile,
    sharedThreads: true,
    operatorRunsAgentsAsHostUser,
    summary,
  };
}

export const TeamHostApproveLinkRequest = Schema.Struct({
  challenge: TeamHostJwt,
  enrollmentId: TeamHostEnrollmentId,
  teamId: TeamHostTeamId,
  teamName: TeamHostTeamName,
  profile: TeamHostProfile,
});
export type TeamHostApproveLinkRequest = typeof TeamHostApproveLinkRequest.Type;

export const TeamHostApproveLinkResult = Schema.Struct({
  link: TeamHostApprovedLink,
  proof: TeamHostJwt,
  visibility: TeamHostSharedVisibilityNotice,
});
export type TeamHostApproveLinkResult = typeof TeamHostApproveLinkResult.Type;

export const TeamHostDetachLinkRequest = Schema.Struct({
  enrollmentId: TeamHostEnrollmentId,
  teamId: TeamHostTeamId,
});
export type TeamHostDetachLinkRequest = typeof TeamHostDetachLinkRequest.Type;

export const TeamHostDetachLinkResult = Schema.Struct({
  enrollmentId: TeamHostEnrollmentId,
  teamId: TeamHostTeamId,
  detached: Schema.Boolean,
});
export type TeamHostDetachLinkResult = typeof TeamHostDetachLinkResult.Type;

export const TeamHostConfirmRequest = Schema.Struct({
  enrollmentId: TeamHostEnrollmentId,
  teamId: TeamHostTeamId,
  approvalId: Schema.optionalKey(TeamHostApprovalId),
});
export type TeamHostConfirmRequest = typeof TeamHostConfirmRequest.Type;

export const TeamHostState = Schema.Struct({
  enrollment: Schema.NullOr(TeamHostEnrollment),
  hostKeyThumbprint: JwkThumbprint,
  links: Schema.optionalKey(Schema.Array(TeamHostApprovedLink)),
});
export type TeamHostState = typeof TeamHostState.Type;
export const TeamHostUnenrollRequest = Schema.Struct({ enrollmentId: TeamHostEnrollmentId });
export const TeamHostUnenrollResult = Schema.Struct({ enrollment: Schema.Null });
export type TeamHostUnenrollResult = typeof TeamHostUnenrollResult.Type;

export const TeamHostSession = Schema.Struct({
  enrollmentId: TeamHostEnrollmentId,
  profile: TeamHostProfile,
  teamId: Schema.optionalKey(TeamHostTeamId),
  approvalId: Schema.optionalKey(TeamHostApprovalId),
});
export type TeamHostSession = typeof TeamHostSession.Type;

const jwtFields = {
  iss: Schema.String,
  aud: Schema.String,
  jti: OpaqueId,
  iat: NonNegativeInt,
  exp: NonNegativeInt,
};

export const TeamHostChallengeClaims = Schema.Struct({
  ...jwtFields,
  ...enrollmentFields,
  sub: OpaqueId,
});
export type TeamHostChallengeClaims = typeof TeamHostChallengeClaims.Type;

/** @public */
export const TeamHostEnrollmentProofClaims = Schema.Struct({
  ...jwtFields,
  ...enrollmentFields,
  sub: EnvironmentId,
  accountId: OpaqueId,
  challengeId: OpaqueId,
  relayKeyThumbprint: JwkThumbprint,
  environmentPublicKey: Ed25519Spki,
  origins: TeamHostOrigins,
  ...profileFields,
}).check(exactProfile);
export type TeamHostEnrollmentProofClaims = typeof TeamHostEnrollmentProofClaims.Type;

export const TeamHostLinkChallengeClaims = Schema.Struct({
  ...jwtFields,
  ...enrollmentFields,
  teamName: TeamHostTeamName,
  approvalId: TeamHostApprovalId,
  sub: OpaqueId,
  ...profileFields,
}).check(exactProfile);
export type TeamHostLinkChallengeClaims = typeof TeamHostLinkChallengeClaims.Type;

/** @public */
export const TeamHostLinkApprovalProofClaims = Schema.Struct({
  ...jwtFields,
  ...enrollmentFields,
  teamName: TeamHostTeamName,
  approvalId: TeamHostApprovalId,
  sub: EnvironmentId,
  accountId: OpaqueId,
  challengeId: OpaqueId,
  relayKeyThumbprint: JwkThumbprint,
  ...profileFields,
}).check(exactProfile);
export type TeamHostLinkApprovalProofClaims = typeof TeamHostLinkApprovalProofClaims.Type;

export const TeamHostAssertionClaims = Schema.Struct({
  ...jwtFields,
  ...enrollmentFields,
  sub: OpaqueId,
  grantId: OpaqueId,
  grantVersion: PositiveInt,
  ...profileFields,
  cnf: Schema.Struct({ jkt: JwkThumbprint }),
}).check(exactProfile);
export type TeamHostAssertionClaims = typeof TeamHostAssertionClaims.Type;

export const TeamHostScopedAssertionClaims = Schema.Struct({
  ...jwtFields,
  ...enrollmentFields,
  approvalId: TeamHostApprovalId,
  sub: OpaqueId,
  grantId: OpaqueId,
  grantVersion: PositiveInt,
  ...profileFields,
  cnf: Schema.Struct({ jkt: JwkThumbprint }),
}).check(exactProfile);
export type TeamHostScopedAssertionClaims = typeof TeamHostScopedAssertionClaims.Type;

export const teamHostEnvironmentAudience = (environmentId: EnvironmentId) =>
  `t3-env:${environmentId}`;
