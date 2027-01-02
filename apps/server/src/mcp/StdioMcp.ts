// A command (stdio) MCP server T3 starts once and serves to every agent that may use it, over
// T3's own HTTP endpoint. T3 is the process's only MCP client; agents get sessions of their own.
import type { McpServerTransport } from "@t3tools/contracts";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import type * as LaunchedChild from "../process/launchedChild.ts";
import type * as SpawnWorker from "../process/SpawnWorker.ts";
import { windowsKillJob, type WindowsKillJob } from "../process/windowsJob.ts";

const fields = Schema.Record(Schema.String, Schema.Unknown);
const Message = Schema.StructWithRest(
  Schema.Struct({
    method: Schema.optionalKey(Schema.String),
    id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
    params: Schema.optionalKey(fields),
    result: Schema.optionalKey(fields),
    error: Schema.optionalKey(fields),
  }),
  [fields],
);
type Message = typeof Message.Type;
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Message));

/** The lists a saved catalog answers without starting the command. */
const LISTS: ReadonlySet<string> = new Set([
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

export const Catalog = Schema.Struct({
  handshake: Schema.StructWithRest(Schema.Struct({ capabilities: fields }), [fields]),
  pages: Schema.Record(Schema.String, fields),
});
export type Catalog = typeof Catalog.Type;
const parseCatalog = Schema.decodeUnknownOption(Catalog);

export function connectStdio(
  child: ReturnType<LaunchedChild.Spawn | typeof SpawnWorker.spawnPiped>,
  push: (message: Message) => void,
) {
  const pending = new Map<Message["id"], ReturnType<typeof Promise.withResolvers<Message>>>();
  let closed = false;
  let job: WindowsKillJob | undefined;
  if ("killsTree" in child) {
    child.once("spawn", () => {
      if (child.pid) job = windowsKillJob(child.pid);
      if (closed) job?.stop();
    });
  }
  const close = () => {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) request.reject(new Error("MCP server stopped"));
    pending.clear();
    child.stdin?.end();
    // npx can exit before its children. Give the whole group time to clean up after SIGINT.
    const signal = (name: NodeJS.Signals) => {
      try {
        // A Windows tree kill is always forced. Give stdin EOF a chance first.
        if ("killsTree" in child) {
          if (name === "SIGKILL") {
            if (job) job.stop();
            else child.kill(name);
          }
        } else if (child.pid) signalProcessGroup(child.pid, name);
        else child.kill(name);
        return true;
      } catch {
        return false;
      }
    };
    if (signal("SIGINT"))
      Effect.runFork(
        Effect.delay(
          Effect.sync(() => signal("SIGKILL")),
          "2 seconds",
        ),
      );
  };
  // Allow a buffered final reply to drain, but a helper may keep stdout open after a crash.
  child.once("exit", () => {
    if (!closed) Effect.runFork(Effect.delay(Effect.sync(close), "2 seconds"));
  });
  child.once("error", close).once("close", close);
  child.stdin!.on("error", close);
  // Only LF frames MCP messages. JSON strings can contain literal U+2028 and U+2029.
  let partial = "";
  child
    .stdout!.setEncoding("utf8")
    .on("error", close)
    .on("data", (chunk: string) => {
      const lines = chunk.split("\n");
      lines[0] = partial + lines[0];
      partial = lines.pop()!;
      for (const line of lines) {
        const message = Option.getOrUndefined(parse(line));
        if (!message) continue;
        if (message.method !== undefined) push(message);
        else {
          pending.get(message.id)?.resolve(message);
          pending.delete(message.id);
        }
      }
    })
    .on("end", close)
    .on("close", close);
  const send = (message: Message) => {
    if (!closed) child.stdin!.write(JSON.stringify(message) + "\n");
  };
  const ask = async (message: Message, signal?: AbortSignal) => {
    if (signal?.aborted || closed || pending.has(message.id))
      throw new Error("MCP request unavailable");
    const reply = Promise.withResolvers<Message>();
    pending.set(message.id, reply);
    send(message);
    signal?.addEventListener(
      "abort",
      () => {
        if (pending.get(message.id) !== reply) return;
        pending.delete(message.id);
        reply.reject(new Error("MCP request cancelled"));
        send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: message.id },
        });
      },
      { once: true },
    );
    return reply.promise;
  };
  return {
    send,
    ask,
    close,
    get closed() {
      return closed;
    },
  };
}

