// @effect-diagnostics nodeBuiltinImport:off -- This boundary owns a private Node HTTP listener and its sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "@effect/platform-node/NodeStream";
import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ErrorReporter from "effect/ErrorReporter";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { gatewayRoutes, type GatewayRoute } from "./catalog.ts";
import {
  createGatewayRequestBudget,
  gatewayRequestErrors,
  GatewayRequestBufferLimit,
  MAX_GATEWAY_REQUEST_BYTES,
  type GatewayRequestReservation,
} from "./gatewayRequestBody.ts";

const LOOPBACK = "127.0.0.1";
const MAX_UNADMITTED_CONNECTIONS = 32;
const HEADER_DEADLINE = "5 seconds";
const BODY_DEADLINE = "15 seconds";
const MAX_EXCHANGES_PER_GRANT = 2;
const paths = { responses: "/v1/responses", messages: "/v1/messages?beta=true" } as const;
const competingHeaders = ["api-key", "x-api-key", "proxy-authorization"] as const;
const catalogRouteIds = new Set(gatewayRoutes.map((route) => route.id));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type Protocol = keyof typeof paths;
type RouteId = GatewayRoute["id"];

class ModelGatewayGrantError extends Schema.TaggedError<
  ModelGatewayGrantError,
  { readonly brand: unique symbol }
>()("ModelGatewayGrantError", {
  reason: Schema.Literals([
    "bind-failed",
    "closed",
    "credential-unavailable",
    "invalid-grant",
    "startup-blocked",
  ]),
}) {
  override get message() {
    return "Could not acquire a model gateway grant.";
  }
}

class ModelGatewayBodyError extends Schema.TaggedError<
  ModelGatewayBodyError,
  { readonly brand: unique symbol }
>()("ModelGatewayBodyError", {
  reason: Schema.Literals([
    "request-too-large",
    "local-overload",
    "request-body-timeout",
    "unreadable",
  ]),
}) {
  override get message() {
    return "Could not read the model gateway request.";
  }
}

class ModelGatewayCallbackPortError extends Schema.TaggedError<
  ModelGatewayCallbackPortError,
  { readonly brand: unique symbol }
>()("ModelGatewayCallbackPortError", {
  port: Schema.Int,
  reason: Schema.Literals(["invalid-port", "already-reserved", "closed"]),
}) {
  override get message() {
    return this.reason === "already-reserved"
      ? `Port ${this.port} is already reserved by an active model gateway flow.`
      : `Could not reserve model gateway callback port ${this.port}.`;
  }
}

interface GrantSelection {
  readonly instanceId: ProviderInstanceId;
  readonly protocol: Protocol;
  readonly routeIds: readonly RouteId[];
}

interface GrantIdentity {
  readonly instanceId: ProviderInstanceId;
  readonly generation: number;
  readonly routeIds: readonly RouteId[];
}

interface GrantRecord {
  readonly digest: Buffer;
  readonly identity: GrantIdentity;
  readonly protocol: Protocol;
  readonly sockets: Map<NodeNet.Socket, AbortController>;
  readonly revoked: Deferred.Deferred<void>;
  inFlight: number;
}

type GatewayReply = {
  readonly status: number;
  readonly headers?: { readonly "retry-after"?: string };
} & (
  | { readonly kind: "json"; readonly body: unknown }
  | { readonly kind: "sse"; readonly body: Stream.Stream<string, never, Scope.Scope> }
);

export type GatewayHandler = (input: {
  readonly grant: GrantIdentity;
  readonly path: (typeof paths)[Protocol];
  readonly body: Stream.Stream<Uint8Array, ModelGatewayBodyError>;
  readonly declaredLength: number | undefined;
  readonly reservation: GatewayRequestReservation;
}) => Effect.Effect<GatewayReply, ModelGatewayBodyError, Scope.Scope>;

interface ListenerOptions {
  readonly handlers: Readonly<Record<Protocol, GatewayHandler>>;
  readonly startupGuard?: Effect.Effect<void, "unsafe-diagnostics">;
}

export class ModelGateway extends Context.Service<
  ModelGateway,
  {
    readonly acquireGrant: (input: GrantSelection) => Effect.Effect<
      {
        readonly baseUrl: string;
        readonly credential: Redacted.Redacted<string>;
        readonly revoked: Effect.Effect<void>;
      },
      ModelGatewayGrantError,
      Scope.Scope
    >;
    readonly revokeInstance: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly revokeRoutes: (routeIds: readonly RouteId[]) => Effect.Effect<void>;
    readonly boundPort: () => number | undefined;
    readonly reserveCallbackPort: (port: number) => Effect.Effect<
      {
        readonly port: number;
        readonly release: Effect.Effect<void>;
      },
      ModelGatewayCallbackPortError,
      Scope.Scope
    >;
    readonly reservedCallbackPorts: () => ReadonlySet<number>;
  }
