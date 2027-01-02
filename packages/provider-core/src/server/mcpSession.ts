import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. The T3 MCP server then
 * lists only a core set plus `tool_search`, which lists the rest on demand.
 */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";

export const T3_LINKED_ENVIRONMENTS_ENV = "T3_LINKED_ENVIRONMENTS";

/**
 * Below the T3 MCP endpoint, with the same bearer token: the caller thread's pinned Labs Active
 * prompts, as `ActivePromptsPull`. OMP and Pi extensions read it in `before_agent_start`, which OMP
 * skips for wakes the agent starts itself (background task results).
 */
export const T3_MCP_ACTIVE_PROMPTS_PATH = "/active-prompts";

/**
 * A user's MCP server as every provider receives it: an address on T3's own endpoint, reached
 * with this session's T3 credential. The upstream's address, headers and command never leave T3.
 */
export interface McpUserServer {
  readonly name: string;
  readonly url: string;
  /** The `Authorization` header value: this session's T3 credential. */
  readonly authorizationHeader: string;
}

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly linkedEnvironmentsEnabled?: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The project's MCP servers for this thread; absent means none are configured. */
  readonly userMcp?: McpUserServers;
}

export interface McpUserServers {
  /** Each behind T3. Empty when `unavailable` is set. */
  readonly servers: ReadonlyArray<McpUserServer>;
  /** SHA-256 of the resolved servers, secrets included. A live process with another one is stale. */
  readonly fingerprint: string;
  /** Set when this provider cannot be given the servers, with what to tell the user. */
  readonly unavailable?: { readonly reason: string; readonly names: ReadonlyArray<string> };
}

/** The user's servers to add next to `t3-code`. */
export const userMcpServers = (
  session: Pick<McpProviderSessionConfig, "userMcp"> | undefined,
): ReadonlyArray<McpUserServer> => session?.userMcp?.servers ?? [];

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}
