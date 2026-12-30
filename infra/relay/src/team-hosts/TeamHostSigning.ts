import {
  PERSONAL_HOST_ASSERTION_TYP,
  PERSONAL_HOST_CHALLENGE_TYP,
  PERSONAL_HOST_ENROLLMENT_TYP,
  type PersonalHostAssertionClaims,
  type PersonalHostChallengeClaims,
  PersonalHostEnrollmentProofClaims,
} from "@t3tools/contracts/personalHostAccess";
import {
  TEAM_HOST_LINK_APPROVAL_TYP,
  TEAM_HOST_LINK_CHALLENGE_TYP,
  TEAM_HOST_SCOPED_ASSERTION_TYP,
  TeamHostLinkApprovalProofClaims,
  type TeamHostLinkChallengeClaims,
  type TeamHostScopedAssertionClaims,
} from "@t3tools/contracts/teamHostAccess";
import { TeamHostHttpsOrigin } from "@t3tools/contracts/teamHostRelay";
import {
  decodeRelayJwt,
  importRelayPrivateKey,
  importRelayPublicKey,
  RelayJwtError,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as KeyFormat from "effect/crypto/KeyFormat";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Jwk from "effect/jose/Jwk";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  TEAM_HOST_ACCEPTANCE_TYP,
  TEAM_HOST_ASSERTION_TYP,
  TEAM_HOST_CHALLENGE_TYP,
  TeamHostAcceptance,
  type TeamHostAssertion,
  type TeamHostChallenge,
  teamHostAudience,
} from "./teamHostProtocol.ts";

class TeamHostSigningConfigError extends Schema.TaggedError<
  TeamHostSigningConfigError,
  { readonly brand: unique symbol }
>()("TeamHostSigningConfigError", {
  code: Schema.Literals(["missing_config", "invalid_issuer", "invalid_key_file", "invalid_key"]),
}) {
  override get message() {
    return `WS Connect team host signing configuration failed (${this.code}).`;
  }
}

export class TeamHostAcceptanceError extends Schema.TaggedError<
  TeamHostAcceptanceError,
  { readonly brand: unique symbol }
>()("TeamHostAcceptanceError", { cause: Schema.Defect() }) {
  override get message() {
    return "WS Connect team host acceptance signature is invalid.";
  }
}

export class TeamHostSigning extends Context.Service<
  TeamHostSigning,
  {
    readonly issuer: string;
    readonly publicKey: string;
    readonly thumbprint: string;
    readonly signChallenge: (
      payload: TeamHostChallenge,
    ) => Effect.Effect<Redacted.Redacted<string>, RelayJwtError>;
    readonly signAssertion: (
      payload: TeamHostAssertion,
    ) => Effect.Effect<Redacted.Redacted<string>, RelayJwtError>;
    readonly signLinkChallenge: (
      payload: TeamHostLinkChallengeClaims,
    ) => Effect.Effect<Redacted.Redacted<string>, RelayJwtError>;
    readonly signScopedAssertion: (
      payload: TeamHostScopedAssertionClaims,
    ) => Effect.Effect<Redacted.Redacted<string>, RelayJwtError>;
    readonly signPersonalChallenge: (
      payload: PersonalHostChallengeClaims,
    ) => Effect.Effect<Redacted.Redacted<string>, RelayJwtError>;
    readonly signPersonalAssertion: (
      payload: PersonalHostAssertionClaims,
    ) => Effect.Effect<Redacted.Redacted<string>, RelayJwtError>;
    readonly verifyLinkApproval: (input: {
      readonly proof: Redacted.Redacted<string>;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
    }) => Effect.Effect<TeamHostLinkApprovalProofClaims, RelayJwtError>;
    readonly verifyAcceptance: (input: {
      readonly proof: Redacted.Redacted<string>;
      readonly environmentId: string;
    }) => Effect.Effect<
      typeof TeamHostAcceptance.Type & { readonly hostKeyThumbprint: string },
      TeamHostAcceptanceError
    >;
    readonly verifyPersonalAcceptance: (input: {
      readonly proof: Redacted.Redacted<string>;
      readonly environmentId: string;
    }) => Effect.Effect<
      PersonalHostEnrollmentProofClaims & { readonly hostKeyThumbprint: string },
      TeamHostAcceptanceError
    >;
  }
>()("t3code-relay/team-hosts/TeamHostSigning") {}

