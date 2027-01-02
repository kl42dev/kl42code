// @effect-diagnostics nodeBuiltinImport:off - Synchronous SHA-256 for cwd-scoped stdio fingerprints.
import * as NodeCrypto from "node:crypto";

// Agents reach every MCP server the user configured through T3's own endpoint, /mcp/up/<name>
// for HTTP servers and /mcp/up/~<digest> for commands. Provider config holds only that URL and
// the session's T3 credential; T3 adds the upstream's headers on the last hop (McpGatewayHttp).
import type {
  McpServerTransport,
  ProjectId,
  ProviderInstanceId,
  ResolvedMcpServer,
  ThreadId,
} from "@t3tools/contracts";
import type {
  McpProviderSessionConfig,
  McpUserServers,
  McpUserServer,
} from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as CommandRelay from "./CommandRelay.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import * as AgentTools from "./resolveAgentTools.ts";
import type { SharedStdioRoute, StdioServer } from "./StdioMcp.ts";

export const MCP_GATEWAY_PATH_PREFIX = "/mcp/up/";

type McpHttpTransport = Extract<McpServerTransport, { readonly type: "http" }>;

interface McpGatewayUpstream {
  readonly name: string;
  /** As configured, secrets and references filled in. Never leaves this process. */
  readonly transport: McpHttpTransport;
}

interface CommandRoute {
  readonly server: StdioServer;
  readonly route: SharedStdioRoute;
}

/** What one session credential may reach. Two live sessions of one thread each hold their own. */
interface Binding {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly http: ReadonlyMap<string, McpGatewayUpstream>;
  readonly commands: ReadonlyMap<string, CommandRoute>;
  /** Upstream MCP session ids each HTTP server issued to this credential. */
  readonly sessions: Map<string, Set<string>>;
  /** Done once the binding is replaced or revoked; open relays end with it. */
  readonly revoked: Deferred.Deferred<void>;
}

interface McpGatewayRouteInput {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** The provider session credential the routed URLs are issued for. */
  readonly credentialId: string;
  /** T3's own MCP endpoint, `…/mcp`, as the session reaches it. */
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly projectId: ProjectId | null;
  /** Where the thread's command servers run. */
  readonly cwd: string;
}

/** The thread a session is prepared for, as far as its servers depend on it. */
interface McpGatewayThread {
  readonly projectId: ProjectId | null;
  readonly toolOverrides?: Parameters<AgentTools.AgentTools["Service"]["resolve"]>[0]["overrides"];
}

interface McpGatewayPrepareInput {
  readonly session: Pick<
    McpProviderSessionConfig,
    "threadId" | "providerInstanceId" | "providerSessionId" | "endpoint" | "authorizationHeader"
  >;
  readonly thread: McpGatewayThread;
  readonly cwd: string;
  /** Servers the project's Library already gives this session, by name. */
  readonly libraryServers: ReadonlySet<string>;
  /** Set for a provider that cannot take servers; none is routed and the reason is kept. */
  readonly unsupported?: string | undefined;
}

/** A Library server and a settings server share a name; neither is picked silently. */
export class McpServerNameConflictError extends Schema.TaggedError<McpServerNameConflictError>()(
  "McpServerNameConflictError",
  { names: Schema.Array(Schema.String) },
) {
  override get message(): string {
    const listed = this.names.map((name) => `"${name}"`).join(", ");
    return `Cannot start the session: MCP server ${listed} is defined both in the project's Library and in settings. Rename one of them, or switch one off.`;
  }
}

interface McpGatewayHttpRoute {
  readonly kind: "http";
  readonly upstream: McpGatewayUpstream;
  /** Completes when the route stops being authorized: revoked, replaced, or policy changed. */
  readonly ended: Effect.Effect<void>;
  /** False once `ended` has completed. */
  readonly active: Effect.Effect<boolean>;
  readonly ownsSession: (sessionId: string) => boolean;
  readonly claimSession: (sessionId: string) => void;
  readonly dropSession: (sessionId: string) => void;
}

interface McpGatewayCommandRoute extends CommandRoute {
  readonly kind: "command";
  readonly ended: Effect.Effect<void>;
  readonly active: Effect.Effect<boolean>;
}

