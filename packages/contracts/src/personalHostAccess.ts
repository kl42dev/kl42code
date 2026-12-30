import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  Ed25519Spki,
  JwkThumbprint,
  TeamHostEnrollmentId as OpaqueId,
  TeamHostHttpsOrigin,
  TeamHostJwt,
} from "./teamHostAccess.ts";

export const PERSONAL_HOST_ACCESS_VERSION = 1 as const;
export const PERSONAL_HOST_CHALLENGE_TYP = "t3-personal-host-challenge+jwt";
export const PERSONAL_HOST_ENROLLMENT_TYP = "t3-personal-host-enrollment+jwt";
export const PERSONAL_HOST_ASSERTION_TYP = "t3-personal-host+jwt";
export const PERSONAL_HOST_SUBJECT_TOKEN_TYPE = "urn:t3:params:oauth:token-type:personal-host-jwt";
export const PERSONAL_HOST_CHALLENGE_SECONDS = 300;
export const PERSONAL_HOST_ASSERTION_SECONDS = 60;

export const PersonalHostEnrollmentId = OpaqueId;
export type PersonalHostEnrollmentId = typeof PersonalHostEnrollmentId.Type;
export const PersonalHostJwt = TeamHostJwt;

/** The environment's name in the owner's directory. The host signs it and the owner reviews it. */
export const PersonalHostLabel = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[^\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]+$/u),
);
export type PersonalHostLabel = typeof PersonalHostLabel.Type;

const PRIVATE_NAME =
  /\.(?:corp|home|home\.arpa|internal|intranet|lan|local|localdomain|private|ts\.net)$/u;

const isPrivateIpv4 = ([a = 0, b = 0]: ReadonlyArray<number>) =>
  a === 10 ||
  (a === 100 && b >= 64 && b <= 127) ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168);

// The URL parser has already reduced every numeric host to dotted IPv4 or bracketed hex IPv6.
const isRemoteHost = (host: string) =>
  host !== "" &&
  !host.includes("*") &&
  !host.endsWith(".") &&
  host !== "localhost" &&
  !host.endsWith(".localhost") &&
  !/^(?:0|127)(?:\.\d+){3}$/u.test(host) &&
  host !== "[::]" &&
  host !== "[::1]" &&
  !host.startsWith("[::ffff:");

const isPrivateHost = (host: string) => {
  if (host.startsWith("[")) {
    const first = Number.parseInt(host.slice(1), 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  if (/^\d+(?:\.\d+){3}$/u.test(host)) return isPrivateIpv4(host.split(".").map(Number));
  return !host.includes(".") || PRIVATE_NAME.test(host);
};

/**
 * Plain HTTP is accepted only for an address or name that cannot be on the public internet, so
 * this is an allow-list: documentation, benchmarking and multicast ranges fall through to a refusal.
 */
export const PersonalHostOrigin = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter(
    (value) => {
      try {
        const url = new URL(value);
        return (
          url.origin === value &&
          url.port !== "0" &&
          isRemoteHost(url.hostname) &&
          (url.protocol === "https:" || (url.protocol === "http:" && isPrivateHost(url.hostname)))
        );
      } catch {
        return false;
      }
    },
    { expected: "a canonical HTTPS origin, or an HTTP origin on a private network" },
  ),
);
export const PersonalHostOrigins = Schema.Array(PersonalHostOrigin).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(8),
  Schema.makeFilter((origins) => new Set(origins).size === origins.length),
);

export const PersonalHostEnrollment = Schema.Struct({
  environmentId: EnvironmentId,
  enrollmentId: PersonalHostEnrollmentId,
  ownerAccountId: OpaqueId,
  label: PersonalHostLabel,
  relayIssuer: TeamHostHttpsOrigin,
  relaySigningPublicKey: Ed25519Spki,
  origins: PersonalHostOrigins,
});
export type PersonalHostEnrollment = typeof PersonalHostEnrollment.Type;

export const PersonalHostEnrollRequest = Schema.Struct({
  challenge: PersonalHostJwt,
  relayIssuer: TeamHostHttpsOrigin,
  relaySigningPublicKey: Ed25519Spki,
  origins: PersonalHostOrigins,
  label: PersonalHostLabel,
});
export type PersonalHostEnrollRequest = typeof PersonalHostEnrollRequest.Type;

export const PersonalHostEnrollResult = Schema.Struct({
  enrollment: PersonalHostEnrollment,
  proof: PersonalHostJwt,
});
export type PersonalHostEnrollResult = typeof PersonalHostEnrollResult.Type;

export const PersonalHostState = Schema.Struct({
  enrollment: Schema.NullOr(PersonalHostEnrollment),
  hostKeyThumbprint: JwkThumbprint,
});
export type PersonalHostState = typeof PersonalHostState.Type;

export const PersonalHostUnenrollRequest = Schema.Struct({
  enrollmentId: PersonalHostEnrollmentId,
});
export const PersonalHostUnenrollResult = Schema.Struct({ enrollment: Schema.Null });
export type PersonalHostUnenrollResult = typeof PersonalHostUnenrollResult.Type;

const claims = {
  iss: Schema.String,
  aud: Schema.String,
  jti: OpaqueId,
  iat: NonNegativeInt,
  exp: NonNegativeInt,
  environmentId: EnvironmentId,
  enrollmentId: PersonalHostEnrollmentId,
};

export const PersonalHostChallengeClaims = Schema.Struct({
  ...claims,
  sub: OpaqueId,
  /** Grows with every challenge for this owner and environment, so a host can refuse a late one. */
  revision: PositiveInt,
});
export type PersonalHostChallengeClaims = typeof PersonalHostChallengeClaims.Type;

export const PersonalHostEnrollmentProofClaims = Schema.Struct({
  ...claims,
  sub: EnvironmentId,
  accountId: OpaqueId,
  challengeId: OpaqueId,
  relayKeyThumbprint: JwkThumbprint,
  environmentPublicKey: Ed25519Spki,
  origins: PersonalHostOrigins,
  label: PersonalHostLabel,
});
export type PersonalHostEnrollmentProofClaims = typeof PersonalHostEnrollmentProofClaims.Type;

export const PersonalHostAssertionClaims = Schema.Struct({
  ...claims,
  sub: OpaqueId,
  cnf: Schema.Struct({ jkt: JwkThumbprint }),
});
export type PersonalHostAssertionClaims = typeof PersonalHostAssertionClaims.Type;
