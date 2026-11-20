import {
  AuthAccessTokenType,
  AuthAccessWriteScope,
  type AuthAccessTokenResult,
  type AuthClientMetadata,
  AuthEnvironmentScope,
  AuthRelayWriteScope,
} from "@t3tools/contracts";
import {
  TEAM_HOST_ASSERTION_TYP,
  TEAM_HOST_CHALLENGE_SECONDS,
  TEAM_HOST_CHALLENGE_TYP,
  TEAM_HOST_CLOCK_SKEW_SECONDS,
  TEAM_HOST_DEFAULT_PROFILE,
  TEAM_HOST_ENROLLMENT_TYP,
  TEAM_HOST_LEASE_SECONDS,
  TEAM_HOST_PERMISSIONS,
  TEAM_HOST_REDEMPTION_SECONDS,
  TeamHostAssertionClaims,
  TeamHostChallengeClaims,
  type TeamHostEnrollment,
  type TeamHostEnrollmentId,
  type TeamHostEnrollmentProofClaims,
  type TeamHostEnrollRequest,
  type TeamHostEnrollResult,
  type TeamHostState,
  type TeamHostUnenrollResult,
  teamHostAllowsProfile,
  teamHostEnvironmentAudience,
} from "@t3tools/contracts/teamHostAccess";
import { DPOP_MAX_CLOCK_SKEW_SECONDS } from "@t3tools/shared/dpop";
import { importRelayPublicKey, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Jwk from "effect/jose/Jwk";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { checkRequestDpopProof } from "../auth/dpop.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { requestUrl } from "../requestUrl.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";

export class TeamHostAuthorityRequiredError extends Schema.TaggedError<TeamHostAuthorityRequiredError>()(
  "TeamHostAuthorityRequiredError",
  { scope: AuthEnvironmentScope },
) {}

export class TeamHostPolicyError extends Schema.TaggedError<TeamHostPolicyError>()(
  "TeamHostPolicyError",
  {},
) {
  override get message() {
    return "Host policy does not allow team host access.";
  }
}

export class TeamHostChallengeError extends Schema.TaggedError<TeamHostChallengeError>()(
  "TeamHostChallengeError",
  {},
) {
  override get message() {
    return "Invalid or expired team host enrollment challenge.";
  }
}

export class TeamHostEnrollmentConflictError extends Schema.TaggedError<TeamHostEnrollmentConflictError>()(
  "TeamHostEnrollmentConflictError",
  {},
) {
  override get message() {
    return "The requested team host enrollment conflicts with local state.";
  }
}

export class TeamHostStorageError extends Schema.TaggedError<TeamHostStorageError>()(
  "TeamHostStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Failed to update team host access.";
  }
}

type AdminError = TeamHostAuthorityRequiredError | TeamHostStorageError;
type HostAuthority = ReadonlySet<AuthEnvironmentScope>;

export class TeamHostAccess extends Context.Service<
  TeamHostAccess,
  {
    readonly available: boolean;
    readonly state: (scopes: HostAuthority) => Effect.Effect<TeamHostState, AdminError>;
    readonly enroll: (
      input: TeamHostEnrollRequest,
      scopes: HostAuthority,
    ) => Effect.Effect<
      TeamHostEnrollResult,
      AdminError | TeamHostPolicyError | TeamHostChallengeError | TeamHostEnrollmentConflictError
    >;
    readonly unenroll: (
      id: TeamHostEnrollmentId,
      scopes: HostAuthority,
    ) => Effect.Effect<TeamHostUnenrollResult, AdminError | TeamHostEnrollmentConflictError>;
    readonly exchangeAssertion: (input: {
      readonly assertion: Redacted.Redacted<string>;
      readonly request: HttpServerRequest.HttpServerRequest;
      readonly client: AuthClientMetadata;
    }) => Effect.Effect<
      AuthAccessTokenResult,
      EnvironmentAuth.ServerAuthInvalidCredentialError | EnvironmentAuth.ServerAuthInternalError
    >;
  }
>()("t3/cloud/TeamHostAccess") {}

function isCurrentProof(
  claims: { readonly iat: number; readonly exp: number },
  now: DateTime.Utc,
  ttl: number,
) {
  return (
    claims.exp > claims.iat &&
    claims.exp - claims.iat <= ttl &&
    claims.exp * 1_000 > now.epochMilliseconds &&
    claims.iat * 1_000 <= now.epochMilliseconds + TEAM_HOST_CLOCK_SKEW_SECONDS * 1_000
  );
}

