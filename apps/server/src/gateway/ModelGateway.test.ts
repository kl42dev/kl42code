// @effect-diagnostics nodeBuiltinImport:off -- These tests exercise the private TCP listener and process exit directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as PreviewTunnel from "../preview/PreviewTunnel.ts";
import { ServerSettingsService } from "../serverSettings.ts";

import { GatewayRequestBufferLimit } from "./gatewayRequestBody.ts";
import messages from "./fixtures/messages.json" with { type: "json" };
import responses from "./fixtures/responses.json" with { type: "json" };
import * as ModelGateway from "./ModelGateway.ts";
import * as ModelGatewayPreviewTunnel from "./ModelGatewayPreviewTunnel.ts";

type Gateway = ModelGateway.ModelGateway["Service"];
type Grant = Effect.Success<ReturnType<Gateway["acquireGrant"]>>;

const codexGrant = {
  instanceId: ProviderInstanceId.make("codex-fixture"),
  protocol: "responses",
  routeIds: ["kimi-k3.1-pro"],
} as const;

const claudeGrant = {
  instanceId: ProviderInstanceId.make("claude-fixture"),
  protocol: "messages",
  routeIds: ["glm-5.3"],
} as const;

const jsonHandler: ModelGateway.GatewayHandler = ({ grant, path, body }) =>
  Stream.mkString(Stream.decodeText(body)).pipe(
    Effect.map((text) => ({
      kind: "json",
      status: 200,
      body: { ...grant, path, text },
    })),
  );

const fixtureLayer = (handler: ModelGateway.GatewayHandler = jsonHandler) =>
  ModelGateway.layerWith({ handlers: { responses: handler, messages: handler } });

const previewSettings = { ...DEFAULT_SERVER_SETTINGS, enablePreviewTunnel: true };
const previewLayer = (getSettings = Effect.succeed(previewSettings)) =>
  ModelGatewayPreviewTunnel.layer.pipe(
    Layer.provide(Layer.mock(ServerSettingsService, { managedPolicy: undefined, getSettings })),
  );

