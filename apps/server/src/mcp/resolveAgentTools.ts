// @effect-diagnostics nodeBuiltinImport:off - Settings mapping is synchronous, and so is Node's SHA-256.
import * as NodeCrypto from "node:crypto";

import {
  type AgentToolsList,
  AgentToolsListError,
  type AgentToolsListInput,
  type AgentToolsMcpServer,
  managedPolicyDeniedMessage,
  type ManagedPolicySummary,
  type McpServerConfig,
  mcpServerRefusalMessage,
  type ProjectId,
  type ResolvedMcpServer,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  applyThreadMcpServerSwitches,
  isManagedMcpServer,
  isPlainTextMcpCredential,
  mcpServerStartsEagerly,
  mcpServerTransportSummary,
  mcpServerUrlProblem,
} from "@t3tools/shared/agentTools";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as TeamHostEnrollments from "../persistence/TeamHostEnrollments.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "./mcpEnvironmentReferences.ts";
import { isTeamHost } from "./teamHostMcp.ts";

export interface ResolvedAgentTools {
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Enabled servers left out, each with a reason that names variables and never their values. */
  readonly unavailable: ReadonlyMap<string, string>;
  /** Changes with the servers' full configuration, secrets included. Empty without servers. */
  readonly fingerprint: string;
}

const variablesOf = ({ transport }: McpServerConfig) =>
  transport.type === "stdio" ? transport.env : transport.headers;

/**
 * The servers a thread's sessions get, from settings with their secrets filled in. A server that
 * can't run as configured is left out with a reason and never stops the session.
 */
export function resolveAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly lookup: (name: string) => string | undefined;
  readonly policy?: ManagedPolicySummary | undefined;
}): ResolvedAgentTools {
  const configured = applyThreadMcpServerSwitches(
    resolveProjectSettings(input.settings, input.projectId).settings.mcpServers,
    input.overrides,
    input.policy,
  );
  const unavailable = new Map<string, string>();
  const servers = Object.entries(configured)
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .flatMap(([name, server]): ReadonlyArray<ResolvedMcpServer> => {
      if (!server.enabled) return [];
      const empty = variablesOf(server).filter(({ sensitive, value }) => sensitive && value === "");
      if (empty.length > 0) {
        unavailable.set(name, `Enter a value for ${empty.map((v) => v.name).join(", ")}.`);
        return [];
      }
      const { transport, missing } = expandEnvironmentReferences(server.transport, input.lookup);
      if (missing.length > 0) {
        unavailable.set(name, `Not set in this environment: ${missing.join(", ")}.`);
        return [];
      }
      // Again after filling in references, which can hold the scheme, host or credentials.
      const problem = transport.type === "http" ? mcpServerUrlProblem(transport.url) : null;
      if (problem !== null) {
        unavailable.set(name, mcpServerRefusalMessage(problem, name));
        return [];
      }
      const eager =
        transport.type === "stdio" && mcpServerStartsEagerly(input.settings, input.projectId, name);
      return [{ name, transport, ...(eager ? { eager } : {}) }];
    });
  return {
    servers,
    unavailable,
    fingerprint:
      servers.length === 0
        ? ""
        : NodeCrypto.createHash("sha256").update(JSON.stringify(servers)).digest("hex"),
  };
}

/** What a thread's sessions get, for a client to show. */
function listMcpServers(
  settings: ServerSettings,
  projectId: ProjectId | null,
  overrides: ThreadToolOverrides | undefined,
  unavailable: ReadonlyMap<string, string>,
  policy: ManagedPolicySummary | undefined,
): ReadonlyArray<AgentToolsMcpServer> {
  const configured = resolveProjectSettings(settings, projectId).settings.mcpServers;
  const effective = applyThreadMcpServerSwitches(configured, overrides, policy);
  const project = new Map(
    Object.entries(
      (projectId === null ? undefined : settings.projectSettingsOverrides[projectId])?.mcpServers ??
        {},
    ),
  );
  return Object.entries(configured)
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .map(([name, server]) => {
      const reason = unavailable.get(name);
      const plainText = variablesOf(server).filter(isPlainTextMcpCredential);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: project.get(name)?.transport === undefined ? "settings" : "project",
        settingsEnabled: server.enabled,
        enabled: effective[name]?.enabled ?? server.enabled,
        ...(reason === undefined ? {} : { unavailable: reason }),
        ...(plainText.length === 0
          ? {}
          : { plainTextCredentials: plainText.map((variable) => variable.name) }),
        ...(policy !== undefined && isManagedMcpServer(policy, name)
          ? { managedBy: policy.organization }
          : {}),
      };
    });
}