>()("t3/gateway/ModelGateway") {}

const problemDetails = {
  400: ["invalid_request_error", "invalid_request_error", "invalid_request", "Invalid request."],
  401: [
    "authentication_error",
    "authentication_error",
    "invalid_api_key",
    "Authentication failed.",
  ],
  403: ["permission_error", "permission_error", "forbidden", "Request forbidden."],
  404: ["invalid_request_error", "not_found_error", "not_found", "Endpoint unavailable."],
  417: [
    "invalid_request_error",
    "invalid_request_error",
    "invalid_expectation",
    "Unsupported request expectation.",
  ],
  429: ["rate_limit_error", "rate_limit_error", "rate_limit_exceeded", "Too many requests."],
  500: ["server_error", "api_error", "gateway_failure", "Gateway request failed."],
  503: ["server_error", "api_error", "gateway_unavailable", "Gateway unavailable."],
} as const;

type ProblemStatus = keyof typeof problemDetails;
type RequestProblem = keyof typeof gatewayRequestErrors;

function problemBody(
  protocol: Protocol,
  [responsesType, messagesType, code, message]: readonly [string, string, string, string],
) {
  return protocol === "messages"
    ? { type: "error", error: { type: messagesType, message } }
    : { error: { type: responsesType, code, message } };
}

function prepareResponse(
  response: NodeHttp.ServerResponse,
  status: number,
  kind: GatewayReply["kind"],
  retryAfter?: string,
) {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new Error("Invalid gateway response status.");
  }
  response.statusCode = status;
  response.sendDate = false;
  response.setHeader("connection", "close");
  response.setHeader("cache-control", "no-store");
  response.setHeader(
    "content-type",
    kind === "sse" ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
  );
  if (
    status === 429 &&
    retryAfter !== undefined &&
    /^[0-9]{1,16}$/.test(retryAfter) &&
    Number.isSafeInteger(Number(retryAfter))
  ) {
    response.setHeader("retry-after", String(Number(retryAfter)));
  } else {
    response.removeHeader("retry-after");
  }
}

function writeProblem(
  response: NodeHttp.ServerResponse,
  protocol: Protocol,
  problem: ProblemStatus | RequestProblem,
) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const [status, ...detail] =
    typeof problem === "number"
      ? ([problem, ...problemDetails[problem]] as const)
      : gatewayRequestErrors[problem];
  prepareResponse(response, status, "json");
  response.end(JSON.stringify(problemBody(protocol, detail)));
}

function refusalProtocol(url: string | undefined): Protocol {
  const pathname = url?.split("?", 1)[0];
  return pathname === "/v1/messages" || pathname?.startsWith("/v1/messages/")
    ? "messages"
    : "responses";
}

function hashCredential(credential: string): Buffer {
  return NodeCrypto.createHash("sha256").update(credential).digest();
}

function authenticate(
  headers: NodeHttp.IncomingMessage["headersDistinct"],
  grants: Set<GrantRecord>,
) {
  const authorization = headers.authorization;
  if (authorization?.length !== 1 || competingHeaders.some((name) => headers[name] !== undefined)) {
    return undefined;
  }
  const credential = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization[0] ?? "")?.[1];
  if (credential === undefined) return undefined;

  const digest = hashCredential(credential);
  let match: GrantRecord | undefined;
  // Scan every live digest so the comparison has no early exit on a match.
  for (const grant of grants) {
    if (NodeCrypto.timingSafeEqual(digest, grant.digest)) match = grant;
  }
  return match;
}

function readBody(request: NodeHttp.IncomingMessage, reservation: GatewayRequestReservation) {
  return NodeStream.fromReadable<Uint8Array, ModelGatewayBodyError>({
    evaluate: () => request,
    chunkSize: 1,
    closeOnDone: false,
    onError: () => new ModelGatewayBodyError({ reason: "unreadable" }),
  }).pipe(
    Stream.mapAccumEffect(
      () => 0,
      (total, chunk) => {
        const next = total + chunk.byteLength;
        if (next > MAX_GATEWAY_REQUEST_BYTES) {
          return Effect.fail(new ModelGatewayBodyError({ reason: "request-too-large" }));
        }
        if (!reservation.grow(next)) {
          return Effect.fail(new ModelGatewayBodyError({ reason: "local-overload" }));
        }
        return Effect.succeed([next, [chunk]]);
      },
    ),
    Stream.interruptWhen(
      Effect.sleep(BODY_DEADLINE).pipe(
        Effect.andThen(Effect.fail(new ModelGatewayBodyError({ reason: "request-body-timeout" }))),
      ),
    ),
  );
}

