import { PERSONAL_HOST_RELAY_PATH } from "@t3tools/contracts/personalHostRelay";
import {
  TEAM_HOST_ADMIN_PATH,
  TEAM_HOST_RELAY_PATH,
  TeamHostAdminListQuery,
  TeamHostCompleteEnrollmentRequest,
  TeamHostCompleteLinkRequest,
  TeamHostDisableEnrollmentRequest,
  TeamHostIssueAssertionRequest,
  TeamHostPutGrantRequest,
  TeamHostPutScopedGrantRequest,
  TeamHostRelayApi,
  type TeamHostRelayErrorCode,
  TeamHostScopedRelayApi,
  TeamHostStartEnrollmentRequest,
  TeamHostStartLinkRequest,
} from "@t3tools/contracts/teamHostRelay";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import type * as Schema from "effect/Schema";

import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayDb from "../db.ts";
import * as PersonalHostAccessApi from "../personal-hosts/PersonalHostAccessApi.ts";
import { body, jsonDecoder, SHORT_BODY_DEADLINE } from "../selfHosted/httpBody.ts";
import * as TeamHostAccess from "./TeamHostAccess.ts";
import * as TeamHostAccounts from "./TeamHostAccounts.ts";
import * as TeamHostSigning from "./TeamHostSigning.ts";

const statuses: Record<TeamHostRelayErrorCode, number> = {
  team_host_enrollment_proof_invalid: 400,
  team_host_link_proof_invalid: 400,
  team_host_query_invalid: 400,
  team_host_auth_invalid: 401,
  team_host_proof_invalid: 401,
  team_host_admin_required: 403,
  team_host_grant_required: 403,
  team_host_profile_forbidden: 403,
  team_host_not_found: 404,
  team_host_conflict: 409,
  team_host_internal: 500,
};

const errorResponse = (code: TeamHostRelayErrorCode) =>
  HttpServerResponse.jsonUnsafe(
    { code },
    {
      status: statuses[code],
      headers: code === "team_host_auth_invalid" ? { "www-authenticate": "Bearer" } : {},
    },
  );

type Failure = Effect.Error<ReturnType<TeamHostAccess.TeamHostAccess["Service"]["listHosts"]>>;

const mapErrors = <A, R>(operation: Effect.Effect<A, Failure, R>) =>
  operation.pipe(
    Effect.catchTags({
      TeamHostDecisionError: (error) => Effect.succeed(errorResponse(error.code)),
      TeamHostSystemError: ({ operation }) =>
        Effect.logError("WS Connect team host request failed", { operation }).pipe(
          Effect.as(errorResponse("team_host_internal")),
        ),
    }),
  );

const bearer = (authorization: string | undefined) =>
  Redacted.make(/^Bearer +([A-Za-z0-9_-]{43})$/iu.exec(authorization ?? "")?.[1] ?? "");

const requestPath = (url: string) => url.split("?", 1)[0] ?? "";
const anchorBodyLimit = 64 * 1024;
const scopedHostPath = /^\/v1\/ws-connect\/teams\/[^/]+\/hosts(?:\/|$)/u;

const policy = HttpRouter.middleware(
  Effect.fnUntraced(function* <E, R>(
    handle: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const path = requestPath(request.url);
    if (
      path === TEAM_HOST_RELAY_PATH ||
      path.startsWith(`${TEAM_HOST_RELAY_PATH}/`) ||
      path === PERSONAL_HOST_RELAY_PATH ||
      path.startsWith(`${PERSONAL_HOST_RELAY_PATH}/`) ||
      path === TEAM_HOST_ADMIN_PATH ||
      path.startsWith(`${TEAM_HOST_ADMIN_PATH}/`) ||
      scopedHostPath.test(path)
    ) {
      yield* HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(
          HttpServerResponse.setHeader(response, "cache-control", "private, no-store"),
        ),
      );
    }
    return yield* handle;
  }),
  { global: true },
);

