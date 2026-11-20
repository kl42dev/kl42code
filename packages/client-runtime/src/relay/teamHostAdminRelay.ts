import { TeamHostRelayApi, TeamHostRelayErrorCode } from "@t3tools/contracts/teamHostRelay";
import {
  TEAM_HOST_CHALLENGE_TYP,
  TeamHostChallengeClaims,
} from "@t3tools/contracts/teamHostAccess";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { TeamHostAdminError, type TeamHostRelayAdmin } from "./teamHostAdmin.ts";

const isRelayErrorCode = Schema.is(TeamHostRelayErrorCode);
const decodeChallengeClaims = Schema.decodeUnknownEffect(TeamHostChallengeClaims);

export function readTeamHostRelayErrorCode(error: unknown) {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    isRelayErrorCode(error.code)
    ? error.code
    : null;
}

export const teamHostKeyFingerprint = Effect.fn("teamHostAdmin.keyFingerprint")(function* (
  pem: string,
) {
  const key = yield* Jwk.importSpki(pem, "EdDSA");
  return yield* Jwk.thumbprint(key);
});

export const readTeamHostChallenge = Effect.fn("teamHostAdmin.readChallenge")(
  (challenge: Redacted.Redacted<string>) =>
    Jwt.decodeUnverified(Redacted.value(challenge)).pipe(
      Effect.filterOrFail(
        (decoded) =>
          decoded.protectedHeader.typ === TEAM_HOST_CHALLENGE_TYP &&
          decoded.protectedHeader.alg === "EdDSA",
        () => new TeamHostAdminError({ reason: "reviewMismatch" }),
      ),
      Effect.flatMap(({ claims }) => decodeChallengeClaims(claims)),
      Effect.mapError(() => new TeamHostAdminError({ reason: "reviewMismatch" })),
    ),
);

function makeTeamHostAdminRelayClient(origin: string) {
  return Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
    HttpApiClient.group(TeamHostRelayApi, { group: "teamHosts", httpClient, baseUrl: origin }),
  );
}

export function createTeamHostRelayAdmin(
  origin: string,
  fetch: typeof globalThis.fetch,
  run: <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient | Digest.Digest>) => Promise<A>,
): TeamHostRelayAdmin {
  const client = makeTeamHostAdminRelayClient(origin);
  const request = <A, E>(call: (relay: Effect.Success<typeof client>) => Effect.Effect<A, E>) =>
    run(
      Effect.flatMap(client, call).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provideService(FetchHttpClient.RequestInit, {
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
        }),
        Effect.timeout("15 seconds"),
      ),
    );

  return {
    origin,
    list: (headers) => request((relay) => relay.listEnrollments({ headers })),
    begin: async (headers, environmentId, expectedRevision) => {
      const challenge = await request((relay) =>
        relay.startEnrollment({ headers, payload: { environmentId, expectedRevision } }),
      );
      const relayKeyThumbprint = await run(teamHostKeyFingerprint(challenge.relaySigningPublicKey));
      return { ...challenge, relayKeyThumbprint };
    },
    complete: (headers, enrollmentId, payload) =>
      request((relay) => relay.completeEnrollment({ headers, params: { enrollmentId }, payload })),
    disable: (headers, enrollmentId, expectedRevision) =>
      request((relay) =>
        relay.disableEnrollment({
          headers,
          params: { enrollmentId },
          payload: { expectedRevision },
        }),
      ),
    listGrants: (headers, enrollmentId) =>
      request((relay) => relay.listGrants({ headers, params: { enrollmentId } })).then(
        ({ grants }) => grants,
      ),
    setGrant: (headers, enrollmentId, accountId, payload) =>
      request((relay) => relay.putGrant({ headers, params: { enrollmentId, accountId }, payload })),
    isUnauthorized: (error) => readTeamHostRelayErrorCode(error) === "team_host_auth_invalid",
  };
}
