import {
  EnvironmentHttpApi,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as TeamHostAccess from "./TeamHostAccess.ts";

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

export const layer = HttpApiBuilder.group(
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
      );
  }),
);