const listenFixture = (onConnection?: (socket: NodeNet.Socket) => void) =>
  Effect.acquireDisposable(
    Effect.promise(
      () =>
        new Promise<NodeNet.Server>((resolve, reject) => {
          const server = NodeNet.createServer(onConnection);
          server.on("error", reject);
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
  );

const bearer = (grant: Grant) => "Bearer " + Redacted.value(grant.credential);

function requestOptions(baseUrl: string, path: string): NodeHttp.RequestOptions {
  const url = new URL(baseUrl);
  return { host: url.hostname, port: Number(url.port), path, method: "POST", agent: false };
}

function readReply(
  options: NodeHttp.RequestOptions,
  send: (request: NodeHttp.ClientRequest) => void,
) {
  return Effect.promise(
    (signal) =>
      new Promise<{
        status: number | undefined;
        headers: NodeHttp.IncomingHttpHeaders;
        body: unknown;
      }>((resolve, reject) => {
        const fail = () => reject(new Error("Loopback fixture could not read a JSON reply."));
        const request = NodeHttp.request({ ...options, signal }, (response) => {
          NodeStreamConsumers.json(response).then(
            (body) => resolve({ status: response.statusCode, headers: response.headers, body }),
            fail,
          );
        });
        request.on("error", fail);
        request.on("information", ({ statusCode }) => {
          resolve({ status: statusCode, headers: {}, body: undefined });
          request.destroy();
        });
        send(request);
      }),
  );
}

function submit(grant: Grant, path: string, body: string | Uint8Array = "{}") {
  return readReply(
    { ...requestOptions(grant.baseUrl, path), headers: { authorization: bearer(grant) } },
    (request) => request.end(body),
  );
}

function withholdBody(
  baseUrl: string,
  path: string,
  input: {
    readonly method?: string;
    readonly host?: string | null;
    readonly headers?: readonly string[];
    readonly length?: number;
  } = {},
) {
  const host = input.host === undefined ? new URL(baseUrl).host : input.host;
  return readReply(
    {
      ...requestOptions(baseUrl, path),
      ...(input.method === undefined ? {} : { method: input.method }),
      setHost: false,
      headers: [
        ...(host === null ? [] : ["host", host]),
        "content-length",
        String(input.length ?? 15),
        ...(input.headers ?? []),
      ],
    },
    (request) => request.flushHeaders(),
  );
}

it.live(
  "binds one loopback listener for concurrent first grants and dispatches both fixture paths",
  () =>
    Effect.gen(function* () {
      using listen = vi.spyOn(NodeHttp.Server.prototype, "listen");
      const gateway = yield* ModelGateway.ModelGateway;
      expect(listen).toHaveBeenCalledTimes(0);

      const [codex, claude] = yield* Effect.all(
        [gateway.acquireGrant(codexGrant), gateway.acquireGrant(claudeGrant)],
        { concurrency: "unbounded" },
      );

      expect(listen).toHaveBeenCalledTimes(1);
      expect(listen.mock.calls[0]?.[0]).toMatchObject({ host: "127.0.0.1", port: 0 });
      expect(codex.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(claude.baseUrl).toBe(codex.baseUrl);
      expect(Redacted.isRedacted(codex.credential)).toBe(true);
      expect(Buffer.from(Redacted.value(codex.credential), "base64url").length).toBe(32);
      expect(Redacted.value(codex.credential) === Redacted.value(claude.credential)).toBe(false);

      const codexReply = yield* submit(codex, responses.request.path);
      const claudeReply = yield* submit(claude, messages.request.path);
      for (const [reply, input, path] of [
        [codexReply, codexGrant, responses.request.path],
        [claudeReply, claudeGrant, messages.request.path],
      ] as const) {
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual({
          instanceId: input.instanceId,
          generation: expect.any(Number),
          routeIds: input.routeIds,
          path,
          text: "{}",
        });
      }
    }).pipe(Effect.provide(fixtureLayer())),
);

it.live("reports a cause-free bind error and permits a fresh acquisition", () =>
  Effect.gen(function* () {
    const blocker = yield* listenFixture();
    const address = blocker.address();
    if (!address || typeof address === "string") throw new Error("Fixture has no TCP port.");

    const realListen = NodeHttp.Server.prototype.listen;
    using listen = vi.spyOn(NodeHttp.Server.prototype, "listen").mockImplementationOnce(function (
      this: NodeHttp.Server,
    ) {
      return Reflect.apply(realListen, this, [{ host: "127.0.0.1", port: address.port }]);
    });
    const gateway = yield* ModelGateway.ModelGateway;
    const failure = yield* Effect.result(gateway.acquireGrant(codexGrant));
    expect(failure).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ModelGatewayGrantError", reason: "bind-failed" },
    });
    if (Result.isFailure(failure)) expect(failure.failure).not.toHaveProperty("cause");

    const failedServer = listen.mock.contexts[0];
    expect(failedServer instanceof NodeHttp.Server && failedServer.address() === null).toBe(true);
    const grant = yield* gateway.acquireGrant(codexGrant);
    expect((yield* submit(grant, responses.request.path)).status).toBe(200);
  }).pipe(Effect.provide(fixtureLayer())),
);

it.live(
  "refuses preview forwarding to the gateway port while allowing ordinary loopback servers",
  () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(previewLayer().pipe(Layer.provideMerge(fixtureLayer())));
      const gateway = Context.get(context, ModelGateway.ModelGateway);
      const tunnel = Context.get(context, PreviewTunnel.PreviewTunnel);
      const grant = yield* gateway.acquireGrant(codexGrant);
      const privatePort = Number(new URL(grant.baseUrl).port);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const dial = yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(NodeNet.Socket.prototype, "connect").mockImplementation(() => {
                throw new Error("The reserved port must be refused before any dial.");
              }),
            ),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
          const refused = yield* Effect.result(
            tunnel.connect({ port: privatePort, servedPort: undefined }),
          );
          expect(refused).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "PreviewTunnelPortRefusedError", port: privatePort },
          });
          expect(dial).not.toHaveBeenCalled();
        }),
      );

      const ordinary = yield* listenFixture((socket) => socket.end("preview fixture"));
      const address = ordinary.address();
      if (!address || typeof address === "string") throw new Error("Fixture has no TCP port.");
      const bytes = yield* Effect.scoped(
        tunnel
          .connect({ port: address.port, servedPort: undefined })
          .pipe(Effect.flatMap(({ reader }) => reader.pull)),
      );
      expect(Buffer.concat(bytes.map((chunk) => Buffer.from(chunk))).toString()).toBe(
        "preview fixture",
      );
    }),
);

it.live("closes a preview dial when first use reserves its port during connection setup", () =>
  Effect.gen(function* () {
    const disconnected = Promise.withResolvers<void>();
    const ordinary = yield* listenFixture((socket) => {
      socket.on("error", () => {});
      socket.once("close", () => disconnected.resolve());
    });
    const address = ordinary.address();
    if (!address || typeof address === "string") throw new Error("Fixture has no TCP port.");
    let reserved = false;
    const context = yield* Layer.build(
      previewLayer(
        Effect.sync(() => {
          reserved = true;
          return previewSettings;
        }),
      ).pipe(
        Layer.provide(
          Layer.mock(ModelGateway.ModelGateway, {
            boundPort: () => (reserved ? address.port : undefined),
            reservedCallbackPorts: () => new Set(),
          }),
        ),
      ),
    );
    const tunnel = Context.get(context, PreviewTunnel.PreviewTunnel);
    const refused = yield* Effect.result(
      tunnel.connect({ port: address.port, servedPort: undefined }),
    );
    expect(refused).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "PreviewTunnelPortRefusedError", port: address.port },
    });
    yield* Effect.promise(() => disconnected.promise);
  }),
);

it.live("rejects a closed grant scope before binding", () =>
  Effect.gen(function* () {
    const listen = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(NodeHttp.Server.prototype, "listen")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const scope = yield* Scope.make();
    yield* Scope.close(scope, Exit.void);
    const gateway = yield* ModelGateway.ModelGateway;
    const refused = yield* gateway
      .acquireGrant(codexGrant)
      .pipe(Scope.provide(scope), Effect.result);

    expect(refused).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ModelGatewayGrantError", reason: "closed" },
    });
    expect(listen).not.toHaveBeenCalled();
  }).pipe(Effect.provide(fixtureLayer())),
);

