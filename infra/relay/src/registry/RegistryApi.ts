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
import { RelayApi, RelayClientPrincipal, RelayInternalError } from "@t3tools/contracts/relay";

import * as RelayConfiguration from "../Config.ts";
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

export const RegistryLocalPrincipal = Context.Reference<
  { readonly userId: string; readonly role: "admin" | "member" } | undefined
>("t3code-relay/registry/RegistryLocalPrincipal", { defaultValue: () => undefined });

type RegistryAccess = "member" | "admin";

interface RegistryScopeRequest {
  readonly userId: string;
  readonly space: ConnectRegistrySpace;
  readonly access: RegistryAccess;
}

const RegistryScopePolicy = Context.Reference<
  ((input: RegistryScopeRequest) => Effect.Effect<string | undefined>) | undefined
>("t3code-relay/registry/RegistryScopePolicy", { defaultValue: () => undefined });

export const layerSelfHostedRegistryScope = Layer.succeed(
  RegistryScopePolicy,
  Effect.fn("relay.registry.authorize_space")(function* ({
    userId,
    space,
    access,
  }: RegistryScopeRequest) {
    const account = yield* RegistryLocalPrincipal;
    if (!account || account.userId !== userId) return undefined;
    if (space === "private") return `ws-connect:private:${userId}`;
    if (access === "admin" && account.role !== "admin") return undefined;
    return "ws-connect:team";
  }),
);

const isRegistrySpace = Schema.is(ConnectRegistrySpace);
const preventRegistryCaching = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

export const layerRegistryApi = HttpApiBuilder.group(
  RelayApi,
  "registry",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const registry = yield* ConnectRegistry.ConnectRegistry;
    const scopePolicy = yield* RegistryScopePolicy;
    const enabled = config.registryEnabled === true;
    const advertisedCapabilities: ConnectRegistryCapabilities =
      scopePolicy === undefined ? capabilities : { ...capabilities, teamLibrary: true };

    // The handler's own span covers this helper.
    const forSpace = Effect.fnUntraced(function* <A, E, R>(
      access: RegistryAccess,
      run: (storageKey: string, space: ConnectRegistrySpace) => Effect.Effect<A, E, R>,
    ) {
      if (scopePolicy) yield* preventRegistryCaching;
      if (!enabled) {
        return yield* new ConnectRegistryDisabledError({ code: "registry_disabled" });
      }
      const { userId } = yield* RelayClientPrincipal;
      const { headers } = yield* HttpServerRequest.HttpServerRequest;
      const space = headers[CONNECT_REGISTRY_SPACE_HEADER] ?? "private";
      if (!isRegistrySpace(space)) {
        return yield* new ConnectRegistryInvalidSpaceError({ code: "registry_invalid_space" });
      }
      const storageKey = scopePolicy
        ? yield* scopePolicy({ userId, space, access })
        : space === "private"
          ? userId
          : undefined;
      if (storageKey === undefined) {
        return yield* new ConnectRegistrySpaceForbiddenError({ code: "registry_space_forbidden" });
      }
      const traceId = yield* currentTraceId;
      return yield* run(storageKey, space).pipe(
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
            : (error as Exclude<E, ConnectRegistry.ConnectRegistryPersistenceError>),
        ),
      );
    });

    return handlers
      .handle(
        "getCapabilities",
        Effect.fn("relay.api.registry.getCapabilities")(function* () {
          return yield* forSpace("member", () => Effect.succeed(advertisedCapabilities));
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
          return yield* forSpace("member", (userId) =>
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
          return yield* forSpace("admin", (userId, space) =>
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
          return yield* forSpace("admin", (userId, space) =>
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
          return yield* forSpace("admin", (userId, space) =>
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
