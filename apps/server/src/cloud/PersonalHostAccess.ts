import {
  AuthAccessTokenType,
  type AuthAccessTokenResult,
  AuthAccessWriteScope,
  type AuthClientMetadata,
  AuthEnvironmentScope,
  AuthRelayWriteScope,
  AuthStandardClientScopes,
} from "@t3tools/contracts";
import {
  PERSONAL_HOST_ASSERTION_SECONDS,
  PERSONAL_HOST_ASSERTION_TYP,
  PERSONAL_HOST_CHALLENGE_SECONDS,
  PERSONAL_HOST_CHALLENGE_TYP,
  PERSONAL_HOST_ENROLLMENT_TYP,
  PersonalHostAssertionClaims,
  PersonalHostChallengeClaims,
  type PersonalHostEnrollment,
  type PersonalHostEnrollmentId,
  type PersonalHostEnrollmentProofClaims,
  type PersonalHostEnrollRequest,
  type PersonalHostEnrollResult,
  type PersonalHostState,
  type PersonalHostUnenrollResult,
} from "@t3tools/contracts/personalHostAccess";
import { teamHostEnvironmentAudience } from "@t3tools/contracts/teamHostAccess";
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
import * as PersonalHostEnrollments from "../persistence/PersonalHostEnrollments.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { requestUrl } from "../requestUrl.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import { isCurrentProof } from "./TeamHostAccess.ts";

export class PersonalHostAuthorityRequiredError extends Schema.TaggedError<
  PersonalHostAuthorityRequiredError,
  { readonly brand: unique symbol }
>()("PersonalHostAuthorityRequiredError", { scope: AuthEnvironmentScope }) {}

export class PersonalHostPolicyError extends Schema.TaggedError<
  PersonalHostPolicyError,
  { readonly brand: unique symbol }
>()("PersonalHostPolicyError", {}) {
  override get message() {
    return "Host policy does not allow personal host access.";
  }
}

export class PersonalHostChallengeError extends Schema.TaggedError<
  PersonalHostChallengeError,
  { readonly brand: unique symbol }
>()("PersonalHostChallengeError", {}) {
  override get message() {
    return "Invalid or expired personal host enrollment challenge.";
  }
}

export class PersonalHostEnrollmentConflictError extends Schema.TaggedError<
  PersonalHostEnrollmentConflictError,
  { readonly brand: unique symbol }
>()("PersonalHostEnrollmentConflictError", {}) {
  override get message() {
    return "This environment already has a different personal host enrollment.";
  }
}

export class PersonalHostStorageError extends Schema.TaggedError<
  PersonalHostStorageError,
  { readonly brand: unique symbol }
>()("PersonalHostStorageError", { cause: Schema.Defect() }) {
  override get message() {
    return "Failed to update personal host access.";
  }
}

type AdminError = PersonalHostAuthorityRequiredError | PersonalHostStorageError;
type HostAuthority = ReadonlySet<AuthEnvironmentScope>;

export class PersonalHostAccess extends Context.Service<
  PersonalHostAccess,
  {
    readonly available: boolean;
    readonly state: (scopes: HostAuthority) => Effect.Effect<PersonalHostState, AdminError>;
    readonly enroll: (
      input: PersonalHostEnrollRequest,
      scopes: HostAuthority,
    ) => Effect.Effect<
      PersonalHostEnrollResult,
      | AdminError
      | PersonalHostPolicyError
      | PersonalHostChallengeError
      | PersonalHostEnrollmentConflictError
    >;
    readonly unenroll: (
      id: PersonalHostEnrollmentId,
      scopes: HostAuthority,
    ) => Effect.Effect<
      PersonalHostUnenrollResult,
      AdminError | PersonalHostEnrollmentConflictError
    >;
    readonly exchangeAssertion: (input: {
      readonly assertion: Redacted.Redacted<string>;
      readonly request: HttpServerRequest.HttpServerRequest;
      readonly client: AuthClientMetadata;
    }) => Effect.Effect<
      AuthAccessTokenResult,
      EnvironmentAuth.ServerAuthInvalidCredentialError | EnvironmentAuth.ServerAuthInternalError
    >;
  }
>()("t3/cloud/PersonalHostAccess") {}

const requireScopes = Effect.fn("PersonalHostAccess.requireScopes")(function* (
  scopes: HostAuthority,
  required: ReadonlyArray<AuthEnvironmentScope>,
) {
  const missing = required.find((scope) => !scopes.has(scope));
  if (missing !== undefined) {
    return yield* new PersonalHostAuthorityRequiredError({ scope: missing });
  }
});
const ADMIN_SCOPES = [AuthAccessWriteScope, AuthRelayWriteScope];
/** Enrolling hands every one of these to the owner's devices, so the caller must hold them all. */
export const PERSONAL_HOST_ENROLL_SCOPES = [
  ...new Set([...ADMIN_SCOPES, ...AuthStandardClientScopes]),
];