export class McpGateway extends Context.Service<
  McpGateway,
  {
    /**
     * Records what the credential may reach and returns the servers as the agent gets them:
     * T3 addresses only. Replaces what the same credential was given before.
     */
    readonly route: (input: McpGatewayRouteInput) => Effect.Effect<ReadonlyArray<McpUserServer>>;
    /** Resolves the thread's servers from settings and routes them for the session's credential. */
    readonly prepare: (
      input: McpGatewayPrepareInput,
    ) => Effect.Effect<McpUserServers | undefined, McpServerNameConflictError>;
    /** What `prepare` would give the thread now; a session prepared with another one is stale. */
    readonly fingerprint: (thread: McpGatewayThread, cwd?: string) => Effect.Effect<string>;
    /** The route a session credential holds to a server; undefined refuses the request. */
    readonly resolve: (
      scope: McpThreadInvocationScope,
      name: string,
    ) => Effect.Effect<McpGatewayHttpRoute | McpGatewayCommandRoute | undefined>;
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    /** Ends every route and stops every command, such as when a team is enrolled on this host. */
    readonly revokeAll: Effect.Effect<void>;
    /** Ends open relays; each next request is checked against the settings as they are now. */
    readonly policyChanged: Effect.Effect<void>;
  }
>()("t3/mcp/McpGateway") {}

