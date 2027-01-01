import {
  TEAM_HOST_ASSERTION_TYP,
  TEAM_HOST_CHALLENGE_TYP,
  TEAM_HOST_LINK_CHALLENGE_TYP,
  TEAM_HOST_PERMISSIONS,
  TEAM_HOST_SCOPED_ASSERTION_TYP,
  type TeamHostAssertionClaims,
  type TeamHostChallengeClaims,
  type TeamHostLinkChallengeClaims,
  type TeamHostScopedAssertionClaims,
  teamHostEnvironmentAudience,
} from "@t3tools/contracts/teamHostAccess";
import { signRelayJwt } from "@t3tools/shared/relayJwt";
import type { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PersonalHostAccess from "./PersonalHostAccess.ts";
import * as TeamHostAccess from "./TeamHostAccess.ts";
import * as EnvironmentKeys from "./environmentKeys.ts";

export const layerTeamHostAuthFixture = Layer.merge(
  TeamHostAccess.layer,
  PersonalHostAccess.layer,
).pipe(
  Layer.provideMerge(EnvironmentAuth.layer),
  Layer.provideMerge(EnvironmentKeys.layer),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provideMerge(ServerSecretStore.layer),
);

export const TEAM_RELAY_ISSUER = "https://team-relay.test";
export const TEAM_HOST_ORIGIN = "https://team-host.test";
export const TEAM_ENROLLMENT_ID = "host-enrollment";
export const TEAM_LINK_TEAM_ID = "extra-team";
export const TEAM_LINK_TEAM_NAME = "Design Team";
export const TEAM_LINK_APPROVAL_ID = "link-approval-1";
export const FIXTURE_UPLOAD_URL = "/api/attachments/upload/test-payload.test-signature";

export const makeTeamRelay = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
  const keys = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
  const privateKey = yield* Jwk.importPrivate(keys.privateKey, "EdDSA");
  const relaySigningPublicKey = yield* Jwk.importPublic(keys.publicKey, "EdDSA").pipe(
    Effect.flatMap((key) => Jwk.exportSpki(key, { format: "pem" })),
  );
  const aud = teamHostEnvironmentAudience(environmentId);
  const teamId = "test-team";
  const challenge = Effect.fnUntraced(function* (overrides: Partial<TeamHostChallengeClaims> = {}) {
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    return yield* signRelayJwt({
      privateKey,
      typ: TEAM_HOST_CHALLENGE_TYP,
      payload: {
        iss: TEAM_RELAY_ISSUER,
        aud,
        sub: "relay-admin",
        jti: "challenge",
        iat,
        exp: iat + 300,
        teamId,
        environmentId,
        enrollmentId: TEAM_ENROLLMENT_ID,
        ...overrides,
      } satisfies TeamHostChallengeClaims,
    });
  });
  const linkChallenge = Effect.fnUntraced(function* (
    overrides: Partial<TeamHostLinkChallengeClaims> = {},
    typ = TEAM_HOST_LINK_CHALLENGE_TYP,
  ) {
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const profile = overrides.profile ?? "trusted-operator";
    return yield* signRelayJwt({
      privateKey,
      typ,
      payload: {
        iss: TEAM_RELAY_ISSUER,
        aud,
        sub: "relay-admin",
        jti: "link-challenge-1",
        iat,
        exp: iat + 300,
        teamId: TEAM_LINK_TEAM_ID,
        teamName: TEAM_LINK_TEAM_NAME,
        approvalId: TEAM_LINK_APPROVAL_ID,
        environmentId,
        enrollmentId: TEAM_ENROLLMENT_ID,
        profile,
        permissions: TEAM_HOST_PERMISSIONS[profile],
        ...overrides,
      } satisfies TeamHostLinkChallengeClaims,
    });
  });
  const assertion = Effect.fnUntraced(function* (
    jti: string,
    jkt: string,
    overrides: Partial<TeamHostAssertionClaims> = {},
    typ = TEAM_HOST_ASSERTION_TYP,
  ) {
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    return yield* signRelayJwt({
      privateKey,
      typ,
      payload: {
        iss: TEAM_RELAY_ISSUER,
        aud,
        sub: "member-account",
        jti,
        iat,
        exp: iat + 300,
        teamId,
        environmentId,
        enrollmentId: TEAM_ENROLLMENT_ID,
        grantId: "member-grant",
        grantVersion: 1,
        profile: "trusted-operator",
        permissions: TEAM_HOST_PERMISSIONS[overrides.profile ?? "trusted-operator"],
        cnf: { jkt },
        ...overrides,
      } satisfies TeamHostAssertionClaims,
    }).pipe(Effect.map(Redacted.make));
  });
  const scopedAssertion = Effect.fnUntraced(function* (
    jti: string,
    jkt: string,
    overrides: Partial<TeamHostScopedAssertionClaims> = {},
    typ = TEAM_HOST_SCOPED_ASSERTION_TYP,
  ) {
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const profile = overrides.profile ?? "trusted-operator";
    return yield* signRelayJwt({
      privateKey,
      typ,
      payload: {
        iss: TEAM_RELAY_ISSUER,
        aud,
        sub: "member-account",
        jti,
        iat,
        exp: iat + 300,
        teamId: TEAM_LINK_TEAM_ID,
        approvalId: TEAM_LINK_APPROVAL_ID,
        environmentId,
        enrollmentId: TEAM_ENROLLMENT_ID,
        grantId: "member-grant",
        grantVersion: 1,
        profile,
        permissions: TEAM_HOST_PERMISSIONS[profile],
        cnf: { jkt },
        ...overrides,
      } satisfies TeamHostScopedAssertionClaims,
    }).pipe(Effect.map(Redacted.make));
  });
  return { challenge, linkChallenge, assertion, scopedAssertion, relaySigningPublicKey };
});
