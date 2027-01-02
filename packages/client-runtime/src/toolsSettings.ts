import type {
  AgentToolsList,
  McpServerConfig,
  McpServerProjectOverride,
  McpServerProjectOverridesPatch,
  McpServerTransport,
  OrchestrationV2RunStatus,
  ProjectId,
  ServerSettings,
  ServerSettingsPatch,
  ThreadToolOverrides,
} from "@t3tools/contracts";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";

type McpSettings = Pick<
  ServerSettings,
  "mcpServers" | "eagerMcpServers" | "projectSettingsOverrides"
>;

/** What this client may do with an environment's MCP servers. */
export type McpServersAccess =
  /** An older server, which ignores or refuses them. */
  | "unsupported"
  | "read-only"
  /** Turns servers on and off. */
  | "switch"
  /** Also adds, edits and removes them, which chooses what runs and where credentials go. */
  | "manage";

export function mcpServersAccess(input: {
  readonly supported: boolean;
  readonly canWriteSettings: boolean;
  readonly canManageProviders: boolean;
  /** Shared with a team, or another reason the environment gives no session a server. */
  readonly blocked: boolean;
}): McpServersAccess {
  if (!input.supported) return "unsupported";
  if (input.blocked || !input.canWriteSettings) return "read-only";
  return input.canManageProviders ? "manage" : "switch";
}

export interface McpServerRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly transport: McpServerTransport;
  readonly eager: boolean;
  /**
   * `environment`: the environment's. `switched`: the environment's, turned on or off by the
   * project. `project`: the project's own, which replaces the environment's of the same name.
   */
  readonly source: "environment" | "switched" | "project";
}

const own = <Entry>(entries: Readonly<Record<string, Entry>> | undefined, name: string) =>
  entries !== undefined && Object.hasOwn(entries, name) ? entries[name] : undefined;

const projectServers = (settings: McpSettings, projectId: ProjectId | null) =>
  projectId === null ? undefined : settings.projectSettingsOverrides[projectId]?.mcpServers;

/** The servers new sessions get on the environment, or in `projectId`, by name. */
export function mcpServerRows(
  settings: McpSettings,
  projectId: ProjectId | null,
): ReadonlyArray<McpServerRow> {
  const overrides = projectServers(settings, projectId);
  const names = new Set([...Object.keys(settings.mcpServers), ...Object.keys(overrides ?? {})]);
  return [...names]
    .sort((left, right) => (left < right ? -1 : 1))
    .flatMap((name): ReadonlyArray<McpServerRow> => {
      const inherited: McpServerConfig | undefined = own(settings.mcpServers, name);
      const override: McpServerProjectOverride | undefined = own(overrides, name);
      const transport = override?.transport ?? inherited?.transport;
      if (transport === undefined) return [];
      return [
        {
          name,
          transport,
          enabled: override?.enabled ?? inherited?.enabled ?? true,
          eager: transport.type === "stdio" && mcpServerStartsEagerly(settings, projectId, name),
          source:
            override === undefined
              ? "environment"
              : override.transport === undefined
                ? "switched"
                : "project",
        },
      ];
    });
}

/**
 * One server's change as a settings patch. A project's patch replaces its whole entry, so the
 * project's other overrides go back with it.
 */
function mcpServerPatch(
  settings: McpSettings,
  projectId: ProjectId | null,
  servers: McpServerProjectOverridesPatch,
): ServerSettingsPatch {
  return projectId === null
    ? { mcpServers: servers }
    : {
        projectSettingsOverrides: {
          [projectId]: {
            ...settings.projectSettingsOverrides[projectId],
            mcpServers: servers,
          },
        },
      };
}

export const switchMcpServerPatch = (
  settings: McpSettings,
  projectId: ProjectId | null,
  name: string,
  enabled: boolean,
): ServerSettingsPatch => mcpServerPatch(settings, projectId, { [name]: { enabled } });

function eagerPatch(settings: McpSettings, name: string, eager: boolean): ServerSettingsPatch {
  const listed = settings.eagerMcpServers.includes(name);
  if (listed === eager) return {};
  return {
    eagerMcpServers: eager
      ? [...settings.eagerMcpServers, name]
      : settings.eagerMcpServers.filter((other) => other !== name),
  };
}

export function saveMcpServerPatch(
  settings: McpSettings,
  projectId: ProjectId | null,
  name: string,
  server: McpServerConfig & { readonly eager: boolean },
): ServerSettingsPatch {
  const { eager, ...config } = server;
  const startsEagerly = config.transport.type === "stdio" && eager;
  return projectId === null
    ? {
        ...mcpServerPatch(settings, null, { [name]: config }),
        ...eagerPatch(settings, name, startsEagerly),
      }
    : mcpServerPatch(settings, projectId, {
        [name]: config.transport.type === "stdio" ? { ...config, eager: startsEagerly } : config,
      });
}

/** Removes the environment's server, or what the project set, so it follows the environment again. */
export const removeMcpServerPatch = (
  settings: McpSettings,
  projectId: ProjectId | null,
  name: string,
): ServerSettingsPatch => ({
  ...mcpServerPatch(settings, projectId, { [name]: null }),
  ...(projectId === null ? eagerPatch(settings, name, false) : {}),
});

export interface ThreadMcpServer {
  readonly name: string;
  readonly summary: string;
  readonly settingsEnabled: boolean;
  readonly enabled: boolean;
  /** Switched for this thread, so it no longer follows settings. */
  readonly switched: boolean;
  readonly unavailable?: string;
}

const FINISHED_RUN_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

/** The environment refuses a switch while the thread works or waits for an answer. */
export const canSwitchThreadTools = (thread: {
  readonly runs: ReadonlyArray<{ readonly status: OrchestrationV2RunStatus }>;
  readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
}): boolean =>
  thread.runs.every(({ status }) => FINISHED_RUN_STATUSES.has(status)) &&
  thread.runtimeRequests.every(({ status }) => status !== "pending");

/** The thread's servers with its current switches, which can be newer than the list. */
export function threadMcpServers(
  list: AgentToolsList,
  overrides: ThreadToolOverrides | undefined,
): ReadonlyArray<ThreadMcpServer> {
  return list.mcpServers.map(({ name, summary, settingsEnabled, unavailable }) => {
    const chosen = own(overrides?.mcpServers, name);
    const enabled = chosen ?? settingsEnabled;
    return {
      name,
      summary,
      settingsEnabled,
      enabled,
      switched: chosen !== undefined && chosen !== settingsEnabled,
      ...(enabled && unavailable !== undefined ? { unavailable } : {}),
    };
  });
}

/**
 * The thread's overrides with one server switched. Back at what settings say, the switch goes, so
 * the thread follows settings again. The command replaces all overrides, so the others stay in it.
 */
export function withThreadMcpServer(
  overrides: ThreadToolOverrides | undefined,
  server: Pick<ThreadMcpServer, "name" | "settingsEnabled">,
  enabled: boolean,
): ThreadToolOverrides {
  const { mcpServers = {}, ...others } = overrides ?? {};
  const { [server.name]: _replaced, ...rest } = mcpServers;
  const next = enabled === server.settingsEnabled ? rest : { ...rest, [server.name]: enabled };
  return Object.keys(next).length === 0 ? others : { ...others, mcpServers: next };
}