export const config = Effect.gen(function* () {
  const issuer = yield* Config.option(Config.String("WS_CONNECT_TEAM_HOST_ISSUER"));
  const signingKeyFile = yield* Config.option(
    Config.String("WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE"),
  );
  if (Option.isNone(issuer) && Option.isNone(signingKeyFile)) return undefined;
  if (Option.isNone(issuer) || Option.isNone(signingKeyFile)) {
    return yield* new TeamHostSigningConfigError({ code: "missing_config" });
  }
  return { issuer: issuer.value, signingKeyFile: signingKeyFile.value };
});

const decodeAcceptance = Schema.decodeUnknownEffect(TeamHostAcceptance, {
  onExcessProperty: "error",
});
const decodePersonalAcceptance = Schema.decodeUnknownEffect(PersonalHostEnrollmentProofClaims, {
  onExcessProperty: "error",
});
const isHttpsOrigin = Schema.is(TeamHostHttpsOrigin);
const maxKeyBytes = 16 * 1024;
const isRestrictedFile = (stat: FileSystem.File.Info) =>
  stat.type === "File" && (stat.mode & 0o077) === 0 && stat.size > 0 && stat.size <= maxKeyBytes;

const readSigningKey = Effect.fn("wsConnect.teamHosts.readSigningKey")(
  function* (signingKeyFile: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!path.isAbsolute(signingKeyFile) || !isRestrictedFile(yield* fs.lstat(signingKeyFile))) {
      return yield* new TeamHostSigningConfigError({ code: "invalid_key_file" });
    }
    const file = yield* fs.open(signingKeyFile, { flag: "r" });
    if (!isRestrictedFile(yield* file.stat)) {
      return yield* new TeamHostSigningConfigError({ code: "invalid_key_file" });
    }
    const bytes = yield* file.readAlloc(maxKeyBytes + 1);
    if (Option.isNone(bytes) || bytes.value.byteLength > maxKeyBytes) {
      return yield* new TeamHostSigningConfigError({ code: "invalid_key_file" });
    }
    const pem = new TextDecoder().decode(bytes.value);
    bytes.value.fill(0);
    return Redacted.make(pem);
  },
  Effect.scoped,
  Effect.mapError(() => new TeamHostSigningConfigError({ code: "invalid_key_file" })),
);

