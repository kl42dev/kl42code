import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. The T3 MCP server then
 * lists only a core set plus `tool_search`, which lists the rest on demand.
 */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";

export const T3_LINKED_ENVIRONMENTS_ENV = "T3_LINKED_ENVIRONMENTS";

/** Tells the generated OMP and Pi extensions that their thread is a captain. */
export const T3_CAPTAIN_ENV = "T3_CAPTAIN";

/**
 * Below the T3 MCP endpoint, with the same bearer token: the caller thread's pinned Labs Active
 * prompts, as `ActivePromptsPull`. OMP and Pi extensions read it in `before_agent_start`, which OMP
 * skips for wakes the agent starts itself (background task results).
 */
export const T3_MCP_ACTIVE_PROMPTS_PATH = "/active-prompts";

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
}

/**
 * A captain only talks and coordinates. Its brief is all it hears from T3 Code, so adapters leave
 * the general instructions out, and the agent's own tools too where the provider can.
 */
export const isCaptainSession = (
  session: Pick<McpProviderSessionConfig, "capabilities"> | undefined,
): boolean => session?.capabilities?.has("captain") === true;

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
