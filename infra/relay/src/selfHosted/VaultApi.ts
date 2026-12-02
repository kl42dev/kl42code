// @effect-diagnostics-next-line nodeBuiltinImport:off -- Only Node's incoming socket request can attest raw headers.
import * as NodeHttp from "node:http";

import {
  WS_CONNECT_VAULT_ERROR_STATUSES,
  WS_CONNECT_VAULT_LIMITS,
  WS_CONNECT_VAULT_PATHS,
  WsConnectVaultAuditQuery,
  WsConnectVaultCreateItem,
  WsConnectVaultEditItem,
  WsConnectVaultId,
  WsConnectVaultItemsQuery,
  WsConnectVaultPurgeItem,
  WsConnectVaultRevealField,
  WsConnectVaultSetArchive,
  WsConnectVaultSpaceQuery,
  type WsConnectVaultError,
  type WsConnectVaultErrorCode,
} from "@t3tools/contracts/wsConnectVault";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NetAddress from "effect/net/NetAddress";

import { readBearer } from "./httpAuth.ts";
import { body, SHORT_BODY_DEADLINE, strictJsonDecoder } from "./httpBody.ts";
import * as LocalAuth from "./LocalAuth.ts";
import {
  makeVaultService,
  VaultServiceError,
  type VaultCommand,
  type VaultServiceOptions,
} from "./VaultService.ts";

export type VaultTransportInput = {
  readonly rawHeaders: ReadonlyArray<string> | undefined;
  readonly peer: string | undefined;
  readonly trustedProxy: NetAddress.IpAddress | undefined;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly installedAppOrigin?: string | undefined;
  readonly method: string;
};

const allowedMethods = ["GET", "POST", "PUT", "PATCH"] as const;
type VaultMethod = (typeof allowedMethods)[number];

const isVaultMethod = (method: string): method is VaultMethod =>
  allowedMethods.some((allowed) => allowed === method);
const allowedHeaders: ReadonlyArray<string> = ["authorization", "content-type"];

type TransportDecision =
  | { readonly kind: "serve"; readonly origin: string | undefined; readonly preflight: boolean }
  | {
      readonly kind: "deny";
      readonly code: "vault_unavailable" | "forbidden";
      readonly origin: string | undefined;
    };

export function decideVaultTransport(input: VaultTransportInput): TransportDecision {
  const { rawHeaders, peer, trustedProxy, allowedOrigins, installedAppOrigin, method } = input;
  const unavailable = { kind: "deny", code: "vault_unavailable", origin: undefined } as const;
  const forbidden = { kind: "deny", code: "forbidden", origin: undefined } as const;
  if (!rawHeaders || rawHeaders.length % 2 !== 0 || !peer || !trustedProxy) return unavailable;
  const actualPeer = NetAddress.ipFromString(peer);
  if (
    Result.isFailure(actualPeer) ||
    !Equal.equals(NetAddress.toCanonical(actualPeer.success), NetAddress.toCanonical(trustedProxy))
  ) {
    return unavailable;
  }

  const occurrences = new Map<string, Array<string>>();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!.toLowerCase();
    const value = rawHeaders[index + 1]!;
    const prior = occurrences.get(name);
    if (prior === undefined) occurrences.set(name, [value]);
    else prior.push(value);
  }
  const protocols = occurrences.get("x-forwarded-proto");
  if (protocols?.length !== 1 || protocols[0] !== "https") return unavailable;

  const origins = occurrences.get("origin");
  const origin = origins?.[0];
  if (origins !== undefined) {
    if (origins.length !== 1 || origin === undefined) return forbidden;
    const url = URL.parse(origin);
    const allowedWebOrigin =
      url?.protocol === "https:" && url.origin === origin && allowedOrigins.includes(origin);
    const allowedAppOrigin = origin === "t3code://app" && installedAppOrigin === origin;
    if (!allowedWebOrigin && !allowedAppOrigin) return forbidden;
  }

  if (method === "OPTIONS") {
    const requestedMethods = occurrences.get("access-control-request-method");
    const requestedHeaders = occurrences.get("access-control-request-headers");
    if (
      origin === undefined ||
      requestedMethods?.length !== 1 ||
      !isVaultMethod(requestedMethods[0]!) ||
      (requestedHeaders !== undefined &&
        (requestedHeaders.length !== 1 ||
          !requestedHeaders[0]!
            .split(",")
            .every((header) => allowedHeaders.includes(header.trim().toLowerCase()))))
    ) {
      return forbidden;
    }
    return { kind: "serve", origin, preflight: true };
  }
  return { kind: "serve", origin, preflight: false };
}