const NO_TOOLS: ResolvedAgentTools = { servers: [], unavailable: new Map(), fingerprint: "" };
const SETTINGS_UNREADABLE = "MCP servers are off because settings couldn't be read.";

type Withheld = { readonly disabledReason: string };

export class AgentTools extends Context.Service<
  AgentTools,
  {
    /** Never fails: servers are withheld on a team host and when settings can't be read. */
    readonly resolve: (input: {
      readonly projectId: ProjectId | null;
      readonly overrides: ThreadToolOverrides | undefined;
    }) => Effect.Effect<ResolvedAgentTools & Partial<Withheld>>;
    readonly list: (
      input: AgentToolsListInput,
    ) => Effect.Effect<AgentToolsList, AgentToolsListError>;
    /** Why no thread gets a server now: a team host or an administrator's policy. */
    readonly withheld: Effect.Effect<string | undefined>;
  }
>()("t3/mcp/resolveAgentTools/AgentTools") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsModule.ServerSettingsService;
  const enrollments = yield* TeamHostEnrollments.TeamHostEnrollments;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;

  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const policy = managedPolicy.summary;
  const deniedByPolicy = ManagedPolicy.deniedBy(managedPolicy, "mcpGateway");
  const withheld = Effect.gen(function* () {
    if (deniedByPolicy !== undefined) {
      return managedPolicyDeniedMessage(deniedByPolicy, "MCP servers");
    }
    return (yield* isTeamHost(enrollments)) ? mcpServerRefusalMessage("team-host") : undefined;
  });

  const readSettings = Effect.gen(function* () {
    const disabledReason = yield* withheld;
    if (disabledReason !== undefined) return { disabledReason };
    return yield* settingsService.getSettings.pipe(
      Effect.map((settings) => ({ settings })),
      Effect.catch((error) =>
        Effect.logWarning("Withheld MCP servers because settings couldn't be read.", {
          operation: error.operation,
        }).pipe(Effect.as({ disabledReason: SETTINGS_UNREADABLE })),
      ),
    );
  });

  const resolveFrom = Effect.fn("AgentTools.resolveFrom")(function* (
    settings: ServerSettings,
    projectId: ProjectId | null,
    overrides: ThreadToolOverrides | undefined,
  ) {
    const enabled = Object.values(
      applyThreadMcpServerSwitches(
        resolveProjectSettings(settings, projectId).settings.mcpServers,
        overrides,
        policy,
      ),
    ).filter((server) => server.enabled);
    const names = environmentReferenceNames(enabled.map(({ transport }) => transport));
    // Read each time, so a token rotated in the shell profile reaches the next session.
    const unset = names.filter((name) => environment[name] === undefined);
    const shell = new Map(
      Object.entries(
        yield* readLoginShellVariables(unset).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
    return resolveAgentTools({
      settings,
      projectId,
      overrides,
      policy,
      lookup: (name) =>
        (Object.hasOwn(environment, name) ? environment[name] : undefined) ?? shell.get(name),
    });
  });

  const resolve: AgentTools["Service"]["resolve"] = Effect.fn("AgentTools.resolve")(
    function* (input) {
      const read = yield* readSettings;
      if ("disabledReason" in read) return { ...NO_TOOLS, ...read };
      return yield* resolveFrom(read.settings, input.projectId, input.overrides);
    },
  );

  const list: AgentTools["Service"]["list"] = Effect.fn("AgentTools.list")(function* (input) {
    const thread =
      input.threadId === undefined
        ? undefined
        : yield* projections
            .getThread(input.threadId)
            .pipe(
              Effect.mapError(() => new AgentToolsListError({ message: "Thread was not found." })),
            );
    const read = yield* readSettings;
    if ("disabledReason" in read) return { mcpServers: [], ...read };
    const projectId = thread?.projectId ?? input.projectId ?? null;
    const overrides = thread?.toolOverrides;
    const { unavailable } = yield* resolveFrom(read.settings, projectId, overrides);
    return { mcpServers: listMcpServers(read.settings, projectId, overrides, unavailable, policy) };
  });

  return AgentTools.of({ resolve, list, withheld });
});

export const layer = Layer.effect(AgentTools, make);
