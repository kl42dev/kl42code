import {
  RelayAuthInvalidError,
  RelayClientAuth,
  RelayClientPrincipal,
  RelayInternalError,
} from "@t3tools/contracts/relay";
import type { WsConnectError } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as RegistryApi from "../registry/RegistryApi.ts";
import * as LocalAuth from "./LocalAuth.ts";

const statuses: Record<WsConnectError["code"], number> = {
  invalid_input: 400,
  request_too_large: 413,
  invalid_credentials: 401,
  invalid_session: 401,
  invalid_invitation: 401,
  invalid_activation_ticket: 401,
  invitation_not_applicable: 409,
  invitation_required: 409,
  admin_required: 403,
  user_not_found: 404,
  username_taken: 409,
  admin_account_required: 409,
  user_disabled: 409,
  team_not_found: 404,
  team_admin_required: 403,
  last_installation_admin: 409,
  last_team_admin: 409,
  rate_limited: 429,
  internal_error: 500,
};

export const authErrorResponse = (code: WsConnectError["code"], retryAfterSeconds = 60) =>
  HttpServerResponse.jsonUnsafe({ code } satisfies WsConnectError, {
    status: statuses[code],
    headers: {
      "cache-control": "no-store",
      ...(statuses[code] === 401 ? { "www-authenticate": "Bearer" } : {}),
      ...(code === "rate_limited" ? { "retry-after": String(retryAfterSeconds) } : {}),
    },
  });

const internalError = Effect.logError("WS Connect identity operation failed").pipe(
  Effect.as(authErrorResponse("internal_error")),
);

const handleAuthError = (error: LocalAuth.Failure) =>
  error._tag === "LocalAuthSystemError" || error.code === "bootstrap_already_completed"
    ? internalError
    : Effect.succeed(authErrorResponse(error.code, error.retryAfterSeconds));

export const mapAuthErrors = <R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, LocalAuth.Failure, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      LocalAuthError: handleAuthError,
      LocalAuthSystemError: handleAuthError,
    }),
  );

export const readBearer = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = /^Bearer +([a-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "")?.[1];
  if (!token) return yield* new LocalAuth.LocalAuthError({ code: "invalid_session" });
  return Redacted.make(token);
}).pipe(Effect.withSpan("wsConnect.http.readBearer"));

export const withSelfHostedPrincipal = Effect.fn("wsConnect.http.principal")(function* <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) {
  const auth = yield* LocalAuth.LocalAuth;
  const verified = yield* readBearer.pipe(Effect.flatMap(auth.session), Effect.result);
  if (verified._tag === "Failure") return yield* handleAuthError(verified.failure);
  const { account } = verified.success;
  return yield* handler.pipe(
    Effect.provideService(LocalAuth.SelfHostedPrincipal, {
      userId: account.userId,
      role: account.role,
    }),
  );
});

const traceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

export const layerRegistryClientAuth = Layer.effect(
  RelayClientAuth,
  Effect.gen(function* () {
    const auth = yield* LocalAuth.LocalAuth;
    const authorizeBody = yield* RegistryApi.makeRegistryBodyAuthorization;
    return {
      clientBearer: Effect.fn("wsConnect.http.registryBearer")(function* (
        handler,
        { credential, endpoint },
      ) {
        const resolved = yield* Effect.result(auth.session(credential));
        if (resolved._tag === "Failure") {
          const error = resolved.failure;
          if (error._tag === "LocalAuthSystemError") {
            yield* Effect.logError("WS Connect registry authentication unavailable");
            return HttpServerResponse.jsonUnsafe(
              { code: "internal_error", reason: "database_unavailable", traceId: yield* traceId },
              { status: 500 },
            );
          }
          if (error.code === "rate_limited") return authErrorResponse(error.code);
          return yield* new RelayAuthInvalidError({
            code: "auth_invalid",
            reason: Redacted.value(credential) === "" ? "missing_bearer" : "invalid_bearer",
            traceId: yield* traceId,
          });
        }
        const { account } = resolved.success;
        if (endpoint.payload.size > 0) {
          const rejection = yield* authorizeBody(endpoint.identifier, account.userId);
          if (rejection) return rejection;
        }
        return yield* handler.pipe(
          Effect.provideService(RelayClientPrincipal, {
            userId: account.userId,
            token: Redacted.value(credential),
          }),
          Effect.provideService(RegistryApi.RegistryLocalPrincipal, {
            userId: account.userId,
            lockSession: auth.lockSessionAccount(credential, account.userId).pipe(
              Effect.catchTags({
                LocalAuthError: () =>
                  Effect.flatMap(traceId, (traceId) =>
                    Effect.fail(
                      new RelayAuthInvalidError({
                        code: "auth_invalid",
                        reason: "invalid_bearer",
                        traceId,
                      }),
                    ),
                  ),
                LocalAuthSystemError: () =>
                  Effect.flatMap(traceId, (traceId) =>
                    Effect.fail(
                      new RelayInternalError({
                        code: "internal_error",
                        reason: "database_unavailable",
                        traceId,
                      }),
                    ),
                  ),
              }),
            ),
          }),
        );
      }),
    };
  }),
);
