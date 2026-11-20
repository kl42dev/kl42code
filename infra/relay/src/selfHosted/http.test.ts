import { describe, expect, it } from "@effect/vitest";
import {
  WS_CONNECT_AUTH_PATHS,
  WsConnectAuthResponse,
  WsConnectUserResponse,
} from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import { makeSelfHostedRoutes } from "./http.ts";
import { withSelfHostedPrincipal } from "./httpAuth.ts";
import * as LocalAuth from "./LocalAuth.ts";
import { layerTestDatabase } from "./testDatabase.ts";

const credentials = { username: "test-admin", password: "test admin passphrase" };

const decodeAuth = Schema.decodeUnknownEffect(WsConnectAuthResponse);
const decodeUserResponse = Schema.decodeUnknownEffect(WsConnectUserResponse, {
  onExcessProperty: "error",
});

describe("self-hosted HTTP routes", () => {
  it.live("accepts only real local sessions for admin, registry and composed team routes", () =>
    Effect.gen(function* () {
      yield* Database.migrate;
      const auth = yield* LocalAuth.LocalAuth;
      const account = yield* auth.bootstrapAdmin({
        ...credentials,
        password: Redacted.make(credentials.password),
      });
      const teamPath = "/v1/ws-connect/team/actor";
      const additionalRoutes = HttpRouter.add(
        "GET",
        teamPath,
        withSelfHostedPrincipal(
          LocalAuth.SelfHostedPrincipal.pipe(
            Effect.map((actor) => HttpServerResponse.jsonUnsafe(actor)),
          ),
        ),
      );
      const layer = makeSelfHostedRoutes({ additionalRoutes }).pipe(
        Layer.provide(Layer.succeed(LocalAuth.LocalAuth, auth)),
        Layer.provide(Layer.succeed(RelayDb.RelayDb, yield* RelayDb.RelayDb)),
        Layer.provide(HttpServer.layerServices),
      );
      const app = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(layer, { disableLogger: true })),
        (app) => Effect.promise(() => app.dispose()),
      );
      const send = (
        path: string,
        options: { method?: string; headers?: HeadersInit; json?: unknown; body?: string } = {},
      ) =>
        Effect.promise(() => {
          const headers = new Headers(options.headers);
          if (options.json !== undefined || options.body !== undefined) {
            headers.set("content-type", "application/json");
          }
          return app.handler(
            new Request(`http://test.invalid${path}`, {
              method: options.method ?? "GET",
              headers,
              ...(options.body !== undefined || options.json !== undefined
                ? { body: options.body ?? JSON.stringify(options.json) }
                : {}),
            }),
          );
        });
      const read = (response: Response) => Effect.promise(() => response.json());
      const post = { method: "POST" };
      expect(
        (yield* send("/v1/ws-connect/auth/signup", { ...post, json: credentials })).status,
      ).toBe(404);
      expect(
        (yield* send("/v1/ws-connect/auth/bootstrap", { ...post, json: credentials })).status,
      ).toBe(404);
      expect((yield* send("/v1/environments")).status).toBe(404);
      expect((yield* send("/v1/registry")).status).toBe(401);
      expect((yield* send(teamPath, { headers: { "x-user-id": account.userId } })).status).toBe(
        401,
      );
      expect(
        (yield* send("/v1/registry", { headers: { authorization: `Bearer ${account.userId}` } }))
          .status,
      ).toBe(401);
      const preflight = yield* send("/v1/registry", {
        method: "OPTIONS",
        headers: {
          origin: "https://client.example",
          "access-control-request-method": "POST",
          "access-control-request-headers":
            "authorization,content-type,x-ws-connect-registry-scope",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-headers")).toContain(
        "x-ws-connect-registry-scope",
      );
      const oversized = yield* send(WS_CONNECT_AUTH_PATHS.login, {
        ...post,
        body: "x".repeat(4097),
      });
      expect(oversized.status).toBe(413);

      const response = yield* send(WS_CONNECT_AUTH_PATHS.login, { ...post, json: credentials });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const signedIn = yield* decodeAuth(yield* read(response));
      const headers = { authorization: `Bearer ${signedIn.accessToken}` };
      expect(yield* read(yield* send(teamPath, { headers }))).toEqual({
        userId: account.userId,
        role: "admin",
      });
      expect((yield* send(WS_CONNECT_AUTH_PATHS.session, { headers })).status).toBe(200);
      expect((yield* send("/v1/registry", { headers })).status).toBe(200);
      const registration = {
        projectId: "demo",
        name: "Private demo",
        gitReference: null,
        desiredSelection: [],
      };
      expect(
        (yield* send("/v1/registry/projects", { ...post, headers, json: registration })).status,
      ).toBe(200);
      const memberCredentials = { username: "test-member", password: "test member passphrase" };
      const escalation = yield* send(WS_CONNECT_AUTH_PATHS.users, {
        ...post,
        headers,
        json: { ...memberCredentials, role: "admin", userId: account.userId },
      });
      expect(escalation.status).toBe(400);
      const created = yield* send(WS_CONNECT_AUTH_PATHS.users, {
        ...post,
        headers,
        json: memberCredentials,
      });
      expect(created.status).toBe(201);
      expect(Object.keys((yield* decodeUserResponse(yield* read(created))).user).sort()).toEqual([
        "enabled",
        "role",
        "userId",
        "username",
      ]);
      const member = yield* decodeAuth(
        yield* read(yield* send(WS_CONNECT_AUTH_PATHS.login, { ...post, json: memberCredentials })),
      );
      const memberHeaders = {
        authorization: `Bearer ${member.accessToken}`,
        "x-user-id": account.userId,
      };
      expect((yield* send(WS_CONNECT_AUTH_PATHS.users, { headers: memberHeaders })).status).toBe(
        403,
      );
      expect((yield* send("/v1/registry/projects/demo", { headers: memberHeaders })).status).toBe(
        404,
      );
    }).pipe(Effect.provide(LocalAuth.layer.pipe(Layer.provideMerge(layerTestDatabase)))),
  );
});