type Connection = ReturnType<typeof connectStdio>;
export type Connect = (push: (message: Message) => void) => Connection | Promise<Connection>;

export type McpStdioTransport = Extract<McpServerTransport, { readonly type: "stdio" }>;

export interface StdioServer {
  readonly name: string;
  readonly transport: McpStdioTransport;
}

/** Names to values, as a process environment or request headers take them. */
export const variableRecord = (
  variables: ReadonlyArray<{ readonly name: string; readonly value: string }>,
): Record<string, string> => Object.fromEntries(variables.map(({ name, value }) => [name, value]));

/** Where a route keeps what the command last listed, so a later start can wait for a call. */
export interface CatalogStore {
  readonly read: Effect.Effect<Catalog | undefined>;
  readonly save: (catalog: Catalog) => Effect.Effect<void>;
  readonly forget: Effect.Effect<void>;
}

const EXPIRED = HttpServerResponse.empty({ status: 404 });
const encodeEvent = (message: object) =>
  new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
const failure = (id: Message["id"], message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code: -32000, message },
});

interface Client {
  readonly events: Queue.Queue<Uint8Array, Cause.Done>;
  /** The agent's request ids to the ids T3 sent the command, for cancellation. */
  readonly inflight: Map<Message["id"], string>;
}

export type SharedStdioRoute = Effect.Success<ReturnType<typeof makeSharedStdioRoute>>;

/**
 * One address and one process for every agent that may use a command server. Each agent's
 * `initialize` opens a session; T3 keeps the single handshake with the process and restarts it
 * on the next call after it exits.
 */
