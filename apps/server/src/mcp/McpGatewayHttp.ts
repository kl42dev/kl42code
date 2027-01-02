// Serves /mcp/up/<name>. HTTP servers get the request bytes as sent, except Antigravity's quoted
// argument keys, with the configured headers added on this last hop. Command servers get the
// same session check before their JSON-RPC is bridged to stdio.
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { transportErrorCode, UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSettings from "../serverSettings.ts";
import { mayHoldQuotedKeys, unwrapQuotedArgumentKeys } from "./antigravityToolCall.ts";
import * as McpGateway from "./McpGateway.ts";
import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import * as AgentTools from "./resolveAgentTools.ts";
import { variableRecord } from "./StdioMcp.ts";
import { isTeamHost } from "./teamHostMcp.ts";

/** JSON-RPC requests are small; a body past this is not one an MCP client sends. */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const SESSION_HEADER = "mcp-session-id";

const isForwardedRequestHeader = (name: string) =>
  name === "accept" ||
  name === "content-type" ||
  name === "last-event-id" ||
  // mcp-protocol-version and the per-message headers of newer protocols; the session id is
  // checked against the route first.
  (name.startsWith("mcp-") && name !== SESSION_HEADER);

const isForwardedResponseHeader = (name: string) =>
  name === "content-type" || name.startsWith("mcp-");

const refuse = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, message },
    { status, headers: { "cache-control": "no-store" } },
  );

class RequestTooLarge {
  readonly _tag = "RequestTooLarge";
}

/** Reads at most `MAX_REQUEST_BYTES`, whatever Content-Length claims. */
const readBounded = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) =>
        Effect.suspend(() => {
          size += chunk.byteLength;
          if (size > MAX_REQUEST_BYTES) return Effect.fail(new RequestTooLarge());
          chunks.push(chunk);
          return Effect.void;
        }),
      ),
      Effect.map(() => {
        const body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return body;
      }),
    );
  });

