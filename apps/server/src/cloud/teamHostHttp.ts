import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthTeamHostClientScopes,
  AuthRelayWriteScope,
  EnvironmentAuthInvalidError,
  EnvironmentHttpApi,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentTeamHostAdminAuth,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  appendCredentialResponseHeaders,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentOperationForbidden,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { PERSONAL_HOST_ENROLL_SCOPES } from "./PersonalHostAccess.ts";
import * as TeamHostAccess from "./TeamHostAccess.ts";
import { traceAuthenticatedRelayRequest } from "./traceRelayRequest.ts";

// Bodies here carry signed relay tokens, so the cap is larger than a sign-in form's.
const MAX_TEAM_HOST_BODY_BYTES = 64 * 1024;
const TEAM_HOST_BODY_READ_DEADLINE = Duration.seconds(2);
// Every Team Host profile grants at least this, so a host that lacks it can approve nothing.
const PROFILE_ENDPOINTS = new Set(["enroll", "approveLink"]);
const MAX_TEAM_HOST_BODY_SIZE = ByteSize.bytes(MAX_TEAM_HOST_BODY_BYTES);

// The request caches its body, so the handler decodes what this read; a read failure repeats there.
export const bodyArrivesWithinDeadline = (request: HttpServerRequest.HttpServerRequest) =>
  request.text.pipe(
    Effect.exit,
    Effect.provideService(HttpServerRequest.MaxBodySize, MAX_TEAM_HOST_BODY_SIZE),
    Effect.timeoutOption(TEAM_HOST_BODY_READ_DEADLINE),
    Effect.map(Option.isSome),
  );

type TeamHostAdminError =
  | TeamHostAccess.TeamHostAuthorityRequiredError
  | TeamHostAccess.TeamHostPolicyError
  | TeamHostAccess.TeamHostChallengeError
  | TeamHostAccess.TeamHostEnrollmentConflictError
  | TeamHostAccess.TeamHostStorageError;

const finish = <A, R>(effect: Effect.Effect<A, TeamHostAdminError, R>) =>
  effect.pipe(
    Effect.catchTags({
      TeamHostAuthorityRequiredError: (error) => failEnvironmentScopeRequired(error.scope),
      TeamHostPolicyError: (error) => new EnvironmentHttpForbiddenError({ message: error.message }),
      TeamHostChallengeError: () => failEnvironmentAuthInvalid("invalid_credential"),
      TeamHostEnrollmentConflictError: (error) =>
        new EnvironmentHttpConflictError({ message: error.message }),
      TeamHostStorageError: (error) => failEnvironmentInternal("internal_error", error),
    }),
  );

export const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

const appendDpopChallengeOnUnauthorized = Effect.fnUntraced(function* (
  error: EnvironmentAuthInvalidError,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (/^DPoP /i.test(request.headers.authorization ?? "")) {
    yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", "DPoP")),
    );
  }
  return yield* error;
});

export const layerAdminAuth = Layer.effect(
  EnvironmentTeamHostAdminAuth,
  Effect.gen(function* () {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return (httpEffect, { endpoint, group }) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const startTime = yield* Clock.currentTimeNanos;
        const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
            failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("internal_error", error),
          ),
        );
        const endTime = yield* Clock.currentTimeNanos;
        if (session.teamHost !== undefined) {
          yield* appendCredentialResponseHeaders;
          return yield* failEnvironmentOperationForbidden("team_host_route_not_allowed");
        }
        const scopes = new Set(session.scopes);
        const required =
          group.identifier === "personalHost" && endpoint.identifier === "enroll"
            ? PERSONAL_HOST_ENROLL_SCOPES
            : endpoint.identifier === "confirm"
              ? [AuthAccessWriteScope, AuthRelayWriteScope, ...AuthTeamHostClientScopes]
              : PROFILE_ENDPOINTS.has(endpoint.identifier)
                ? [AuthAccessWriteScope, AuthRelayWriteScope, AuthOrchestrationReadScope]
                : [AuthAccessWriteScope, AuthRelayWriteScope];
        const missing = required.find((scope) => !scopes.has(scope));
        if (missing !== undefined) {
          return yield* failEnvironmentScopeRequired(missing);
        }
        if (Number(request.headers["content-length"]) > MAX_TEAM_HOST_BODY_BYTES) {
          return HttpServerResponse.empty({ status: 413 });
        }
        if (request.method === "POST" && !(yield* bodyArrivesWithinDeadline(request))) {
          return HttpServerResponse.empty({ status: 408 });
        }
        const handler = httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            ...session,
            scopes,
          }),
          Effect.provideService(HttpServerRequest.MaxBodySize, MAX_TEAM_HOST_BODY_SIZE),
        );
        return yield* session.subject === EnvironmentAuth.CLOUD_CONNECT_SUBJECT
          ? traceAuthenticatedRelayRequest(handler, { startTime, endTime })
          : handler;
      }).pipe(Effect.catchTags({ EnvironmentAuthInvalidError: appendDpopChallengeOnUnauthorized }));
  }),
);

const group = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "teamHost",
  Effect.fnUntraced(function* (handlers) {
    const teamHost = yield* TeamHostAccess.TeamHostAccess;
    return handlers
      .handle("state", () =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(teamHost.state(scopes));
        }),
      )
      .handle("enroll", ({ payload }) =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(teamHost.enroll(payload, scopes));
        }),
      )
      .handle("confirm", ({ payload }) =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(teamHost.confirm(payload, scopes));
        }),
      )
      .handle("unenroll", ({ payload }) =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(teamHost.unenroll(payload.enrollmentId, scopes));
        }),
      )
      .handle("approveLink", ({ payload }) =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(teamHost.approveLink(payload, scopes));
        }),
      )
      .handle("detachLink", ({ payload }) =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(teamHost.detachLink(payload, scopes));
        }),
      );
  }),
);

export const layer = group.pipe(Layer.provide(layerAdminAuth));
