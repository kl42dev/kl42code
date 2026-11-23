import {
  TeamHostRelayApi,
  TeamHostRelayErrorCode,
  TeamHostScopedRelayApi,
} from "@t3tools/contracts/teamHostRelay";
import {
  TEAM_HOST_CHALLENGE_TYP,
  TEAM_HOST_LINK_CHALLENGE_TYP,
  TeamHostChallengeClaims,
  TeamHostLinkChallengeClaims,
  teamHostProfileForPermissions,
} from "@t3tools/contracts/teamHostAccess";
import {
  WS_CONNECT_CAPABILITIES_PATH,
  WS_CONNECT_TEAM_PATHS,
  WsConnectCapabilities,
  WsConnectListMyTeamsResponse,
  WsConnectListTeamMembersResponse,
} from "@t3tools/contracts/wsConnectAuth";
import { importRelayPublicKey, verifyCompactRelaySignature } from "@t3tools/shared/relayJwt";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { TeamHostAdminError, type TeamHostRelayAdmin } from "./teamHostAdmin.ts";

const isRelayErrorCode = Schema.is(TeamHostRelayErrorCode);
const decodeChallengeClaims = Schema.decodeUnknownEffect(TeamHostChallengeClaims);
const decodeLinkChallengeClaims = Schema.decodeUnknownEffect(TeamHostLinkChallengeClaims);
const decodeCapabilities = Schema.decodeUnknownEffect(WsConnectCapabilities);
const decodeMyTeams = Schema.decodeUnknownEffect(WsConnectListMyTeamsResponse);
const decodeTeamMembers = Schema.decodeUnknownEffect(WsConnectListTeamMembersResponse);

export function readTeamHostRelayErrorCode(error: unknown) {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    isRelayErrorCode(error.code)
    ? error.code
    : null;
}

export function readTeamHostRelayHttpStatus(error: unknown): number | null {
  if (HttpClientError.isHttpClientError(error)) {
    return error.response?.status ?? null;
  }
  return null;
}

const teamHostKeyFingerprint = Effect.fn("teamHostAdmin.keyFingerprint")(function* (pem: string) {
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

export const readTeamHostLinkChallenge = Effect.fn("teamHostAdmin.readLinkChallenge")(
  (challenge: Redacted.Redacted<string>) =>
    Jwt.decodeUnverified(Redacted.value(challenge)).pipe(
      Effect.filterOrFail(
        (decoded) =>
          decoded.protectedHeader.typ === TEAM_HOST_LINK_CHALLENGE_TYP &&
          decoded.protectedHeader.alg === "EdDSA",
        () => new TeamHostAdminError({ reason: "invalidChallenge" }),
      ),
      Effect.flatMap(({ claims }) => decodeLinkChallengeClaims(claims)),
      Effect.filterOrFail(
        (claims) => teamHostProfileForPermissions(claims.permissions) === claims.profile,
        () => new TeamHostAdminError({ reason: "invalidChallenge" }),
      ),
      Effect.mapError(() => new TeamHostAdminError({ reason: "invalidChallenge" })),
    ),
);

export const verifyTeamHostLinkChallenge = Effect.fn("teamHostAdmin.verifyLinkChallenge")(
  function* (challenge: Redacted.Redacted<string>, relaySigningPublicKey: string) {
    const key = yield* importRelayPublicKey(relaySigningPublicKey);
    const valid = yield* verifyCompactRelaySignature(challenge, key, TEAM_HOST_LINK_CHALLENGE_TYP);
    if (!valid) {
      return yield* new TeamHostAdminError({ reason: "invalidChallenge" });
    }
    return yield* readTeamHostLinkChallenge(challenge);
  },
  Effect.mapError(() => new TeamHostAdminError({ reason: "invalidChallenge" })),
);

function makeTeamHostAdminRelayClient(origin: string) {
  return Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
    HttpApiClient.group(TeamHostRelayApi, { group: "teamHosts", httpClient, baseUrl: origin }),
  );
}

function makeTeamHostScopedAdminRelayClient(origin: string) {
  return Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
    HttpApiClient.group(TeamHostScopedRelayApi, {
      group: "scopedTeamHosts",
      httpClient,
      baseUrl: origin,
    }),
  );
}

const relayHttpError = (status: number) => {
  switch (status) {
    case 400:
    case 413:
    case 415:
      return new TeamHostAdminError({ reason: "invalidRequest" });
    case 401:
      return { code: "team_host_auth_invalid" as const };
    case 403:
      return { code: "team_host_admin_required" as const };
    case 404:
      return { code: "team_host_not_found" as const };
    case 409:
      return { code: "team_host_conflict" as const };
    default:
      return new TeamHostAdminError({ reason: "unavailable" });
  }
};

