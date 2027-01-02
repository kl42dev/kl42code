// @effect-diagnostics nodeBuiltinImport:off - Session identifiers for a synchronous route callback.
// Starts the user's command (stdio) MCP servers for T3's own endpoint. Agents that may use the
// same server in the same project and folder share one process; it ends with its last session.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts";
import { LISTENER_OWNER_ENV, listenerOwner } from "@t3tools/provider-core/server/listenerOwner";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import { catalogStore, digest, lastingVariables } from "./StdioCatalog.ts";
import {
  type Connect,
  connectStdio,
  makeSharedStdioRoute,
  type SharedStdioRoute,
  type StdioServer,
  variableRecord,
} from "./StdioMcp.ts";

interface CommandRelayInput {
  /** Who holds the route, such as a session credential. The process ends with its last holder. */
  readonly holder: string;
  readonly server: StdioServer;
  /** Starts the command now, not on its first call. */
  readonly eager: boolean;
  readonly projectId: ProjectId | null;
  readonly cwd: string;
}

interface CommandRelayRoute {
  /** The path segment agents reach the server at: `~<digest>`. */
  readonly id: string;
  readonly route: SharedStdioRoute;
}

export class CommandRelay extends Context.Service<
  CommandRelay,
  {
    /** The route for a command server; equal servers in one project and folder share it. */
    readonly acquire: (input: CommandRelayInput) => Effect.Effect<CommandRelayRoute>;
    /** Drops what `holder` held, except `keep`, and stops processes nobody holds any more. */
    readonly release: (holder: string, keep?: ReadonlySet<string>) => Effect.Effect<void>;
    /** Stops every process and refuses every route, such as when a team is enrolled. */
    readonly closeAll: Effect.Effect<void>;
  }
>()("t3/mcp/CommandRelay") {}

const make = Effect.gen(function* () {
  const agentScope = yield* AgentScope;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const directory = path.join((yield* ServerConfig.ServerConfig).stateDir, "mcp-catalogs");
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runFork = Effect.runForkWith(context);
  const launch =
    platform === "linux" ? LaunchedChild.makeLaunch(spawner) : LaunchedChild.spawnNative;
  const routes = new Map<
    string,
    { readonly route: SharedStdioRoute; readonly holders: Set<string> }
  >();

  const environmentOf = ({ transport }: StdioServer, id: string): NodeJS.ProcessEnv => {
    const {
      // One process serves several threads, so it must not inherit the thread T3 itself runs in.
      [PortScanner.AGENT_THREAD_ENV]: _thread,
      ...inherited
    } = hostEnvironment;
    return {
      ...inherited,
      ...variableRecord(transport.env),
      [LISTENER_OWNER_ENV]: listenerOwner("mcp-relay", id),
      [PortScanner.AGENT_MCP_SERVER_ENV]: "1",
    };
  };

  const start = Effect.fn("CommandRelay.start")(function* (
    { transport }: StdioServer,
    cwd: string,
    env: NodeJS.ProcessEnv,
    push: Parameters<Connect>[0],
  ) {
    const command = yield* resolveSpawnCommand(transport.command, transport.args, { env });
    // Its own scope: an agent's memory limit must not count a server several threads share.
    const scoped =
      platform === "win32"
        ? undefined
        : yield* agentScope.wrap({ ...command, name: "mcp", shared: true, env });
    const child = scoped
      ? launch(scoped.command, scoped.args, {
          cwd,
          env,
          // Its own process group, so stopping it also stops what it started.
          detached: true,
          stdio: ["pipe", "pipe", "ignore"],
        })
      : SpawnWorker.spawnPiped(command.command, command.args, {
          cwd,
          env,
          shell: command.shell,
          windowsHide: true,
        });
    child.stderr?.resume();
    const unit = scoped?.unit;
    if (unit) child.once("exit", () => runFork(agentScope.stop(unit)));
    return connectStdio(child, push);
  });

  const acquire: CommandRelay["Service"]["acquire"] = Effect.fn("CommandRelay.acquire")(
    function* (input) {
      const { server, cwd, projectId } = input;
      const env = environmentOf(server, "");
      // The same for equal settings, so an unchanged server keeps its address across sessions.
      const key = digest([projectId, cwd, lastingVariables(env), server.name, server.transport]);
      const id = `~${key}`;
      const known = routes.get(id);
      if (known !== undefined) {
        known.holders.add(input.holder);
        if (input.eager) runFork(known.route.start);
        return { id, route: known.route };
      }
      const processEnvironment = environmentOf(server, key);
      const route = yield* makeSharedStdioRoute(server, {
        connect: (push) =>
          Effect.runPromiseWith(context)(start(server, cwd, processEnvironment, push)),
        nextSession: () => NodeCrypto.randomUUID(),
        catalog: yield* catalogStore({
          directory,
          key,
          transport: server.transport,
          environment: processEnvironment,
        }).pipe(Effect.provideContext(context)),
      });
      // Two sessions can prepare at once; the first route wins and the other is never started.
      const raced = routes.get(id);
      if (raced !== undefined) {
        route.close();
        raced.holders.add(input.holder);
        if (input.eager) runFork(raced.route.start);
        return { id, route: raced.route };
      }
      routes.set(id, { route, holders: new Set([input.holder]) });
      if (input.eager) runFork(route.start);
      return { id, route };
    },
  );

  const release: CommandRelay["Service"]["release"] = (holder, keep) =>
    Effect.sync(() => {
      for (const [id, entry] of routes) {
        if (keep?.has(id) || !entry.holders.delete(holder) || entry.holders.size > 0) continue;
        routes.delete(id);
        entry.route.close();
      }
    });

  const closeAll = Effect.sync(() => {
    for (const { route } of routes.values()) route.close();
    routes.clear();
  });
  yield* Effect.addFinalizer(() => closeAll);

  return CommandRelay.of({ acquire, release, closeAll });
});

export const layer = Layer.effect(CommandRelay, make);
