// @effect-diagnostics-next-line nodeBuiltinImport:off -- Only Node's incoming socket request can attest raw headers.
import * as NodeHttp from "node:http";

import {
  WS_CONNECT_VAULT_ERROR_STATUSES,
  WS_CONNECT_VAULT_LIMITS,
  WS_CONNECT_VAULT_PATHS,
  WS_CONNECT_VAULT_PREFIX,
  WsConnectVaultAuditQuery,
  WsConnectVaultCreateItem,
  WsConnectVaultEditItem,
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
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as UrlParams from "effect/http/UrlParams";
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

export const isVaultInstalledAppOrigin = (origin: string) =>
  origin === "t3code://app" || origin === "kl42code://app";

export function isVaultWebOrigin(origin: string): boolean {
  const url = URL.parse(origin);
  return url?.protocol === "https:" && url.origin === origin;
}

type TransportDecision =
  | {
      readonly kind: "serve";
      readonly origin: string | undefined;
      readonly preflight: false | VaultMethod;
    }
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
    const allowedWebOrigin = isVaultWebOrigin(origin) && allowedOrigins.includes(origin);
    const allowedAppOrigin = isVaultInstalledAppOrigin(origin) && installedAppOrigin === origin;
    if (!allowedWebOrigin && !allowedAppOrigin) return forbidden;
  }

  if (method === "OPTIONS") {
    const requestedMethods = occurrences.get("access-control-request-method");
    const requestedMethod = requestedMethods?.[0];
    const requestedHeaders = occurrences.get("access-control-request-headers");
    if (
      origin === undefined ||
      requestedMethods?.length !== 1 ||
      requestedMethod === undefined ||
      !isVaultMethod(requestedMethod) ||
      (requestedHeaders !== undefined &&
        (requestedHeaders.length !== 1 ||
          !requestedHeaders[0]!
            .split(",")
            .every((header) => allowedHeaders.includes(header.trim().toLowerCase()))))
    ) {
      return forbidden;
    }
    return { kind: "serve", origin, preflight: requestedMethod };
  }
  return { kind: "serve", origin, preflight: false };
}

export interface VaultApiOptions extends VaultServiceOptions {
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly installedAppOrigin?: string;
}

