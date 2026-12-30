import {
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";

import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as PersonalHostAccess from "./PersonalHostAccess.ts";
import { layerAdminAuth, noStore } from "./teamHostHttp.ts";

type PersonalHostAdminError =
  | PersonalHostAccess.PersonalHostAuthorityRequiredError
  | PersonalHostAccess.PersonalHostPolicyError
  | PersonalHostAccess.PersonalHostChallengeError
  | PersonalHostAccess.PersonalHostEnrollmentConflictError
  | PersonalHostAccess.PersonalHostStorageError;

const finish = <A, R>(effect: Effect.Effect<A, PersonalHostAdminError, R>) =>
  effect.pipe(
    Effect.catchTags({
      PersonalHostAuthorityRequiredError: (error) => failEnvironmentScopeRequired(error.scope),
      PersonalHostPolicyError: (error) =>
        new EnvironmentHttpForbiddenError({ message: error.message }),
      PersonalHostChallengeError: () => failEnvironmentAuthInvalid("invalid_credential"),
      PersonalHostEnrollmentConflictError: (error) =>
        new EnvironmentHttpConflictError({ message: error.message }),
      PersonalHostStorageError: (error) => failEnvironmentInternal("internal_error", error),
    }),
  );

const group = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "personalHost",
  Effect.fnUntraced(function* (handlers) {
    const personalHost = yield* PersonalHostAccess.PersonalHostAccess;
    return handlers
      .handle("state", () =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(personalHost.state(scopes));
        }),
      )
      .handle("enroll", ({ payload }) =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(personalHost.enroll(payload, scopes));
        }),
      )
      .handle("unenroll", ({ payload }) =>
        Effect.gen(function* () {
          const { scopes } = yield* EnvironmentAuthenticatedPrincipal;
          yield* noStore;
          return yield* finish(personalHost.unenroll(payload.enrollmentId, scopes));
        }),
      );
  }),
);

export const layer = group.pipe(Layer.provide(layerAdminAuth));
