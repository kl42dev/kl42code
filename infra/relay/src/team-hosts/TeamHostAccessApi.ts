import {
  TEAM_HOST_RELAY_PATH,
  TeamHostRelayApi,
  type TeamHostRelayErrorCode,
} from "@t3tools/contracts/teamHostRelay";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";

import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayDb from "../db.ts";
import * as TeamHostAccess from "./TeamHostAccess.ts";
import * as TeamHostAccounts from "./TeamHostAccounts.ts";
import * as TeamHostSigning from "./TeamHostSigning.ts";

const statuses: Record<TeamHostRelayErrorCode, number> = {
  team_host_enrollment_proof_invalid: 400,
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
const bodyLimit = 64 * 1024;

const policy = HttpRouter.middleware(
  Effect.fnUntraced(function* <E, R>(
    handle: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const path = requestPath(request.url);
    if (path !== TEAM_HOST_RELAY_PATH && !path.startsWith(`${TEAM_HOST_RELAY_PATH}/`)) {
      return yield* handle;
    }
    yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "private, no-store")),
    );
    if (Number(request.headers["content-length"]) > bodyLimit) {
      return HttpServerResponse.empty({ status: 413 });
    }
    return yield* handle.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(bodyLimit)),
    );
  }),
  { global: true },
);

class TeamHostBodyAccess extends HttpApiMiddleware.Service<TeamHostBodyAccess>()(
  "t3code-relay/team-hosts/TeamHostBodyAccess",
) {}

const layerBodyAccess = Layer.effect(
  TeamHostBodyAccess,
  Effect.gen(function* () {
    const access = yield* TeamHostAccess.TeamHostAccess;
    return Effect.fn("wsConnect.teamHosts.authorizeBodyRequest")(function* (handle, { endpoint }) {
      if (endpoint.payload.size === 0) return yield* handle;
      const admin =
        endpoint.identifier === "issueAssertion"
          ? undefined
          : endpoint.identifier === "putGrant"
            ? "team"
            : "installation";
      const { headers } = yield* HttpServerRequest.HttpServerRequest;
      const rejection = yield* mapErrors(
        access.authorizeBody(bearer(headers.authorization), admin),
      );
      if (rejection) return rejection;
      return yield* handle;
    });
  }),
);

const teamHostServerApi = TeamHostRelayApi.middleware(TeamHostBodyAccess);

const handlers = HttpApiBuilder.group(teamHostServerApi, "teamHosts", (routes) =>
  Effect.gen(function* () {
    const access = yield* TeamHostAccess.TeamHostAccess;
    return routes
      .handle("listHosts", ({ headers }) =>
        mapErrors(access.listHosts(bearer(headers.authorization))),
      )
      .handle("issueAssertion", ({ headers, params, payload, request }) =>
        mapErrors(
          access.issueAssertion(bearer(headers.authorization), {
            ...params,
            ...payload,
            proof: headers.dpop,
            requestPath: requestPath(request.url),
          }),
        ),
      )
      .handle("listEnrollments", ({ headers }) =>
        mapErrors(access.listEnrollments(bearer(headers.authorization))),
      )
      .handle("startEnrollment", ({ headers, payload }) =>
        mapErrors(access.startEnrollment(bearer(headers.authorization), payload)),
      )
      .handle("completeEnrollment", ({ headers, params, payload }) =>
        mapErrors(
          access.completeEnrollment(bearer(headers.authorization), params.enrollmentId, payload),
        ),
      )
      .handle("disableEnrollment", ({ headers, params, payload }) =>
        mapErrors(
          access.disableEnrollment(
            bearer(headers.authorization),
            params.enrollmentId,
            payload.expectedRevision,
          ),
        ),
      )
      .handle("listGrants", ({ headers, params }) =>
        mapErrors(access.listGrants(bearer(headers.authorization), params.enrollmentId)),
      )
      .handle("putGrant", ({ headers, params, payload }) =>
        mapErrors(
          access.putGrant(
            bearer(headers.authorization),
            params.enrollmentId,
            params.accountId,
            payload,
          ),
        ),
      );
  }),
);

const layerRoutes = HttpApiBuilder.layer(teamHostServerApi).pipe(
  Layer.provide(handlers),
  Layer.provide(layerBodyAccess),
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

export const layerFromConfig = Layer.unwrap(
  TeamHostSigning.config.pipe(
    Effect.map((options) =>
      options === undefined
        ? Layer.empty
        : Layer.merge(layerRoutes, layerReplayCleanup).pipe(
            Layer.provide(DpopProofs.layer),
            Layer.provide(TeamHostSigning.layer(options)),
          ),
    ),
  ),
);
