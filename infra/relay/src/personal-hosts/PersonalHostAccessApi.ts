import {
  PersonalHostCompleteEnrollmentRequest,
  PersonalHostDisableEnrollmentRequest,
  PersonalHostIssueAssertionRequest,
  PersonalHostRelayApi,
  type PersonalHostRelayErrorCode,
  PersonalHostStartEnrollmentRequest,
} from "@t3tools/contracts/personalHostRelay";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Schema from "effect/Schema";

import { body, jsonDecoder, SHORT_BODY_DEADLINE } from "../selfHosted/httpBody.ts";
import * as PersonalHostAccess from "./PersonalHostAccess.ts";

const statuses: Record<PersonalHostRelayErrorCode, number> = {
  personal_host_enrollment_proof_invalid: 400,
  personal_host_auth_invalid: 401,
  personal_host_proof_invalid: 401,
  personal_host_not_found: 404,
  personal_host_conflict: 409,
  personal_host_owned_by_another_account: 409,
  personal_host_internal: 500,
};

const errorResponse = (code: PersonalHostRelayErrorCode) =>
  HttpServerResponse.jsonUnsafe(
    { code },
    {
      status: statuses[code],
      headers: code === "personal_host_auth_invalid" ? { "www-authenticate": "Bearer" } : {},
    },
  );

type Access = PersonalHostAccess.PersonalHostAccess["Service"];
type Failure = Effect.Error<ReturnType<Access["listHosts"]>>;

const mapErrors = <A, R>(operation: Effect.Effect<A, Failure, R>) =>
  operation.pipe(
    Effect.catchTags({
      PersonalHostDecisionError: (error) => Effect.succeed(errorResponse(error.code)),
      PersonalHostSystemError: ({ operation }) =>
        Effect.logError("WS Connect personal host request failed", { operation }).pipe(
          Effect.as(errorResponse("personal_host_internal")),
        ),
    }),
  );

const bearer = (authorization: string | undefined) =>
  Redacted.make(/^Bearer +([A-Za-z0-9_-]{43})$/iu.exec(authorization ?? "")?.[1] ?? "");

const startBody = jsonDecoder(PersonalHostStartEnrollmentRequest);
const completeBody = jsonDecoder(PersonalHostCompleteEnrollmentRequest);
const disableBody = jsonDecoder(PersonalHostDisableEnrollmentRequest);
const assertionBody = jsonDecoder(PersonalHostIssueAssertionRequest);
const COMPLETE_BODY_LIMIT = 64 * 1024;

const withBody = Effect.fn("wsConnect.personalHosts.authorizedBody")(function* <Payload, A>(
  authorize: Effect.Effect<void, Failure>,
  decode: (text: string) => Effect.Effect<Payload, Schema.SchemaError>,
  execute: (payload: Payload) => Effect.Effect<A, Failure>,
  limit?: number,
) {
  const rejection = yield* mapErrors(authorize);
  if (rejection) return rejection;
  const parsed = yield* body(decode, SHORT_BODY_DEADLINE, { limit }).pipe(Effect.result);
  if (parsed._tag === "Failure") {
    return HttpServerResponse.empty({
      status: parsed.failure.code === "request_too_large" ? 413 : 400,
    });
  }
  return yield* mapErrors(execute(parsed.success));
});

const handlers = HttpApiBuilder.group(PersonalHostRelayApi, "personalHosts", (routes) =>
  Effect.gen(function* () {
    const access = yield* PersonalHostAccess.PersonalHostAccess;
    return routes
      .handle("listHosts", ({ headers }) =>
        mapErrors(access.listHosts(bearer(headers.authorization))),
      )
      .handle("listEnrollments", ({ headers }) =>
        mapErrors(access.listEnrollments(bearer(headers.authorization))),
      )
      .handleRaw("startEnrollment", ({ headers }) => {
        const token = bearer(headers.authorization);
        return withBody(access.authorizeBody(token), startBody, (payload) =>
          access.startEnrollment(token, payload),
        );
      })
      .handleRaw("completeEnrollment", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(
          access.authorizeBody(token),
          completeBody,
          (payload) => access.completeEnrollment(token, params.enrollmentId, payload),
          COMPLETE_BODY_LIMIT,
        );
      })
      .handleRaw("disableEnrollment", ({ headers, params }) => {
        const token = bearer(headers.authorization);
        return withBody(access.authorizeBody(token), disableBody, (payload) =>
          access.disableEnrollment(token, params.enrollmentId, payload.expectedRevision),
        );
      })
      .handleRaw("issueAssertion", ({ headers, params, request }) => {
        const token = bearer(headers.authorization);
        return withBody(access.authorizeBody(token), assertionBody, (payload) =>
          access.issueAssertion(token, {
            ...params,
            ...payload,
            proof: headers.dpop,
            requestPath: request.url.split("?", 1)[0] ?? "",
          }),
        );
      });
  }),
);

/** Needs the account, transaction, replay and signing services the team host routes also use. */
export const layer = HttpApiBuilder.layer(PersonalHostRelayApi).pipe(
  Layer.provide(handlers),
  Layer.provide(PersonalHostAccess.layer),
);
