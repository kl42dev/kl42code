import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { isSqlError } from "effect/sql/SqlError";
import {
  CONNECT_REGISTRY_LIMITS,
  CONNECT_REGISTRY_SCHEMA_VERSION,
  CONNECT_REGISTRY_SPACE_HEADER,
  type ConnectRegistryCapabilities,
  ConnectRegistryDisabledError,
  ConnectRegistryInvalidSpaceError,
  ConnectRegistrySpace,
  ConnectRegistrySpaceForbiddenError,
} from "@t3tools/contracts/connectRegistry";
import { LIBRARY_PORTABLE_SCHEMA_VERSION } from "@t3tools/contracts/libraryPortable";
import {
  RelayApi,
  RelayAuthInvalidError,
  RelayClientPrincipal,
  RelayInternalError,
} from "@t3tools/contracts/relay";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import { findActiveMembership } from "../selfHosted/LegacyTeam.ts";
import * as ConnectRegistry from "./ConnectRegistry.ts";

const REGISTRY_PATH = /^\/v1\/registry(?:\/|$|\?)/;

const isRegistryRequest = (url: string) => {
  try {
    return REGISTRY_PATH.test(new URL(url, "http://relay.invalid").pathname);
  } catch {
    return false;
  }
};

/** Caps body reads on registry routes before schema decoding buffers a huge publish. */
export const layerRegistryBodyLimit = HttpRouter.middleware(
  Effect.fnUntraced(function* <E, R>(
    httpEffect: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      E,
      HttpServerRequest.HttpServerRequest | R
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isRegistryRequest(request.url)) return yield* httpEffect;
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > CONNECT_REGISTRY_LIMITS.requestBodyBytes) {
      return HttpServerResponse.empty({ status: 413 });
    }
    return yield* httpEffect.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        ByteSize.bytes(BigInt(CONNECT_REGISTRY_LIMITS.requestBodyBytes)),
      ),
    );
  }),
  { global: true },
);

const currentTraceId = Effect.currentParentSpan.pipe(
  Effect.map((span) => span.traceId),
  Effect.orElseSucceed(() => "unavailable"),
);

const isPersistenceError = Schema.is(ConnectRegistry.ConnectRegistryPersistenceError);

const capabilities: ConnectRegistryCapabilities = {
  schemaVersion: CONNECT_REGISTRY_SCHEMA_VERSION,
  portableSchemaVersion: LIBRARY_PORTABLE_SCHEMA_VERSION,
  limits: CONNECT_REGISTRY_LIMITS,
};
const teamCapabilities = {
  ...capabilities,
  teamLibrary: true,
} satisfies ConnectRegistryCapabilities;

export const RegistryLocalPrincipal = Context.Reference<
  | {
      readonly userId: string;
      readonly lockSession: Effect.Effect<void, RelayAuthInvalidError | RelayInternalError>;
    }
  | undefined
>("t3code-relay/registry/RegistryLocalPrincipal", { defaultValue: () => undefined });

type RegistryAccess = "member" | "admin";

interface SelfHostedRegistryScope {
  readonly membership: (
    userId: string,
  ) => Effect.Effect<
    | { readonly teamId: string; readonly role: RegistryAccess; readonly username: string }
    | undefined,
    ConnectRegistry.ConnectRegistryPersistenceError
  >;
  readonly withTransaction: RelayDb.RelayTransactions["Service"]["withTransaction"];
}

const RegistryScopePolicy = Context.Reference<SelfHostedRegistryScope | undefined>(
  "t3code-relay/registry/RegistryScopePolicy",
  { defaultValue: () => undefined },
);

const scopePersistenceError = (cause: unknown) =>
  new ConnectRegistry.ConnectRegistryPersistenceError({ operation: "authorize-space", cause });

export const layerSelfHostedRegistryScope = Layer.effect(
  RegistryScopePolicy,
  Effect.gen(function* () {
    const db = yield* RelayDb.RelayDb;
    return {
      membership: Effect.fn("relay.registry.authorize_space")(
        (userId: string) => findActiveMembership(db, userId),
        Effect.mapError(scopePersistenceError),
      ),
      withTransaction: db.$client.withTransaction,
    };
  }),
);

const isRegistrySpace = Schema.is(ConnectRegistrySpace);
const forbiddenSpace = () =>
  new ConnectRegistrySpaceForbiddenError({ code: "registry_space_forbidden" });
const preventRegistryCaching = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

