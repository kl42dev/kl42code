import { sha256 } from "@noble/hashes/sha2";
import type * as Signature from "effect/crypto/Signature";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as JoseError from "effect/jose/JoseError";
import * as Jwk from "effect/jose/Jwk";
import * as Jws from "effect/jose/Jws";
import * as Jwt from "effect/jose/Jwt";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const RELAY_LINK_PROOF_TYP = "t3-env-link+jwt";
export const RELAY_MINT_REQUEST_TYP = "t3-cloud-mint+jwt";
export const RELAY_HEALTH_REQUEST_TYP = "t3-cloud-health+jwt";
export const RELAY_MINT_RESPONSE_TYP = "t3-env-mint+jwt";
export const RELAY_HEALTH_RESPONSE_TYP = "t3-env-health+jwt";
export const RELAY_ACTIVITY_PUBLISH_TYP = "t3-env-activity+jwt";
export const RELAY_MANAGED_TUNNEL_RECOVERY_TYP = "t3-env-managed-tunnel-recovery+jwt";
export const RELAY_HOOK_DELIVERY_TYP = "t3-relay-hook-delivery+jwt";
export const RELAY_HOOK_DELIVERY_HEADER = "x-t3-relay-delivery";

export class RelayJwtError extends Schema.TaggedError<RelayJwtError>()("RelayJwtError", {
  operation: Schema.Literals(["sign", "verify", "decode"]),
  typ: Schema.optional(Schema.String),
  issuer: Schema.optional(Schema.String),
  audience: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.typ === undefined
      ? `Failed to ${this.operation} relay JWT.`
      : `Failed to ${this.operation} relay JWT of type "${this.typ}".`;
  }

  static diagnosticCode(error: RelayJwtError): string {
    if (JoseError.isJoseError(error.cause)) {
      const reason = error.cause.reason;
      return reason._tag === "ClaimValidationFailed"
        ? `${reason._tag}.${reason.claim}.${reason.reason}`
        : reason._tag;
    }
    return Schema.isSchemaError(error.cause) ? "SchemaError" : "unknown";
  }
}

export type RelayJwtClaims = Readonly<Record<string, Schema.Json>>;

export function normalizeRelayIssuer(value: string): string {
  return value.trim().replace(/\/+$/gu, "");
}

/** Reads claims without verifying them. Never authorize on the result. */
export const decodeRelayJwt = Effect.fn("relayJwt.decode")(function* (
  token: string,
): Effect.fn.Return<RelayJwtClaims, RelayJwtError> {
  const unverified = yield* Jwt.decodeUnverified(token).pipe(
    Effect.mapError((cause) => new RelayJwtError({ operation: "decode", cause })),
  );
  return unverified.claims;
});

function normalizePem(value: string): string {
  return value.replace(/\\n/gu, "\n").trim();
}

/** Parses a PKCS#8 PEM relay signing key once, for callers that sign repeatedly. */
export const importRelayPrivateKey = (pem: string) =>
  Jwk.importPkcs8(Redacted.make(normalizePem(pem)), "EdDSA");

/** Parses an SPKI PEM relay verification key once, for callers that verify repeatedly. */
export const importRelayPublicKey = (pem: string) => Jwk.importSpki(normalizePem(pem), "EdDSA");

const isRelayJwtError = Schema.is(RelayJwtError);
const compactVerificationError = (cause: unknown) =>
  isRelayJwtError(cause) ? cause : new RelayJwtError({ operation: "verify", cause });

const publicKeyPem =
  /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END PUBLIC KEY-----$/u;
/** RFC 8410: the DER in front of the 32 key bytes, the same for every Ed25519 public key. */
const ed25519SpkiPrefix = Uint8Array.of(48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0);

/** RFC 7638: the required members in alphabetical order. */
const ed25519Thumbprint = (bytes: Uint8Array) => {
  const members = JSON.stringify({ crv: "Ed25519", kty: "OKP", x: Base64Url.encode(bytes) });
  return Base64Url.encode(sha256(new TextEncoder().encode(members)));
};