export const makeSharedStdioRoute = Effect.fn("StdioMcp.makeSharedStdioRoute")(function* (
  server: StdioServer,
  options: {
    readonly connect: Connect;
    readonly nextSession: () => string;
    readonly catalog?: CatalogStore | undefined;
    /** How long the command may take to answer `initialize`. */
    readonly startupMs?: number | undefined;
  },
) {
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const startupMs = options.startupMs ?? 30_000;
  const clients = new Map<string, Client>();
  /** Progress tokens T3 sent the command, to the session and token the agent used. */
  const progress = new Map<string, { readonly session: string; readonly token: unknown }>();
  const saved = yield* options.catalog?.read ?? Effect.undefined;
  let handshake: Message["result"] = saved?.handshake;
  const pages: Record<string, typeof fields.Type> = { ...saved?.pages };
  let live: Connection | undefined;
  let starting: Promise<Connection> | undefined;
  let cancelStart: (() => void) | undefined;
  let disposed = false;
  let sequence = 0;

  const persist = Effect.suspend(() => {
    const catalog = Option.getOrUndefined(parseCatalog({ handshake, pages }));
    return catalog === undefined || options.catalog === undefined
      ? Effect.void
      : options.catalog.save(catalog);
  });
  const forgetLists = () => {
    for (const key of Object.keys(pages)) delete pages[key];
    if (options.catalog) runFork(options.catalog.forget);
  };

  const push = (event: Message) => {
    if (disposed || event.method === undefined) return;
    if (event.id !== undefined) {
      // T3 declared no client capabilities, so the command has nothing to ask an agent for.
      live?.send(
        event.method === "ping"
          ? { jsonrpc: "2.0", id: event.id, result: {} }
          : {
              jsonrpc: "2.0",
              id: event.id,
              error: { code: -32601, message: "Not available through T3 Code." },
            },
      );
      return;
    }
    if (event.method === "notifications/progress") {
      const target = progress.get(String(event.params?.progressToken));
      const client = target && clients.get(target.session);
      if (target && client)
        Queue.offerUnsafe(
          client.events,
          encodeEvent({ ...event, params: { ...event.params, progressToken: target.token } }),
        );
      return;
    }
    if (event.method.endsWith("/list_changed")) forgetLists();
    const bytes = encodeEvent(event);
    for (const client of clients.values()) Queue.offerUnsafe(client.events, bytes);
  };

  const launch = (initialize: typeof fields.Type) =>
    Effect.tryPromise({
      try: async (signal) => {
        if (disposed || signal.aborted) throw new Error("MCP route closed");
        const connection = await options.connect(push);
        if (disposed || signal.aborted) {
          connection.close();
          throw new Error("MCP route closed");
        }
        try {
          const reply = await connection.ask(
            {
              jsonrpc: "2.0",
              id: `t3:init:${++sequence}`,
              method: "initialize",
              params: initialize,
            },
            signal,
          );
          if (!reply.result) throw new Error("MCP initialization failed");
          connection.send({ jsonrpc: "2.0", method: "notifications/initialized" });
          return { connection, result: reply.result };
        } catch (error) {
          connection.close();
          throw error;
        }
      },
      catch: () => "start" as const,
    }).pipe(
      // A command that is only slow still connects; one that never answers is stopped.
      Effect.timeout(startupMs),
    );

  /** The running process, started when there is none. Concurrent callers share one start. */
  const started = (initialize: typeof fields.Type): Promise<Connection> => {
    if (disposed) return Promise.reject(new Error("MCP route closed"));
    if (live && !live.closed) return Promise.resolve(live);
    if (starting === undefined) {
      const fiber = runFork(launch(initialize));
      cancelStart = () => runFork(Fiber.interrupt(fiber));
      starting = Effect.runPromiseWith(context)(Fiber.join(fiber))
        .then(({ connection, result }) => {
          if (disposed) {
            connection.close();
            throw new Error("MCP route closed");
          }
          live = connection;
          handshake = result;
          return connection;
        })
        .finally(() => {
          cancelStart = undefined;
          starting = undefined;
        });
    }
    return starting;
  };

  /** What T3 tells the command about itself: the agent's protocol version, no client features. */
  const initializeParams = (message: Message | undefined): typeof fields.Type => ({
    protocolVersion:
      typeof message?.params?.protocolVersion === "string"
        ? message.params.protocolVersion
        : typeof handshake?.protocolVersion === "string"
          ? handshake.protocolVersion
          : "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t3-code", version: "1" },
  });

  const headers = (session: string) => ({
    "cache-control": "no-store, no-transform",
    "mcp-session-id": session,
  });

  const post = Effect.fn("StdioMcp.post")(function* (
    session: string | undefined,
    message: Message,
  ) {
    if (message.method === "server/discover") {
      // Without a session id nothing tells two agents apart; clients fall back to initialize.
      return HttpServerResponse.jsonUnsafe({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Unsupported handshake" },
      });
    }
    if (message.method === "initialize") {
      if (handshake === undefined) {
        const ready = yield* Effect.tryPromise({
          try: () => started(initializeParams(message)),
          catch: () => "start" as const,
        }).pipe(Effect.isSuccess);
        if (!ready || handshake === undefined) {
          return HttpServerResponse.jsonUnsafe(
            failure(message.id, "The MCP server failed to start or timed out."),
          );
        }
        if (Object.keys(pages).length === 0) yield* persist;
      }
      const id = options.nextSession();
      clients.set(id, {
        events: yield* Queue.dropping<Uint8Array, Cause.Done>(256),
        inflight: new Map(),
      });
      return HttpServerResponse.jsonUnsafe(
        { jsonrpc: "2.0", id: message.id, result: handshake },
        { headers: headers(id) },
      );
    }
    const client = session === undefined ? undefined : clients.get(session);
    if (session === undefined || client === undefined) return EXPIRED;
    // Notifications and replies: only a cancellation means anything to a process agents share.
    if (message.method === undefined || message.id === undefined) {
      if (message.method === "notifications/cancelled") {
        const sent = client.inflight.get(message.params?.requestId as Message["id"]);
        if (sent !== undefined) {
          live?.send({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: sent },
          });
        }
      }
      return HttpServerResponse.empty({ status: 202 });
    }
    const reply = (payload: object) =>
      HttpServerResponse.jsonUnsafe(
        { jsonrpc: "2.0", id: message.id, ...payload },
        { headers: headers(session) },
      );
    if (message.method === "ping") return reply({ result: {} });
    const listed = LISTS.has(message.method) && message.params?.cursor === undefined;
    const page = listed ? pages[message.method] : undefined;
    if (page !== undefined && (!live || live.closed)) return reply(page);

    const sent = `t3:${++sequence}`;
    const meta = message.params?._meta;
    const token = Predicate.isReadonlyObject(meta) ? meta.progressToken : undefined;
    if (token !== undefined) progress.set(sent, { session, token });
    client.inflight.set(message.id, sent);
    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const connection = await started(initializeParams(undefined));
        if (signal.aborted) throw new Error("cancelled");
        const params =
          token === undefined
            ? message.params
            : { ...message.params, _meta: { ...(meta as object), progressToken: sent } };
        return connection.ask(
          { ...message, id: sent, ...(params === undefined ? {} : { params }) },
          signal,
        );
      },
      catch: () => "call" as const,
    }).pipe(
      Effect.map((answer) => ({ ...answer, id: message.id })),
      Effect.orElseSucceed(() =>
        failure(
          message.id,
          "The MCP server stopped or failed to start. The next call starts it again.",
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          client.inflight.delete(message.id);
          progress.delete(sent);
        }),
      ),
    );
    const result = "result" in response ? response.result : undefined;
    if (listed && result !== undefined && !result.nextCursor) {
      pages[message.method] = { result };
      yield* persist;
    }
    return HttpServerResponse.jsonUnsafe(response, { headers: headers(session) });
  });

  const handle = Effect.fn("StdioMcp.handle")(function* (
    method: string,
    session: string | undefined,
    body: Uint8Array | undefined,
    /** Ends an event stream the caller may no longer read, such as after its credential is revoked. */
    ended: Effect.Effect<void> = Effect.never,
  ) {
    if (disposed) return EXPIRED;
    const client = session === undefined ? undefined : clients.get(session);
    if (method === "GET") {
      if (session === undefined || client === undefined) return EXPIRED;
      return HttpServerResponse.stream(
        Stream.fromQueue(client.events).pipe(Stream.interruptWhen(ended)),
        {
          headers: headers(session),
          contentType: "text/event-stream",
        },
      );
    }
    if (method === "DELETE") {
      if (session === undefined || client === undefined) return EXPIRED;
      clients.delete(session);
      Queue.endUnsafe(client.events);
      return HttpServerResponse.empty({ status: 204 });
    }
    if (!body) return EXPIRED;
    const message = Option.getOrUndefined(parse(new TextDecoder().decode(body)));
    if (!message) return HttpServerResponse.empty({ status: 400 });
    return yield* post(session, message);
  });

  return {
    ...server,
    handle,
    /** Starts the command now, for a server set to start with every session. */
    start: Effect.tryPromise({
      try: () => started(initializeParams(undefined)),
      catch: () => "start" as const,
    }).pipe(Effect.andThen(persist), Effect.ignore),
    running: () => live !== undefined && !live.closed,
    /** Stops the process and keeps the sessions: the next call starts another. */
    rest: Effect.sync(() => {
      live?.close();
    }),
    close: () => {
      disposed = true;
      cancelStart?.();
      live?.close();
      for (const client of clients.values()) Queue.endUnsafe(client.events);
      clients.clear();
    },
  };
});