export interface VaultApiOptions extends VaultServiceOptions {
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly installedAppOrigin?: string;
}

const vaultPrefix = /^\/+v1\/+ws-connect\/+vault(?:[/#?;\\]|$)/iu;
const pathEnd = /[?#]/u;
const pathAlias = /[%\\;]|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/u;

function requestPath(url: string) {
  const end = url.search(pathEnd);
  return end === -1 ? url : url.slice(0, end);
}

export function isVaultPath(url: string): boolean {
  const path = requestPath(url);
  if (vaultPrefix.test(path)) return true;
  if (!pathAlias.test(path)) return false;
  const decoded = path
    .replace(/%([0-9a-f]{2})/giu, (_escape, byte: string) =>
      String.fromCharCode(parseInt(byte, 16)),
    )
    .replaceAll("\\", "/");
  if (vaultPrefix.test(decoded)) return true;
  const segments: Array<string> = [];
  for (const rawSegment of decoded.split("/")) {
    const segment = rawSegment.split(";", 1)[0];
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  return vaultPrefix.test(`/${segments.join("/")}`);
}

function hasCanonicalPath(url: string) {
  const path = requestPath(url);
  return path === path.toLowerCase() && !path.endsWith("/") && !pathAlias.test(path);
}

export const absentVault = HttpServerResponse.empty({
  status: 404,
  headers: { "cache-control": "no-store" },
});

function vaultError(code: WsConnectVaultErrorCode, retryAfterSeconds = 60) {
  return HttpServerResponse.jsonUnsafe({ code } satisfies WsConnectVaultError, {
    status: WS_CONNECT_VAULT_ERROR_STATUSES[code],
    headers: {
      ...(code === "invalid_session" ? { "www-authenticate": "Bearer" } : {}),
      ...(code === "rate_limited" ? { "retry-after": String(retryAfterSeconds) } : {}),
    },
  });
}

function vaultResponse(
  response: HttpServerResponse.HttpServerResponse,
  origin: string | undefined,
) {
  return HttpServerResponse.setHeaders(response, {
    "cache-control": "private, no-store",
    vary: "Origin",
    ...(origin === undefined
      ? {}
      : {
          "access-control-allow-origin": origin,
          "access-control-expose-headers": "www-authenticate, retry-after",
        }),
  });
}

const internalError = Effect.logError("WS Connect Vault operation failed").pipe(
  Effect.as(vaultError("internal_error")),
);

const isServiceError = Schema.is(VaultServiceError);
const isIdentityError = Schema.is(LocalAuth.LocalAuthError);

function mapVaultError(error: unknown) {
  if (isServiceError(error))
    return Effect.succeed(error.absent ? absentVault : vaultError(error.code));
  if (isIdentityError(error)) {
    switch (error.code) {
      case "invalid_session":
      case "invalid_input":
      case "request_too_large":
      case "rate_limited":
        return Effect.succeed(vaultError(error.code, error.retryAfterSeconds));
    }
  }
  if (Schema.isSchemaError(error)) return Effect.succeed(vaultError("invalid_input"));
  return internalError;
}

function readQuery<S extends Schema.Decoder<unknown>>(schema: S) {
  const decode = Schema.decodeEffect(schema, { onExcessProperty: "error" });
  return Effect.flatMap(HttpServerRequest.ParsedSearchParams, (query) => {
    const limit = query.limit;
    const archived = query.archived;
    const parsed: Record<string, unknown> = {
      ...query,
      ...(typeof limit === "string" && /^[1-9][0-9]?$/u.test(limit)
        ? { limit: Number(limit) }
        : {}),
      ...(archived === "true" || archived === "false" ? { archived: archived === "true" } : {}),
    };
    return decode(parsed);
  });
}

const noQuery = Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ url }) =>
  url.includes("?") ? Effect.fail(new VaultServiceError({ code: "invalid_input" })) : Effect.void,
);
const spaceQuery = readQuery(WsConnectVaultSpaceQuery);
const itemsQuery = readQuery(WsConnectVaultItemsQuery);
const auditQuery = readQuery(WsConnectVaultAuditQuery);
const spaceParams = HttpRouter.schemaPathParams(Schema.Struct({ spaceId: WsConnectVaultId }));
const itemParams = HttpRouter.schemaPathParams(
  Schema.Struct({ spaceId: WsConnectVaultId, itemId: WsConnectVaultId }),
);
export const readVaultBody = <S extends Schema.Decoder<unknown>>(schema: S) =>
  body(strictJsonDecoder(schema), SHORT_BODY_DEADLINE, {
    limit: WS_CONNECT_VAULT_LIMITS.bodyBytes,
    preserveBom: true,
  });

const createBody = readVaultBody(WsConnectVaultCreateItem);
const editBody = readVaultBody(WsConnectVaultEditItem);
const archiveBody = readVaultBody(WsConnectVaultSetArchive);
const purgeBody = readVaultBody(WsConnectVaultPurgeItem);
const revealBody = readVaultBody(WsConnectVaultRevealField);

const makeVaultHandler = Effect.fn("wsConnect.vaultApi.routes")(function* (
  options: VaultApiOptions,
) {
  const auth = yield* LocalAuth.LocalAuth;
  const service = yield* makeVaultService(options);
  const router = yield* HttpRouter.make;
  const paths = WS_CONNECT_VAULT_PATHS;

  const routeMethods = new Map<(typeof paths)[keyof typeof paths], Array<VaultMethod>>();
  const route = <E, R>(
    method: VaultMethod,
    path: (typeof paths)[keyof typeof paths],
    command: Effect.Effect<VaultCommand, E, R>,
    status = 200,
  ) => {
    const methods = routeMethods.get(path);
    if (methods === undefined) routeMethods.set(path, [method]);
    else methods.push(method);
    return HttpRouter.route(
      method,
      path,
      Effect.gen(function* () {
        const token = yield* readBearer.pipe(Effect.orElseSucceed(() => Redacted.make("")));
        const precheck = method === "GET" ? undefined : yield* Effect.result(auth.session(token));
        const result = yield* precheck?._tag === "Failure"
          ? service.executeRequest(token, Effect.fail(precheck.failure), precheck.failure)
          : service.executeRequest(token, command);
        return result === undefined
          ? HttpServerResponse.empty({ status: 204 })
          : HttpServerResponse.jsonUnsafe(result, { status });
      }).pipe(Effect.catch(mapVaultError)),
    );
  };

  yield* router.addAll([
    route("GET", paths.status, noQuery.pipe(Effect.as({ action: "status" }))),
    route(
      "GET",
      paths.spaces,
      spaceQuery.pipe(Effect.map((query) => ({ action: "list_spaces", query }))),
    ),
    route(
      "GET",
      paths.items,
      Effect.gen(function* () {
        const params = yield* spaceParams;
        const query = yield* itemsQuery;
        return { action: "list_items", ...params, query } as const;
      }),
    ),
    route(
      "GET",
      paths.item,
      Effect.gen(function* () {
        yield* noQuery;
        return { action: "get_item", ...(yield* itemParams) } as const;
      }),
    ),
    route(
      "POST",
      paths.createItem,
      Effect.gen(function* () {
        yield* noQuery;
        const input = yield* createBody;
        return { action: "create", input } as const;
      }),
      201,
    ),
    route(
      "PUT",
      paths.item,
      Effect.gen(function* () {
        yield* noQuery;
        const params = yield* itemParams;
        const input = yield* editBody;
        return { action: "edit", ...params, input } as const;
      }),
    ),
    route(
      "PATCH",
      paths.item,
      Effect.gen(function* () {
        yield* noQuery;
        const params = yield* itemParams;
        const input = yield* archiveBody;
        return { action: "set_archive", ...params, input } as const;
      }),
    ),
    route(
      "POST",
      paths.purgeItem,
      Effect.gen(function* () {
        yield* noQuery;
        const params = yield* itemParams;
        const input = yield* purgeBody;
        return { action: "purge", ...params, input } as const;
      }),
    ),
    route(
      "POST",
      paths.revealField,
      Effect.gen(function* () {
        yield* noQuery;
        const params = yield* itemParams;
        const input = yield* revealBody;
        return { action: "reveal", ...params, input } as const;
      }),
    ),
    route(
      "GET",
      paths.spaceAudit,
      Effect.gen(function* () {
        const params = yield* spaceParams;
        const query = yield* auditQuery;
        return { action: "read_audit", ...params, query } as const;
      }),
    ),
    route(
      "GET",
      paths.adminAudit,
      auditQuery.pipe(Effect.map((query) => ({ action: "read_installation_audit", query }))),
    ),
  ]);
  const withoutAction = (response: HttpServerResponse.HttpServerResponse) =>
    service.checkAvailability.pipe(
      Effect.map((code) =>
        code === "not_found" ? absentVault : code === undefined ? response : vaultError(code),
      ),
      Effect.catch(() => internalError),
    );
  for (const [path, methods] of routeMethods) {
    yield* router.add("OPTIONS", path, (request) => {
      const method = request.headers["access-control-request-method"];
      return withoutAction(
        method !== undefined && isVaultMethod(method) && methods.includes(method)
          ? HttpServerResponse.empty({
              status: 204,
              headers: {
                "access-control-allow-methods": methods.join(", "),
                "access-control-allow-headers": allowedHeaders.join(", "),
              },
            })
          : vaultError("not_found"),
      );
    });
  }
  yield* router.add("*", "/*", withoutAction(vaultError("not_found")));
  const handle = Effect.catch(
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- The router erases its registered error types.
    router.asHttpEffect(),
    (error) =>
      HttpServerError.isHttpServerError(error) && error.reason._tag === "RouteNotFound"
        ? withoutAction(vaultError("not_found"))
        : mapVaultError(error),
  );
  return Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ method, url }) =>
    hasCanonicalPath(url) && (method === "OPTIONS" || isVaultMethod(method))
      ? handle
      : withoutAction(vaultError("not_found")),
  );
});