const storageError = (cause: unknown) => new PersonalHostStorageError({ cause });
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
  const enrollments = yield* PersonalHostEnrollments.PersonalHostEnrollments;
  const sessions = yield* SessionStore.SessionStore;
  const environmentId = yield* identity.getEnvironmentId;
  const audience = teamHostEnvironmentAudience(environmentId);

  const state = Effect.fn("PersonalHostAccess.state")(function* (scopes: HostAuthority) {
    yield* requireScopes(scopes, ADMIN_SCOPES);
    const enrollment = yield* enrollments.current.pipe(Effect.mapError(storageError));
    const hostKeyThumbprint = yield* importRelayPublicKey(signingKey.publicKey).pipe(
      Effect.flatMap(Jwk.thumbprint),
      Effect.provideService(Digest.Digest, digest),
      Effect.mapError(storageError),
    );
    return { enrollment: Option.getOrNull(enrollment), hostKeyThumbprint };
  });

  const enroll: PersonalHostAccess["Service"]["enroll"] = Effect.fn("PersonalHostAccess.enroll")(
    function* (input, scopes) {
      yield* requireScopes(scopes, PERSONAL_HOST_ENROLL_SCOPES);
      if (!available) return yield* new PersonalHostPolicyError({});
      const invalid = () => new PersonalHostChallengeError({});
      const publicKey = yield* importRelayPublicKey(input.relaySigningPublicKey).pipe(
        Effect.mapError(invalid),
      );
      const token = Redacted.value(input.challenge);
      const challenge = yield* verifyRelayJwt(PersonalHostChallengeClaims, {
        publicKey,
        token,
        typ: PERSONAL_HOST_CHALLENGE_TYP,
        issuer: input.relayIssuer,
        audience,
      }).pipe(Effect.provideService(Signature.Signature, signature), Effect.mapError(invalid));
      if (
        challenge.environmentId !== environmentId ||
        !isCurrentProof(challenge, yield* DateTime.now, PERSONAL_HOST_CHALLENGE_SECONDS)
      ) {
        return yield* invalid();
      }
      const enrollment = {
        environmentId,
        enrollmentId: challenge.enrollmentId,
        ownerAccountId: challenge.sub,
        label: input.label,
        relayIssuer: input.relayIssuer,
        relaySigningPublicKey: input.relaySigningPublicKey,
        origins: input.origins,
      } satisfies PersonalHostEnrollment;
      const relayKeyThumbprint = yield* Jwk.thumbprint(publicKey).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.mapError(storageError),
      );
      const proof = yield* signingKey
        .sign({
          typ: PERSONAL_HOST_ENROLLMENT_TYP,
          payload: {
            iss: audience,
            aud: input.relayIssuer,
            sub: environmentId,
            iat: challenge.iat,
            exp: challenge.exp,
            jti: challenge.enrollmentId,
            accountId: challenge.sub,
            challengeId: challenge.jti,
            environmentId,
            enrollmentId: challenge.enrollmentId,
            environmentPublicKey: signingKey.publicKey,
            relayKeyThumbprint,
            origins: input.origins,
            label: input.label,
          } satisfies PersonalHostEnrollmentProofClaims,
        })
        .pipe(Effect.mapError(storageError));
      const challengeDigest = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(token))
        .pipe(Effect.map(Base64Url.encode), Effect.mapError(storageError));
      const result = yield* enrollments
        .enroll({
          enrollment,
          challengeDigest,
          relayRevision: challenge.revision,
          expiresAtSeconds: challenge.exp,
        })
        .pipe(Effect.mapError(storageError));
      if (result === "expired") return yield* invalid();
      if (result === "conflict") return yield* new PersonalHostEnrollmentConflictError({});
      return { enrollment, proof: Redacted.make(proof) };
    },
  );

  const unenroll: PersonalHostAccess["Service"]["unenroll"] = Effect.fn(
    "PersonalHostAccess.unenroll",
  )(function* (id, scopes) {
    yield* requireScopes(scopes, ADMIN_SCOPES);
    if (!(yield* sessions.removePersonalEnrollment(id).pipe(Effect.mapError(storageError)))) {
      return yield* new PersonalHostEnrollmentConflictError({});
    }
    return { enrollment: null };
  });

  const exchangeAssertion: PersonalHostAccess["Service"]["exchangeAssertion"] = Effect.fn(
    "PersonalHostAccess.exchangeAssertion",
  )(function* ({ assertion, request, client }) {
    const invalid = new EnvironmentAuth.ServerAuthInvalidCredentialError({
      diagnostic: "Invalid personal host assertion.",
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
    const claims = yield* verifyRelayJwt(PersonalHostAssertionClaims, {
      publicKey: trust.relaySigningPublicKey,
      token: Redacted.value(assertion),
      typ: PERSONAL_HOST_ASSERTION_TYP,
      issuer: trust.relayIssuer,
      audience,
      maxTokenAge: "60 seconds",
    }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError(() => invalid),
    );
    if (
      claims.sub !== trust.ownerAccountId ||
      claims.environmentId !== environmentId ||
      claims.enrollmentId !== trust.enrollmentId ||
      !isCurrentProof(claims, yield* DateTime.now, PERSONAL_HOST_ASSERTION_SECONDS)
    ) {
      return yield* invalid;
    }
    const proof = yield* checkRequestDpopProof({
      request,
      expectedThumbprint: claims.cnf.jkt,
    }).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.provideService(Digest.Digest, digest),
    );
    if (proof.jti.length > 128) return yield* invalid;
    const issued = yield* sessions
      .issuePersonal({
        enrollmentId: trust.enrollmentId,
        ownerAccountId: trust.ownerAccountId,
        client,
        ttl: EnvironmentAuth.RENEWABLE_ACCESS_TOKEN_TTL,
        renewalWindow: EnvironmentAuth.RENEWABLE_SESSION_WINDOW,
        assertion: { jti: claims.jti, expiresAt: DateTime.makeUnsafe(claims.exp * 1_000) },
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
        Math.floor((issued.expiresAt.epochMilliseconds - responseTime.epochMilliseconds) / 1_000),
      ),
      scope: issued.scopes.join(" "),
    } satisfies AuthAccessTokenResult;
  });

  return PersonalHostAccess.of({ available, state, enroll, unenroll, exchangeAssertion });
});

export const layer = Layer.effect(PersonalHostAccess, make);