const make = Effect.gen(function* () {
  const relay = yield* CommandRelay.CommandRelay;
  const agentTools = yield* AgentTools.AgentTools;
  const bindings = yield* Ref.make(new Map<string, Binding>());
  const policyEpoch = yield* Ref.make(yield* Deferred.make<void>());

  const end = (binding: Binding) => Deferred.succeed(binding.revoked, undefined);

  /** Removes bindings matching `drop`, ends their relays and lets go of their commands. */
  const removeWhere = (drop: (credentialId: string, binding: Binding) => boolean) =>
    Ref.modify(bindings, (map) => {
      const removed: Array<readonly [string, Binding]> = [];
      const next = new Map(map);
      for (const entry of map) {
        if (!drop(...entry)) continue;
        next.delete(entry[0]);
        removed.push(entry);
      }
      return [removed, removed.length === 0 ? map : next] as const;
    }).pipe(
      Effect.flatMap((removed) =>
        Effect.forEach(
          removed,
          ([credentialId, binding]) =>
            end(binding).pipe(Effect.andThen(relay.release(credentialId))),
          { discard: true },
        ),
      ),
    );

  const route = Effect.fn("McpGateway.route")(function* (input: McpGatewayRouteInput) {
    const http = new Map<string, McpGatewayUpstream>();
    const commands = new Map<string, CommandRoute>();
    const servers: Array<McpUserServer> = [];
    for (const server of input.servers) {
      const { name, transport } = server;
      if (transport.type === "http") {
        // Settings refuse such a URL on write; a reference can still expand into one.
        if (parseCredentialDestination(transport.url) === undefined) continue;
        http.set(name, { name, transport });
        servers.push({
          name,
          url: `${input.endpoint}/up/${name}`,
          authorizationHeader: input.authorizationHeader,
        });
        continue;
      }
      const command = { name, transport };
      const { id, route } = yield* relay.acquire({
        holder: input.credentialId,
        server: command,
        eager: server.eager === true,
        projectId: input.projectId,
        cwd: input.cwd,
      });
      commands.set(id, { server: command, route });
      servers.push({
        name,
        url: `${input.endpoint}/up/${id}`,
        authorizationHeader: input.authorizationHeader,
      });
    }
    const binding: Binding = {
      threadId: input.threadId,
      providerInstanceId: input.providerInstanceId,
      http,
      commands,
      sessions: new Map(),
      revoked: yield* Deferred.make<void>(),
    };
    const previous = yield* Ref.modify(bindings, (map) => [
      map.get(input.credentialId),
      new Map(map).set(input.credentialId, binding),
    ]);
    if (previous !== undefined) yield* end(previous);
    // After the new routes are held, so a command both bindings use keeps its process.
    yield* relay.release(input.credentialId, new Set(commands.keys()));
    return servers;
  });

  const resolve = Effect.fn("McpGateway.resolve")(function* (
    scope: McpThreadInvocationScope,
    name: string,
  ) {
    // Only the credential the routes were issued for: another session of the same thread, or a
    // credential the thread has since replaced, reaches nothing.
    const binding = (yield* Ref.get(bindings)).get(scope.thread.providerSessionId);
    if (binding === undefined || binding.threadId !== scope.thread.threadId) return undefined;
    const epoch = yield* Ref.get(policyEpoch);
    const lifetime = {
      ended: Effect.raceFirst(Deferred.await(binding.revoked), Deferred.await(epoch)),
      active: Effect.all([Deferred.isDone(binding.revoked), Deferred.isDone(epoch)]).pipe(
        Effect.map((done) => !done.some(Boolean)),
      ),
    };
    if (name.startsWith("~")) {
      const command = binding.commands.get(name);
      return command === undefined
        ? undefined
        : ({ kind: "command", ...command, ...lifetime } satisfies McpGatewayCommandRoute);
    }
    const upstream = binding.http.get(name);
    if (upstream === undefined) return undefined;
    const sessions = binding.sessions.get(name) ?? new Set<string>();
    binding.sessions.set(name, sessions);
    return {
      kind: "http",
      upstream,
      ...lifetime,
      ownsSession: (sessionId: string) => sessions.has(sessionId),
      claimSession: (sessionId: string) => void sessions.add(sessionId),
      dropSession: (sessionId: string) => void sessions.delete(sessionId),
    } satisfies McpGatewayHttpRoute;
  });

  const resolveTools = (thread: McpGatewayThread) =>
    agentTools.resolve({ projectId: thread.projectId, overrides: thread.toolOverrides });
  const fingerprintFor = (tools: AgentTools.ResolvedAgentTools, cwd: string | undefined) =>
    tools.fingerprint === "" ||
    cwd === undefined ||
    !tools.servers.some((server) => server.transport.type === "stdio")
      ? tools.fingerprint
      : NodeCrypto.createHash("sha256")
          .update(JSON.stringify([tools.fingerprint, cwd]))
          .digest("hex");

  const prepare = Effect.fn("McpGateway.prepare")(function* (input: McpGatewayPrepareInput) {
    const { session } = input;
    const tools = yield* resolveTools(input.thread);
    if (tools.servers.length === 0) {
      yield* removeWhere((credentialId) => credentialId === session.providerSessionId);
      return undefined;
    }
    const names = tools.servers.map((server) => server.name);
    const fingerprint = fingerprintFor(tools, input.cwd);
    if (input.unsupported !== undefined) {
      yield* removeWhere((credentialId) => credentialId === session.providerSessionId);
      return { servers: [], fingerprint, unavailable: { reason: input.unsupported, names } };
    }
    const conflicts = names.filter((name) => input.libraryServers.has(name));
    if (conflicts.length > 0) return yield* new McpServerNameConflictError({ names: conflicts });
    const servers = yield* route({
      threadId: session.threadId,
      providerInstanceId: session.providerInstanceId,
      credentialId: session.providerSessionId,
      endpoint: session.endpoint,
      authorizationHeader: session.authorizationHeader,
      servers: tools.servers,
      projectId: input.thread.projectId,
      cwd: input.cwd,
    });
    return { servers, fingerprint };
  });

  return McpGateway.of({
    route,
    prepare,
    fingerprint: Effect.fn("McpGateway.fingerprint")(function* (thread, cwd) {
      return fingerprintFor(yield* resolveTools(thread), cwd);
    }),
    resolve,
    revokeCredential: Effect.fn("McpGateway.revokeCredential")(function* (credentialId: string) {
      yield* removeWhere((candidate) => candidate === credentialId);
    }),
    forgetThread: Effect.fn("McpGateway.forgetThread")(function* (threadId: ThreadId) {
      yield* removeWhere((_, binding) => binding.threadId === threadId);
    }),
    revokeAll: removeWhere(() => true).pipe(Effect.andThen(relay.closeAll)),
    policyChanged: Effect.gen(function* () {
      const fresh = yield* Deferred.make<void>();
      const ended = yield* Ref.getAndSet(policyEpoch, fresh);
      yield* Deferred.succeed(ended, undefined);
    }),
  });
});

export const layer = Layer.effect(McpGateway, make);