const requestedSpace = Effect.gen(function* () {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  const space = headers[CONNECT_REGISTRY_SPACE_HEADER] ?? "private";
  if (!isRegistrySpace(space)) {
    return yield* new ConnectRegistryInvalidSpaceError({ code: "registry_invalid_space" });
  }
  return space;
});

const requireTeamMembership = Effect.fn("relay.registry.requireTeamMembership")(function* (
  scopePolicy: SelfHostedRegistryScope,
  userId: string,
  access: RegistryAccess,
) {
  const membership = yield* scopePolicy.membership(userId);
  if (!membership || (access === "admin" && membership.role !== "admin")) {
    return yield* forbiddenSpace();
  }
  return membership;
});

const bodyAccess = {
  publishRevision: "member",
  registerProject: "admin",
  updateProject: "admin",
  putPlacement: "admin",
} as const satisfies Record<string, RegistryAccess>;

export const makeRegistryBodyAuthorization = Effect.gen(function* () {
  const scopePolicy = yield* RegistryScopePolicy;
  const accessByEndpoint: Readonly<Record<string, RegistryAccess | undefined>> = bodyAccess;
  return Effect.fn("relay.registry.authorizeBody")(
    function* (endpoint: string, userId: string) {
      const space = yield* requestedSpace;
      if (space === "private") return;
      if (!scopePolicy) return yield* forbiddenSpace();
      yield* scopePolicy
        .withTransaction(
          requireTeamMembership(scopePolicy, userId, accessByEndpoint[endpoint] ?? "admin"),
        )
        .pipe(
          Effect.mapError((error) => (isSqlError(error) ? scopePersistenceError(error) : error)),
        );
    },
    (check) =>
      check.pipe(
        Effect.catchTags({
          ConnectRegistryInvalidSpaceError: (error) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                { _tag: error._tag, code: error.code },
                { status: 400 },
              ),
            ),
          ConnectRegistrySpaceForbiddenError: (error) =>
            Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                { _tag: error._tag, code: error.code },
                { status: 403 },
              ),
            ),
          ConnectRegistryPersistenceError: Effect.fn("relay.registry.bodyAuthorizationFailed")(
            function* ({ operation }: ConnectRegistry.ConnectRegistryPersistenceError) {
              yield* Effect.logError("Connect registry persistence failed", { operation });
              const traceId = yield* currentTraceId;
              return HttpServerResponse.jsonUnsafe(
                {
                  _tag: "RelayInternalError",
                  code: "internal_error",
                  reason: "persistence_failed",
                  traceId,
                },
                { status: 500 },
              );
            },
          ),
        }),
      ),
  );
});

