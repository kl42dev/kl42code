import { EnvironmentId } from "@t3tools/contracts";
import {
  TeamHostApprovedOrigins,
  TeamHostKeyThumbprint,
  TeamHostOpaqueId,
  TeamHostRelayPermissions,
  TeamHostRelayProfile,
  TeamHostRevision,
} from "@t3tools/contracts/teamHostRelay";
import * as Schema from "effect/Schema";

export const TEAM_HOST_CHALLENGE_TYP = "t3-team-host-challenge+jwt";
export const TEAM_HOST_ACCEPTANCE_TYP = "t3-team-host-enrollment+jwt";
export const TEAM_HOST_ASSERTION_TYP = "t3-team-host+jwt";
export const TEAM_HOST_CHALLENGE_SECONDS = 300;
export const TEAM_HOST_LEASE_SECONDS = 300;

export const teamHostAudience = (environmentId: string) => `t3-env:${environmentId}`;

const claims = {
  iss: Schema.String,
  aud: Schema.String,
  sub: Schema.String,
  jti: TeamHostOpaqueId,
  iat: Schema.Int,
  exp: Schema.Int,
  teamId: TeamHostOpaqueId,
  environmentId: EnvironmentId,
  enrollmentId: TeamHostOpaqueId,
};

export const TeamHostChallenge = Schema.Struct(claims);
export type TeamHostChallenge = typeof TeamHostChallenge.Type;

export const TeamHostAcceptance = Schema.Struct({
  ...claims,
  accountId: TeamHostOpaqueId,
  challengeId: TeamHostOpaqueId,
  relayKeyThumbprint: TeamHostKeyThumbprint,
  environmentPublicKey: Schema.String.check(
    Schema.isMaxLength(1024),
    Schema.isPattern(
      /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u,
    ),
  ),
  origins: TeamHostApprovedOrigins,
  profile: TeamHostRelayProfile,
  permissions: TeamHostRelayPermissions,
});

export const TeamHostAssertion = Schema.Struct({
  ...claims,
  sub: TeamHostOpaqueId,
  grantId: TeamHostOpaqueId,
  grantVersion: TeamHostRevision,
  profile: TeamHostRelayProfile,
  permissions: TeamHostRelayPermissions,
  cnf: Schema.Struct({ jkt: TeamHostKeyThumbprint }),
});
export type TeamHostAssertion = typeof TeamHostAssertion.Type;