const startEnrollmentBody = jsonDecoder(TeamHostStartEnrollmentRequest);
const completeEnrollmentBody = jsonDecoder(TeamHostCompleteEnrollmentRequest);
const disableEnrollmentBody = jsonDecoder(TeamHostDisableEnrollmentRequest);
const putGrantBody = jsonDecoder(TeamHostPutGrantRequest);
const issueAssertionBody = jsonDecoder(TeamHostIssueAssertionRequest);
const startLinkBody = jsonDecoder(TeamHostStartLinkRequest);
const completeLinkBody = jsonDecoder(TeamHostCompleteLinkRequest);
const putScopedGrantBody = jsonDecoder(TeamHostPutScopedGrantRequest);
const adminHostListQuery = HttpServerRequest.schemaSearchParams(TeamHostAdminListQuery, {
  onExcessProperty: "error",
});

const withBody = Effect.fn("wsConnect.teamHosts.authorizedBody")(function* <Payload, A>(
  authorize: Effect.Effect<void, Failure>,
  decode: (text: string) => Effect.Effect<Payload, Schema.SchemaError>,
  execute: (payload: Payload) => Effect.Effect<A, Failure>,
  options?: { readonly legacy?: boolean; readonly limit?: number },
) {
  const rejection = yield* mapErrors(authorize);
  if (rejection) return rejection;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const legacy = options?.legacy ?? false;
  const limit = legacy ? anchorBodyLimit : options?.limit;
  const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (legacy && contentType !== undefined && contentType !== "application/json") {
    return HttpServerResponse.empty({ status: 415 });
  }
  const parsed = yield* body(decode, SHORT_BODY_DEADLINE, {
    limit,
    allowMissingContentType: legacy,
  }).pipe(Effect.result);
  if (parsed._tag === "Failure") {
    return HttpServerResponse.empty({
      status: parsed.failure.code === "request_too_large" ? 413 : 400,
    });
  }
  return yield* mapErrors(execute(parsed.success));
});

const legacyBody = { legacy: true };

const legacyHandlers = HttpApiBuilder.group(TeamHostRelayApi, "teamHosts", (routes) =>
  Effect.gen(function* () {
    const access = yield* TeamHostAccess.TeamHostAccess;
    return routes
      .handle("listHosts", ({ headers }) =>
        mapErrors(access.listHosts(bearer(headers.authorization))),
      )
      .handleRaw("issueAssertion", ({ headers, params, request }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeBody(token),
          issueAssertionBody,
          (payload) =>
            access.issueAssertion(token, {
              ...params,
              ...payload,
              proof: headers.dpop,
              requestPath: requestPath(request.url),
            }),
          legacyBody,
        );
      })
      .handle("listEnrollments", ({ headers }) =>
        mapErrors(access.listEnrollments(bearer(headers.authorization))),
      )
      .handleRaw("startEnrollment", ({ headers }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeBody(token, "installation"),
          startEnrollmentBody,
          (payload) => access.startEnrollment(token, payload),
          legacyBody,
        );
      })
      .handleRaw("completeEnrollment", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeBody(token, "installation"),
          completeEnrollmentBody,
          (payload) => access.completeEnrollment(token, params.enrollmentId, payload),
          legacyBody,
        );
      })
      .handleRaw("disableEnrollment", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeBody(token, "installation"),
          disableEnrollmentBody,
          (payload) =>
            access.disableEnrollment(token, params.enrollmentId, payload.expectedRevision),
          legacyBody,
        );
      })
      .handle("listGrants", ({ headers, params }) =>
        mapErrors(access.listGrants(bearer(headers.authorization), params.enrollmentId)),
      )
      .handleRaw("putGrant", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeBody(token, "team"),
          putGrantBody,
          (payload) => access.putGrant(token, params.enrollmentId, params.accountId, payload),
          legacyBody,
        );
      });
  }),
);

