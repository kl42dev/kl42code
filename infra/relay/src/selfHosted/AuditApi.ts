import {
  WS_CONNECT_AUDIT_PATHS,
  WsConnectAuditAdminQuery,
  WsConnectAuditTeamQuery,
} from "@t3tools/contracts/wsConnectAudit";
import { WsConnectTeamId } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AuditReader from "./AuditReader.ts";
import { LocalAuthError } from "./AuthErrors.ts";
import { mapAuthErrors, readBearer } from "./httpAuth.ts";

const invalidInput = () => new LocalAuthError({ code: "invalid_input" });
const path = HttpRouter.schemaPathParams(Schema.Struct({ teamId: WsConnectTeamId })).pipe(
  Effect.mapError(invalidInput),
);
const teamQuery = HttpServerRequest.schemaSearchParams(WsConnectAuditTeamQuery, {
  onExcessProperty: "error",
}).pipe(Effect.mapError(invalidInput));
const adminQuery = HttpServerRequest.schemaSearchParams(WsConnectAuditAdminQuery, {
  onExcessProperty: "error",
}).pipe(Effect.mapError(invalidInput));

export const layer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const reader = yield* AuditReader.AuditReader;
    yield* router.add(
      "GET",
      WS_CONNECT_AUDIT_PATHS.installation,
      Effect.gen(function* () {
        const token = yield* readBearer;
        return HttpServerResponse.jsonUnsafe(
          yield* reader.list(token, undefined, yield* adminQuery),
        );
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "GET",
      WS_CONNECT_AUDIT_PATHS.team,
      Effect.gen(function* () {
        const token = yield* readBearer;
        const { teamId } = yield* path;
        return HttpServerResponse.jsonUnsafe(yield* reader.list(token, teamId, yield* teamQuery));
      }).pipe(mapAuthErrors),
    );
  }),
).pipe(Layer.provide(AuditReader.layer));