it.live("runs the startup guard before binding and rechecks it on a later attempt", () =>
  Effect.gen(function* () {
    let blocked = true;
    using listen = vi.spyOn(NodeHttp.Server.prototype, "listen");
    const context = yield* Layer.build(
      ModelGateway.layerWith({
        handlers: { responses: jsonHandler, messages: jsonHandler },
        startupGuard: Effect.suspend(() =>
          blocked ? Effect.fail("unsafe-diagnostics" as const) : Effect.void,
        ),
      }),
    );
    const gateway = Context.get(context, ModelGateway.ModelGateway);
    const refused = yield* Effect.result(gateway.acquireGrant(codexGrant));
    expect(refused).toMatchObject({ _tag: "Failure", failure: { reason: "startup-blocked" } });
    expect(listen).toHaveBeenCalledTimes(0);

    blocked = false;
    const grant = yield* gateway.acquireGrant(codexGrant);
    expect((yield* submit(grant, responses.request.path)).status).toBe(200);
  }),
);

const responsesUnauthenticated = {
  error: {
    type: "authentication_error",
    code: "invalid_api_key",
    message: "Authentication failed.",
  },
};

const messagesUnauthenticated = {
  type: "error",
  error: { type: "authentication_error", message: "Authentication failed." },
};

it.live("refuses headers in admission order without asking for the body", () =>
  Effect.gen(function* () {
    const gateway = yield* ModelGateway.ModelGateway;
    const grant = yield* gateway.acquireGrant(codexGrant);
    const host = new URL(grant.baseUrl);
    const auth = ["authorization", bearer(grant)];
    const unknownBearer = "Bearer " + NodeCrypto.randomBytes(32).toString("base64url");
    const cases = [
      { label: "missing Host", host: null, status: 400 },
      {
        label: "foreign Host takes priority over Origin and method",
        host: `localhost:${host.port}`,
        headers: ["origin", "http://fixture.invalid"],
        method: "OPTIONS",
        status: 400,
      },
      { label: "duplicate Hosts", headers: ["Host", host.host], status: 400 },
      { label: "any Origin", headers: [...auth, "origin", "null"], status: 403 },
      { label: "empty Origin before method", headers: ["origin", ""], method: "GET", status: 403 },
      { label: "cookie", headers: [...auth, "cookie", "session=fixture"], status: 403 },
      { label: "empty cookie", headers: ["cookie", ""], status: 403 },
      { label: "wrong method before auth", method: "GET", status: 404 },
      { label: "no preflight", method: "OPTIONS", status: 404 },
      { label: "no health", path: "/health", status: 404 },
      { label: "no catalog", path: "/v1/models", method: "GET", status: 404 },
      { label: "Responses query", path: "/v1/responses?beta=true", status: 404 },
      { label: "trailing slash", path: "/v1/responses/", status: 404 },
      { label: "absolute-form target", path: grant.baseUrl + responses.request.path, status: 404 },
      { label: "Responses WebSocket", headers: [...auth, "upgrade", "websocket"], status: 404 },
      { label: "missing credential", status: 401 },
      { label: "wrong credential", headers: ["authorization", unknownBearer], status: 401 },
      {
        label: "non-bearer credential",
        headers: ["authorization", "Basic fixture"],
        status: 401,
      },
      {
        label: "duplicate credential",
        headers: [...auth, "Authorization", bearer(grant)],
        status: 401,
      },
      {
        label: "combined credential",
        headers: ["authorization", `${bearer(grant)}, ${unknownBearer}`],
        status: 401,
      },
      { label: "competing x-api-key", headers: [...auth, "x-api-key", "fixture"], status: 401 },
      { label: "competing api-key", headers: [...auth, "api-key", "fixture"], status: 401 },
      {
        label: "competing proxy credential",
        headers: [...auth, "proxy-authorization", "fixture"],
        status: 401,
      },
      { label: "no unauthenticated Continue", headers: ["expect", "100-continue"], status: 401 },
      { label: "unsupported expectation", headers: [...auth, "expect", "other"], status: 417 },
      {
        label: "unsupported body encoding before Continue",
        headers: [...auth, "content-encoding", "gzip", "expect", "100-continue"],
        status: 415,
      },
      {
        label: "multiple content encodings",
        headers: [...auth, "content-encoding", "identity", "content-encoding", "br"],
        status: 415,
      },
    ];

    for (const { label, status, path = responses.request.path, ...input } of cases) {
      const reply = yield* withholdBody(grant.baseUrl, path, input);
      expect(reply.status, label).toBe(status);
      expect(reply.headers["access-control-allow-origin"], label).toBeUndefined();
      expect(reply.headers["set-cookie"], label).toBeUndefined();
      expect(reply.headers["connection"], label).toBe("close");
      if (status === 401) expect(reply.body, label).toEqual(responsesUnauthenticated);
      else
        expect(reply.body, label).toEqual({
          error: {
            type: expect.any(String),
            code: expect.any(String),
            message: expect.any(String),
          },
        });
    }
  }).pipe(Effect.provide(fixtureLayer(() => Effect.die("Unexpected fixture dispatch.")))),
);

