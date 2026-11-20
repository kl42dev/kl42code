import { CONNECT_REGISTRY_LIMITS } from "@t3tools/contracts/connectRegistry";
import { RelayApi, type RelayHealthResponse } from "@t3tools/contracts/relay";
import {
  WS_CONNECT_AUTH_PATHS,
  type WsConnectAuthResponse,
  type WsConnectListUsersResponse,
  type WsConnectUserResponse,
  WsConnectChangePasswordRequest,
  WsConnectCreateUserRequest,
  WsConnectLoginRequest,
  WsConnectResetPasswordRequest,
  WsConnectSetUserStatusRequest,
  WsConnectUserId,
} from "@t3tools/contracts/wsConnectAuth";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as ConnectRegistry from "../registry/ConnectRegistry.ts";
import * as RegistryApi from "../registry/RegistryApi.ts";
import {
  authErrorResponse,
  layerRegistryClientAuth,
  mapAuthErrors,
  readBearer,
} from "./httpAuth.ts";
import * as LocalAuth from "./LocalAuth.ts";

const AUTH_BODY_LIMIT = 4 * 1024;
const MAX_BODY_SIZE = ByteSize.bytes(CONNECT_REGISTRY_LIMITS.requestBodyBytes);
const NO_STORE = { "cache-control": "no-store" };
const routerApi = HttpApi.make("RelayApi").add(RelayApi.groups.registry);

const jsonDecoder = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.decodeEffect(Schema.fromJsonString(schema), { onExcessProperty: "error" });

const body = Effect.fn("wsConnect.http.identityBody")(
  function* <A>(decode: (input: string) => Effect.Effect<A, Schema.SchemaError>) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > AUTH_BODY_LIMIT) {
      return yield* new LocalAuth.LocalAuthError({ code: "request_too_large" });
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
      return yield* new LocalAuth.LocalAuthError({ code: "invalid_input" });
    }
    const { bytes, used } = yield* Stream.runFoldEffect(
      request.stream,
      () => ({ bytes: new Uint8Array(AUTH_BODY_LIMIT), used: 0 }),
      (state, chunk) => {
        if (state.used + chunk.byteLength > AUTH_BODY_LIMIT) {
          return Effect.fail(new LocalAuth.LocalAuthError({ code: "request_too_large" }));
        }
        state.bytes.set(chunk, state.used);
        state.used += chunk.byteLength;
        return Effect.succeed(state);
      },
    ).pipe(
      Effect.catchTags({
        HttpServerError: () => Effect.fail(new LocalAuth.LocalAuthError({ code: "invalid_input" })),
      }),
    );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)),
      catch: () => new LocalAuth.LocalAuthError({ code: "invalid_input" }),
    });
    bytes.fill(0);
    return yield* decode(text).pipe(
      Effect.mapError(() => new LocalAuth.LocalAuthError({ code: "invalid_input" })),
    );
  },
  Effect.timeoutOrElse({
    duration: "10 seconds",
    orElse: () => Effect.fail(new LocalAuth.LocalAuthError({ code: "invalid_input" })),
  }),
);

const loginBody = body(jsonDecoder(WsConnectLoginRequest));
const createUserBody = body(jsonDecoder(WsConnectCreateUserRequest));
const changePasswordBody = body(jsonDecoder(WsConnectChangePasswordRequest));
const resetPasswordBody = body(jsonDecoder(WsConnectResetPasswordRequest));
const setUserStatusBody = body(jsonDecoder(WsConnectSetUserStatusRequest));

const routeUserId = HttpRouter.schemaParams(Schema.Struct({ userId: WsConnectUserId })).pipe(
  Effect.map(({ userId }) => userId),
  Effect.mapError(() => new LocalAuth.LocalAuthError({ code: "invalid_input" })),
);

const sessionGrantResponse = (
  grant: Omit<WsConnectAuthResponse, "accessToken"> & {
    readonly accessToken: Redacted.Redacted<string>;
  },
) =>
  HttpServerResponse.jsonUnsafe({
    ...grant,
    accessToken: Redacted.value(grant.accessToken),
  } satisfies WsConnectAuthResponse);

const authenticatedBearer = Effect.fn("wsConnect.http.authenticatedBody")(function* (
  auth: LocalAuth.LocalAuth["Service"],
  admin = false,
) {
  const token = yield* readBearer;
  const { account } = yield* auth.session(token);
  if (admin && account.role !== "admin")
    return yield* new LocalAuth.LocalAuthError({ code: "admin_required" });
  return token;
});