const writeReply = Effect.fn("ModelGateway.writeReply")(function* (
  response: NodeHttp.ServerResponse,
  reply: GatewayReply,
) {
  prepareResponse(response, reply.status, reply.kind, reply.headers?.["retry-after"]);
  let json: string | undefined;
  if (reply.kind === "sse") {
    // Wait for each write callback to flush before pulling another event.
    yield* Stream.runForEach(reply.body, (chunk) =>
      Effect.callback<void, "write-failed">((resume) => {
        response.write(chunk, (error) => resume(error ? Effect.fail("write-failed") : Effect.void));
      }),
    );
  } else {
    json = yield* encodeJson(reply.body);
  }
  yield* Effect.callback<void>((resume) => {
    response.end(json, () => resume(Effect.void));
  });
});

function privateExecution<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    Effect.withTracerEnabled(false),
    Effect.provideService(Logger.CurrentLoggers, new Set()),
    Effect.provideService(ErrorReporter.CurrentErrorReporters, new Set()),
  );
}

const bind = Effect.fn("ModelGateway.bind")(function* (server: NodeHttp.Server) {
  yield* Effect.callback<void, ModelGatewayGrantError>((resume) => {
    function complete(result: Effect.Effect<void, ModelGatewayGrantError>) {
      server.off("error", onError);
      server.off("listening", onListening);
      resume(result);
    }
    function onError() {
      complete(Effect.fail(new ModelGatewayGrantError({ reason: "bind-failed" })));
    }
    function onListening() {
      complete(Effect.void);
    }

    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen({ host: LOOPBACK, port: 0, exclusive: true });
    } catch {
      onError();
    }
  });
  return yield* Effect.try({
    try: () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing gateway address.");
      return `${LOOPBACK}:${address.port}`;
    },
    catch: () => new ModelGatewayGrantError({ reason: "bind-failed" }),
  });
});

