// @effect-diagnostics nodeBuiltinImport:off -- The upstream MCP server is a plain node:http server the gateway reaches over a real socket.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { unwrapQuotedArgumentKeys } from "./antigravityToolCall.ts";
import * as CommandRelay from "./CommandRelay.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpGatewayHttp from "./McpGatewayHttp.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as AgentTools from "./resolveAgentTools.ts";

const MARKER = "gateway-marker-secret";
const T3_ENDPOINT = "https://t3.test/mcp";

interface UpstreamHit {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
}

/** JSON for most calls; the tool `slow` sends one event and holds the stream open. */
const upstream = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly base: string;
        readonly hits: Array<UpstreamHit>;
        /** Resolves when the caller of a held stream goes away. */
        readonly heldClosed: Promise<void>;
        readonly server: NodeHttp.Server;
      }>((resolve) => {
        const hits: Array<UpstreamHit> = [];
        let markClosed: () => void = () => undefined;
        const heldClosed = new Promise<void>((done) => (markClosed = done));
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            const path = request.url ?? "";
            hits.push({ path, headers: request.headers });
            if (path === "/moved") {
              response.writeHead(302, { location: "/elsewhere" });
              return response.end();
            }
            const message = JSON.parse(body) as { id: number; params?: { name?: string } };
            if (message.params?.name === "slow") {
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "tick" })}\n\n`);
              response.on("close", () => markClosed());
              return;
            }
            response.writeHead(200, {
              "content-type": "application/json",
              "mcp-session-id": "upstream-session",
              "set-cookie": "upstream=1",
            });
            response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
          });
        });
        server.listen(0, "127.0.0.1", () =>
          resolve({
            base: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
            hits,
            heldClosed,
            server,
          }),
        );
      }),
  ),
  ({ server }) =>
    Effect.sync(() => {
      server.closeAllConnections();
      server.close();
    }),
);

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const instance = (name: string) => ProviderInstanceId.make(name);

const scopeFor = (
  threadId: ThreadId,
  credentialId: string,
  providerInstanceId = instance("claude"),
): McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("environment-test"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: credentialId,
  thread: { threadId, providerSessionId: credentialId, providerInstanceId },
  client: undefined,
});

const harness = Effect.gen(function* () {
  const { base, hits, heldClosed } = yield* upstream;
  const tokens = new Map<string, McpThreadInvocationScope>([
    ["token-a", scopeFor(threadA, "credential-a")],
    ["token-a2", scopeFor(threadA, "credential-a2", instance("codex"))],
    ["token-b", scopeFor(threadB, "credential-b")],
  ]);
  const team = { enrolled: false };
  const enrollmentChanges = yield* PubSub.unbounded<void>();
  const services: {
    gateway?: McpGateway.McpGateway["Service"];
    settings?: ServerSettings.ServerSettingsService["Service"];
  } = {};
  const layerApp = Layer.merge(
    McpGatewayHttp.layer,
    Layer.effectDiscard(
      Effect.gen(function* () {
        services.gateway = yield* McpGateway.McpGateway;
        services.settings = yield* ServerSettings.ServerSettingsService;
      }),
    ),
  ).pipe(
    Layer.provide(McpGateway.layer),
    Layer.provide(
      Layer.mock(CommandRelay.CommandRelay)({
        release: () => Effect.void,
        closeAll: Effect.void,
      }),
    ),
    Layer.provide(AgentTools.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(
      ServerSettings.layerTest({
        mcpServers: {
          docs: {
            enabled: true,
            transport: {
              type: "http",
              url: `${base}/mcp`,
              headers: [{ name: "X-Api-Key", value: MARKER, sensitive: false }],
            },
          },
          moved: { enabled: true, transport: { type: "http", url: `${base}/moved`, headers: [] } },
        },
      }),
    ),
    Layer.provide(
      Layer.mock(McpSessionRegistry.McpSessionRegistry)({
        resolve: (token) => Effect.sync(() => tokens.get(token)),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: () => Effect.succeed({ deletedAt: null, projectId: null } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(TeamHostEnrollments.TeamHostEnrollments)({
        changes: Stream.fromPubSub(enrollmentChanges),
        current: Effect.sync(() => (team.enrolled ? Option.some({} as never) : Option.none())),
      }),
    ),
    Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    Layer.provide(NodeServices.layer),
  );
  const web = yield* Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(layerApp, { disableLogger: true })),
    ({ dispose }) => Effect.promise(() => dispose()),
  );
  const send = (
    server: string,
    token: string | undefined,
    options: {
      readonly tool?: string;
      readonly headers?: Record<string, string>;
      readonly body?: string;
    } = {},
  ) =>
    Effect.promise(() =>
      web.handler(
        new Request(`${T3_ENDPOINT}/up/${server}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            ...options.headers,
          },
          body:
            options.body ??
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: options.tool ?? "echo" },
            }),
        }),
      ),
    );
  // The first request builds the layers and fills `services`.
  assert.equal((yield* send("docs", undefined)).status, 401);
  const gateway = services.gateway!;
  const settings = services.settings!;
  const prepare = (threadId: ThreadId, credentialId: string, token: string, name = "claude") =>
    gateway.prepare({
      session: {
        threadId,
        providerInstanceId: instance(name),
        providerSessionId: credentialId,
        endpoint: T3_ENDPOINT,
        authorizationHeader: `Bearer ${token}`,
      },
      thread: { projectId: null },
      cwd: process.cwd(),
      libraryServers: new Set(),
    });
  return {
    base,
    hits,
    heldClosed,
    tokens,
    team,
    enrollmentChanges,
    gateway,
    settings,
    send,
    prepare,
  };
});