export function createTeamHostRelayAdmin(
  origin: string,
  fetch: typeof globalThis.fetch,
  run: <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient | Digest.Digest>) => Promise<A>,
): TeamHostRelayAdmin {
  const client = makeTeamHostAdminRelayClient(origin);
  const scopedClient = makeTeamHostScopedAdminRelayClient(origin);
  const withHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
    run(
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provideService(FetchHttpClient.RequestInit, {
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
        }),
        Effect.timeout("15 seconds"),
      ),
    );
  const request = <A, E>(call: (relay: Effect.Success<typeof client>) => Effect.Effect<A, E>) =>
    withHttp(Effect.flatMap(client, call));
  const scopedRequest = <A, E>(
    call: (relay: Effect.Success<typeof scopedClient>) => Effect.Effect<A, E>,
  ) => withHttp(Effect.flatMap(scopedClient, call));

  return {
    origin,
    capabilities: () =>
      withHttp(
        Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
          httpClient
            .execute(HttpClientRequest.get(`${origin}${WS_CONNECT_CAPABILITIES_PATH}`))
            .pipe(
              Effect.flatMap((response) => {
                if (response.status === 404 || response.status === 405 || response.status === 501) {
                  return Effect.succeed({} satisfies WsConnectCapabilities);
                }
                if (response.status !== 200) {
                  return Effect.fail(new TeamHostAdminError({ reason: "unavailable" }));
                }
                return response.json.pipe(
                  Effect.flatMap(decodeCapabilities),
                  Effect.mapError(() => new TeamHostAdminError({ reason: "unavailable" })),
                );
              }),
            ),
        ),
      ),
    listMyTeams: (headers) =>
      withHttp(
        Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
          httpClient
            .execute(
              HttpClientRequest.get(`${origin}${WS_CONNECT_TEAM_PATHS.teams}`).pipe(
                HttpClientRequest.setHeader("authorization", headers.authorization),
              ),
            )
            .pipe(
              Effect.flatMap((response) =>
                response.status !== 200
                  ? Effect.fail(relayHttpError(response.status))
                  : response.json.pipe(
                      Effect.flatMap(decodeMyTeams),
                      Effect.map(({ teams }) => teams),
                      Effect.mapError(() => new TeamHostAdminError({ reason: "unavailable" })),
                    ),
              ),
            ),
        ),
      ),
    listTeamMembers: (headers, teamId) =>
      withHttp(
        Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
          httpClient
            .execute(
              HttpClientRequest.get(
                `${origin}${WS_CONNECT_TEAM_PATHS.members.replace(":teamId", encodeURIComponent(teamId))}`,
              ).pipe(HttpClientRequest.setHeader("authorization", headers.authorization)),
            )
            .pipe(
              Effect.flatMap((response) =>
                response.status !== 200
                  ? Effect.fail(relayHttpError(response.status))
                  : response.json.pipe(
                      Effect.flatMap(decodeTeamMembers),
                      Effect.map(({ members }) => members),
                      Effect.mapError(() => new TeamHostAdminError({ reason: "unavailable" })),
                    ),
              ),
            ),
        ),
      ),
    listTeamDirectory: (headers, teamId) =>
      scopedRequest((relay) => relay.listHosts({ headers, params: { teamId } })),
    listScopedEnrollments: (headers, teamId) =>
      scopedRequest((relay) => relay.listEnrollments({ headers, params: { teamId } })),
    listInstallationHosts: (headers, query = {}) => {
      const payload: { cursor?: string; limit?: number } = {};
      if (query.cursor !== undefined) payload.cursor = query.cursor;
      if (query.limit !== undefined) payload.limit = query.limit;
      return scopedRequest((relay) => relay.listInstallationHosts({ headers, payload }));
    },
    beginScoped: async (headers, teamId, environmentId, expectedRevision) => {
      const challenge = await scopedRequest((relay) =>
        relay.startEnrollment({
          headers,
          params: { teamId },
          payload: { environmentId, expectedRevision },
        }),
      );
      const relayKeyThumbprint = await run(teamHostKeyFingerprint(challenge.relaySigningPublicKey));
      return { ...challenge, relayKeyThumbprint };
    },
    completeScoped: (headers, teamId, enrollmentId, payload) =>
      scopedRequest((relay) =>
        relay.completeEnrollment({ headers, params: { teamId, enrollmentId }, payload }),
      ),
    disableGlobal: (headers, enrollmentId, expectedRevision) =>
      scopedRequest((relay) =>
        relay.disableEnrollment({
          headers,
          params: { enrollmentId },
          payload: { expectedRevision },
        }),
      ),
    startLink: (headers, teamId, enrollmentId, profile) =>
      scopedRequest((relay) =>
        relay.startLink({
          headers,
          params: { teamId, enrollmentId },
          payload: { profile },
        }),
      ),
    completeLink: (headers, teamId, enrollmentId, proof) =>
      scopedRequest((relay) =>
        relay.completeLink({
          headers,
          params: { teamId, enrollmentId },
          payload: { proof },
        }),
      ),
    detachLink: (headers, teamId, enrollmentId) =>
      scopedRequest((relay) => relay.detachLink({ headers, params: { teamId, enrollmentId } })),
    listScopedGrants: (headers, teamId, enrollmentId) =>
      scopedRequest((relay) => relay.listGrants({ headers, params: { teamId, enrollmentId } })),
    setScopedGrant: (headers, teamId, enrollmentId, accountId, payload) =>
      scopedRequest((relay) =>
        relay.putGrant({ headers, params: { teamId, enrollmentId, accountId }, payload }),
      ),
    keyFingerprint: (pem) => run(teamHostKeyFingerprint(pem)),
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
