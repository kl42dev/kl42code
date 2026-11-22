import {
  AuthAccessTokenType,
  AuthTokenExchangeGrantType,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import {
  TEAM_HOST_LEASE_SECONDS,
  TEAM_HOST_PERMISSIONS,
  TEAM_HOST_SUBJECT_TOKEN_TYPE,
  teamHostProfileForPermissions,
  type TeamHostProfile,
} from "@t3tools/contracts/teamHostAccess";
import { TeamHostRelayApi, type TeamHostGrantedHost } from "@t3tools/contracts/teamHostRelay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientError } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
} from "./model.ts";
import { TeamHostPlatform, withTeamHostHttp } from "./teamHostPlatform.ts";

export type TeamHostMemberGrant = TeamHostGrantedHost;

export interface TeamHostToken {
  readonly token: Redacted.Redacted<string>;
  readonly permissions: ReadonlyArray<AuthEnvironmentScope>;
  readonly expiresInSeconds: number;
  readonly expiresAtEpochMs: number;
}

export class TeamHostProtocol extends Context.Service<
  TeamHostProtocol,
  {
    readonly descriptor: (
      origin: string,
    ) => Effect.Effect<ExecutionEnvironmentDescriptor, ConnectionAttemptError>;
    readonly list: (input: {
      readonly issuer: string;
      readonly bearer: string;
      readonly onUnauthorized: Effect.Effect<void>;
    }) => Effect.Effect<
      {
        readonly teamId: string;
        readonly hosts: ReadonlyArray<TeamHostMemberGrant>;
      },
      ConnectionAttemptError
    >;
    readonly issue: (input: {
      readonly issuer: string;
      readonly bearer: string;
      readonly enrollmentId: string;
      readonly environmentId: EnvironmentId;
      readonly onUnauthorized: Effect.Effect<void>;
      readonly createProof: (url: string) => Effect.Effect<string, ConnectionAttemptError>;
    }) => Effect.Effect<
      {
        readonly assertion: Redacted.Redacted<string>;
        readonly leaseExpiresAtEpochMs: number;
      },
      ConnectionAttemptError
    >;
    readonly exchange: (input: {
      readonly origin: string;
      readonly assertion: Redacted.Redacted<string>;
      readonly proof: string;
    }) => Effect.Effect<TeamHostToken, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/connection/teamHostProtocol") {}

function teamHostStatusError(hop: "relay" | "server", httpStatus: number): ConnectionAttemptError {
  const via = hop === "server" ? { via: "direct" as const } : {};
  const location = { hop, httpStatus, ...via };
  if (httpStatus >= 500 || httpStatus === 408 || httpStatus === 429)
    return new ConnectionTransientError({
      reason: hop === "relay" ? "relay-unavailable" : "remote-unavailable",
      detail: "The team connection endpoint is temporarily unavailable.",
      ...location,
    });
  return new ConnectionBlockedError({
    reason:
      httpStatus === 401
        ? "authentication"
        : httpStatus === 403
          ? "permission"
          : httpStatus === 404
            ? "unsupported"
            : "configuration",
    detail:
      httpStatus === 401 || httpStatus === 403
        ? "The endpoint denied team access."
        : "The endpoint is incompatible with team access.",
    ...location,
  });
}

export function mapTeamHostError(error: RemoteEnvironmentRequestError): ConnectionAttemptError {
  switch (error._tag) {
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return teamHostStatusError("server", error.status);
    case "EnvironmentAuthInvalidError":
      return teamHostStatusError("server", 401);
    case "EnvironmentScopeRequiredError":
    case "EnvironmentOperationForbiddenError":
      return teamHostStatusError("server", 403);
    case "EnvironmentResourceNotFoundError":
      return teamHostStatusError("server", 404);
    case "EnvironmentInternalError":
      return teamHostStatusError("server", 500);
    case "RemoteEnvironmentAuthTimeoutError":
    case "RemoteEnvironmentAuthFetchError":
      return new ConnectionTransientError({
        reason: error._tag === "RemoteEnvironmentAuthTimeoutError" ? "timeout" : "network",
        detail: "The approved team host could not be reached.",
        hop: "server",
        via: "direct",
      });
    default:
      return new ConnectionBlockedError({
        reason: "configuration",
        detail: "The team host returned an invalid response.",
        hop: "server",
        via: "direct",
      });
  }
}

const requestTimeout = new ConnectionTransientError({
  reason: "timeout",
  detail: "The WS Connect relay did not answer.",
  hop: "relay",
});
const invalidResponse = new ConnectionBlockedError({
  reason: "configuration",
  detail: "The WS Connect relay returned an invalid response.",
  hop: "relay",
});
const relayUnavailable = new ConnectionTransientError({
  reason: "relay-unavailable",
  detail: "The WS Connect relay could not be reached.",
  hop: "relay",
});

const relayRequest = <A, E, R>(
  request: Effect.Effect<A, E, R>,
  onUnauthorized: Effect.Effect<void>,
): Effect.Effect<A, ConnectionAttemptError, R> =>
  withTeamHostHttp(request).pipe(
    Effect.catch((error) => {
      if (HttpClientError.isHttpClientError(error)) {
        return Effect.fail(
          error.response === undefined
            ? relayUnavailable
            : teamHostStatusError("relay", error.response.status),
        );
      }
      if (typeof error !== "object" || error === null || !("code" in error))
        return Effect.fail(invalidResponse);
      switch (error.code) {
        case "team_host_auth_invalid":
          return onUnauthorized.pipe(
            Effect.andThen(Effect.fail(teamHostStatusError("relay", 401))),
          );
        case "team_host_proof_invalid":
          return Effect.fail(teamHostStatusError("relay", 401));
        case "team_host_profile_forbidden":
        case "team_host_grant_required":
        case "team_host_admin_required":
          return Effect.fail(teamHostStatusError("relay", 403));
        case "team_host_not_found":
          return Effect.fail(teamHostStatusError("relay", 404));
        case "team_host_internal":
          return Effect.fail(teamHostStatusError("relay", 500));
        default:
          return Effect.fail(invalidResponse);
      }
    }),
    Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(requestTimeout) }),
  );