const layerIdentityRoutes = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const auth = yield* LocalAuth.LocalAuth;
    const authenticated = authenticatedBearer(auth);
    const authenticatedAdmin = authenticatedBearer(auth, true);
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.login,
      Effect.gen(function* () {
        const { username, password } = yield* loginBody;
        return sessionGrantResponse(
          yield* auth.login({ username, password: Redacted.make(password) }),
        );
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "GET",
      WS_CONNECT_AUTH_PATHS.session,
      Effect.gen(function* () {
        const token = yield* readBearer;
        return HttpServerResponse.jsonUnsafe(yield* auth.session(token));
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.logout,
      Effect.gen(function* () {
        const token = yield* readBearer;
        yield* auth.logout(token);
        return HttpServerResponse.empty({ status: 204 });
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.password,
      Effect.gen(function* () {
        const token = yield* authenticated;
        const { currentPassword, newPassword } = yield* changePasswordBody;
        return sessionGrantResponse(
          yield* auth.changePassword(token, {
            currentPassword: Redacted.make(currentPassword),
            newPassword: Redacted.make(newPassword),
          }),
        );
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "GET",
      WS_CONNECT_AUTH_PATHS.users,
      Effect.gen(function* () {
        const token = yield* readBearer;
        return HttpServerResponse.jsonUnsafe({
          users: yield* auth.listUsers(token),
        } satisfies WsConnectListUsersResponse);
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.users,
      Effect.gen(function* () {
        const token = yield* authenticatedAdmin;
        const { username, password } = yield* createUserBody;
        const user = yield* auth.createUser(token, { username, password: Redacted.make(password) });
        return HttpServerResponse.jsonUnsafe({ user } satisfies WsConnectUserResponse, {
          status: 201,
        });
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.userPassword,
      Effect.gen(function* () {
        const token = yield* authenticatedAdmin;
        const id = yield* routeUserId;
        const { newPassword } = yield* resetPasswordBody;
        yield* auth.resetPassword(token, id, Redacted.make(newPassword));
        return HttpServerResponse.empty({ status: 204 });
      }).pipe(mapAuthErrors),
    );
    yield* router.add(
      "POST",
      WS_CONNECT_AUTH_PATHS.userStatus,
      Effect.gen(function* () {
        const token = yield* authenticatedAdmin;
        const id = yield* routeUserId;
        const { enabled } = yield* setUserStatusBody;
        const user = yield* auth.setUserStatus(token, id, enabled);
        return HttpServerResponse.jsonUnsafe({ user } satisfies WsConnectUserResponse);
      }).pipe(mapAuthErrors),
    );
  }),
);

const layerHealthRoute = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const db = yield* RelayDb.RelayDb;
    yield* router.add(
      "GET",
      "/health",
      db.$client`SELECT 1`.pipe(
        Effect.as(
          HttpServerResponse.jsonUnsafe({
            ok: true,
            service: "relay",
          } satisfies RelayHealthResponse),
        ),
        Effect.catch(() =>
          Effect.logError("WS Connect database unavailable").pipe(
            Effect.as(
              HttpServerResponse.jsonUnsafe({ ok: false, service: "relay" }, { status: 503 }),
            ),
          ),
        ),
      ),
    );
  }),
);

// The shared registry group only reads registryEnabled from the hosted configuration tag.
const unused = Redacted.make("");
const layerRegistryConfiguration = RelayConfiguration.layer({
  registryEnabled: true,
  relayIssuer: "",
  apns: null,
  clerkSecretKey: unused,
  clerkPublishableKey: "",
  clerkJwtAudience: "",
  apnsDeliveryJobSigningSecret: unused,
  cloudMintPrivateKey: unused,
  cloudMintPublicKey: "",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});

const layerRegistryRoutes = HttpApiBuilder.layer(routerApi).pipe(
  Layer.provide(
    RegistryApi.layerRegistryApi.pipe(Layer.provide(RegistryApi.layerSelfHostedRegistryScope)),
  ),
  Layer.provide(ConnectRegistry.layer),
  Layer.provide(RelayDb.RelayTransactions.layer),
  Layer.provide(layerRegistryConfiguration),
  Layer.provide(layerRegistryClientAuth),
  Layer.provide(RegistryApi.layerRegistryBodyLimit),
);

const cors = HttpMiddleware.cors({
  allowedMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "authorization",
    "content-type",
    "b3",
    "traceparent",
    "dpop",
    "x-ws-connect-registry-scope",
  ],
  exposedHeaders: ["www-authenticate", "retry-after"],
  maxAge: 600,
});

const layerHttpPolicy = HttpRouter.middleware(
  Effect.map(
    Semaphore.make(32),
    (requests) =>
      <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
        cors(
          requests
            .withPermitsIfAvailable(1)(
              app.pipe(Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY_SIZE)),
            )
            .pipe(
              Effect.map(Option.getOrElse(() => authErrorResponse("rate_limited"))),
              Effect.map(HttpServerResponse.setHeaders(NO_STORE)),
              Effect.tap((response) =>
                Effect.gen(function* () {
                  const request = yield* HttpServerRequest.HttpServerRequest;
                  yield* Effect.logInfo("WS Connect HTTP response", {
                    method: request.method,
                    status: response.status,
                  });
                }),
              ),
            ),
        ),
  ),
  { global: true },
);

const layerNotFoundRoute = HttpRouter.add("*", "/*", HttpServerResponse.empty({ status: 404 }));
const authForRequests = Layer.effect(LocalAuth.LocalAuth, LocalAuth.LocalAuth);

export const makeSelfHostedRoutes = <A = never, E = never, R = never>(options?: {
  readonly additionalRoutes?: Layer.Layer<A, E, R>;
}) =>
  Layer.mergeAll(
    layerRegistryRoutes,
    layerIdentityRoutes,
    layerHealthRoute,
    layerNotFoundRoute,
    layerHttpPolicy,
    options?.additionalRoutes ?? Layer.empty,
  ).pipe(HttpRouter.provideRequest(authForRequests));