const schemeAndAuthority = /^[a-z][a-z0-9+.-]*:[/\\]{2}[^/?#\\]*/iu;
const escapeByte = /%([0-9a-f]{2})/giu;
const boundaryPrefix = new RegExp(`${WS_CONNECT_VAULT_PREFIX}(?:[/#?]|$)`, "u");

function nodeRequest(request: HttpServerRequest.HttpServerRequest) {
  return request.source instanceof NodeHttp.IncomingMessage ? request.source : undefined;
}

export function isVaultRequest(request: HttpServerRequest.HttpServerRequest): boolean {
  const rawTarget = nodeRequest(request)?.url ?? request.url;
  let path = rawTarget.split(/[?#]/u, 1)[0]!.replace(schemeAndAuthority, "");
  for (let round = 0; round < 4; round++) {
    const decoded = path.replace(escapeByte, (_escape, byte: string) =>
      String.fromCharCode(Number.parseInt(byte, 16)),
    );
    if (decoded === path) break;
    path = decoded;
  }
  if (/%[0-9a-f]{2}/iu.test(path)) return true;
  const parts = path
    .replace(schemeAndAuthority, "")
    .toLowerCase()
    .replaceAll("\\", "/")
    .split("/")
    .map((part) => part.split(";", 1)[0]!)
    .filter(Boolean);
  const resolved: Array<string> = [];
  const withoutDots: Array<string> = [];
  for (const part of parts) {
    if (part === ".") continue;
    if (part === "..") resolved.pop();
    else {
      withoutDots.push(part);
      resolved.push(part);
    }
  }
  return [resolved, withoutDots].some((segments) => boundaryPrefix.test(`/${segments.join("/")}`));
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
  return (search: string | undefined) => {
    const query = UrlParams.toRecord(UrlParams.fromInput(new URLSearchParams(search)));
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
  };
}

const spaceQuery = readQuery(WsConnectVaultSpaceQuery);
const itemsQuery = readQuery(WsConnectVaultItemsQuery);
const auditQuery = readQuery(WsConnectVaultAuditQuery);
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

const paths = WS_CONNECT_VAULT_PATHS;
type VaultPath = (typeof paths)[keyof typeof paths];
type PathIds<Path extends VaultPath> = {
  readonly [
    Id in "spaceId" | "itemId" as Path extends `${string}:${Id}${string}` ? Id : never
  ]: string;
};
type CommandReader<Path extends VaultPath> = (
  ids: PathIds<Path>,
  search: string | undefined,
) => Effect.Effect<
  VaultCommand,
  Schema.SchemaError | LocalAuth.LocalAuthError,
  HttpServerRequest.HttpServerRequest
>;
const canonicalId = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const optionalQuery = /(?<search>\?(?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[A-Fa-f0-9]{2})+)?/u.source;

function route<Path extends VaultPath>(
  path: Path,
  commands: Partial<Record<VaultMethod, CommandReader<Path>>>,
  { query = false, status = 200 } = {},
) {
  const pathPattern = path
    .split("/")
    .map((segment) =>
      segment.startsWith(":")
        ? `(?<${segment.slice(1)}>${canonicalId})`
        : segment.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&"),
    )
    .join("/");
  const target = new RegExp(`^${pathPattern}${query ? optionalQuery : ""}$`, "u");
  const methods = Object.keys(commands).join(", ");
  return (method: VaultMethod, rawTarget: string) => {
    const command = commands[method];
    if (command === undefined) return undefined;
    const match = target.exec(rawTarget);
    if (match === null) return undefined;
    const { search, ...ids } = match.groups ?? {};
    return { methods, status, read: () => command(ids as PathIds<Path>, search) };
  };
}

const routes = [
  route(paths.status, { GET: () => Effect.succeed({ action: "status" }) }),
  route(
    paths.spaces,
    {
      GET: (_, search) =>
        spaceQuery(search).pipe(Effect.map((query) => ({ action: "list_spaces", query }))),
    },
    { query: true },
  ),
  route(
    paths.items,
    {
      GET: (ids, search) =>
        itemsQuery(search).pipe(Effect.map((query) => ({ action: "list_items", ...ids, query }))),
    },
    { query: true },
  ),
  route(paths.item, {
    GET: (ids) => Effect.succeed({ action: "get_item", ...ids }),
    PUT: (ids) => editBody.pipe(Effect.map((input) => ({ action: "edit", ...ids, input }))),
    PATCH: (ids) =>
      archiveBody.pipe(Effect.map((input) => ({ action: "set_archive", ...ids, input }))),
  }),
  route(
    paths.createItem,
    { POST: () => createBody.pipe(Effect.map((input) => ({ action: "create", input }))) },
    { status: 201 },
  ),
  route(paths.purgeItem, {
    POST: (ids) => purgeBody.pipe(Effect.map((input) => ({ action: "purge", ...ids, input }))),
  }),
  route(paths.revealField, {
    POST: (ids) => revealBody.pipe(Effect.map((input) => ({ action: "reveal", ...ids, input }))),
  }),
  route(
    paths.spaceAudit,
    {
      GET: (ids, search) =>
        auditQuery(search).pipe(Effect.map((query) => ({ action: "read_audit", ...ids, query }))),
    },
    { query: true },
  ),
  route(
    paths.adminAudit,
    {
      GET: (_, search) =>
        auditQuery(search).pipe(
          Effect.map((query) => ({ action: "read_installation_audit", query })),
        ),
    },
    { query: true },
  ),
];

function matchVaultRoute(target: string | undefined, method: string) {
  if (target === undefined || !isVaultMethod(method)) return undefined;
  for (const route of routes) {
    const match = route(method, target);
    if (match !== undefined) return match;
  }
  return undefined;
}

const makeVaultHandler = Effect.fn("wsConnect.vaultApi.routes")(function* (
  options: VaultApiOptions,
) {
  const service = yield* makeVaultService(options);
  const withoutAction = (response: HttpServerResponse.HttpServerResponse) =>
    service.checkAvailability.pipe(
      Effect.map((code) =>
        code === "not_found" ? absentVault : code === undefined ? response : vaultError(code),
      ),
    );
  // The admitted request already disables all Vault spans.
  const handle = Effect.fnUntraced(function* (
    target: string | undefined,
    method: string,
    preflight: boolean,
  ) {
    const selected = matchVaultRoute(target, method);
    if (selected === undefined) return yield* withoutAction(vaultError("not_found"));
    if (preflight) {
      return yield* withoutAction(
        HttpServerResponse.empty({
          status: 204,
          headers: {
            "access-control-allow-methods": selected.methods,
            "access-control-allow-headers": allowedHeaders.join(", "),
          },
        }),
      );
    }
    const token = yield* readBearer.pipe(Effect.orElseSucceed(() => Redacted.make("")));
    const result = yield* service.executeRequest(token, selected.read(), {
      mutation: method !== "GET",
    });
    return result === undefined
      ? HttpServerResponse.empty({ status: 204 })
      : HttpServerResponse.jsonUnsafe(result, { status: selected.status });
  }, Effect.catch(mapVaultError));
  return { handle, checkAvailability: service.checkAvailability };
});

export const makeVaultApi = Effect.fn("wsConnect.vaultApi.make")(function* (
  options: VaultApiOptions,
  trustedProxy: NetAddress.IpAddress | undefined,
  permits: Semaphore.Semaphore,
) {
  const vault = yield* makeVaultHandler(options);
  const transport = (request: HttpServerRequest.HttpServerRequest) => {
    const source = nodeRequest(request);
    const method = source?.method ?? request.method;
    const decision = decideVaultTransport({
      method,
      rawHeaders: source?.rawHeaders,
      peer: source?.socket.remoteAddress,
      trustedProxy,
      allowedOrigins: options.allowedOrigins,
      installedAppOrigin: options.installedAppOrigin,
    });
    return { source, method, decision };
  };

  const handle = (request: HttpServerRequest.HttpServerRequest) => {
    const { source, method, decision } = transport(request);
    const complete = (response: HttpServerResponse.HttpServerResponse) => {
      if (response === absentVault) return response;
      const secured = vaultResponse(response, decision.origin);
      return response.status >= 400 && method !== "GET" && method !== "OPTIONS"
        ? HttpServerResponse.setHeader(secured, "connection", "close")
        : secured;
    };
    if (decision.kind === "deny") return Effect.succeed(complete(vaultError(decision.code)));
    const admitted = vault
      .handle(source?.url, decision.preflight || method, decision.preflight !== false)
      .pipe(Effect.map(complete));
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

  const advertises = (request: HttpServerRequest.HttpServerRequest) => {
    const { decision } = transport(request);
    if (decision.kind !== "serve" || decision.preflight !== false) return Effect.succeed(false);
    return vault.checkAvailability.pipe(
      Effect.map((code) => code === undefined),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () => Effect.succeed(false),
      ),
      Effect.withTracerEnabled(false),
    );
  };
  return { handle, advertises };
});