/** Reads an Ed25519 SPKI PEM and its RFC 7638 thumbprint in clients without SubtleCrypto. */
export const readRelayPublicKey = Effect.fn("relayJwt.readPublicKey")(function* (pem: string) {
  const der = Base64.decode(
    (publicKeyPem.exec(normalizePem(pem))?.[1] ?? "").replace(/\r?\n/gu, ""),
  );
  if (
    Result.isFailure(der) ||
    der.success.length !== ed25519SpkiPrefix.length + 32 ||
    !ed25519SpkiPrefix.every((byte, index) => byte === der.success[index])
  ) {
    return yield* new RelayJwtError({
      operation: "decode",
      cause: new Error("Not an Ed25519 SPKI PEM."),
    });
  }
  const bytes = der.success.slice(ed25519SpkiPrefix.length);
  return { bytes, thumbprint: ed25519Thumbprint(bytes) };
});

/** Verifies compact Ed25519 signatures in clients without SubtleCrypto. */
export const verifyCompactRelaySignature = Effect.fn("relayJwt.verifyCompactSignature")(function* (
  token: Redacted.Redacted<string>,
  publicKey: Uint8Array,
  expectedType: string,
) {
  const { protectedHeader } = yield* Jwt.decodeUnverified(token);
  if (protectedHeader.typ !== expectedType || protectedHeader.alg !== "EdDSA") return false;
  const parts = Redacted.value(token).split(".");
  const [header, payload, encodedSignature] = parts;
  if (parts.length !== 3 || !header || !payload || !encodedSignature) return false;
  const signature = yield* Effect.fromResult(Base64Url.decode(encodedSignature));
  const message = new TextEncoder().encode(`${header}.${payload}`);
  const { ed25519 } = yield* Effect.tryPromise({
    try: () => import("@noble/curves/ed25519.js"),
    catch: compactVerificationError,
  });
  return yield* Effect.try({
    try: () => ed25519.verify(signature, message, publicKey, { zip215: false }),
    catch: compactVerificationError,
  });
}, Effect.mapError(compactVerificationError));

// A parsed key carries its own algorithm; relay JWTs are EdDSA only.
const requireEdDsa = <K extends Jwk.PrivateKey | Jwk.PublicKey>(key: K) =>
  key.algorithm === "EdDSA"
    ? Effect.succeed(key)
    : Effect.fail(new JoseError.JoseError({ reason: new JoseError.AlgorithmNotAllowed() }));

export const signRelayJwt = Effect.fn("relayJwt.sign")(function* (input: {
  readonly privateKey: string | Jwk.PrivateKey;
  readonly typ: string;
  readonly payload: Readonly<Record<string, unknown>>;
}): Effect.fn.Return<string, RelayJwtError, Signature.Signature> {
  const privateKey = input.privateKey;
  const token = yield* (
    typeof privateKey === "string" ? importRelayPrivateKey(privateKey) : requireEdDsa(privateKey)
  ).pipe(
    Effect.flatMap((key) =>
      Jws.sign(new TextEncoder().encode(JSON.stringify(input.payload)), key, { typ: input.typ }),
    ),
    Effect.mapError((cause) => new RelayJwtError({ operation: "sign", typ: input.typ, cause })),
  );
  return Redacted.value(token);
});

/** Verifies an EdDSA relay JWT against the ambient `Clock` and decodes its claims. */
export const verifyRelayJwt = Effect.fn("relayJwt.verify")(function* <A>(
  schema: Schema.ConstraintDecoder<A>,
  input: {
    readonly publicKey: string | Jwk.PublicKey;
    readonly token: string;
    readonly typ: string;
    readonly issuer: string;
    readonly audience: string;
    readonly maxTokenAge?: Duration.Input;
  },
): Effect.fn.Return<A, RelayJwtError, Signature.Signature> {
  const publicKey = input.publicKey;
  const verified = yield* (
    typeof publicKey === "string" ? importRelayPublicKey(publicKey) : requireEdDsa(publicKey)
  ).pipe(
    Effect.flatMap((key) =>
      Jwt.verify(schema, input.token, key, {
        typ: input.typ,
        issuer: input.issuer,
        audience: input.audience,
        maxTokenAge: input.maxTokenAge ?? "5 minutes",
        clockTolerance: "60 seconds",
      }),
    ),
    Effect.mapError(
      (cause) =>
        new RelayJwtError({
          operation: "verify",
          typ: input.typ,
          issuer: input.issuer,
          audience: input.audience,
          cause,
        }),
    ),
  );
  return verified.claims;
});