export const makeVaultApi = Effect.fn("wsConnect.vaultApi.make")(function* (
  options: VaultApiOptions,
  trustedProxy: NetAddress.IpAddress | undefined,
  permits: Semaphore.Semaphore,
) {
  const vault = yield* makeVaultHandler(options);
  return (request: HttpServerRequest.HttpServerRequest) => {
    const source = request.source instanceof NodeHttp.IncomingMessage ? request.source : undefined;
    const admission = decideVaultTransport({
      method: request.method,
      rawHeaders: source?.rawHeaders,
      peer: source?.socket.remoteAddress,
      trustedProxy,
      allowedOrigins: options.allowedOrigins,
      installedAppOrigin: options.installedAppOrigin,
    });

    const complete = (response: HttpServerResponse.HttpServerResponse) => {
      if (response === absentVault) return response;
      const secured = vaultResponse(response, admission.origin);
      return response.status >= 400 && request.method !== "GET" && request.method !== "OPTIONS"
        ? HttpServerResponse.setHeader(secured, "connection", "close")
        : secured;
    };
    if (admission.kind === "deny") return Effect.succeed(complete(vaultError(admission.code)));
    const admitted = vault.pipe(Effect.map(complete));
    return permits
      .withPermitsIfAvailable(1)(admitted)
      .pipe(
        Effect.map(Option.getOrElse(() => complete(vaultError("rate_limited")))),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          () => internalError.pipe(Effect.map(complete)),
        ),
        Effect.withTracerEnabled(false),
      );
  };
});
