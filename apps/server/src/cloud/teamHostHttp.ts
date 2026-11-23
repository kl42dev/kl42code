import {
  AuthAccessWriteScope,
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
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentOperationForbidden,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as TeamHostAccess from "./TeamHostAccess.ts";
import { traceAuthenticatedRelayRequest } from "./traceRelayRequest.ts";

const MAX_TEAM_HOST_BODY_BYTES = 64 * 1024;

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

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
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

const layerAdminAuth = Layer.effect(
  EnvironmentTeamHostAdminAuth,
  Effect.gen(function* () {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return (httpEffect) =>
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
          return yield* failEnvironmentOperationForbidden("team_host_route_not_allowed");
        }
        const scopes = new Set(session.scopes);
        const missing = [AuthAccessWriteScope, AuthRelayWriteScope].find(
          (scope) => !scopes.has(scope),
        );
        if (missing !== undefined) {
          return yield* failEnvironmentScopeRequired(missing);
        }
        if (Number(request.headers["content-length"]) > MAX_TEAM_HOST_BODY_BYTES) {
          return HttpServerResponse.empty({ status: 413 });
        }
        const handler = httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            ...session,
            scopes,
          }),
          Effect.provideService(
            HttpServerRequest.MaxBodySize,
            ByteSize.bytes(MAX_TEAM_HOST_BODY_BYTES),
          ),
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