const make = Effect.fn("wsConnect.teamHosts.loadSigningKey")(function* ({
  issuer,
  signingKeyFile,
}: {
  readonly issuer: string;
  readonly signingKeyFile: string;
}) {
  if (!isHttpsOrigin(issuer))
    return yield* new TeamHostSigningConfigError({ code: "invalid_issuer" });
  const signature = yield* Signature.Signature;
  const digest = yield* Digest.Digest;
  const pem = yield* readSigningKey(signingKeyFile);
  const { privateKey, publicKey, thumbprint } = yield* Effect.gen(function* () {
    const privateKey = yield* importRelayPrivateKey(Redacted.value(pem));
    const publicKeyHandle = yield* signature.publicKeyOf(privateKey.key);
    const publicKey = yield* KeyFormat.encode(
      KeyFormat.pem(KeyFormat.spki),
      publicKeyHandle as KeyFormat.PublicKey,
    );
    const thumbprint = yield* Jwk.thumbprint(yield* importRelayPublicKey(publicKey));
    return { privateKey, publicKey, thumbprint };
  }).pipe(Effect.mapError(() => new TeamHostSigningConfigError({ code: "invalid_key" })));

  const signChallenge = Effect.fn("wsConnect.teamHosts.signChallenge")(function* (
    payload: TeamHostChallenge,
  ) {
    return yield* signRelayJwt({ privateKey, typ: TEAM_HOST_CHALLENGE_TYP, payload }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.map(Redacted.make),
    );
  });
  const signAssertion = Effect.fn("wsConnect.teamHosts.signAssertion")(function* (
    payload: TeamHostAssertion,
  ) {
    return yield* signRelayJwt({ privateKey, typ: TEAM_HOST_ASSERTION_TYP, payload }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.map(Redacted.make),
    );
  });
  const signLinkChallenge = Effect.fn("wsConnect.teamHosts.signLinkChallenge")(function* (
    payload: TeamHostLinkChallengeClaims,
  ) {
    return yield* signRelayJwt({ privateKey, typ: TEAM_HOST_LINK_CHALLENGE_TYP, payload }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.map(Redacted.make),
    );
  });
  const signScopedAssertion = Effect.fn("wsConnect.teamHosts.signScopedAssertion")(function* (
    payload: TeamHostScopedAssertionClaims,
  ) {
    return yield* signRelayJwt({ privateKey, typ: TEAM_HOST_SCOPED_ASSERTION_TYP, payload }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.map(Redacted.make),
    );
  });
  const signPersonalChallenge = Effect.fn("wsConnect.personalHosts.signChallenge")(function* (
    payload: PersonalHostChallengeClaims,
  ) {
    return yield* signRelayJwt({ privateKey, typ: PERSONAL_HOST_CHALLENGE_TYP, payload }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.map(Redacted.make),
    );
  });
  const signPersonalAssertion = Effect.fn("wsConnect.personalHosts.signAssertion")(function* (
    payload: PersonalHostAssertionClaims,
  ) {
    return yield* signRelayJwt({ privateKey, typ: PERSONAL_HOST_ASSERTION_TYP, payload }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.map(Redacted.make),
    );
  });
  const verifyLinkApproval: TeamHostSigning["Service"]["verifyLinkApproval"] = Effect.fn(
    "wsConnect.teamHosts.verifyLinkApproval",
  )(
    ({ proof, environmentId, environmentPublicKey }) =>
      verifyRelayJwt(TeamHostLinkApprovalProofClaims, {
        publicKey: environmentPublicKey,
        token: Redacted.value(proof),
        typ: TEAM_HOST_LINK_APPROVAL_TYP,
        issuer: teamHostAudience(environmentId),
        audience: issuer,
      }),
    Effect.provideService(Signature.Signature, signature),
  );

  const verifyAcceptance: TeamHostSigning["Service"]["verifyAcceptance"] = Effect.fn(
    "wsConnect.teamHosts.verifyAcceptance",
  )(
    function* ({ proof, environmentId }) {
      const token = Redacted.value(proof);
      const decoded = yield* decodeAcceptance(yield* decodeRelayJwt(token));
      const publicKey = yield* importRelayPublicKey(decoded.environmentPublicKey);
      const claims = yield* verifyRelayJwt(TeamHostAcceptance, {
        publicKey,
        token,
        typ: TEAM_HOST_ACCEPTANCE_TYP,
        issuer: teamHostAudience(environmentId),
        audience: issuer,
      });
      const hostKeyThumbprint = yield* Jwk.thumbprint(publicKey);
      return { ...claims, hostKeyThumbprint };
    },
    Effect.provideService(Signature.Signature, signature),
    Effect.provideService(Digest.Digest, digest),
    Effect.mapError((cause) => new TeamHostAcceptanceError({ cause })),
  );

  const verifyPersonalAcceptance: TeamHostSigning["Service"]["verifyPersonalAcceptance"] =
    Effect.fn("wsConnect.personalHosts.verifyAcceptance")(
      function* ({ proof, environmentId }) {
        const token = Redacted.value(proof);
        const decoded = yield* decodePersonalAcceptance(yield* decodeRelayJwt(token));
        const publicKey = yield* importRelayPublicKey(decoded.environmentPublicKey);
        const claims = yield* verifyRelayJwt(PersonalHostEnrollmentProofClaims, {
          publicKey,
          token,
          typ: PERSONAL_HOST_ENROLLMENT_TYP,
          issuer: teamHostAudience(environmentId),
          audience: issuer,
        });
        const hostKeyThumbprint = yield* Jwk.thumbprint(publicKey);
        return { ...claims, hostKeyThumbprint };
      },
      Effect.provideService(Signature.Signature, signature),
      Effect.provideService(Digest.Digest, digest),
      Effect.mapError((cause) => new TeamHostAcceptanceError({ cause })),
    );

  return TeamHostSigning.of({
    issuer,
    publicKey,
    thumbprint,
    signChallenge,
    signAssertion,
    signLinkChallenge,
    signScopedAssertion,
    signPersonalChallenge,
    signPersonalAssertion,
    verifyLinkApproval,
    verifyAcceptance,
    verifyPersonalAcceptance,
  });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(TeamHostSigning, make(options)).pipe(
    Layer.provide(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    Layer.provide(Digest.layerWebCrypto),
  );
