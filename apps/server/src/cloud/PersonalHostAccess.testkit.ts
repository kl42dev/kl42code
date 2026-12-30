import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthSessionState,
  AuthStandardClientScopes,
  AuthTokenExchangeGrantType,
  EnvironmentHttpApi,
  type ManagedPolicyDocument,
} from "@t3tools/contracts";
import {
  PERSONAL_HOST_SUBJECT_TOKEN_TYPE,
  PersonalHostEnrollResult,
  PersonalHostState,
} from "@t3tools/contracts/personalHostAccess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as AuthHttp from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import * as PersonalHostHttp from "./personalHostHttp.ts";
import { layerTeamHostAuthFixture } from "./TeamHostAccess.testkit.ts";
import * as TeamHostHttp from "./teamHostHttp.ts";

class TestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.teamHost)
  .add(EnvironmentHttpApi.groups.personalHost) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const PERSONAL_HOST_PATH = "/api/connect/personal-host";
export const PERSONAL_HOST_ORIGIN = "https://mac.example.test";
export const PERSONAL_HOST_LAN_ORIGIN = "http://192.168.1.20:3773";

/** A host serving its real sign-in and enrollment routes from an in-memory database. */
export const makePersonalHostFixture = Effect.fnUntraced(function* (
  policy?: ManagedPolicyDocument,
) {
  const clock = yield* Clock.Clock;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const services = yield* Layer.build(
    layerTeamHostAuthFixture.pipe(
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provide(ManagedPolicy.layerTest(policy)),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-personal-host-" })),
    ),
  );
  const sessions = Context.get(services, SessionStore.SessionStore);
  const environmentId = yield* Context.get(services, ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const owner = yield* sessions.issue({
    method: "bearer-access-token",
    scopes: AuthStandardClientScopes,
  });
  const routes = HttpApiBuilder.layer(TestApi).pipe(
    Layer.provide([
      AuthHttp.layer,
      TeamHostHttp.layer,
      PersonalHostHttp.layer,
      ServerHttp.layerServerEnvironmentHttpApi,
    ]),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provideMerge(Layer.succeedContext(services)),
    Layer.provide(Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({})),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Test host",
          serverVersion: "0.0.0-test",
          platform: { os: "darwin", arch: "arm64" },
          capabilities: { repositoryIdentity: true },
        }),
      }),
    ),
    Layer.provideMerge(HttpPlatform.layer),
    Layer.provideMerge(Etag.layerWeak),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));

  const request = (path: string, init: RequestInit = {}, origin = PERSONAL_HOST_ORIGIN) =>
    Effect.promise(() =>
      handler(
        new Request(`${origin}${path}`, {
          ...init,
          headers: { host: new URL(origin).host, ...init.headers },
        }),
        Context.make(Clock.Clock, clock).pipe(Context.add(SecureRandom.SecureRandom, secureRandom)),
      ),
    );
  const post = (path: string, payload: unknown, token: string = owner.token) =>
    request(path, {
      method: "POST",
      body: encodeJson(payload),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });
  const json = <A, I>(response: Response, schema: Schema.Codec<A, I>) =>
    Effect.promise(() => response.json()).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.toCodecJson(schema))),
      Effect.orDie,
    );
  const enroll = (payload: unknown, token?: string) =>
    post(`${PERSONAL_HOST_PATH}/enroll`, payload, token);
  const unenroll = (enrollmentId: string) =>
    post(`${PERSONAL_HOST_PATH}/unenroll`, { enrollmentId });
  const state = request(PERSONAL_HOST_PATH, {
    headers: { authorization: `Bearer ${owner.token}` },
  }).pipe(Effect.flatMap((response) => json(response, PersonalHostState)));

  /** One of the owner's devices, holding its own DPoP key. */
  const makeDevice = () => {
    const key = makeDpopKey();
    const proof = Effect.fnUntraced(function* (method: string, url: string, token?: string) {
      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
      return key.sign({ method, url, iat, ...(token === undefined ? {} : { token }) });
    });
    const tokenRequest = Effect.fnUntraced(function* (
      subjectToken: string,
      options: {
        readonly type?: string;
        readonly origin?: string;
        readonly scope?: string;
        readonly dpop?: string;
      } = {},
    ) {
      const origin = options.origin ?? PERSONAL_HOST_ORIGIN;
      const dpop = options.dpop ?? (yield* proof("POST", `${origin}/oauth/token`));
      return yield* request(
        "/oauth/token",
        {
          method: "POST",
          headers: { dpop },
          body: new URLSearchParams({
            grant_type: AuthTokenExchangeGrantType,
            requested_token_type: AuthAccessTokenType,
            subject_token: subjectToken,
            subject_token_type: options.type ?? PERSONAL_HOST_SUBJECT_TOKEN_TYPE,
            ...(options.scope === undefined ? {} : { scope: options.scope }),
            client_label: "Owner phone",
          }),
        },
        origin,
      );
    });
    return {
      thumbprint: key.thumbprint,
      proof,
      exchange: (
        assertion: Redacted.Redacted<string>,
        options?: Parameters<typeof tokenRequest>[1],
      ) => tokenRequest(Redacted.value(assertion), options),
      renew: (token: string) => tokenRequest(token, { type: AuthAccessTokenType }),
      session: Effect.fnUntraced(function* (token: string) {
        const path = "/api/auth/session";
        const dpop = yield* proof("GET", `${PERSONAL_HOST_ORIGIN}${path}`, token);
        const response = yield* request(path, {
          headers: { authorization: `DPoP ${token}`, dpop },
        });
        return yield* json(response, AuthSessionState);
      }),
      request: Effect.fnUntraced(function* (method: "GET" | "POST", path: string, token: string) {
        const dpop = yield* proof(method, `${PERSONAL_HOST_ORIGIN}${path}`, token);
        return yield* request(path, { method, headers: { authorization: `DPoP ${token}`, dpop } });
      }),
    };
  };

  return {
    environmentId,
    hostKey: Context.get(services, EnvironmentSigningKey).publicKey,
    sessions,
    sql: Context.get(services, SqlClient.SqlClient),
    owner,
    request,
    post,
    enroll,
    unenroll,
    state,
    makeDevice,
    enrolled: (response: Response) => json(response, PersonalHostEnrollResult),
    token: (response: Response) => json(response, AuthAccessTokenResult),
  };
});
