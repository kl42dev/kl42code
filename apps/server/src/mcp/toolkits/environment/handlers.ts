import {
  isManagedSettingPath,
  type McpServerProjectOverride,
  mcpServerRefusalMessage,
  McpServerTransport,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  type ServerSettings,
  type ServerSettingsError,
} from "@t3tools/contracts";
import {
  agentSafeMcpServer,
  mcpServerStartsEagerly,
  mcpServerUrlProblem,
  REDACTED_MCP_CREDENTIAL,
  sameMcpServerDestination,
} from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as AgentTools from "../../resolveAgentTools.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit, type McpServerInput } from "./tools.ts";

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const characters = Array.from(sourceControlWritingStyle.customInstructions);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: characters.slice(0, 4000).join(""),
      truncated: characters.length > 4000,
    },
  };
}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

/** MCP servers as the tools show them, without their credentials. */
function mcpServersView(settings: ServerSettings, projectId: ProjectId | undefined) {
  const servers: Readonly<Record<string, McpServerProjectOverride>> =
    projectId === undefined
      ? settings.mcpServers
      : (settings.projectSettingsOverrides[projectId]?.mcpServers ?? {});
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        {
          enabled,
          ...(transport === undefined ? {} : agentSafeMcpServer(transport)),
          ...(transport?.type === "stdio" &&
          mcpServerStartsEagerly(settings, projectId ?? null, name)
            ? { eager: true }
            : {}),
        },
      ]),
    ),
  };
}

const isTransport = Schema.is(McpServerTransport);

/** Everything that can refuse the server is checked first: a secretRef is good for a single save. */
const mcpServerEntry = Effect.fn("EnvironmentToolkit.mcpServerEntry")(function* (
  name: string,
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerProjectOverride | undefined,
  callerProjectId: ProjectId,
) {
  const { command, args, env, url, headers, eager, enabled = true } = server;
  if (command === undefined && url === undefined) {
    if ([args, env, headers, eager].some((field) => field !== undefined)) {
      return yield* invalid("Give `command` or `url`, or only `enabled` to switch a server.");
    }
    return existing === undefined && inherited === undefined
      ? yield* invalid(`There is no MCP server named "${name}" to switch.`)
      : { enabled };
  }
  if (command !== undefined && (url !== undefined || headers !== undefined)) {
    return yield* invalid("Give either `command` or `url`. `headers` go with `url`.");
  }
  if (url !== undefined && [args, env, eager].some((field) => field !== undefined)) {
    return yield* invalid("`args`, `env` and `eager` go with `command`.");
  }
  const text = [url, ...(args ?? []), ...Object.values(env ?? {}), ...Object.values(headers ?? {})];
  if (text.some((value) => typeof value === "string" && value.includes(REDACTED_MCP_CREDENTIAL))) {
    return yield* invalid(
      `${REDACTED_MCP_CREDENTIAL} stands for a credential saved as plain text. Ask the user to change this server in Settings → Tools.`,
    );
  }
  const problem = url === undefined ? null : mcpServerUrlProblem(url);
  if (problem !== null) return yield* invalid(mcpServerRefusalMessage(problem, name));

  const given = Object.entries((command === undefined ? headers : env) ?? {});
  const transportWith = (variables: ReadonlyArray<McpServerVariable>): McpServerTransport =>
    command === undefined
      ? { type: "http", url: url!, headers: variables }
      : { type: "stdio", command, args: args ?? [], env: variables };
  const unfilled = transportWith(
    given.map(([variable]) => ({ name: variable, value: "", sensitive: true })),
  );
  if (!isTransport(unfilled)) return yield* invalid("Each header can appear once.");

  const previous = existing?.transport;
  const stored = new Set(
    previous === undefined || !sameMcpServerDestination(previous, unfilled)
      ? []
      : (previous.type === "stdio" ? previous.env : previous.headers)
          .filter(({ sensitive, value }) => sensitive && value !== "")
          .map((variable) => variable.name),
  );
  for (const [variable, value] of given) {
    if (typeof value !== "string" && "stored" in value && !stored.has(variable)) {
      return yield* invalid(
        `No secret is stored for ${variable} at this address or command. Ask for it with \`request_secret\`.`,
      );
    }
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const refs = given.flatMap(([, value]) =>
    typeof value !== "string" && "secretRef" in value ? [value.secretRef] : [],
  );
  if (new Set(refs).size !== refs.length) {
    return yield* invalid("Each secretRef fills one value. Ask for the others separately.");
  }
  const secrets = new Map(
    refs.length === 0
      ? []
      : (yield* secretRequests
          .consumeAll({ refs, projectId: callerProjectId })
          .pipe(Effect.mapError((error) => invalid(error.message)))).map((secret, index) => [
          refs[index]!,
          secret,
        ]),
  );
  const variables = given.map(([variable, value]): McpServerVariable =>
    typeof value === "string"
      ? { name: variable, value, sensitive: false }
      : "stored" in value
        ? { name: variable, value: "", sensitive: true, valueRedacted: true }
        : {
            name: variable,
            value: (value.prefix ?? "") + secrets.get(value.secretRef)!,
            sensitive: true,
          },
  );
  return {
    enabled,
    transport: transportWith(variables),
    ...(eager === undefined ? {} : { eager }),
  };
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId | undefined,
) {
  if (projectId === undefined) return;
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const settingsFailure = (error: ServerSettingsError) =>
  error.mcpServerRefusal !== undefined || error.operation === "write-managed-setting"
    ? invalid(error.message)
    : unavailable();

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});

/** MCP servers carry their owner's accounts, so only this environment's own threads reach them. */
const mcpServerAccess = Effect.gen(function* () {
  const context = yield* access;
  if (context.caller === undefined || callerLinkOrigin(context) !== undefined) {
    return yield* denied(
      "Only a thread started in this environment can read or change its MCP servers.",
    );
  }
  const disabledReason = yield* (yield* AgentTools.AgentTools).withheld;
  if (disabledReason !== undefined) return yield* denied(disabledReason);
  return { settings: context.settings, callerProjectId: context.caller.projectId };
});

export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
      };
    }),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  t3_mcp_servers_read: McpToolAccess.readsAsCaller(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* mcpServerAccess;
      yield* requireProject(projectId);
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return mcpServersView(current, projectId);
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        yield* check;
        const { settings, callerProjectId } = yield* mcpServerAccess;
        yield* requireProject(projectId);
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (
          isManagedSettingPath(settings.managedPolicy, `mcpServers.${name}`) ||
          (server?.eager !== undefined &&
            isManagedSettingPath(settings.managedPolicy, "eagerMcpServers"))
        ) {
          return yield* invalid("Your organization manages this MCP server setting.");
        }
        const inherited = current.mcpServers[name];
        const entry =
          server === null
            ? null
            : yield* mcpServerEntry(
                name,
                server,
                projectId === undefined
                  ? inherited
                  : current.projectSettingsOverrides[projectId]?.mcpServers?.[name],
                inherited,
                callerProjectId,
              );
        const saved = yield* settings
          .updateMcpServer(projectId, name, entry)
          .pipe(Effect.mapError(settingsFailure));
        return mcpServersView(saved, projectId);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