const make = Effect.fn("ModelGateway.make")(function* (options: ListenerOptions) {
  const socketTasks = yield* FiberSet.make<void>();
  const runSocketTask = yield* FiberSet.runtime(socketTasks)();
  const startLock = yield* Semaphore.make(1);
  const stopping = yield* Deferred.make<void>();
  const budget = createGatewayRequestBudget(yield* GatewayRequestBufferLimit);
  const sockets = new Map<
    NodeNet.Socket,
    { headerDeadline: AbortController | undefined; admitted: boolean }
  >();
  const grants = new Set<GrantRecord>();
  const emptyReservedCallbackPorts: ReadonlySet<number> = new Set();
  const callbackReservations = new Map<number, symbol>();
  const reservedCallbackPortSet = new Set<number>();
  let unadmittedConnections = 0;
  let authority: string | undefined;
  let closing = false;
  let generation = 0;

  function endGrant(grant: GrantRecord) {
    if (!grants.delete(grant)) return;
    grant.digest.fill(0);
    for (const [socket, controller] of grant.sockets) {
      socket.destroy();
      controller.abort();
    }
    Deferred.doneUnsafe(grant.revoked, Exit.void);
  }

  function onRequest(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    const socket = request.socket;
    request.on("error", () => {});
    response.on("error", () => socket.destroy());
    const connection = sockets.get(socket);
    if (closing || connection?.headerDeadline === undefined) {
      socket.destroy();
      return;
    }
    // One request per socket lets revocation close exactly the grant's connections.
    connection.headerDeadline.abort();
    connection.headerDeadline = undefined;

    const protocol = refusalProtocol(request.url);
    const path = paths[protocol];
    const headers = request.headersDistinct;
    if (authority === undefined || headers.host?.length !== 1 || headers.host[0] !== authority) {
      return writeProblem(response, protocol, 400);
    }
    if (headers.origin !== undefined || headers.cookie !== undefined) {
      return writeProblem(response, protocol, 403);
    }
    if (request.method !== "POST" || request.url !== path || headers.upgrade !== undefined) {
      return writeProblem(response, protocol, 404);
    }
    const grant = authenticate(headers, grants);
    if (grant?.protocol !== protocol) return writeProblem(response, protocol, 401);
    if (grant.inFlight >= MAX_EXCHANGES_PER_GRANT) return writeProblem(response, protocol, 429);
    const declared = headers["content-length"]?.[0];
    const declaredLength = declared === undefined ? undefined : Number(declared);
    if (declaredLength !== undefined && declaredLength > MAX_GATEWAY_REQUEST_BYTES) {
      return writeProblem(response, protocol, "request-too-large");
    }
    if (
      headers["content-encoding"]?.some(
        (value) => value !== "" && value.toLowerCase() !== "identity",
      )
    ) {
      return writeProblem(response, protocol, "unsupported-content-encoding");
    }
    const expect = headers.expect;
    if (
      expect !== undefined &&
      (expect.length !== 1 || expect[0]?.toLowerCase() !== "100-continue")
    ) {
      return writeProblem(response, protocol, 417);
    }
    const reservation = budget.reserve(declaredLength ?? 0);
    if (reservation === undefined) return writeProblem(response, protocol, "local-overload");

    const controller = new AbortController();
    connection.admitted = true;
    unadmittedConnections--;
    grant.inFlight++;
    grant.sockets.set(socket, controller);
    socket.once("close", () => {
      grant.sockets.delete(socket);
      controller.abort();
    });

    runSocketTask(
      privateExecution(
        Effect.scoped(
          Effect.gen(function* () {
            if (expect !== undefined) response.writeContinue();
            const reply = yield* options.handlers[protocol]({
              grant: grant.identity,
              path,
              body: readBody(request, reservation),
              declaredLength,
              reservation,
            });
            yield* writeReply(response, reply);
          }),
        ),
      ).pipe(
        Effect.catchTags({
          ModelGatewayBodyError: ({ reason }) =>
            Effect.sync(() => {
              reservation.release();
              writeProblem(response, protocol, reason === "unreadable" ? 400 : reason);
            }),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => {
            if (!socket.destroyed) writeProblem(response, protocol, 500);
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            reservation.release();
            grant.inFlight--;
          }),
        ),
        Effect.ignoreCause,
      ),
      { signal: controller.signal },
    );
  }

  // The socket deadline replaces Node's periodic header/body timeout checks.
  const server = NodeHttp.createServer(
    { requireHostHeader: false, headersTimeout: 0, requestTimeout: 0 },
    onRequest,
  );
  // Node must preserve duplicates inside its bounded HTTP header buffer.
  server.maxHeadersCount = 0;
  server.on("error", () => {});
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("checkContinue", onRequest);
  server.on("checkExpectation", onRequest);
  server.on("connection", (socket) => {
    socket.on("error", () => {});
    if (closing || unadmittedConnections >= MAX_UNADMITTED_CONNECTIONS) {
      socket.destroy();
      return;
    }

    const headerDeadline = new AbortController();
    const connection = { headerDeadline, admitted: false };
    sockets.set(socket, connection);
    unadmittedConnections++;
    socket.once("close", () => {
      if (!connection.admitted) unadmittedConnections--;
      headerDeadline.abort();
      sockets.delete(socket);
    });
    runSocketTask(
      Effect.sleep(HEADER_DEADLINE).pipe(
        Effect.andThen(
          Effect.sync(() => {
            socket.destroy();
          }),
        ),
      ),
      { signal: headerDeadline.signal },
    );
  });

  const closeServer = Effect.promise(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closing = true;
      callbackReservations.clear();
      reservedCallbackPortSet.clear();
      yield* Deferred.succeed(stopping, undefined);
      for (const grant of grants) endGrant(grant);
      for (const socket of sockets.keys()) socket.destroy();
      yield* startLock.withPermit(closeServer);
      yield* FiberSet.clear(socketTasks);
    }),
  );

  const start = startLock.withPermit(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (closing) return yield* new ModelGatewayGrantError({ reason: "closed" });
        if (authority !== undefined) return authority;
        const guard = privateExecution(options.startupGuard ?? Effect.void).pipe(
          Effect.catchCause(() =>
            Effect.fail(new ModelGatewayGrantError({ reason: "startup-blocked" })),
          ),
        );
        yield* restore(
          Effect.raceFirst(
            guard,
            Deferred.await(stopping).pipe(
              Effect.andThen(Effect.fail(new ModelGatewayGrantError({ reason: "closed" }))),
            ),
          ),
        );
        if (closing) return yield* new ModelGatewayGrantError({ reason: "closed" });

        // Shutdown waits for the bind to settle before closing the server.
        authority = yield* bind(server).pipe(Effect.onError(() => closeServer));
        return authority;
      }),
    ),
  );

  function releaseGrant(grant: GrantRecord) {
    return Effect.sync(() => endGrant(grant));
  }

  const acquireGrant = Effect.fn("ModelGateway.acquireGrant")(function* (input: GrantSelection) {
    const { instanceId, protocol } = input;
    const routeIds = Object.freeze([...new Set(input.routeIds)]);
    if (
      (protocol !== "responses" && protocol !== "messages") ||
      routeIds.length === 0 ||
      routeIds.some((id) => !catalogRouteIds.has(id))
    ) {
      return yield* new ModelGatewayGrantError({ reason: "invalid-grant" });
    }
    const scope = yield* Effect.scope;
    if (scope.state._tag === "Closed") {
      return yield* new ModelGatewayGrantError({ reason: "closed" });
    }
    const endpoint = yield* start;
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (closing) return yield* new ModelGatewayGrantError({ reason: "closed" });
        const { digest, credential } = yield* Effect.try({
          try: () => {
            const bytes = NodeCrypto.randomBytes(32).toString("base64url");
            return { digest: hashCredential(bytes), credential: Redacted.make(bytes) };
          },
          catch: () => new ModelGatewayGrantError({ reason: "credential-unavailable" }),
        });
        const grant: GrantRecord = {
          digest,
          identity: Object.freeze({ instanceId, generation: ++generation, routeIds }),
          protocol,
          sockets: new Map(),
          revoked: yield* Deferred.make<void>(),
          inFlight: 0,
        };
        grants.add(grant);
        // The scope finalizer retains the digest record only.
        yield* Scope.addFinalizer(scope, releaseGrant(grant));
        if (!grants.has(grant)) return yield* new ModelGatewayGrantError({ reason: "closed" });
        return {
          baseUrl: `http://${endpoint}`,
          credential,
          revoked: Deferred.await(grant.revoked),
        };
      }),
    );
  });

  const revokeInstance = Effect.fn("ModelGateway.revokeInstance")(
    (instanceId: ProviderInstanceId) =>
      Effect.sync(() => {
        for (const grant of grants) {
          if (grant.identity.instanceId === instanceId) endGrant(grant);
        }
      }),
  );

  const revokeRoutes = Effect.fn("ModelGateway.revokeRoutes")((routeIds: readonly RouteId[]) =>
    Effect.sync(() => {
      const revoked = new Set(routeIds);
      for (const grant of grants) {
        if (grant.identity.routeIds.some((id) => revoked.has(id))) endGrant(grant);
      }
    }),
  );

  const boundPort = () => {
    const address = server.address();
    return address !== null && typeof address !== "string" ? address.port : undefined;
  };

  const reserveCallbackPort = Effect.fn("ModelGateway.reserveCallbackPort")(function* (
    port: number,
  ) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return yield* new ModelGatewayCallbackPortError({
        port: Number.isInteger(port) ? port : 0,
        reason: "invalid-port",
      });
    }
    const scope = yield* Effect.scope;
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (closing || scope.state._tag === "Closed") {
          return yield* new ModelGatewayCallbackPortError({ port, reason: "closed" });
        }
        if (boundPort() === port || callbackReservations.has(port)) {
          return yield* new ModelGatewayCallbackPortError({ port, reason: "already-reserved" });
        }
        const lease = Symbol("callback-port");
        callbackReservations.set(port, lease);
        reservedCallbackPortSet.add(port);
        // Lease identity prevents stale cleanup from clearing a newer flow's reservation.
        const release = Effect.sync(() => {
          if (callbackReservations.get(port) !== lease) return;
          callbackReservations.delete(port);
          reservedCallbackPortSet.delete(port);
        });
        yield* Scope.addFinalizer(scope, release);
        if (callbackReservations.get(port) !== lease) {
          return yield* new ModelGatewayCallbackPortError({ port, reason: "closed" });
        }
        return { port, release };
      }),
    );
  });

  const reservedCallbackPorts = (): ReadonlySet<number> =>
    reservedCallbackPortSet.size === 0 ? emptyReservedCallbackPorts : reservedCallbackPortSet;

  return ModelGateway.of({
    acquireGrant,
    revokeInstance,
    revokeRoutes,
    boundPort,
    reserveCallbackPort,
    reservedCallbackPorts,
  });
});

export const layerWith = (options: ListenerOptions) => Layer.effect(ModelGateway, make(options));

const unavailable =
  (protocol: Protocol): GatewayHandler =>
  () =>
    Effect.succeed({ status: 503, kind: "json", body: problemBody(protocol, problemDetails[503]) });

export const layer = layerWith({
  handlers: { responses: unavailable("responses"), messages: unavailable("messages") },
});