const utcDeadline = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const platform = yield* TeamHostPlatform;
  const clientFor = (issuer: string) =>
    HttpApiClient.group(TeamHostRelayApi, {
      group: "teamHosts",
      baseUrl: issuer,
      httpClient,
    });

  const hostRequest = <A, R>(request: Effect.Effect<A, RemoteEnvironmentRequestError, R>) =>
    withTeamHostHttp(request).pipe(
      Effect.provideService(TeamHostPlatform, platform),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.mapError(mapTeamHostError),
    );

  return TeamHostProtocol.of({
    descriptor: Effect.fn("TeamHostProtocol.descriptor")((origin: string) =>
      hostRequest(fetchRemoteEnvironmentDescriptor({ httpBaseUrl: origin })),
    ),
    list: Effect.fn("TeamHostProtocol.list")(function* ({
      issuer,
      bearer,
      onUnauthorized,
    }: Parameters<TeamHostProtocol["Service"]["list"]>[0]) {
      const client = yield* clientFor(issuer);
      return yield* relayRequest(
        client.listHosts({ headers: { authorization: `Bearer ${bearer}` } }),
        onUnauthorized,
      ).pipe(Effect.provideService(TeamHostPlatform, platform));
    }),
    issue: Effect.fn("TeamHostProtocol.issue")(function* (
      input: Parameters<TeamHostProtocol["Service"]["issue"]>[0],
    ) {
      const client = yield* clientFor(input.issuer);
      const urls = HttpApiClient.urlBuilder(TeamHostRelayApi, { baseUrl: input.issuer });
      const params = { enrollmentId: input.enrollmentId };
      const dpop = yield* input.createProof(urls.teamHosts.issueAssertion({ params }));
      const response = yield* relayRequest(
        client.issueAssertion({
          params,
          headers: { authorization: `Bearer ${input.bearer}`, dpop },
          payload: { environmentId: input.environmentId },
        }),
        input.onUnauthorized,
      ).pipe(Effect.provideService(TeamHostPlatform, platform));
      const deadline = Date.parse(response.leaseExpiresAt);
      if (!utcDeadline.test(response.leaseExpiresAt) || !Number.isFinite(deadline))
        return yield* invalidResponse;
      if (deadline <= (yield* Clock.currentTimeMillis)) {
        return yield* new ConnectionTransientError({
          reason: "session-pending",
          detail: "The team assertion expired before it could be exchanged.",
          hop: "relay",
        });
      }
      return { assertion: response.assertion, leaseExpiresAtEpochMs: deadline };
    }),
    exchange: Effect.fn("TeamHostProtocol.exchange")(function* ({
      origin,
      assertion,
      proof,
    }: Parameters<TeamHostProtocol["Service"]["exchange"]>[0]) {
      const client = yield* makeEnvironmentHttpApiGroupClient(origin, "auth").pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      const result = yield* hostRequest(
        executeEnvironmentHttpRequest(
          `${origin}/oauth/token`,
          10_000,
          client.token({
            headers: { dpop: proof },
            payload: {
              grant_type: AuthTokenExchangeGrantType,
              subject_token_type: TEAM_HOST_SUBJECT_TOKEN_TYPE,
              requested_token_type: AuthAccessTokenType,
              subject_token: assertion,
            },
          }),
        ),
      );
      const profile: TeamHostProfile | undefined = teamHostProfileForPermissions(
        result.scope.split(" "),
      );
      if (
        result.token_type !== "DPoP" ||
        result.expires_at === undefined ||
        profile === undefined ||
        !Number.isInteger(result.expires_in) ||
        result.expires_in < 0 ||
        result.expires_in > TEAM_HOST_LEASE_SECONDS
      ) {
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          detail: "The host returned an invalid team credential.",
          hop: "server",
          via: "direct",
        });
      }
      return {
        token: Redacted.make(result.access_token),
        expiresAtEpochMs: DateTime.toEpochMillis(result.expires_at),
        expiresInSeconds: result.expires_in,
        permissions: TEAM_HOST_PERMISSIONS[profile],
      };
    }),
  });
});

export const layer = Layer.effect(TeamHostProtocol, make);
