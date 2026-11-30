import {
  ConnectRegistryPackageParams,
  ConnectRegistryPageQuery,
  ConnectRegistryRevisionParams,
  type ConnectRegistryLimitExceededError,
  type ConnectRegistryNotFoundError,
  type ConnectRegistrySpaceForbiddenError,
  WS_CONNECT_CLOSED_LIBRARY_PATHS,
  type WsConnectClosedLibraryConfirmRequest,
  WsConnectClosedLibraryListQuery,
  type WsConnectClosedLibraryError,
} from "@t3tools/contracts/connectRegistry";
import { WsConnectTeamId, WsConnectUserId } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as RelayDb from "../db.ts";
import { LocalAuthSystemError } from "../selfHosted/AuthErrors.ts";
import { mapAuthErrors, readBearer } from "../selfHosted/httpAuth.ts";
import * as LocalAuth from "../selfHosted/LocalAuth.ts";
import * as ClosedLibraries from "./ClosedLibraries.ts";
import * as ConnectRegistry from "./ConnectRegistry.ts";

const ownerFields = { userId: WsConnectUserId };
const invalidInput = () => new LocalAuth.LocalAuthError({ code: "invalid_input" });
const owner = HttpRouter.schemaPathParams(Schema.Struct(ownerFields)).pipe(
  Effect.mapError(invalidInput),
);
const target = HttpRouter.schemaPathParams(
  Schema.Struct({ ...ownerFields, teamId: WsConnectTeamId }),
).pipe(Effect.mapError(invalidInput));
const page = HttpRouter.schemaParams(
  Schema.Struct({ ...ownerFields, ...ConnectRegistryPageQuery.fields }),
).pipe(Effect.mapError(invalidInput));
const revisionPage = HttpRouter.schemaParams(
  Schema.Struct({
    ...ownerFields,
    ...ConnectRegistryPackageParams.fields,
    ...ConnectRegistryPageQuery.fields,
  }),
).pipe(Effect.mapError(invalidInput));
const revision = HttpRouter.schemaPathParams(
  Schema.Struct({ ...ownerFields, ...ConnectRegistryRevisionParams.fields }),
).pipe(Effect.mapError(invalidInput));

const statuses: Record<WsConnectClosedLibraryError["code"], number> = {
  closed_libraries_unavailable: 404,
  closed_library_not_found: 404,
  closed_library_disposed: 409,
  closed_library_preview_stale: 409,
  closed_library_project_collision: 409,
  closed_library_revision_collision: 409,
  closed_library_unpublished_selection: 409,
};

const jsonRoute = <A, R>(
  operation: Effect.Effect<
    A,
    | LocalAuth.Failure
    | WsConnectClosedLibraryError
    | ConnectRegistry.ConnectRegistryPersistenceError
    | ConnectRegistryLimitExceededError
    | ConnectRegistryNotFoundError
    | ConnectRegistrySpaceForbiddenError,
    R
  >,
) =>
  operation.pipe(
    Effect.map((result) => HttpServerResponse.jsonUnsafe(result)),
    Effect.catchTags({
      WsConnectClosedLibraryError: ({ code }) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ code }, { status: statuses[code] })),
      ConnectRegistryNotFoundError: ({ code, resource }) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ code, resource }, { status: 404 })),
      ConnectRegistrySpaceForbiddenError: ({ code }) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ code }, { status: 403 })),
      ConnectRegistryLimitExceededError: ({ code, limit, max }) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ code, limit, max }, { status: 413 })),
      ConnectRegistryPersistenceError: (cause) =>
        Effect.fail(new LocalAuthSystemError({ operation: cause.operation, cause })),
    }),
    mapAuthErrors,
  );

export const layer = (
  authenticatedAdmin: Effect.Effect<
    Redacted.Redacted<string>,
    LocalAuth.Failure,
    HttpServerRequest.HttpServerRequest | LocalAuth.LocalAuth
  >,
  confirmationBody: Effect.Effect<
    typeof WsConnectClosedLibraryConfirmRequest.Type,
    LocalAuth.Failure,
    HttpServerRequest.HttpServerRequest
  >,
) =>
  HttpRouter.use(
    Effect.fnUntraced(function* (router) {
      const custody = yield* ClosedLibraries.ClosedLibraries;
      const registry = yield* ConnectRegistry.ConnectRegistry;
      const paths = WS_CONNECT_CLOSED_LIBRARY_PATHS;

      yield* router.add(
        "GET",
        paths.libraries,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* readBearer;
            const query = yield* HttpRouter.schemaParams(WsConnectClosedLibraryListQuery).pipe(
              Effect.mapError(invalidInput),
            );
            return yield* custody.list(token, query);
          }),
        ),
      );
      yield* router.add(
        "GET",
        paths.library,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* readBearer;
            return { library: yield* custody.getLibrary(token, yield* owner) };
          }),
        ),
      );
      yield* router.add(
        "GET",
        paths.packages,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* readBearer;
            const { userId, ...query } = yield* page;
            return yield* custody.readLibrary(
              token,
              userId,
              { collection: "packages" },
              (namespace) => registry.listBasePackages({ ...query, userId: namespace }),
            );
          }),
        ),
      );
      yield* router.add(
        "GET",
        paths.revisions,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* readBearer;
            const { userId, ...query } = yield* revisionPage;
            return yield* custody.readLibrary(
              token,
              userId,
              { collection: "revisions", packageId: query.packageId },
              (namespace) => registry.listBaseRevisions({ ...query, userId: namespace }),
            );
          }),
        ),
      );
      yield* router.add(
        "GET",
        paths.revision,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* readBearer;
            const { userId, ...params } = yield* revision;
            return yield* custody.readLibrary(token, userId, params, (namespace) =>
              registry.pull({ ...params, userId: namespace }),
            );
          }),
        ),
      );
      yield* router.add(
        "GET",
        paths.projects,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* readBearer;
            const { userId, ...query } = yield* page;
            return yield* custody.readLibrary(
              token,
              userId,
              { collection: "projects" },
              (namespace) => registry.listProjects({ ...query, userId: namespace }),
            );
          }),
        ),
      );
      yield* router.add(
        "GET",
        paths.transferPreview,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* readBearer;
            return yield* custody.previewTransfer(token, yield* target);
          }),
        ),
      );
      yield* router.add(
        "POST",
        paths.transfer,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* authenticatedAdmin;
            const params = yield* target;
            yield* custody.authorizeDisposition(token, params);
            const input = yield* confirmationBody;
            return { library: yield* custody.confirmTransfer(token, { ...params, ...input }) };
          }),
        ),
      );
      yield* router.add(
        "GET",
        paths.deletePreview,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* readBearer;
            return yield* custody.previewDelete(token, yield* owner);
          }),
        ),
      );
      yield* router.add(
        "DELETE",
        paths.library,
        jsonRoute(
          Effect.gen(function* () {
            const token = yield* authenticatedAdmin;
            const params = yield* owner;
            yield* custody.authorizeDisposition(token, params);
            const input = yield* confirmationBody;
            return { library: yield* custody.confirmDelete(token, { ...params, ...input }) };
          }),
        ),
      );
    }),
  ).pipe(
    Layer.provide(ClosedLibraries.layer),
    Layer.provide(ConnectRegistry.layer),
    Layer.provide(RelayDb.RelayTransactions.layer),
  );
