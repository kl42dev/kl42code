import * as DocumentText from "../../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, type McpServer } from "effect/ai";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as LaunchNotices from "../LaunchNotices.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ThreadEventWatches from "../../threadPings/ThreadEventSubscriptionReactor.ts";
import * as ThreadPings from "../../threadPings/ThreadPingService.ts";

export const instanceId = ProviderInstanceId.make("codex");
export const projectId = ProjectId.make("project:mcp-tools");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for these commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const provider: ServerProvider = {
  instanceId,
  driver: adapter.driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [{ slug: "gpt-5", name: "gpt-5", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};
const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestrator = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "mcp-tools" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
export const layerOrchestration = ThreadManagement.layer.pipe(
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
);

/** Launches dispatch the real thread.create, and nothing more: no workspace, and no turn starts. */
const layerLaunches = Layer.effect(
  ThreadLaunch.ThreadLaunchService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return ThreadLaunch.ThreadLaunchService.of({
      launch: (input: ThreadLaunch.ThreadLaunchInput) =>
        threads
          .dispatch({
            type: "thread.create",
            commandId: input.commandId,
            threadId: input.threadId!,
            projectId: input.projectId,
            title: input.title,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch: null,
            worktreePath: null,
            ...(input.initialMessage?.messageId === undefined
              ? {}
              : {
                  initialMessage: {
                    messageId: input.initialMessage.messageId,
                    text: input.initialMessage.text,
                    attachments: [],
                  },
                }),
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
            ...(input.launchedFrom === undefined ? {} : { launchedFrom: input.launchedFrom }),
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          })
          .pipe(
            Effect.flatMap(() => threads.getThreadProjection(input.threadId!)),
            Effect.map((projection) => ({
              threadId: input.threadId!,
              projection,
              resumed: false,
            })),
            Effect.orDie,
          ),
    } as unknown as ThreadLaunch.ThreadLaunchService["Service"]);
  }),
);

export interface ToolDoubles {
  /** What a linked environment answers. */
  readonly peers?: Partial<PeerForwarding.PeerForwarding["Service"]>;
  readonly remoteDelegation?: Partial<RemoteDelegation.RemoteDelegation["Service"]>;
  /** "real" runs the stored notices over the peers given here. */
  readonly launchNotices?: Partial<LaunchNotices.LaunchNotices["Service"]> | "real";
}

const layerTools = (doubles: ToolDoubles) =>
  Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerThreadPingToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.merge(
        layerLaunches,
        ThreadEventWatches.layer.pipe(Layer.provideMerge(ThreadPings.layer)),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
        refreshInstance: () => Effect.succeed([provider]),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([instanceId]),
        get: () => Effect.succeed(adapter),
      }),
    ),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(
            id === projectId
              ? Option.some({
                  id,
                  title: "t3code",
                  workspaceRoot: "/p/t3code",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                })
              : Option.none(),
          ),
        create: (input) =>
          Effect.succeed({
            id: input.projectId,
            title: input.title,
            workspaceRoot: input.workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-18T00:00:00.000Z",
            updatedAt: "2026-10-18T00:00:00.000Z",
            deletedAt: null,
          }),
        update: (input) =>
          Effect.succeed({
            id: input.projectId,
            title: input.title ?? "Untitled",
            workspaceRoot: "/p/t3code",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-18T00:00:00.000Z",
            updatedAt: "2026-10-18T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(
      doubles.launchNotices === "real"
        ? LaunchNotices.layer.pipe(
            Layer.provide(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:box")),
              }),
            ),
          )
        : Layer.mock(LaunchNotices.LaunchNotices)(doubles.launchNotices ?? {}),
    ),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)(doubles.peers ?? {})),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
      ),
    ),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)(doubles.remoteDelegation ?? {})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(
      Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        cloneRepository: (input) =>
          Effect.succeed({
            cwd: input.destinationPath,
            remoteUrl: "https://github.com/pingdotgg/t3code.git",
            repository: null,
          }),
      }),
    ),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-tools-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

/** The real T3 tools over a real orchestrator. Providers and linked environments are doubles. */
export const realOrchestratorTools = (doubles: ToolDoubles = {}) =>
  Layer.provideMerge(layerTools(doubles), layerOrchestration);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-tools", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-tools", version: "1" },
  },
  getClient: Effect.die("unused"),
});

export const failureCode = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { code: string }).code
    : undefined;
};

/** How a test calls the tools on the server it built. Only test files may name that server. */
export const toolCalls = (
  mcpServer: Effect.Effect<McpServer.McpServer["Service"], never, McpServer.McpServer>,
) => {
  const call = (
    scope: McpInvocationContext.McpInvocationScope,
    name: string,
    args: Record<string, unknown>,
  ) =>
    mcpServer.pipe(
      Effect.flatMap((server) => server.callTool({ name, arguments: args })),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  const launch = (
    scope: McpInvocationContext.McpInvocationScope,
    title: string,
    extra: Record<string, unknown> = {},
  ) =>
    call(scope, "t3_thread_launch", {
      projectId,
      title,
      modelSelection: { instanceId, model: "gpt-5" },
      ...extra,
    }).pipe(
      Effect.map((result) => {
        assert.equal(result.isError, false, JSON.stringify(result.content));
        return (result.structuredContent as { threadId: ThreadId }).threadId;
      }),
    );
  return { call, launch };
};