const requireAuthority = Effect.fn("TeamHostAccess.requireAuthority")(function* (
  scopes: HostAuthority,
  delegated: ReadonlyArray<AuthEnvironmentScope> = [],
) {
  const missing = [AuthAccessWriteScope, AuthRelayWriteScope, ...delegated].find(
    (scope) => !scopes.has(scope),
  );
  if (missing !== undefined) return yield* new TeamHostAuthorityRequiredError({ scope: missing });
});

const storageError = (cause: unknown) => new TeamHostStorageError({ cause });
const issuanceError = (cause: unknown) =>
  new EnvironmentAuth.ServerAuthAuthenticatedAccessTokenIssueError({ cause });

const make = Effect.gen(function* () {
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const signingKey = yield* EnvironmentSigningKey;
  const signature = yield* Signature.Signature;
  const digest = yield* Digest.Digest;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const auth = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
  const authDescriptor = yield* auth.getDescriptor();
  const available =
    ManagedLimits.allowsConnect(policy) && authDescriptor.policy !== "unsafe-no-auth";
  const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
  const sessions = yield* SessionStore.SessionStore;
  const environmentId = yield* identity.getEnvironmentId;
  const audience = teamHostEnvironmentAudience(environmentId);

  const state = Effect.fn("TeamHostAccess.state")(function* (scopes: HostAuthority) {
    yield* requireAuthority(scopes);
    const enrollment = yield* enrollments.current.pipe(Effect.mapError(storageError));
    const hostKeyThumbprint = yield* importRelayPublicKey(signingKey.publicKey).pipe(
      Effect.flatMap(Jwk.thumbprint),
      Effect.provideService(Digest.Digest, digest),
      Effect.mapError(storageError),
    );
    return { enrollment: Option.getOrNull(enrollment), hostKeyThumbprint };
  });

  const enroll: TeamHostAccess["Service"]["enroll"] = Effect.fn("TeamHostAccess.enroll")(
    function* (input, scopes) {
      const profile = input.profile ?? TEAM_HOST_DEFAULT_PROFILE;
      const permissions = TEAM_HOST_PERMISSIONS[profile];
      yield* requireAuthority(scopes, permissions);
      if (!available) return yield* new TeamHostPolicyError({});
      const publicKey = yield* importRelayPublicKey(input.relaySigningPublicKey).pipe(
        Effect.mapError(() => new TeamHostChallengeError({})),
      );
      const token = Redacted.value(input.challenge);
      const challenge = yield* verifyRelayJwt(TeamHostChallengeClaims, {
        publicKey,
        token,
        typ: TEAM_HOST_CHALLENGE_TYP,
        issuer: input.relayIssuer,
        audience,
      }).pipe(
        Effect.provideService(Signature.Signature, signature),
        Effect.mapError(() => new TeamHostChallengeError({})),
      );
      if (
        challenge.environmentId !== environmentId ||
        !isCurrentProof(challenge, yield* DateTime.now, TEAM_HOST_CHALLENGE_SECONDS)
      ) {
        return yield* new TeamHostChallengeError({});
      }
      const enrollment = {
        teamId: challenge.teamId,
        environmentId,
        enrollmentId: challenge.enrollmentId,
        relayIssuer: input.relayIssuer,
        relaySigningPublicKey: input.relaySigningPublicKey,
        origins: input.origins,
        profile,
        permissions,
      } satisfies TeamHostEnrollment;
      const relayKeyThumbprint = yield* Jwk.thumbprint(publicKey).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError(storageError),
      );
      const proof = yield* signingKey
        .sign({
          typ: TEAM_HOST_ENROLLMENT_TYP,
          payload: {
            iss: audience,
            aud: input.relayIssuer,
            sub: environmentId,
            iat: challenge.iat,
            exp: challenge.exp,
            jti: challenge.enrollmentId,
            accountId: challenge.sub,
            challengeId: challenge.jti,
            teamId: enrollment.teamId,
            environmentId,
            enrollmentId: enrollment.enrollmentId,
            environmentPublicKey: signingKey.publicKey,
            relayKeyThumbprint,
            origins: enrollment.origins,
            profile,
            permissions,
          } satisfies TeamHostEnrollmentProofClaims,
        })
        .pipe(Effect.mapError(storageError));
      const challengeDigest = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(token))
        .pipe(Effect.map(Base64Url.encode), Effect.mapError(storageError));
      const result = yield* enrollments
        .enroll({
          enrollment,
          challengeDigest,
          expiresAtSeconds: challenge.exp,
        })
        .pipe(Effect.mapError(storageError));
      if (result === "expired") return yield* new TeamHostChallengeError({});
      if (result === "conflict") return yield* new TeamHostEnrollmentConflictError({});
      return { enrollment, proof: Redacted.make(proof) };
    },
  );

  const unenroll: TeamHostAccess["Service"]["unenroll"] = Effect.fn("TeamHostAccess.unenroll")(
    function* (id, scopes) {
      yield* requireAuthority(scopes);
      if (!(yield* sessions.removeTeamEnrollment(id).pipe(Effect.mapError(storageError)))) {
        return yield* new TeamHostEnrollmentConflictError({});
      }
      return { enrollment: null };
    },
  );

  const exchangeAssertion: TeamHostAccess["Service"]["exchangeAssertion"] = Effect.fn(
    "TeamHostAccess.exchangeAssertion",
  )(function* ({ assertion, request, client }) {
    const invalid = new EnvironmentAuth.ServerAuthInvalidCredentialError({
      diagnostic: "Invalid team host assertion.",
    });
    if (!available) return yield* invalid;
    const enrollment = yield* enrollments.current.pipe(Effect.mapError(issuanceError));
    const url = requestUrl(request);
    if (
      Option.isNone(enrollment) ||
      Option.isNone(url) ||
      !enrollment.value.origins.includes(url.value.origin) ||
      enrollment.value.environmentId !== environmentId ||
      request.method !== "POST" ||
      url.value.pathname !== "/oauth/token" ||
      url.value.search !== ""
    ) {
      return yield* invalid;
    }
    const trust = enrollment.value;
    const claims = yield* verifyRelayJwt(TeamHostAssertionClaims, {
      publicKey: trust.relaySigningPublicKey,
      token: Redacted.value(assertion),
      typ: TEAM_HOST_ASSERTION_TYP,
      issuer: trust.relayIssuer,
      audience,
      maxTokenAge: "60 seconds",
    }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError(() => invalid),
    );
    const now = yield* DateTime.now;
    if (
      claims.environmentId !== environmentId ||
      claims.enrollmentId !== trust.enrollmentId ||
      claims.teamId !== trust.teamId ||
      !teamHostAllowsProfile(trust.profile, claims.profile) ||
      !isCurrentProof(claims, now, TEAM_HOST_LEASE_SECONDS) ||
      now.epochMilliseconds >= (claims.iat + TEAM_HOST_REDEMPTION_SECONDS) * 1_000
    ) {
      return yield* invalid;
    }
    const redeemBefore = DateTime.makeUnsafe((claims.iat + TEAM_HOST_REDEMPTION_SECONDS) * 1_000);
    const proof = yield* checkRequestDpopProof({
      request,
      expectedThumbprint: claims.cnf.jkt,
    }).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.provideService(Digest.Digest, digest),
    );
    if (proof.jti.length > 128) return yield* invalid;
    const assertionExpiresAt = DateTime.makeUnsafe(claims.exp * 1_000);
    const expiresAt = DateTime.makeUnsafe(
      Math.min(
        assertionExpiresAt.epochMilliseconds,
        now.epochMilliseconds + TEAM_HOST_LEASE_SECONDS * 1_000,
      ),
    );
    const issued = yield* sessions
      .issueTeam({
        teamHost: { enrollmentId: trust.enrollmentId, profile: claims.profile },
        accountId: claims.sub,
        client,
        expiresAt,
        assertion: { jti: claims.jti, expiresAt: assertionExpiresAt, redeemBefore },
        proof: {
          jti: proof.jti,
          thumbprint: proof.thumbprint,
          expiresAt: DateTime.makeUnsafe((proof.iat + DPOP_MAX_CLOCK_SKEW_SECONDS + 1) * 1_000),
        },
      })
      .pipe(
        Effect.mapError((cause) => {
          if (cause._tag !== "TeamSessionRedemptionError") return issuanceError(cause);
          if (cause.reason === "proof_replay") {
            return new EnvironmentAuth.ServerAuthInvalidCredentialError({
              diagnostic: "DPoP proof replayed.",
              dpopFailureReason: "replay",
            });
          }
          return invalid;
        }),
      );
    const responseTime = yield* DateTime.now;
    return {
      access_token: issued.token,
      issued_token_type: AuthAccessTokenType,
      token_type: "DPoP",
      expires_in: Math.max(
        0,
        Math.floor((expiresAt.epochMilliseconds - responseTime.epochMilliseconds) / 1_000),
      ),
      expires_at: expiresAt,
      scope: issued.scopes.join(" "),
    } satisfies AuthAccessTokenResult;
  });

  return TeamHostAccess.of({ available, state, enroll, unenroll, exchangeAssertion });
});

export const layer = Layer.effect(TeamHostAccess, make);