it.live("enforces the exact Messages target and uses its refusal envelope", () =>
  Effect.gen(function* () {
    const gateway = yield* ModelGateway.ModelGateway;
    const codex = yield* gateway.acquireGrant(codexGrant);
    const claude = yield* gateway.acquireGrant(claudeGrant);

    for (const path of [
      "/v1/messages",
      "/v1/messages?beta=false",
      "/v1/messages?beta=true&other=1",
      "/v1/messages/count_tokens",
    ]) {
      const reply = yield* withholdBody(claude.baseUrl, path, {
        headers: ["authorization", bearer(claude)],
      });
      expect(reply.status).toBe(404);
      expect(reply.body).toEqual({
        type: "error",
        error: { type: "not_found_error", message: "Endpoint unavailable." },
      });
    }

    const wrongProtocol = yield* withholdBody(claude.baseUrl, messages.request.path, {
      headers: ["authorization", bearer(codex)],
    });
    expect(wrongProtocol.status).toBe(401);
    expect(wrongProtocol.body).toEqual(messagesUnauthenticated);

    const wrongResponsesProtocol = yield* withholdBody(codex.baseUrl, responses.request.path, {
      headers: ["authorization", bearer(claude)],
    });
    expect(wrongResponsesProtocol.status).toBe(401);
    expect(wrongResponsesProtocol.body).toEqual(responsesUnauthenticated);
  }).pipe(Effect.provide(fixtureLayer())),
);

it.live("keeps another instance bound to its own catalog subset", () =>
  Effect.gen(function* () {
    const gateway = yield* ModelGateway.ModelGateway;
    const routes = [...codexGrant.routeIds];
    const first = yield* gateway.acquireGrant({ ...codexGrant, routeIds: routes });
    const secondId = ProviderInstanceId.make("codex-second-fixture");
    const second = yield* gateway.acquireGrant({
      ...codexGrant,
      instanceId: secondId,
      routeIds: ["glm-5.3"],
    });
    routes.pop();
    const route = codexGrant.routeIds[0];

    const own = yield* submit(first, responses.request.path, route);
    const different = yield* submit(second, responses.request.path, route);
    const differentOwn = yield* submit(second, responses.request.path, "glm-5.3");
    expect(own).toMatchObject({
      status: 200,
      body: { instanceId: codexGrant.instanceId, generation: 1 },
    });
    expect(different).toMatchObject({ status: 404, body: { error: { code: "model_not_found" } } });
    expect(differentOwn).toMatchObject({
      status: 200,
      body: { instanceId: secondId, generation: 2 },
    });
  }).pipe(
    Effect.provide(
      fixtureLayer(({ grant, body }) =>
        Effect.gen(function* () {
          const model = yield* Stream.mkString(Stream.decodeText(body));
          return grant.routeIds.some((id) => id === model)
            ? {
                kind: "json",
                status: 200,
                body: { instanceId: grant.instanceId, generation: grant.generation },
              }
            : { kind: "json", status: 404, body: { error: { code: "model_not_found" } } };
        }),
      ),
    ),
  ),
);

it.live(
  "ends scoped, instance, and route grants independently and keeps the listener for new leases",
  () =>
    Effect.gen(function* () {
      const gateway = yield* ModelGateway.ModelGateway;
      const expired = yield* Effect.scoped(
        Effect.gen(function* () {
          const grant = yield* gateway.acquireGrant(codexGrant);
          expect((yield* submit(grant, responses.request.path)).status).toBe(200);
          return grant;
        }),
      );
      const assertRevoked = Effect.fn("GatewayTest.assertRevoked")(function* (grant: Grant) {
        const refused = yield* withholdBody(grant.baseUrl, responses.request.path, {
          headers: ["authorization", bearer(grant)],
        });
        expect(refused.status).toBe(401);
        expect(refused.body).toEqual(responsesUnauthenticated);
      });
      yield* assertRevoked(expired);

      const first = yield* gateway.acquireGrant(codexGrant);
      const fromSameInstance = yield* gateway.acquireGrant({
        ...codexGrant,
        routeIds: ["glm-5.3"],
      });
      const fromSameVendor = yield* gateway.acquireGrant({
        ...codexGrant,
        instanceId: ProviderInstanceId.make("codex-same-vendor"),
        routeIds: ["glm-5.3", "kimi-k3.1-pro"],
      });
      const unaffected = yield* gateway.acquireGrant(claudeGrant);

      yield* gateway.revokeInstance(codexGrant.instanceId);
      yield* assertRevoked(first);
      yield* assertRevoked(fromSameInstance);
      expect((yield* submit(fromSameVendor, responses.request.path)).status).toBe(200);
      yield* gateway.revokeRoutes(codexGrant.routeIds);
      yield* assertRevoked(fromSameVendor);

      expect((yield* submit(unaffected, messages.request.path)).status).toBe(200);
      const fresh = yield* gateway.acquireGrant(codexGrant);
      expect(fresh.baseUrl).toBe(expired.baseUrl);
      expect((yield* submit(fresh, responses.request.path)).status).toBe(200);
      yield* assertRevoked(first);
    }).pipe(Effect.provide(fixtureLayer())),
);

const maxRequestBytes = 4 * 1024 * 1024;

