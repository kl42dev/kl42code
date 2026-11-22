import type { Options } from "@anthropic-ai/claude-agent-sdk";
import * as Schema from "effect/Schema";

const AbsolutePath = Schema.String.check(Schema.isPattern(/^\//));
const ClaudeLibraryInput = Schema.Struct({
  harness: Schema.Literal("claudeAgent"),
  plugins: Schema.Array(
    Schema.Struct({
      type: Schema.Literal("local"),
      path: AbsolutePath,
      skipMcpDiscovery: Schema.Literal(true),
    }),
  ),
  mcpServers: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      command: AbsolutePath,
      args: Schema.Array(Schema.String),
      cwd: AbsolutePath,
      env: Schema.Record(Schema.String, Schema.String),
    }),
  ),
});

const decodeClaudeLibrary = Schema.decodeUnknownSync(ClaudeLibraryInput);

// Structural until the shared session boundary supplies the server-only Library union.
export function claudeSessionLibrary(policy: object): typeof ClaudeLibraryInput.Type | undefined {
  if (!("library" in policy) || policy.library === undefined) return undefined;
  const library = decodeClaudeLibrary(policy.library);
  return {
    harness: "claudeAgent",
    plugins: library.plugins.map((plugin) => ({ ...plugin })),
    mcpServers: library.mcpServers.map((server) => ({
      ...server,
      args: [...server.args],
      env: { ...server.env },
    })),
  };
}

export function claudeLibraryMcpServers(
  library: ReturnType<typeof claudeSessionLibrary>,
): NonNullable<Options["mcpServers"]> {
  const servers: NonNullable<Options["mcpServers"]> = Object.create(null);
  for (const server of library?.mcpServers ?? []) {
    if (
      server.name === "t3-code" ||
      server.name.includes("__") ||
      Object.hasOwn(servers, server.name)
    ) {
      throw new Error("Library MCP server names must be unique and use an unambiguous prefix.");
    }
    servers[server.name] = {
      type: "stdio",
      // The SDK has no stdio cwd; positional shell arguments preserve paths without interpolation.
      command: "/bin/sh",
      args: [
        "-c",
        'cd -- "$1" && shift && exec "$@"',
        "t3-library-mcp",
        server.cwd,
        server.command,
        ...server.args,
      ],
      env: { ...server.env },
    };
  }
  return servers;
}