export const layerRegistryApi = HttpApiBuilder.group(
  RelayApi,
  "registry",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const registry = yield* ConnectRegistry.ConnectRegistry;
    const scopePolicy = yield* RegistryScopePolicy;
    const enabled = config.registryEnabled === true;
    // The handler's own span covers this helper.
    const forSpace = Effect.fnUntraced(function* <A, E, R>(
      access: RegistryAccess,
      run: (
        storageKey: string,
        space: ConnectRegistrySpace,
        userId: string,
      ) => Effect.Effect<A, E, R>,
    ) {
      if (scopePolicy) yield* preventRegistryCaching;
      if (!enabled) {
        return yield* new ConnectRegistryDisabledError({ code: "registry_disabled" });
      }
      const { userId } = yield* RelayClientPrincipal;
      const space = yield* requestedSpace;
      const operation = Effect.gen(function* () {
        if (!scopePolicy) {
          if (space !== "private") return yield* forbiddenSpace();
          return yield* run(userId, space, userId);
        }
        const account = yield* RegistryLocalPrincipal;
        if (account?.userId !== userId) return yield* forbiddenSpace();
        yield* account.lockSession;
        if (space === "private") return yield* run(`ws-connect:private:${userId}`, space, userId);
        const membership = yield* requireTeamMembership(scopePolicy, userId, access);
        const action = run(`ws-connect:team:${membership.teamId}`, space, userId);
        return yield* access === "admin"
          ? action.pipe(
              Effect.provideService(ConnectRegistry.RegistryTeamAuditScope, {
                teamId: membership.teamId,
                actor: { userId, username: membership.username },
              }),
            )
          : action;
      });
      // Keep the account and membership checks locked through the self-hosted operation.
      const scoped = scopePolicy
        ? scopePolicy
            .withTransaction(operation)
            .pipe(
              Effect.mapError((error) =>
                isSqlError(error) ? scopePersistenceError(error) : error,
              ),
            )
        : operation;
      const traceId = yield* currentTraceId;
      return yield* scoped.pipe(
        Effect.tapError((error) =>
          isPersistenceError(error)
            ? Effect.logError("Connect registry persistence failed", {
                operation: error.operation,
                cause: error.cause,
              })
            : Effect.void,
        ),
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? new RelayInternalError({
                code: "internal_error",
                reason: "persistence_failed",
                traceId,
              })
            : (error as
                | Exclude<E, ConnectRegistry.ConnectRegistryPersistenceError>
                | ConnectRegistrySpaceForbiddenError
                | RelayAuthInvalidError
                | RelayInternalError),
        ),
      );
    });

    return handlers
      .handle(
        "getCapabilities",
        Effect.fn("relay.api.registry.getCapabilities")(function* () {
          return yield* forSpace("member", (_storageKey, space, userId) =>
            Effect.gen(function* () {
              const teamLibrary =
                scopePolicy && (space === "team" || (yield* scopePolicy.membership(userId)));
              return teamLibrary ? teamCapabilities : capabilities;
            }),
          );
        }),
      )
      .handle(
        "listPackages",
        Effect.fn("relay.api.registry.listPackages")(function* ({ query }) {
          return yield* forSpace("member", (userId) => registry.listPackages({ ...query, userId }));
        }),
      )
      .handle(
        "listRevisions",
        Effect.fn("relay.api.registry.listRevisions")(function* ({ params, query }) {
          return yield* forSpace("member", (userId) =>
            registry.listRevisions({ ...query, userId, packageId: params.packageId }),
          );
        }),
      )
      .handle(
        "publishRevision",
        Effect.fn("relay.api.registry.publishRevision")(function* ({ params, payload }) {
          return yield* forSpace(bodyAccess.publishRevision, (userId) =>
            registry.publish({ userId, packageId: params.packageId, request: payload }),
          );
        }),
      )
      .handle(
        "pullRevision",
        Effect.fn("relay.api.registry.pullRevision")(function* ({ params }) {
          return yield* forSpace("member", (userId) => registry.pull({ ...params, userId }));
        }),
      )
      .handle(
        "removeRevision",
        Effect.fn("relay.api.registry.removeRevision")(function* ({ params }) {
          return yield* forSpace("admin", (userId) =>
            registry.removeRevision({ ...params, userId }),
          );
        }),
      )
      .handle(
        "listProjects",
        Effect.fn("relay.api.registry.listProjects")(function* ({ query }) {
          return yield* forSpace("member", (userId) => registry.listProjects({ ...query, userId }));
        }),
      )
      .handle(
        "registerProject",
        Effect.fn("relay.api.registry.registerProject")(function* ({ payload }) {
          return yield* forSpace(bodyAccess.registerProject, (userId, space) =>
            registry.registerProject({
              userId,
              request: payload,
              requirePublishedSelection: space === "team",
            }),
          );
        }),
      )
      .handle(
        "getProject",
        Effect.fn("relay.api.registry.getProject")(function* ({ params }) {
          return yield* forSpace("member", (userId) =>
            registry
              .getProject({ userId, projectId: params.projectId })
              .pipe(Effect.map((project) => ({ project }))),
          );
        }),
      )
      .handle(
        "updateProject",
        Effect.fn("relay.api.registry.updateProject")(function* ({ params, payload }) {
          return yield* forSpace(bodyAccess.updateProject, (userId, space) =>
            registry
              .updateProject({
                userId,
                projectId: params.projectId,
                request: payload,
                requirePublishedSelection: space === "team",
              })
              .pipe(Effect.map((project) => ({ project }))),
          );
        }),
      )
      .handle(
        "removeProject",
        Effect.fn("relay.api.registry.removeProject")(function* ({ params, query }) {
          return yield* forSpace("admin", (userId) =>
            registry.removeProject({
              userId,
              projectId: params.projectId,
              expectedRevision: query.expectedRevision,
            }),
          );
        }),
      )
      .handle(
        "putPlacement",
        Effect.fn("relay.api.registry.putPlacement")(function* ({ params, payload }) {
          return yield* forSpace(bodyAccess.putPlacement, (userId, space) =>
            registry.putPlacement({
              ...params,
              userId,
              request: payload,
              requirePublishedSelection: space === "team",
            }),
          );
        }),
      )
      .handle(
        "removePlacement",
        Effect.fn("relay.api.registry.removePlacement")(function* ({ params, query }) {
          return yield* forSpace("admin", (userId) =>
            registry.removePlacement({ ...params, ...query, userId }),
          );
        }),
      );
  }),
);