const makeHandler = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const gateway = yield* McpGateway.McpGateway;
  const agentTools = yield* AgentTools.AgentTools;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const client = yield* HttpClient.HttpClient;

  /**
   * Whether current settings still give the thread this server at the routed configuration, and
   * neither a team enrollment nor an administrator's policy withholds it. Anything unreadable
   * refuses.
   */
  const stillAllowed = Effect.fn("McpGatewayHttp.stillAllowed")(
    function* (threadId: ThreadId, routed: Parameters<typeof gatewayStillAllows>[2]) {
      if ((yield* agentTools.withheld) !== undefined) return false;
      const current = yield* settings.getSettings;
      const thread = yield* projections.findThread(threadId);
      return gatewayStillAllows(
        current,
        thread?.deletedAt === null ? thread : null,
        routed,
        settings.managedPolicy,
      );
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.empty({ status: 400 });
    const name = url.value.pathname.slice(McpGateway.MCP_GATEWAY_PATH_PREFIX.length);
    if (name.length === 0 || name.includes("/")) return HttpServerResponse.empty({ status: 404 });
    const method = request.method;
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST, DELETE" } });
    }

    // Only a provider session's own credential: outside MCP clients and linked environments
    // authenticate to /mcp, never to a user's servers.
    const bearer = parseBearerToken(request) ?? "";
    const scope = yield* registry.resolve(bearer);
    if (scope === undefined) {
      yield* Effect.logWarning("mcp-gateway.refused", { server: name, reason: "credential" });
      return HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_mcp_credential",
          message: "A valid T3 Code MCP credential is required.",
        },
        {
          status: 401,
          headers: {
            "cache-control": "no-store",
            "www-authenticate": 'Bearer error="invalid_token"',
          },
        },
      );
    }
    const { threadId, providerSessionId } = scope.thread;
    const route = yield* gateway.resolve(scope, name);
    const routed =
      route === undefined ? undefined : "upstream" in route ? route.upstream : route.server;
    if (route === undefined || routed === undefined || !(yield* stillAllowed(threadId, routed))) {
      yield* Effect.logWarning("mcp-gateway.refused", {
        threadId,
        server: route === undefined ? "unknown" : routed?.name,
        reason: route === undefined ? "not_routed" : "not_allowed",
      });
      return HttpServerResponse.empty({ status: 404 });
    }

    // An upstream session belongs to the credential it was created for; an unknown one is
    // answered as expired, so the agent starts its own.
    const sessionId = request.headers[SESSION_HEADER];
    if (sessionId !== undefined && route.kind === "http" && !route.ownsSession(sessionId)) {
      return HttpServerResponse.empty({ status: 404 });
    }

    let body: Uint8Array | undefined;
    if (method === "POST") {
      const declared = Number(request.headers["content-length"] ?? "0");
      if (declared > MAX_REQUEST_BYTES) return HttpServerResponse.empty({ status: 413 });
      const read = yield* readBounded(request).pipe(
        Effect.asSome,
        Effect.catchTags({ RequestTooLarge: () => Effect.succeedNone }),
      );
      if (Option.isNone(read)) return HttpServerResponse.empty({ status: 413 });
      body = read.value;
      if (mayHoldQuotedKeys(body)) {
        const instances = deriveProviderInstanceConfigMap(yield* settings.getSettings);
        if (instances[scope.thread.providerInstanceId]?.driver === "antigravity") {
          body = unwrapQuotedArgumentKeys(body);
        }
      }
    }

    /**
     * Authorization as of now, checked right before anything leaves T3: the credential still
     * resolves to this session, the route is still current, and settings still allow it.
     */
    const authorized = Effect.gen(function* () {
      const current = yield* registry.resolve(bearer);
      return (
        current?.thread.providerSessionId === providerSessionId &&
        current.thread.threadId === threadId &&
        (yield* route.active) &&
        (yield* stillAllowed(threadId, routed))
      );
    });
    const revokedResponse = HttpServerResponse.empty({ status: 404 });
    /** Runs `work` unless the route ends first; undefined when it did. */
    const whileRouted = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.raceFirst(
        route.active.pipe(
          Effect.flatMap((active) =>
            active ? work.pipe(Effect.map((value) => ({ value }))) : Effect.undefined,
          ),
        ),
        route.ended.pipe(Effect.as(undefined)),
      );

    if (!(yield* authorized)) return revokedResponse;
    if (route.kind === "command") {
      const answered = yield* whileRouted(route.route.handle(method, sessionId, body, route.ended));
      return answered === undefined ? revokedResponse : answered.value;
    }

    const { upstream } = route;
    // Checked again here: nothing configured may reach an address the policy refuses.
    const destination = parseCredentialDestination(upstream.transport.url);
    if (destination === undefined) return revokedResponse;
    const forwarded: Record<string, string> = {};
    for (const [header, value] of Object.entries(request.headers)) {
      if (value !== undefined && isForwardedRequestHeader(header)) forwarded[header] = value;
    }
    if (sessionId !== undefined) forwarded[SESSION_HEADER] = sessionId;
    let outgoing = HttpClientRequest.make(method)(destination).pipe(
      // The agent's own Authorization is T3's credential and stops here. The configured headers,
      // secrets included, are added only now.
      HttpClientRequest.setHeaders({
        ...forwarded,
        ...variableRecord(upstream.transport.headers),
      }),
    );
    if (body !== undefined) {
      outgoing = HttpClientRequest.bodyUint8Array(
        outgoing,
        body,
        request.headers["content-type"] ?? "application/json",
      );
    }
    // Scoped to this request, so an agent that hangs up cancels the upstream call too.
    const sent = yield* whileRouted(
      HttpClient.withScope(client)
        .execute(outgoing)
        .pipe(
          // A redirect would carry the headers to an address nobody configured.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          // Span attributes would record the upstream URL.
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        ),
    );
    if (sent === undefined) return revokedResponse;
    const response = sent.value;
    if (response.status >= 300 && response.status < 400) {
      yield* Effect.logWarning("mcp-gateway.refused", {
        threadId,
        server: name,
        reason: "upstream_redirect",
      });
      return refuse(502, "mcp_upstream_redirect", `${name} answered with a redirect.`);
    }
    if (!(yield* route.active)) return revokedResponse;
    const issued = response.headers[SESSION_HEADER];
    if (issued !== undefined && response.status < 300) route.claimSession(issued);
    if (method === "DELETE" && sessionId !== undefined && response.status < 300) {
      route.dropSession(sessionId);
    }
    const headers: Record<string, string> = {
      // Event streams must reach the agent as they arrive, not after compression buffers them.
      "cache-control": "no-store, no-transform",
    };
    for (const [header, value] of Object.entries(response.headers)) {
      if (value !== undefined && isForwardedResponseHeader(header)) headers[header] = value;
    }
    return HttpServerResponse.stream(
      // Revoking the credential or changing settings ends a stream already open.
      response.stream.pipe(Stream.interruptWhen(route.ended)),
      {
        status: response.status,
        headers,
        ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
      },
    );
  }).pipe(
    Effect.catch((cause) => {
      const code = transportErrorCode(cause);
      return Effect.logWarning("mcp-gateway.upstream-failed", {
        cause:
          typeof cause === "object" && cause !== null && "_tag" in cause ? cause._tag : "unknown",
        ...(code === undefined ? {} : { code }),
      }).pipe(
        Effect.as(
          code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)
            ? refuse(
                502,
                "mcp_upstream_untrusted_certificate",
                "The MCP server's certificate isn't trusted on this machine.",
              )
            : refuse(502, "mcp_upstream_unreachable", "The MCP server couldn't be reached."),
        ),
      );
    }),
  );
});

/**
 * Settings changes end open relays; their next request is checked against the new settings.
 * A team enrollment ends every route and stops every command at once.
 */
const layerPolicyWatch = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
    const gateway = yield* McpGateway.McpGateway;
    yield* settings.streamChanges.pipe(
      Stream.runForEach(() => gateway.policyChanged),
      Effect.forkScoped,
    );
    yield* enrollments.changes.pipe(
      Stream.runForEach(() =>
        isTeamHost(enrollments).pipe(
          Effect.flatMap((shared) => (shared ? gateway.revokeAll : Effect.void)),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);

export const layer = Layer.mergeAll(
  Layer.unwrap(
    makeHandler.pipe(
      Effect.map((handler) =>
        HttpRouter.add("*", `${McpGateway.MCP_GATEWAY_PATH_PREFIX}*`, handler),
      ),
    ),
  ),
  layerPolicyWatch,
).pipe(
  // Its own fetch client: redirect handling above depends on it.
  Layer.provide(FetchHttpClient.layer),
);