it.live("bounds both declared and chunked body bytes before dispatch or delivery", () =>
  Effect.gen(function* () {
    let admitted = 0;
    const context = yield* Layer.build(
      fixtureLayer(({ body }) =>
        Effect.sync(() => {
          admitted++;
        }).pipe(
          Effect.andThen(
            Stream.runFold(
              body,
              () => 0,
              (bytes, chunk) => bytes + chunk.byteLength,
            ),
          ),
          Effect.map((bytes) => ({ kind: "json", status: 200, body: { bytes } })),
        ),
      ),
    );
    const gateway = Context.get(context, ModelGateway.ModelGateway);
    const grant = yield* gateway.acquireGrant(codexGrant);
    const path = responses.request.path;
    const declared = yield* withholdBody(grant.baseUrl, path, {
      headers: ["authorization", bearer(grant), "expect", "100-continue"],
      length: maxRequestBytes + 1,
    });
    expect(declared.status).toBe(413);
    expect(admitted).toBe(0);

    const chunked = (extra: number) =>
      readReply(
        {
          ...requestOptions(grant.baseUrl, path),
          headers: { authorization: bearer(grant), "transfer-encoding": "chunked" },
        },
        (request) => request.end(Buffer.alloc(maxRequestBytes + extra, 0x61)),
      );
    const exact = yield* chunked(0);
    expect(exact).toMatchObject({ status: 200, body: { bytes: maxRequestBytes } });
    const tooLarge = yield* chunked(1);
    expect(tooLarge).toMatchObject({ status: 413, body: declared.body });
    expect(admitted).toBe(2);
  }),
);

it.effect(
  "shares the local body budget across grants and releases it on the absolute body deadline",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fixture = fixtureLayer((input) =>
        jsonHandler({
          ...input,
          body: input.body.pipe(Stream.tap(() => Deferred.succeed(started, undefined))),
        }),
      ).pipe(Layer.provide(Layer.succeed(GatewayRequestBufferLimit, 900 * 1024)));
      const gateway = Context.get(yield* Layer.build(fixture), ModelGateway.ModelGateway);
      const grant = yield* gateway.acquireGrant(codexGrant);
      const other = yield* gateway.acquireGrant(claudeGrant);
      const slow = yield* Effect.forkChild(
        readReply(
          {
            ...requestOptions(grant.baseUrl, responses.request.path),
            headers: { authorization: bearer(grant), "content-length": 16 * 1024 },
          },
          (request) => request.write("{"),
        ),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("14 seconds");

      const local = yield* withholdBody(other.baseUrl, messages.request.path, {
        headers: ["authorization", bearer(other), "expect", "100-continue"],
      });
      expect(local).toMatchObject({
        status: 503,
        body: {
          type: "error",
          error: { type: "api_error", message: "The gateway request buffer is full." },
        },
      });

      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(slow)).toMatchObject({
        status: 408,
        body: { error: { code: "request_body_timeout" } },
      });

      const chunked = yield* readReply(
        {
          ...requestOptions(other.baseUrl, messages.request.path),
          headers: { authorization: bearer(other), "transfer-encoding": "chunked" },
        },
        (request) => request.end(Buffer.alloc(20 * 1024, 0x61)),
      );
      expect(chunked).toMatchObject({ status: 503, body: local.body });
      expect((yield* submit(other, messages.request.path)).status).toBe(200);
    }),
);

const openExchange = Effect.fn("GatewayTest.openExchange")(function* (grant: Grant, path: string) {
  return yield* Effect.acquireRelease(
    Effect.sync(() => {
      const data = Promise.withResolvers<string>();
      const closed = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<NodeHttp.IncomingMessage>();
      const request = NodeHttp.request(
        { ...requestOptions(grant.baseUrl, path), headers: { authorization: bearer(grant) } },
        (response) => {
          response.on("error", () => {});
          response.on("data", (bytes: Buffer) => data.resolve(bytes.toString()));
          reply.resolve(response);
        },
      );
      request.on("error", () => {});
      request.once("close", () => closed.resolve());
      request.end("{}");
      return { request, firstChunk: data.promise, closed: closed.promise, reply: reply.promise };
    }),
    ({ request, closed }) =>
      Effect.promise(async () => {
        request.destroy();
        await closed;
      }),
  );
});

const startGateway = Effect.fn("GatewayTest.startGateway")(function* (
  handler: ModelGateway.GatewayHandler,
) {
  const listen = yield* Effect.acquireRelease(
    Effect.sync(() => vi.spyOn(NodeHttp.Server.prototype, "listen")),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
  const context = yield* Layer.build(fixtureLayer(handler));
  const gateway = Context.get(context, ModelGateway.ModelGateway);
  const grant = yield* gateway.acquireGrant(codexGrant);
  const server = listen.mock.contexts[0];
  if (!(server instanceof NodeHttp.Server)) throw new Error("Gateway fixture did not bind.");
  return { grant, server };
});

const connectToGateway = Effect.fn("GatewayTest.connectToGateway")(function* (
  server: NodeHttp.Server,
  baseUrl: string,
) {
  const accepted = Promise.withResolvers<NodeNet.Socket>();
  const client = yield* Effect.acquireRelease(
    Effect.sync(() => {
      server.once("connection", accepted.resolve);
      const address = new URL(baseUrl);
      return NodeNet.connect(Number(address.port), address.hostname).on("error", () => {});
    }),
    (socket) =>
      Effect.sync(() => {
        server.off("connection", accepted.resolve);
        socket.destroy();
      }),
  );
  const peer = yield* Effect.promise(() => accepted.promise);
  return { client, peer };
});

it.live("leaves the body unread at capacity and permits another grant's exchange", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    let active = 0;
    const context = yield* Layer.build(
      fixtureLayer(({ grant }) =>
        Effect.gen(function* () {
          if (grant.instanceId !== codexGrant.instanceId)
            return { kind: "json", status: 200, body: {} };
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => --active).pipe(
              Effect.flatMap((remaining) =>
                remaining === 0 ? Deferred.succeed(finished, undefined) : Effect.void,
              ),
            ),
          );
          if (++active === 2) yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
      ),
    );
    const gateway = Context.get(context, ModelGateway.ModelGateway);
    const grant = yield* gateway.acquireGrant(codexGrant);
    const other = yield* gateway.acquireGrant(claudeGrant);
    const path = responses.request.path;

    const first = yield* openExchange(grant, path);
    const second = yield* openExchange(grant, path);
    yield* Deferred.await(entered);

    const refused = yield* withholdBody(grant.baseUrl, path, {
      headers: ["authorization", bearer(grant)],
    });
    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({
      error: {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message: "Too many requests.",
      },
    });
    expect((yield* submit(other, messages.request.path)).status).toBe(200);

    yield* gateway.revokeInstance(codexGrant.instanceId);
    yield* Effect.promise(() => Promise.all([first.closed, second.closed]));
    yield* Deferred.await(finished);
    expect(active).toBe(0);
  }),
);