const scopedHandlers = HttpApiBuilder.group(TeamHostScopedRelayApi, "scopedTeamHosts", (routes) =>
  Effect.gen(function* () {
    const access = yield* TeamHostAccess.TeamHostAccess;
    return routes
      .handle("listHosts", ({ headers, params }) =>
        mapErrors(access.listScopedHosts(bearer(headers.authorization), params)),
      )
      .handle("listEnrollments", ({ headers, params }) =>
        mapErrors(access.listEnrollments(bearer(headers.authorization), params.teamId)),
      )
      .handleRaw("startEnrollment", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeScopedBody(token, { operation: "startEnrollment", ...params }),
          startEnrollmentBody,
          (payload) => access.startEnrollment(token, payload, params.teamId),
        );
      })
      .handleRaw("completeEnrollment", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeScopedBody(token, { operation: "completeEnrollment", ...params }),
          completeEnrollmentBody,
          (payload) =>
            access.completeEnrollment(token, params.enrollmentId, payload, params.teamId),
          { limit: anchorBodyLimit },
        );
      })
      .handleRaw("startLink", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeScopedBody(token, { operation: "startLink", ...params }),
          startLinkBody,
          (payload) => access.startLink(token, params, payload.profile),
        );
      })
      .handleRaw("completeLink", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeScopedBody(token, { operation: "completeLink", ...params }),
          completeLinkBody,
          (payload) => access.completeLink(token, params, payload.proof),
          { limit: anchorBodyLimit },
        );
      })
      .handle("detachLink", ({ headers, params }) =>
        mapErrors(access.detachLink(bearer(headers.authorization), params)),
      )
      .handle("listGrants", ({ headers, params }) =>
        mapErrors(access.listScopedGrants(bearer(headers.authorization), params)),
      )
      .handleRaw("putGrant", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeScopedBody(token, { operation: "putGrant", ...params }),
          putScopedGrantBody,
          (payload) => access.putScopedGrant(token, params, payload),
        );
      })
      .handleRaw("issueAssertion", ({ headers, params, request }) => {
        const token = bearer(headers.authorization);
        const proofRequest = {
          ...params,
          proof: headers.dpop,
          requestPath: requestPath(request.url),
        };
        return withBody(
          access.authorizeScopedBody(token, { operation: "issueAssertion", ...proofRequest }),
          issueAssertionBody,
          (payload) =>
            access.issueScopedAssertion(token, {
              ...proofRequest,
              ...payload,
            }),
        );
      })
      .handleRaw("listInstallationHosts", ({ headers }) =>
        mapErrors(access.listInstallationHosts(bearer(headers.authorization), adminHostListQuery)),
      )
      .handleRaw("disableEnrollment", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeScopedBody(token, { operation: "disableEnrollment" }),
          disableEnrollmentBody,
          (payload) =>
            access.disableInstallationEnrollment(
              token,
              params.enrollmentId,
              payload.expectedRevision,
            ),
        );
      });
  }),
);

const layerRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(TeamHostRelayApi).pipe(Layer.provide(legacyHandlers)),
  HttpApiBuilder.layer(TeamHostScopedRelayApi).pipe(Layer.provide(scopedHandlers)),
  PersonalHostAccessApi.layer,
).pipe(
  Layer.provide(TeamHostAccess.layer),
  Layer.provide(TeamHostAccounts.layer),
  Layer.provide(RelayDb.RelayTransactions.layer),
  Layer.provide(policy),
);

const layerReplayCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const proofs = yield* DpopProofs.DpopProofReplay;
    yield* proofs.pruneExpired.pipe(
      Effect.catch(() => Effect.logError("WS Connect DPoP replay cleanup failed")),
      Effect.repeat(Schedule.spaced("1 hour")),
      Effect.forkScoped,
    );
  }),
);

export const layer = layerRoutes.pipe(Layer.provide(DpopProofs.layer));

export const layerConfigured = (options: Parameters<typeof TeamHostSigning.layer>[0]) =>
  Layer.merge(layerRoutes, layerReplayCleanup).pipe(
    Layer.provide(DpopProofs.layer),
    Layer.provide(TeamHostSigning.layer(options)),
  );