it.live("gives an agent T3 addresses only and adds the configured header on the last hop", () =>
  Effect.gen(function* () {
    const { base, hits, send, prepare } = yield* harness;
    const routed = yield* prepare(threadA, "credential-a", "token-a");
    assert.deepEqual(routed?.servers, [
      { name: "docs", url: `${T3_ENDPOINT}/up/docs`, authorizationHeader: "Bearer token-a" },
      { name: "moved", url: `${T3_ENDPOINT}/up/moved`, authorizationHeader: "Bearer token-a" },
    ]);
    // Neither the upstream's address nor its header value is in what a provider is configured with.
    assert.notInclude(JSON.stringify(routed), MARKER);
    assert.notInclude(JSON.stringify(routed), base);
    assert.match(routed?.fingerprint ?? "", /^[0-9a-f]{64}$/);

    const response = yield* send("docs", "token-a");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("mcp-session-id"), "upstream-session");
    assert.isNull(response.headers.get("set-cookie"));
    const hit = hits.at(-1);
    assert.equal(hit?.path, "/mcp");
    assert.equal(hit?.headers["x-api-key"], MARKER);
    // T3's credential stops at T3.
    assert.isUndefined(hit?.headers.authorization);
  }).pipe(Effect.scoped),
);

it.live("refuses every caller but the credential the route was issued for", () =>
  Effect.gen(function* () {
    const { hits, tokens, gateway, send, prepare } = yield* harness;
    yield* prepare(threadA, "credential-a", "token-a");
    yield* prepare(threadA, "credential-a2", "token-a2", "codex");
    assert.equal((yield* send("docs", "token-a")).status, 200);
    const reached = hits.length;

    // A linked environment's or an outside client's credential is not a provider session's.
    assert.equal((yield* send("docs", "linked-environment-token")).status, 401);
    // Another thread's credential holds no route to this thread's servers.
    assert.equal((yield* send("docs", "token-b")).status, 404);
    assert.equal(
      (yield* send("docs", "token-a", { headers: { origin: "https://evil.example" } })).status,
      403,
    );
    // An upstream session belongs to the credential that opened it, even within one thread.
    assert.equal(
      (yield* send("docs", "token-a2", { headers: { "mcp-session-id": "upstream-session" } }))
        .status,
      404,
    );
    assert.equal(
      (yield* send("docs", "token-a", { body: "x".repeat(8 * 1024 * 1024 + 1) })).status,
      413,
    );
    assert.equal(hits.length, reached);

    // Two live provider instances of one thread keep separate routes.
    yield* gateway.revokeCredential("credential-a");
    assert.equal((yield* send("docs", "token-a")).status, 404);
    assert.equal((yield* send("docs", "token-a2")).status, 200);
    // A revoked credential no longer resolves at all.
    tokens.delete("token-a2");
    assert.equal((yield* send("docs", "token-a2")).status, 401);
  }).pipe(Effect.scoped),
);