const sseFixtureFrame = "event: fixture\ndata: {}\n\n";

it.effect("caps pre-admission sockets without counting admitted exchanges", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const { grant, server } = yield* startGateway(() =>
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    );
    yield* openExchange(grant, responses.request.path);
    yield* Deferred.await(entered);

    const waiting = yield* Effect.forEach(Array.from({ length: 32 }), () =>
      connectToGateway(server, grant.baseUrl),
    );
    expect(waiting.filter(({ peer }) => !peer.destroyed)).toHaveLength(32);
    const overflow = yield* connectToGateway(server, grant.baseUrl);
    expect(overflow.peer.destroyed).toBe(true);

    const oldest = waiting[0]!;
    const closed = Promise.withResolvers<void>();
    oldest.peer.once("close", () => closed.resolve());
    oldest.client.destroy();
    yield* Effect.promise(() => closed.promise);
    const replacement = yield* connectToGateway(server, grant.baseUrl);
    expect(replacement.peer.destroyed).toBe(false);
  }),
);

it.effect("expires incomplete headers on a fixed deadline while streaming continues", () =>
  Effect.gen(function* () {
    const finish = yield* Deferred.make<void>();
    const { grant, server } = yield* startGateway(() =>
      Effect.succeed({
        kind: "sse",
        status: 200,
        body: Stream.concat(
          Stream.make(sseFixtureFrame),
          Stream.fromEffect(Deferred.await(finish).pipe(Effect.as(sseFixtureFrame))),
        ),
      }),
    );
    const exchange = yield* openExchange(grant, responses.request.path);
    expect(yield* Effect.promise(() => exchange.firstChunk)).toBe(sseFixtureFrame);
    const { client, peer } = yield* connectToGateway(server, grant.baseUrl);

    yield* TestClock.adjust("4 seconds");
    const received = Promise.withResolvers<void>();
    peer.once("data", () => received.resolve());
    client.write("POST /v1/responses HTTP/1.1\r\n");
    yield* Effect.promise(() => received.promise);
    expect(peer.destroyed).toBe(false);
    yield* TestClock.adjust("1 second");
    expect(peer.destroyed).toBe(true);

    expect(server.requestTimeout).toBe(0);
    yield* TestClock.adjust("5 minutes");
    yield* Deferred.succeed(finish, undefined);
    yield* Effect.promise(() => exchange.closed);
    const reply = yield* Effect.promise(() => exchange.reply);
    expect(reply.complete).toBe(true);
  }),
);

it.live("aborts an active event stream and closes its socket on route revocation", () =>
  Effect.gen(function* () {
    const interrupted = yield* Deferred.make<void>();
    const inStream = yield* Deferred.make<void>();
    const context = yield* Layer.build(
      fixtureLayer(() =>
        Effect.succeed({
          kind: "sse",
          status: 200,
          body: Stream.concat(
            Stream.make(sseFixtureFrame),
            Stream.fromEffect(
              Deferred.succeed(inStream, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              ),
            ),
          ),
        }),
      ),
    );
    const gateway = Context.get(context, ModelGateway.ModelGateway);
    const grant = yield* gateway.acquireGrant(claudeGrant);
    const client = yield* openExchange(grant, messages.request.path);
    expect(yield* Effect.promise(() => client.firstChunk)).toBe(sseFixtureFrame);
    yield* Deferred.await(inStream);

    yield* gateway.revokeRoutes(claudeGrant.routeIds);
    yield* Deferred.await(interrupted);
    yield* Effect.promise(() => client.closed);
    const refused = yield* withholdBody(grant.baseUrl, messages.request.path, {
      headers: ["authorization", bearer(grant)],
    });
    expect(refused.status).toBe(401);
    expect(refused.body).toEqual(messagesUnauthenticated);
  }),
);

