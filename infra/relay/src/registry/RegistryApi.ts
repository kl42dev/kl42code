import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  CONNECT_REGISTRY_LIMITS,
  CONNECT_REGISTRY_SCHEMA_VERSION,
  type ConnectRegistryCapabilities,
  ConnectRegistryDisabledError,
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

export const layerRegistryApi = HttpApiBuilder.group(
  RelayApi,
  "registry",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const registry = yield* ConnectRegistry.ConnectRegistry;
    const enabled = config.registryEnabled === true;

    // Runs a registry call for the signed-in account, or answers 404 while the registry is off.
    // The handler's own span covers this helper.
    const forAccount = Effect.fnUntraced(function* <A, E, R>(
      run: (userId: string) => Effect.Effect<A, E, R>,
    ) {
      if (!enabled) {
        return yield* new ConnectRegistryDisabledError({ code: "registry_disabled" });
      }
      const { userId } = yield* RelayClientPrincipal;
      const traceId = yield* currentTraceId;
      return yield* run(userId).pipe(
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
          return yield* forAccount(() => Effect.succeed(capabilities));
        }),
      )
      .handle(
        "listPackages",
        Effect.fn("relay.api.registry.listPackages")(function* ({ query }) {
          return yield* forAccount((userId) => registry.listPackages({ userId, ...query }));
        }),
      )
      .handle(
        "listRevisions",
        Effect.fn("relay.api.registry.listRevisions")(function* ({ params, query }) {
          return yield* forAccount((userId) =>
            registry.listRevisions({ userId, packageId: params.packageId, ...query }),
          );
        }),
      )
      .handle(
        "publishRevision",
        Effect.fn("relay.api.registry.publishRevision")(function* ({ params, payload }) {
          return yield* forAccount((userId) =>
            registry.publish({ userId, packageId: params.packageId, request: payload }),
          );
        }),
      )
      .handle(
        "pullRevision",
        Effect.fn("relay.api.registry.pullRevision")(function* ({ params }) {
          return yield* forAccount((userId) => registry.pull({ userId, ...params }));
        }),
      )
      .handle(
        "removeRevision",
        Effect.fn("relay.api.registry.removeRevision")(function* ({ params }) {
          return yield* forAccount((userId) => registry.removeRevision({ userId, ...params }));
        }),
      )
      .handle(
        "listProjects",
        Effect.fn("relay.api.registry.listProjects")(function* ({ query }) {
          return yield* forAccount((userId) => registry.listProjects({ userId, ...query }));
        }),
      )
      .handle(
        "registerProject",
        Effect.fn("relay.api.registry.registerProject")(function* ({ payload }) {
          return yield* forAccount((userId) =>
            registry.registerProject({ userId, request: payload }),
          );
        }),
      )
      .handle(
        "getProject",
        Effect.fn("relay.api.registry.getProject")(function* ({ params }) {
          return yield* forAccount((userId) =>
            registry
              .getProject({ userId, projectId: params.projectId })
              .pipe(Effect.map((project) => ({ project }))),
          );
        }),
      )
      .handle(
        "updateProject",
        Effect.fn("relay.api.registry.updateProject")(function* ({ params, payload }) {
          return yield* forAccount((userId) =>
            registry
              .updateProject({ userId, projectId: params.projectId, request: payload })
              .pipe(Effect.map((project) => ({ project }))),
          );
        }),
      )
      .handle(
        "removeProject",
        Effect.fn("relay.api.registry.removeProject")(function* ({ params, query }) {
          return yield* forAccount((userId) =>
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
          return yield* forAccount((userId) =>
            registry.putPlacement({ userId, ...params, request: payload }),
          );
        }),
      )
      .handle(
        "removePlacement",
        Effect.fn("relay.api.registry.removePlacement")(function* ({ params, query }) {
          return yield* forAccount((userId) =>
            registry.removePlacement({ userId, ...params, ...query }),
          );
        }),
      );
  }),
);