it.live("answers an upstream redirect with an error and never follows it", () =>
  Effect.gen(function* () {
    const { hits, send, prepare } = yield* harness;
    yield* prepare(threadA, "credential-a", "token-a");
    const response = yield* send("moved", "token-a");
    assert.equal(response.status, 502);
    assert.equal(
      ((yield* Effect.promise(() => response.json())) as { error: string }).error,
      "mcp_upstream_redirect",
    );
    assert.deepEqual(
      hits.map((hit) => hit.path),
      ["/moved"],
    );
  }).pipe(Effect.scoped),
);

it.live(
  "fails a session whose Library already has a server of that name and routes none to a provider without support",
  () =>
    Effect.gen(function* () {
      const { gateway, send, prepare } = yield* harness;
      const session = {
        threadId: threadA,
        providerInstanceId: instance("claude"),
        providerSessionId: "credential-a",
        endpoint: T3_ENDPOINT,
        authorizationHeader: "Bearer token-a",
      };
      const input = { session, thread: { projectId: null }, cwd: process.cwd() };
      const conflict = yield* gateway
        .prepare({ ...input, libraryServers: new Set(["docs"]) })
        .pipe(Effect.flip);
      assert.deepEqual(conflict.names, ["docs"]);
      assert.match(
        conflict.message,
        /"docs" is defined both in the project's Library and in settings/,
      );

      yield* prepare(threadA, "credential-a", "token-a");
      const refused = yield* gateway.prepare({
        ...input,
        libraryServers: new Set(),
        unsupported: "This provider does not support MCP servers from settings.",
      });
      assert.deepEqual(refused?.servers, []);
      assert.deepEqual(refused?.unavailable, {
        reason: "This provider does not support MCP servers from settings.",
        names: ["docs", "moved"],
      });
      // The routes the credential held before are gone with it.
      assert.equal((yield* send("docs", "token-a")).status, 404);
    }).pipe(Effect.scoped),
);

const firstChunk = (response: Response) => {
  const reader = response.body!.getReader();
  return Effect.promise(() => reader.read()).pipe(Effect.as(reader));
};

it.live("ends an open stream and refuses the server once settings remove it", () =>
  Effect.gen(function* () {
    const { heldClosed, settings, send, prepare } = yield* harness;
    yield* prepare(threadA, "credential-a", "token-a");
    const reader = yield* firstChunk(yield* send("docs", "token-a", { tool: "slow" }));

    yield* settings.updateSettings({ mcpServers: { docs: null } });
    assert.isTrue((yield* Effect.promise(() => reader.read())).done);
    yield* Effect.promise(() => heldClosed);
    assert.equal((yield* send("docs", "token-a")).status, 404);
  }).pipe(Effect.scoped),
);

it.live("revokes active routes the moment a team is enrolled on the host", () =>
  Effect.gen(function* () {
    const { heldClosed, team, enrollmentChanges, send, prepare } = yield* harness;
    yield* prepare(threadA, "credential-a", "token-a");
    const reader = yield* firstChunk(yield* send("docs", "token-a", { tool: "slow" }));

    team.enrolled = true;
    yield* PubSub.publish(enrollmentChanges, undefined);
    assert.isTrue((yield* Effect.promise(() => reader.read())).done);
    yield* Effect.promise(() => heldClosed);
    assert.equal((yield* send("docs", "token-a")).status, 404);
    // A session prepared while enrolled is given no servers.
    assert.isUndefined(yield* prepare(threadA, "credential-a", "token-a"));
  }).pipe(Effect.scoped),
);

it("unwraps the argument keys Antigravity sends with extra quotes", () => {
  const body = new TextEncoder().encode(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "echo", arguments: { '"text"': "hello" } },
    }),
  );
  assert.deepEqual(JSON.parse(new TextDecoder().decode(unwrapQuotedArgumentKeys(body))).params, {
    name: "echo",
    arguments: { text: "hello" },
  });
});