it.live("drains handlers and closes both active and idle sockets at server shutdown", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const serverScope = yield* Scope.fork(yield* Effect.scope);
    const context = yield* Layer.buildWithScope(
      fixtureLayer(() =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        ),
      ),
      serverScope,
    );
    const gateway = Context.get(context, ModelGateway.ModelGateway);
    const grant = yield* gateway.acquireGrant(codexGrant);
    const active = yield* openExchange(grant, responses.request.path);
    yield* Deferred.await(entered);
    const idle = yield* Effect.acquireRelease(
      Effect.promise(() => {
        const closed = Promise.withResolvers<void>();
        const { hostname, port } = new URL(grant.baseUrl);
        return new Promise<{ socket: NodeNet.Socket; closed: Promise<void> }>((resolve, reject) => {
          const socket = NodeNet.connect(Number(port), hostname, () =>
            resolve({ socket, closed: closed.promise }),
          );
          socket.on("error", () => reject(new Error("Idle fixture connection failed.")));
          socket.once("close", () => closed.resolve());
        });
      }),
      ({ socket }) => Effect.sync(() => socket.destroy()),
    );

    yield* Scope.close(serverScope, Exit.void);
    expect(yield* Deferred.isDone(interrupted)).toBe(true);
    yield* Effect.promise(() => Promise.all([active.closed, idle.closed]));

    const refusal = yield* Effect.promise(
      (signal) =>
        new Promise<string | undefined>((resolve) => {
          const { hostname, port } = new URL(grant.baseUrl);
          const socket = new NodeNet.Socket({ signal });
          socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code));
          socket.connect(Number(port), hostname, () => {
            socket.destroy();
            resolve(undefined);
          });
        }),
    );
    expect(refusal).toBe("ECONNREFUSED");
    const closed = yield* Effect.result(gateway.acquireGrant(codexGrant));
    expect(closed).toMatchObject({ _tag: "Failure", failure: { reason: "closed" } });
  }),
);

it.live("cancels a pending startup guard when the server scope closes", () =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const cancelled = yield* Deferred.make<void>();
    using listen = vi.spyOn(NodeHttp.Server.prototype, "listen");
    const serverScope = yield* Scope.fork(yield* Effect.scope);
    const context = yield* Layer.buildWithScope(
      ModelGateway.layerWith({
        handlers: { responses: jsonHandler, messages: jsonHandler },
        startupGuard: Deferred.succeed(checking, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
        ),
      }),
      serverScope,
    );
    const gateway = Context.get(context, ModelGateway.ModelGateway);
    const starting = yield* Effect.forkChild(Effect.result(gateway.acquireGrant(codexGrant)));
    yield* Deferred.await(checking);
    yield* Scope.close(serverScope, Exit.void);
    const closed = yield* Fiber.join(starting);
    expect(closed).toMatchObject({ _tag: "Failure", failure: { reason: "closed" } });
    expect(yield* Deferred.isDone(cancelled)).toBe(true);
    expect(listen).toHaveBeenCalledTimes(0);
  }),
);

it.live("turns synchronous and pre-header stream defects into fixed protocol errors", () =>
  Effect.gen(function* () {
    const gateway = yield* ModelGateway.ModelGateway;
    const codex = yield* gateway.acquireGrant(codexGrant);
    const claude = yield* gateway.acquireGrant(claudeGrant);

    const responsesReply = yield* submit(codex, responses.request.path);
    expect(responsesReply.status).toBe(500);
    expect(responsesReply.body).toEqual({
      error: { type: "server_error", code: "gateway_failure", message: "Gateway request failed." },
    });

    const messagesReply = yield* submit(claude, messages.request.path);
    expect(messagesReply.status).toBe(500);
    expect(messagesReply.body).toEqual({
      type: "error",
      error: { type: "api_error", message: "Gateway request failed." },
    });
  }).pipe(
    Effect.provide(
      ModelGateway.layerWith({
        handlers: {
          responses: () => {
            throw new Error("Private fixture defect");
          },
          messages: () =>
            Effect.succeed({
              kind: "sse",
              status: 200,
              body: Stream.fromEffect(Effect.die(new Error("Private stream defect"))),
            }),
        },
      }),
    ),
  ),
);

