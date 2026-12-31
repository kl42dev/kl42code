import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Jws from "effect/jose/Jws";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  decodeRelayJwt,
  importRelayPublicKey,
  readRelayPublicKey,
  RelayJwtError,
  signRelayJwt,
  verifyCompactRelaySignature,
  verifyRelayJwt,
} from "./relayJwt.ts";

const Claims = Schema.Struct({ sub: Schema.String });

const keyPair = Effect.gen(function* () {
  const pair = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
  const publicKey = yield* Jwk.importPublic(pair.publicKey, "EdDSA").pipe(
    Effect.flatMap((key) => Jwk.exportSpki(key, { format: "pem" })),
  );
  const privateKey = yield* Jwk.importPrivate(pair.privateKey, "EdDSA").pipe(
    Effect.flatMap((key) => Jwk.exportPkcs8(key, { format: "pem" })),
  );
  return { publicKey, privateKey: Redacted.value(privateKey) };
});

describe("relayJwt", () => {
  it.effect("checks a compact Ed25519 signature against the expected public key", () =>
    Effect.gen(function* () {
      const keys = yield* keyPair;
      const other = yield* keyPair;
      const token = Redacted.make(
        yield* signRelayJwt({
          privateKey: keys.privateKey,
          typ: "fixture+jwt",
          payload: { sub: "user" },
        }),
      );
      const { bytes: expected, thumbprint } = yield* readRelayPublicKey(keys.publicKey);
      const { bytes: unrelated } = yield* readRelayPublicKey(other.publicKey);
      expect(thumbprint).toBe(yield* Jwk.thumbprint(yield* importRelayPublicKey(keys.publicKey)));
      expect(yield* verifyCompactRelaySignature(token, expected, "fixture+jwt")).toBe(true);
      expect(yield* verifyCompactRelaySignature(token, unrelated, "fixture+jwt")).toBe(false);
      expect(yield* verifyCompactRelaySignature(token, expected, "different+jwt")).toBe(false);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect.each([
    { name: "of X25519", change: (der: Buffer) => der.fill(110, 8, 9) },
    { name: "with a missing byte", change: (der: Buffer) => der.subarray(0, -1) },
    { name: "with a trailing byte", change: (der: Buffer) => Buffer.concat([der, Buffer.of(0)]) },
    { name: "with another label", change: (der: Buffer) => der, label: "PRIVATE KEY" },
    { name: "without content", change: () => Buffer.of() },
  ])("refuses a key $name", ({ change, label }) =>
    Effect.gen(function* () {
      const { publicKey } = yield* keyPair;
      const der = Buffer.from(publicKey.split("\n").slice(1, -2).join(""), "base64");
      const name = label ?? "PUBLIC KEY";
      const pem = `-----BEGIN ${name}-----\n${change(der).toString("base64")}\n-----END ${name}-----\n`;
      expect(yield* Effect.flip(readRelayPublicKey(pem))).toBeInstanceOf(RelayJwtError);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("verifies against the ambient clock and reports claim diagnostics", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const keys = yield* keyPair;
      const token = yield* signRelayJwt({
        privateKey: keys.privateKey,
        typ: "test+jwt",
        payload: { sub: "user", iss: "relay", aud: "env", iat: 1_000, exp: 1_100 },
      });
      const verify = verifyRelayJwt(Claims, {
        publicKey: keys.publicKey,
        token,
        typ: "test+jwt",
        issuer: "relay",
        audience: "env",
      });

      expect(yield* verify).toEqual({ sub: "user" });
      expect((yield* decodeRelayJwt(token)).sub).toBe("user");

      yield* TestClock.adjust("161 seconds");
      const error = yield* Effect.flip(verify);
      expect(RelayJwtError.diagnosticCode(error)).toBe("ClaimValidationFailed.exp.expired");
      expect(error.message).toBe('Failed to verify relay JWT of type "test+jwt".');

      const es256 = yield* Jwk.generateKeyPair({ algorithm: "ES256" });
      const es256Private = yield* Jwk.importPrivate(es256.privateKey, "ES256");
      const es256Pem = yield* Jwk.importPublic(es256.publicKey, "ES256").pipe(
        Effect.flatMap((key) => Jwk.exportSpki(key, { format: "pem" })),
      );
      expect(yield* Effect.flip(readRelayPublicKey(es256Pem))).toBeInstanceOf(RelayJwtError);
      const signWrong = yield* Effect.flip(
        signRelayJwt({ privateKey: es256Private, typ: "test+jwt", payload: { sub: "user" } }),
      );
      expect(RelayJwtError.diagnosticCode(signWrong)).toBe("AlgorithmNotAllowed");
      const es256Token = yield* Jws.sign(
        new TextEncoder().encode(
          JSON.stringify({
            sub: "user",
            iss: "relay",
            aud: "env",
            iat: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
          }),
        ),
        es256Private,
        { typ: "test+jwt" },
      );
      const verifyWrong = yield* Effect.flip(
        verifyRelayJwt(Claims, {
          publicKey: yield* Jwk.importPublic(es256.publicKey, "ES256"),
          token: Redacted.value(es256Token),
          typ: "test+jwt",
          issuer: "relay",
          audience: "env",
        }),
      );
      expect(RelayJwtError.diagnosticCode(verifyWrong)).toBe("AlgorithmNotAllowed");
    }).pipe(Effect.provide(NodeCrypto.layerSignature)),
  );
});