it.live(
  "interrupts before headers and mid-stream on a client reset without exiting the Node process",
  () =>
    Effect.gen(function* () {
      const moduleUrl = new URL("./ModelGateway.ts", import.meta.url);
      const source = `
      import { request } from "node:http";
      import * as Effect from "effect/Effect";
      import * as Redacted from "effect/Redacted";
      import * as Stream from "effect/Stream";
      import { ModelGateway, layerWith } from ${JSON.stringify(moduleUrl.href)};

      for (const phase of ["before-headers", "mid-stream"]) {
        const waiting = Promise.withResolvers();
        const interrupted = Promise.withResolvers();
        const firstChunk = Promise.withResolvers();
        const blocked = Effect.sync(waiting.resolve).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.sync(interrupted.resolve)),
        );
        const handler = () => phase === "before-headers" ? blocked : Effect.succeed({
          kind: "sse",
          status: 200,
          body: Stream.concat(Stream.make(${JSON.stringify(sseFixtureFrame)}), Stream.fromEffect(blocked)),
        });

        await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
          const gateway = yield* ModelGateway;
          const grant = yield* gateway.acquireGrant({
            instanceId: "process-fixture",
            protocol: "responses",
            routeIds: ["kimi-k3.1-pro"],
          });
          const closed = Promise.withResolvers();
          const outgoing = request(new URL(${JSON.stringify(responses.request.path)}, grant.baseUrl), {
            method: "POST",
            headers: { authorization: "Bearer " + Redacted.value(grant.credential) },
            agent: false,
          }, (incoming) => {
            incoming.on("error", () => {});
            incoming.once("data", firstChunk.resolve);
          });
          outgoing.on("error", () => {});
          outgoing.once("close", closed.resolve);
          outgoing.end("{}");

          yield* Effect.promise(() => waiting.promise);
          if (phase === "mid-stream") yield* Effect.promise(() => firstChunk.promise);
          outgoing.socket.resetAndDestroy();
          yield* Effect.promise(() => interrupted.promise);
          yield* Effect.promise(() => closed.promise);
        }).pipe(Effect.provide(layerWith({ handlers: { responses: handler, messages: handler } })))));
      }
    `;

      const child = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const processHandle = NodeChildProcess.spawn(
            process.execPath,
            ["--input-type=module", "-e", source],
            {
              cwd: new URL(".", import.meta.url),
              env: {},
              stdio: "ignore",
            },
          );
          const pid = processHandle.pid;
          const closed = new Promise<{ code: number | null; signal: string | null }>(
            (resolve, reject) => {
              processHandle.on("error", () =>
                reject(new Error("Could not spawn the loopback test process.")),
              );
              processHandle.once("close", (code, signal) => resolve({ code, signal }));
            },
          );
          return { processHandle, pid, closed };
        }),
        ({ processHandle, pid, closed }) =>
          Effect.promise(async () => {
            if (
              pid !== undefined &&
              processHandle.exitCode === null &&
              processHandle.signalCode === null
            ) {
              processHandle.kill();
            }
            await closed.catch(() => undefined);
          }),
      );

      expect(child.pid).toBeGreaterThan(0);
      expect(yield* Effect.promise(() => child.closed)).toEqual({ code: 0, signal: null });
    }),
);

it.live(
  "reserves callback ports exclusively with lease ownership and blocks preview forwarding until release",
  () =>
    Effect.gen(function* () {
      const ordinary = yield* listenFixture((socket) => socket.end("callback fixture"));
      const address = ordinary.address();
      if (!address || typeof address === "string") throw new Error("Fixture has no TCP port.");
      const callbackPort = address.port;

      const context = yield* Layer.build(previewLayer().pipe(Layer.provideMerge(fixtureLayer())));
      const gateway = Context.get(context, ModelGateway.ModelGateway);
      const tunnel = Context.get(context, PreviewTunnel.PreviewTunnel);

      expect(gateway.boundPort()).toBeUndefined();
      expect(gateway.reservedCallbackPorts().size).toBe(0);

      expect(yield* Effect.result(gateway.reserveCallbackPort(0))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ModelGatewayCallbackPortError", reason: "invalid-port" },
      });

      const closedScope = yield* Scope.make();
      yield* Scope.close(closedScope, Exit.void);
      expect(
        yield* gateway
          .reserveCallbackPort(callbackPort)
          .pipe(Scope.provide(closedScope), Effect.result),
      ).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ModelGatewayCallbackPortError", reason: "closed" },
      });

      const firstScope = yield* Scope.make();
      const first = yield* gateway
        .reserveCallbackPort(callbackPort)
        .pipe(Scope.provide(firstScope));
      expect(gateway.boundPort()).toBeUndefined();
      expect(gateway.reservedCallbackPorts().has(callbackPort)).toBe(true);

      // Concurrent reservation on the same port fails while the first lease is active.
      expect(yield* Effect.result(gateway.reserveCallbackPort(callbackPort))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ModelGatewayCallbackPortError", reason: "already-reserved" },
      });

      // Preview tunnel refuses the reserved callback port while active.
      expect(
        yield* Effect.result(tunnel.connect({ port: callbackPort, servedPort: undefined })),
      ).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "PreviewTunnelPortRefusedError", port: callbackPort },
      });

      // Releasing the first lease frees the port; a newer flow takes a fresh lease.
      yield* first.release;
      expect(gateway.reservedCallbackPorts().has(callbackPort)).toBe(false);

      const secondScope = yield* Scope.make();
      const second = yield* gateway
        .reserveCallbackPort(callbackPort)
        .pipe(Scope.provide(secondScope));
      expect(gateway.reservedCallbackPorts().has(callbackPort)).toBe(true);

      // Stale cleanup of the first flow (explicit or scope close) cannot clear the newer lease.
      yield* first.release;
      yield* Scope.close(firstScope, Exit.void);
      expect(gateway.reservedCallbackPorts().has(callbackPort)).toBe(true);

      // Closing the second flow's scope releases the reservation and restores preview forwarding.
      yield* Scope.close(secondScope, Exit.void);
      expect(gateway.reservedCallbackPorts().has(callbackPort)).toBe(false);
      yield* second.release;

      const bytes = yield* Effect.scoped(
        tunnel
          .connect({ port: callbackPort, servedPort: undefined })
          .pipe(Effect.flatMap(({ reader }) => reader.pull)),
      );
      expect(Buffer.concat(bytes.map((chunk) => Buffer.from(chunk))).toString()).toBe(
        "callback fixture",
      );

      // Reservation also refuses collision with the live Codex-facing listener port.
      yield* gateway.acquireGrant(codexGrant);
      const livePort = gateway.boundPort();
      expect(livePort).toBeTypeOf("number");
      expect(yield* Effect.result(gateway.reserveCallbackPort(livePort!))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ModelGatewayCallbackPortError", reason: "already-reserved" },
      });
    }),
);
